"use strict";
/**
 * Static analysis of a typescript-fetch SDK.
 *
 * Two independent sources are combined:
 *
 * 1. Implementation files (TypeScript sources or compiled JavaScript) are
 *    parsed to find, for every public API method, the HTTP method and path
 *    template it sends. typescript-fetch 7.x builds these in
 *    `<method>RequestOpts`; older output builds them in `<method>Raw`. This
 *    gives a reliable binding without assuming operationId equals the
 *    generated method name.
 * 2. Declarations (`.d.ts`) are type-checked to extract exact signatures,
 *    documentation and the declarations of referenced types.
 *
 * @module prepare/analyze
 */
import fs from "node:fs";
import path from "node:path";

import {
  ModifierFlags,
  ScriptKind,
  SyntaxKind,
  getJSDocTags,
} from "typescript7/ast";
import type {
  ClassDeclaration,
  ClassElement,
  Declaration,
  EnumDeclaration,
  Expression,
  Identifier,
  InterfaceDeclaration,
  MethodDeclaration,
  Node,
  ParameterDeclaration,
  PropertyAssignment,
  SourceFile,
  StringLiteral,
  TemplateExpression,
  TypeAliasDeclaration,
  TypeElement,
  TypeNode,
  TypeReferenceNode,
} from "typescript7/ast";
import {
  isArrowFunction,
  isBinaryExpression,
  isCallExpression,
  isClassDeclaration,
  isEnumDeclaration,
  isExpressionWithTypeArguments,
  isFunctionExpression,
  isHeritageClause,
  isIdentifier,
  isInterfaceDeclaration,
  isMethodDeclaration,
  isNoSubstitutionTemplateLiteral,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isShorthandPropertyAssignment,
  isStringLiteral,
  isTemplateExpression,
  isTypeAliasDeclaration,
  isTypeReferenceNode,
  isVariableDeclaration,
  isVariableStatement,
} from "typescript7/ast/is";
import {
  getCombinedModifierFlags,
  getNameOfDeclaration,
} from "typescript7/ast/utils";
import {
  SymbolFlags,
  TypeFlags,
  type APIRequestGenerator,
  type Checker,
  type LiteralType,
  type Program,
  type Symbol,
  type Type,
  type TypeReference,
  type UnionType,
} from "typescript7/sync";

import { OagMcpError } from "../errors.js";
import type { TypeDeclaration } from "../types.js";
import { compiler } from "../util/compiler.js";
import { sdkCompilerOptions } from "./bundle.js";

/** HTTP binding found in an implementation method. */
export interface ImplBinding {
  httpMethod: string;
  path: string;
  source: "RequestOpts" | "Raw";
}

/** A public API method of the SDK with its binding and types. */
export interface AnalyzedMethod {
  className: string;
  methodName: string;
  httpMethod: string;
  path: string;
  signature: string;
  parameters: Array<{ name: string; type: string; optional: boolean }>;
  requestStyle: "object" | "positional" | "none";
  inputType?: TypeDeclaration;
  returnType: string;
  referencedTypes: TypeDeclaration[];
  requiredArguments: string[];
  documentation: string;
  deprecated: boolean;
  example: string;
}

/** Example hints keyed by normalised parameter/property name. */
export type ExampleHints = Record<string, unknown>;

const MAX_REFERENCED_TYPES = 15;
const MAX_TYPE_DEPTH = 3;
const MAX_MEMBERS = 40;

/**
 * Normalise a name for loose matching between OpenAPI and SDK naming.
 *
 * @param {String} name - name
 * @return {String} normalised name
 */
export function normaliseName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Class name -> method name -> binding. */
type Bindings = Map<string, Map<string, ImplBinding>>;

/** What a method body scan has found so far. */
interface BindingScan {
  httpMethod?: string;
  pathInit?: Expression;
  variables: Map<string, Expression>;
}

/** A property assignment with a plain or quoted name. */
type NamedAssignment = PropertyAssignment & {
  name: Identifier | StringLiteral;
};

/** A class method with a plain name. */
type NamedMethod = MethodDeclaration & { name: Identifier };

/** The SDK declaration kinds that are rendered for agents. */
type SdkDeclaration =
  InterfaceDeclaration | TypeAliasDeclaration | EnumDeclaration;

/** A method parameter as written in the declarations. */
interface Param {
  name: string;
  type: string;
  optional: boolean;
  node: ParameterDeclaration;
}

/** How a method takes its arguments, and an example call's arguments. */
interface RequestArgs {
  requestStyle: AnalyzedMethod["requestStyle"];
  inputType: TypeDeclaration | undefined;
  requiredArguments: string[];
  exampleArgs: string;
}

/** State shared while analysing the classes of every declaration file. */
interface AnalyzeRun {
  impl: Bindings;
  hintsFor: (httpMethod: string, p: string) => ExampleHints;
  found: Set<string>;
  problems: string[];
  methods: AnalyzedMethod[];
}

/** Implementation method suffixes, most authoritative first. */
const BINDING_SOURCES: ReadonlyArray<ImplBinding["source"]> = [
  "RequestOpts",
  "Raw",
];

const HIDDEN_MODIFIERS =
  ModifierFlags.Private | ModifierFlags.Protected | ModifierFlags.Static;

/** Example renderers for scalar types, by type flag. */
const SCALAR_EXAMPLES: ReadonlyArray<{
  flags: TypeFlags;
  render: (hint: unknown) => string;
}> = [
  {
    flags: TypeFlags.StringLike,
    render: (hint) =>
      JSON.stringify(typeof hint === "string" ? hint : "example"),
  },
  {
    flags: TypeFlags.NumberLike,
    render: (hint) => (typeof hint === "number" ? String(hint) : "1"),
  },
  {
    flags: TypeFlags.BooleanLike,
    render: (hint) => (typeof hint === "boolean" ? String(hint) : "true"),
  },
];

/**
 * Reconstruct a string from a literal-ish expression.
 *
 * @private
 */
function _literalText(node: Expression | undefined): string | undefined {
  if (!node) {
    return undefined;
  }
  if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (isTemplateExpression(node)) {
    return _templateText(node);
  }
  if (isCallExpression(node) && isPropertyAccessExpression(node.expression)) {
    // `/pets/{petId}`.replace(...) in older generator output
    return _literalText(node.expression.expression);
  }
  if (isParenthesizedExpression(node)) {
    return _literalText(node.expression);
  }
  return undefined;
}

/**
 * Reconstruct a template whose substitutions are all literal-ish.
 *
 * @private
 */
function _templateText(node: TemplateExpression): string | undefined {
  let out = node.head.text;
  for (const span of node.templateSpans) {
    const inner = _literalText(span.expression);
    if (inner === undefined) {
      return undefined;
    }
    out += inner + span.literal.text;
  }
  return out;
}

/**
 * Whether a node is a property assignment with a plain or quoted name.
 *
 * @private
 */
function _isNamedAssignment(n: Node): n is NamedAssignment {
  return (
    isPropertyAssignment(n) && (isIdentifier(n.name) || isStringLiteral(n.name))
  );
}

/**
 * Remember the first initialiser of each local variable.
 *
 * @private
 */
function _noteVariable(n: Node, scan: BindingScan): void {
  if (
    isVariableDeclaration(n) &&
    isIdentifier(n.name) &&
    n.initializer &&
    !scan.variables.has(n.name.text)
  ) {
    scan.variables.set(n.name.text, n.initializer);
  }
}

/**
 * Take the first `method:` and `path:` properties.
 *
 * @private
 */
function _noteProperty(n: Node, scan: BindingScan): void {
  if (!_isNamedAssignment(n)) {
    return;
  }
  if (n.name.text === "method" && scan.httpMethod === undefined) {
    const text = _literalText(n.initializer);
    if (text) {
      scan.httpMethod = text.toUpperCase();
    }
  }
  if (n.name.text === "path" && scan.pathInit === undefined) {
    scan.pathInit = n.initializer;
  }
}

/**
 * Take a shorthand `path` property as the path.
 *
 * @private
 */
function _noteShorthand(n: Node, scan: BindingScan): void {
  if (
    isShorthandPropertyAssignment(n) &&
    isIdentifier(n.name) &&
    n.name.text === "path" &&
    scan.pathInit === undefined
  ) {
    scan.pathInit = n.name;
  }
}

/**
 * The path text, following a variable the path property names.
 *
 * @private
 */
function _pathText(scan: BindingScan): string | undefined {
  const init = scan.pathInit;
  if (!init) {
    return undefined;
  }
  return isIdentifier(init)
    ? _literalText(scan.variables.get(init.text))
    : _literalText(init);
}

/**
 * Find the HTTP method and path built inside a method body.
 *
 * @private
 */
function _extractBinding(body: Node): {
  httpMethod?: string;
  path?: string;
} {
  const scan: BindingScan = { variables: new Map() };
  const visit = (n: Node) => {
    _noteVariable(n, scan);
    _noteProperty(n, scan);
    _noteShorthand(n, scan);
    n.forEachChild(visit);
  };
  visit(body);
  return { httpMethod: scan.httpMethod, path: _pathText(scan) };
}

/**
 * The public method an implementation method builds the request for.
 *
 * @private
 */
function _bindingTarget(
  name: string,
): { base: string; source: ImplBinding["source"] } | undefined {
  const source = BINDING_SOURCES.find((s) => name.endsWith(s));
  const base = source ? name.slice(0, -source.length) : "";
  return source && base ? { base, source } : undefined;
}

/**
 * Record the binding an implementation method builds, if it builds one.
 *
 * @private
 */
function _recordBinding(
  out: Bindings,
  cls: string,
  name: string,
  body: Node | undefined,
): void {
  const target = _bindingTarget(name);
  if (!body || !target) {
    return;
  }
  const { httpMethod, path: p } = _extractBinding(body);
  if (!httpMethod || !p) {
    return;
  }
  const methods = out.get(cls) ?? new Map<string, ImplBinding>();
  const existing = methods.get(target.base);
  // RequestOpts is authoritative when both are present.
  if (!existing || existing.source === "Raw") {
    methods.set(target.base, { httpMethod, path: p, source: target.source });
  }
  out.set(cls, methods);
}

/**
 * Whether a class extends the generated runtime's BaseAPI.
 *
 * @private
 */
function _extendsBaseApi(n: ClassDeclaration, sf: SourceFile): boolean {
  return (n.heritageClauses ?? []).some((h) =>
    h.types.some((t) =>
      /BaseAPI$/.test(
        (isExpressionWithTypeArguments(t) ? t.expression : t).getText(sf),
      ),
    ),
  );
}

/**
 * Record the bindings of an API class declaration's methods.
 *
 * @private
 */
function _scanClass(n: Node, sf: SourceFile, out: Bindings): void {
  if (!isClassDeclaration(n) || !n.name || !_extendsBaseApi(n, sf)) {
    return;
  }
  const cls = n.name.text;
  out.set(cls, out.get(cls) ?? new Map());
  for (const m of n.members) {
    if (isMethodDeclaration(m) && isIdentifier(m.name)) {
      _recordBinding(out, cls, m.name.text, m.body);
    }
  }
}

/**
 * The class and method an ES5 `Foo.prototype.bar` target names.
 *
 * @private
 */
function _prototypeMember(
  left: Expression,
): { cls: string; name: string } | undefined {
  if (
    isPropertyAccessExpression(left) &&
    isPropertyAccessExpression(left.expression) &&
    left.expression.name.text === "prototype" &&
    isIdentifier(left.expression.expression)
  ) {
    return { cls: left.expression.expression.text, name: left.name.text };
  }
  return undefined;
}

/**
 * Record the binding of an ES5 method assignment:
 * `Foo.prototype.barRequestOpts = function () { ... }`.
 *
 * @private
 */
function _scanPrototypeAssignment(n: Node, out: Bindings): void {
  if (
    !isBinaryExpression(n) ||
    n.operatorToken.kind !== SyntaxKind.EqualsToken ||
    !(isFunctionExpression(n.right) || isArrowFunction(n.right))
  ) {
    return;
  }
  const member = _prototypeMember(n.left);
  if (member) {
    _recordBinding(out, member.cls, member.name, n.right.body);
  }
}

/**
 * Scan implementation files for API classes and method bindings.
 *
 * @param {Array} files - implementation files under apis/
 * @return {Map} className -> methodName -> binding
 */
export function scanImplementation(files: string[]): Bindings {
  const out: Bindings = new Map();
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    const retained = compiler().createSourceFile(file, text, {
      scriptKind: file.endsWith(".js") ? ScriptKind.JS : ScriptKind.TS,
    });
    try {
      const sf = retained.sourceFile;
      const visit = (n: Node): undefined => {
        _scanClass(n, sf, out);
        _scanPrototypeAssignment(n, out);
        n.forEachChild(visit);
        return undefined;
      };
      visit(sf);
    } finally {
      retained.dispose();
    }
  }
  return out;
}

/**
 * Collapse whitespace in a declaration snippet.
 *
 * @private
 */
function _compact(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Whether a declaration is of a kind rendered for agents.
 *
 * @private
 */
function _isRenderable(d: Declaration): d is SdkDeclaration {
  return (
    isInterfaceDeclaration(d) ||
    isTypeAliasDeclaration(d) ||
    isEnumDeclaration(d)
  );
}

/**
 * Whether a class member is a public, non-implementation API method.
 *
 * @private
 */
function _isApiMethod(m: ClassElement): m is NamedMethod {
  if (!isMethodDeclaration(m) || !isIdentifier(m.name)) {
    return false;
  }
  const name = m.name.text;
  return (
    !(getCombinedModifierFlags(m) & HIDDEN_MODIFIERS) &&
    !BINDING_SOURCES.some((s) => name.endsWith(s))
  );
}

/**
 * Describe a method parameter.
 *
 * @private
 */
function _param(p: ParameterDeclaration, sf: SourceFile): Param {
  return {
    name: p.name.getText(sf),
    type: p.type ? _compact(p.type.getText(sf)) : "any",
    optional: Boolean(p.questionToken || p.initializer),
    node: p,
  };
}

/**
 * Example hints keyed by normalised property name.
 *
 * @private
 */
function _hintsByName(hint: unknown): Map<string, unknown> {
  const h =
    hint && typeof hint === "object" ? (hint as Record<string, unknown>) : {};
  return new Map(Object.entries(h).map(([k, v]) => [normaliseName(k), v]));
}

/**
 * The names of a type's required properties.
 *
 * @private
 */
function _requiredProperties(type: Type): string[] {
  return type
    .getProperties()
    .filter((s) => !(s.flags & SymbolFlags.Optional))
    .map((s) => s.name);
}

/**
 * The type nodes whose SDK declarations a method's documentation shows.
 *
 * @private
 */
function _typeRoots(apiParams: Param[], m: MethodDeclaration): Node[] {
  return [...apiParams.map((p) => p.node.type), m.type].filter(
    (t): t is TypeNode => t !== undefined,
  );
}

/**
 * The example body that calls a method and returns its result.
 *
 * @private
 */
function _exampleBody(call: string, returnType: string): string {
  return /Promise<void>/.test(returnType)
    ? `await ${call};\nreturn { done: true };`
    : `const result = await ${call};\nreturn result;`;
}

/**
 * Where a literal's value first appears in source text, written with either
 * quote style for a string.
 *
 * @private
 */
function _sourcePosition(t: LiteralType, text: string): number {
  const forms =
    typeof t.value === "string"
      ? [JSON.stringify(t.value), `'${t.value.replace(/'/g, "\\'")}'`]
      : [String(t.value)];
  const found = forms.map((f) => text.indexOf(f)).filter((i) => i >= 0);
  return found.length > 0 ? Math.min(...found) : Number.MAX_SAFE_INTEGER;
}

/**
 * Order a union's literal members as the SDK declares them.
 *
 * TypeScript 7 orders a union's members by its own rules, not as written
 * (`"bird" | "cat" | "dog"` for an enum declared cat, dog, bird), and
 * TypeScript 6's order followed internal type ids, which on a large SDK
 * matched the OpenAPI document less often still. Agents should see the
 * order the document gives, which can carry meaning (low, medium, high), so
 * members are sorted by where their values first appear in the text that
 * declares them (see {@link _aliasText}). Members not found keep their place
 * after the others (the sort is stable).
 *
 * @private
 */
function _inSourceOrder(types: LiteralType[], text: string): LiteralType[] {
  return types
    .map((t) => ({ t, at: _sourcePosition(t, text) }))
    .sort((a, b) => a.at - b.at)
    .map(({ t }) => t);
}

/**
 * The text declaring a type alias's values: the `const` object of the same
 * name, which typescript-fetch declares for each enum in the same file
 * (`export declare const Species: { readonly Dog: "dog"; ... }`), or the
 * alias's own type for a union written out. Not the whole file, where a
 * value can appear earlier in another enum or a comment.
 *
 * @private
 */
function _aliasText(alias: Node): string {
  if (!isTypeAliasDeclaration(alias)) {
    return "";
  }
  const sf = alias.getSourceFile();
  for (const st of sf.statements) {
    const decl = isVariableStatement(st)
      ? st.declarationList.declarations.find(
          (d) => isIdentifier(d.name) && d.name.text === alias.name.text,
        )
      : undefined;
    if (decl) {
      return decl.getText(sf);
    }
  }
  return alias.type.getText(sf);
}

/**
 * Whether a type is a string, number or bigint literal: TypeScript 6's
 * `Type.isLiteral()`. TypeScript 7's `isLiteralType()` also counts `true`
 * and `false`, which would change the examples of boolean parameters.
 *
 * @private
 */
function _isLiteral(t: Type): boolean {
  return Boolean(
    t.flags &
    (TypeFlags.StringLiteral |
      TypeFlags.NumberLiteral |
      TypeFlags.BigIntLiteral),
  );
}

/**
 * Analyse SDK declarations together with implementation bindings.
 */
export class SdkAnalyzer {
  private readonly program: Program;
  private readonly checker: Checker;
  private readonly typesDir: string;
  /** Rendered declarations, by file and position. */
  private readonly rendered = new Map<string, TypeDeclaration>();
  /** Resolved type references, by file and referenced name. */
  private readonly resolved = new Map<string, SdkDeclaration[]>();

  /**
   * @param {String} typesIndex - path to the SDK declarations index.d.ts
   */
  constructor(typesIndex: string) {
    this.typesDir = path.dirname(path.resolve(typesIndex));
    this.program = compiler().createProgram([typesIndex], {
      ...sdkCompilerOptions(),
      noEmit: true,
    });
    this.checker = this.program.getProject().checker;
  }

  /** Release the compiler's program. The analyzer cannot be used after. */
  dispose(): void {
    this.program.dispose();
  }

  /**
   * Print a node as source text.
   *
   * @private
   */
  private _print(node: Node): string {
    return compiler().printer.printNode(node);
  }

  /**
   * Whether a file is one of the SDK's declaration files.
   *
   * @private
   */
  private _isSdkFile(fileName: string): boolean {
    return path.resolve(fileName).startsWith(this.typesDir + path.sep);
  }

  /**
   * Whether a declaration belongs to the SDK (not lib, not the runtime
   * module).
   *
   * @private
   */
  private _isSdkDecl(decl: Declaration): boolean {
    const file = decl.getSourceFile().fileName;
    return this._isSdkFile(file) && !/[\\/]runtime\.d\.ts$/.test(file);
  }

  /**
   * Resolve a type reference to SDK declarations.
   *
   * @private
   */
  private _resolveRef(node: TypeReferenceNode): SdkDeclaration[] {
    // A name means the same type throughout one file, and each lookup is a
    // compiler round trip, so resolve each name once per file.
    const key = `${node.getSourceFile().fileName}:${node.typeName.getText()}`;
    let out = this.resolved.get(key);
    if (!out) {
      out = this._resolveRefUncached(node);
      this.resolved.set(key, out);
    }
    return out;
  }

  /**
   * Resolve a type reference to SDK declarations, asking the compiler.
   *
   * @private
   */
  private _resolveRefUncached(node: TypeReferenceNode): SdkDeclaration[] {
    let sym = this.checker.getSymbolAtLocation(node.typeName);
    if (sym && sym.flags & SymbolFlags.Alias) {
      sym = this.checker.getAliasedSymbol(sym);
    }
    return (sym?.declarations ?? [])
      .map((d) => d.resolve())
      .filter(
        (d): d is SdkDeclaration =>
          d !== undefined && _isRenderable(d) && this._isSdkDecl(d),
      );
  }

  /**
   * The documentation comment of the symbol a name refers to.
   *
   * @private
   */
  private _docOf(name: Node | undefined): string {
    const sym = name ? this.checker.getSymbolAtLocation(name) : undefined;
    return sym?.getDocumentationComment(this.checker) ?? "";
  }

  /**
   * The type of a property symbol, when it has a declaration to read it from.
   *
   * @private
   */
  private _propertyType(p: Symbol): Type | undefined {
    const decl = (p.valueDeclaration ?? p.declarations[0])?.resolve();
    return decl ? this.checker.getTypeOfSymbolAtLocation(p, decl) : undefined;
  }

  /**
   * Whether a type is an object type other than an array.
   *
   * @private
   */
  private _isPlainObject(t: Type | undefined): boolean {
    return (
      t !== undefined &&
      Boolean(t.flags & TypeFlags.Object) &&
      !this.checker.isArrayType(t)
    );
  }

  /**
   * Render an SDK declaration compactly with member documentation.
   *
   * @private
   */
  private _render(decl: SdkDeclaration): TypeDeclaration {
    // Each render asks the compiler for every member's documentation and
    // printed text, and most types are referenced by many methods: GitHub's
    // API renders 8,000 declarations, mostly repeats, which took 10 seconds
    // of compiler round trips without this cache.
    const key = `${decl.getSourceFile().fileName}:${decl.pos}`;
    let out = this.rendered.get(key);
    if (!out) {
      out = this._renderUncached(decl);
      this.rendered.set(key, out);
    }
    return { ...out };
  }

  /**
   * Render an SDK declaration compactly with member documentation.
   *
   * @private
   */
  private _renderUncached(decl: SdkDeclaration): TypeDeclaration {
    if (isInterfaceDeclaration(decl)) {
      return this._renderInterface(decl);
    }
    if (isTypeAliasDeclaration(decl)) {
      return this._renderAlias(decl);
    }
    return {
      name: decl.name.text,
      declaration: this._print(decl).trim(),
    };
  }

  /**
   * Render an interface, one documented member per line.
   *
   * @private
   */
  private _renderInterface(decl: InterfaceDeclaration): TypeDeclaration {
    const sf = decl.getSourceFile();
    const heritage = decl.heritageClauses
      ? ` ${decl.heritageClauses.map((h) => h.getText(sf)).join(" ")}`
      : "";
    const hidden = decl.members.length - MAX_MEMBERS;
    const lines = [
      `interface ${decl.name.text}${heritage} {`,
      // One batch for all members: each needs a symbol, its documentation
      // and its printed text, and separate requests cost a compiler round
      // trip each.
      ...compiler()
        .batch(
          ...decl.members
            .slice(0, MAX_MEMBERS)
            .map((m) => this._renderMember(m)),
        )
        .map((line) => `  ${line}`),
      ...(hidden > 0 ? [`  // … ${hidden} more members`] : []),
      "}",
    ];
    return { name: decl.name.text, declaration: lines.join("\n") };
  }

  /**
   * Render an interface member with its documentation as a comment.
   *
   * @private
   */
  private *_renderMember(m: TypeElement): APIRequestGenerator<string> {
    const name = getNameOfDeclaration(m);
    const sym = name
      ? yield* this.checker.getSymbolAtLocation.gen(name)
      : undefined;
    const doc = _compact(
      sym ? yield* sym.getDocumentationComment.gen(this.checker) : "",
    );
    const text = _compact(yield* compiler().printer.printNode.gen(m));
    return `${text}${doc ? ` // ${doc.slice(0, 160)}` : ""}`;
  }

  /**
   * Render a type alias, spelling out a union of literals.
   *
   * @private
   */
  private _renderAlias(decl: TypeAliasDeclaration): TypeDeclaration {
    const type = this.checker.getTypeAtLocation(decl.name);
    const sf = decl.getSourceFile();
    const body =
      type.isUnionType() && type.getTypes().every(_isLiteral)
        ? _inSourceOrder(type.getTypes() as LiteralType[], _aliasText(decl))
            .map((t) => this.checker.typeToString(t))
            .join(" | ")
        : _compact(decl.type.getText(sf));
    return {
      name: decl.name.text,
      declaration: `type ${decl.name.text} = ${body};`,
    };
  }

  /**
   * Collect SDK declarations referenced from type nodes, breadth first.
   *
   * @private
   */
  private _collectTypes(roots: Node[]): TypeDeclaration[] {
    const out: TypeDeclaration[] = [];
    const seen = new Set<string>();
    let frontier: Node[] = roots;
    for (
      let depth = 0;
      depth < MAX_TYPE_DEPTH && frontier.length > 0;
      depth++
    ) {
      const next: Node[] = [];
      const visit = (n: Node) => {
        // TypeScript 7 parses an interface's `extends Base` as a type
        // reference; TypeScript 6 did not, and base types were never listed.
        if (isTypeReferenceNode(n) && !isHeritageClause(n.parent)) {
          for (const decl of this._resolveRef(n)) {
            const name = decl.name.text;
            if (!seen.has(name) && out.length < MAX_REFERENCED_TYPES) {
              seen.add(name);
              out.push(this._render(decl));
              next.push(decl);
            }
          }
        }
        n.forEachChild(visit);
      };
      frontier.forEach(visit);
      frontier = next;
    }
    return out;
  }

  /**
   * Produce an example expression for a type.
   *
   * @private
   */
  private _example(type: Type, hint: unknown, depth: number): string {
    const fromUnion = type.isUnionType()
      ? this._unionExample(type, hint, depth)
      : undefined;
    return (
      fromUnion ??
      SCALAR_EXAMPLES.find((s) => type.flags & s.flags)?.render(hint) ??
      this._structuredExample(type, hint, depth)
    );
  }

  /**
   * Example for a union: the hinted literal, the first literal, or an
   * example of the first non-null member.
   *
   * @private
   */
  private _unionExample(
    type: UnionType,
    hint: unknown,
    depth: number,
  ): string | undefined {
    const nonNull = type
      .getTypes()
      .filter((t) => !(t.flags & (TypeFlags.Undefined | TypeFlags.Null)));
    const literals = this._declaredOrder(
      type,
      nonNull.filter(_isLiteral) as LiteralType[],
    );
    if (
      hint !== undefined &&
      literals.some((t) => (t as LiteralType).value === hint)
    ) {
      return JSON.stringify(hint);
    }
    if (literals.length > 0) {
      return this.checker.typeToString(literals[0]);
    }
    // Under the SDK program's non-strict checking a union has no null or
    // undefined members; the filter guards a stricter configuration.
    const [first] = nonNull;
    return first && this._example(first, hint, depth);
  }

  /**
   * A union's literal members in the order its type alias declares them
   * (see {@link _inSourceOrder}), or as given for a union without an alias.
   *
   * @private
   */
  private _declaredOrder(
    union: UnionType,
    literals: LiteralType[],
  ): LiteralType[] {
    const alias = union.getAliasSymbol()?.declarations[0]?.resolve();
    return alias ? _inSourceOrder(literals, _aliasText(alias)) : literals;
  }

  /**
   * Example for a date, array or object type.
   *
   * @private
   */
  private _structuredExample(type: Type, hint: unknown, depth: number): string {
    if (this.checker.typeToString(type) === "Date") {
      return `new Date(${JSON.stringify(typeof hint === "string" ? hint : "2026-01-31")})`;
    }
    if (this.checker.isArrayType(type)) {
      const [elem] = this.checker.getTypeArguments(type as TypeReference);
      const h = Array.isArray(hint) ? hint[0] : undefined;
      return elem ? `[${this._example(elem, h, depth + 1)}]` : "[]";
    }
    if (type.flags & TypeFlags.Object && depth < 3) {
      return this._objectExample(type, hint, depth);
    }
    return "undefined";
  }

  /**
   * Example object literal with the type's required properties.
   *
   * @private
   */
  private _objectExample(type: Type, hint: unknown, depth: number): string {
    const props = type
      .getProperties()
      .filter((p) => !(p.flags & SymbolFlags.Optional));
    if (props.length === 0) {
      return "{}";
    }
    const hintByName = _hintsByName(hint);
    const parts = props.slice(0, 12).map((p) => {
      const pt = this._propertyType(p) ?? this.checker.getAnyType();
      return `${p.name}: ${this._example(pt, hintByName.get(normaliseName(p.name)), depth + 1)}`;
    });
    return `{ ${parts.join(", ")} }`;
  }

  /**
   * Analyse every public method of every API class.
   *
   * @param {Map} impl - implementation bindings from {@link scanImplementation}
   * @param {Function} hintsFor - returns example hints for (method, path)
   * @return {Array} analysed methods
   */
  analyze(
    impl: Bindings,
    hintsFor: (httpMethod: string, p: string) => ExampleHints,
  ): AnalyzedMethod[] {
    const run: AnalyzeRun = {
      impl,
      hintsFor,
      found: new Set(),
      problems: [],
      methods: [],
    };
    for (const fileName of this.program.getSourceFileNames()) {
      const sf = this._isSdkFile(fileName)
        ? this.program.getSourceFile(fileName)
        : undefined;
      if (sf) {
        sf.forEachChild((node) => this._analyzeClass(sf, node, run));
      }
    }
    for (const cls of impl.keys()) {
      if (!run.found.has(cls)) {
        run.problems.push(
          `${cls}: implementation found but no matching class in declarations`,
        );
      }
    }
    if (run.problems.length > 0) {
      throw new OagMcpError(
        "SDK_BINDING_AMBIGUOUS",
        `Could not reliably map SDK methods to HTTP operations: ${run.problems.slice(0, 5).join("; ")}`,
        {
          hint: "The SDK may have been modified after generation, or generated by an unsupported version. Regenerate it with a supported OpenAPI Generator version.",
          details: { problems: run.problems },
        },
      );
    }
    return run.methods.sort((a, b) =>
      `${a.className}.${a.methodName}`.localeCompare(
        `${b.className}.${b.methodName}`,
      ),
    );
  }

  /**
   * Analyse the public methods of a declared class that has bindings.
   *
   * @private
   */
  private _analyzeClass(sf: SourceFile, node: Node, run: AnalyzeRun) {
    if (!isClassDeclaration(node) || !node.name) {
      return;
    }
    const cls = node.name.text;
    const bindings = run.impl.get(cls);
    if (!bindings) {
      return;
    }
    run.found.add(cls);
    for (const m of node.members.filter(_isApiMethod)) {
      const binding = bindings.get(m.name.text);
      if (binding) {
        run.methods.push(
          this._method(
            sf,
            cls,
            m,
            binding,
            run.hintsFor(binding.httpMethod, binding.path),
          ),
        );
      } else {
        run.problems.push(
          `${cls}.${m.name.text}: no HTTP method/path found in its RequestOpts/Raw implementation`,
        );
      }
    }
  }

  /**
   * Analyse a single method declaration.
   *
   * @private
   */
  private _method(
    sf: SourceFile,
    cls: string,
    m: NamedMethod,
    binding: ImplBinding,
    hints: ExampleHints,
  ): AnalyzedMethod {
    const name = m.name.text;
    const params = m.parameters.map((p) => _param(p, sf));
    const apiParams = params.filter((p) => p.name !== "initOverrides");
    const returnType = m.type
      ? _compact(m.type.getText(sf))
      : "Promise<unknown>";
    const args = this._requestArgs(apiParams, hints);
    const referencedTypes = this._collectTypes(_typeRoots(apiParams, m));
    return {
      className: cls,
      methodName: name,
      httpMethod: binding.httpMethod,
      path: binding.path,
      signature: _compact(this._print(m)).replace(/;$/, ""),
      parameters: params.map(({ name: n, type, optional }) => ({
        name: n,
        type,
        optional,
      })),
      requestStyle: args.requestStyle,
      inputType: args.inputType,
      returnType,
      referencedTypes: referencedTypes.filter(
        (t) => t.name !== args.inputType?.name,
      ),
      requiredArguments: args.requiredArguments,
      documentation: this._docOf(m.name).trim(),
      deprecated: getJSDocTags(m).some((t) => t.tagName.text === "deprecated"),
      example: _exampleBody(
        `sdk.${cls}.${name}(${args.exampleArgs})`,
        returnType,
      ),
    };
  }

  /**
   * How a method takes its arguments: one request object, positional
   * arguments, or none.
   *
   * @private
   */
  private _requestArgs(apiParams: Param[], hints: ExampleHints): RequestArgs {
    if (apiParams.length === 1 && apiParams[0].name === "requestParameters") {
      return this._objectArgs(apiParams[0], hints);
    }
    if (apiParams.length > 0) {
      return this._positionalArgs(apiParams, hints);
    }
    return {
      requestStyle: "none",
      inputType: undefined,
      requiredArguments: [],
      exampleArgs: "",
    };
  }

  /**
   * Arguments of a method taking a single request object.
   *
   * @private
   */
  private _objectArgs(p: Param, hints: ExampleHints): RequestArgs {
    const type = this.checker.getNonNullableType(
      this.checker.getTypeAtLocation(p.node),
    );
    const ref =
      p.node.type && isTypeReferenceNode(p.node.type)
        ? this._resolveRef(p.node.type)[0]
        : undefined;
    return {
      requestStyle: "object",
      inputType: ref ? this._render(ref) : undefined,
      requiredArguments: _requiredProperties(type),
      exampleArgs: this._example(type, this._hintObject(type, hints), 0),
    };
  }

  /**
   * Arguments of a method taking positional parameters.
   *
   * @private
   */
  private _positionalArgs(
    apiParams: Param[],
    hints: ExampleHints,
  ): RequestArgs {
    const required = apiParams.filter((p) => !p.optional);
    return {
      requestStyle: "positional",
      inputType: undefined,
      requiredArguments: required.map((p) => p.name),
      exampleArgs: required
        .map((p) => {
          const t = this.checker.getTypeAtLocation(p.node);
          const hint =
            hints[normaliseName(p.name)] ??
            (this._isPlainObject(t) ? hints.__body : undefined);
          return this._example(t, hint, 0);
        })
        .join(", "),
    };
  }

  /**
   * Map example hints onto the properties of a request type.
   *
   * @private
   */
  private _hintObject(
    type: Type,
    hints: ExampleHints,
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const p of type.getProperties()) {
      const h = hints[normaliseName(p.name)];
      if (h !== undefined) {
        out[p.name] = h;
      } else if (
        hints.__body !== undefined &&
        // The body parameter is usually the only object-typed property.
        this._isPlainObject(this._propertyType(p))
      ) {
        out[p.name] = hints.__body;
      }
    }
    return out;
  }
}
