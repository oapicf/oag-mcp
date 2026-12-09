"use strict";
/**
 * Static checks and transpilation of agent-submitted code.
 *
 * Agent code is the body of an async function receiving `sdk` and
 * `console`. Module syntax and dynamic `import()` are rejected before
 * execution; the Deno sandbox additionally disables string code generation
 * so imports cannot be smuggled through eval. These checks are defence in
 * depth, not the security boundary: the separate, permissionless Deno
 * process is.
 *
 * @module executor/code-policy
 */
import { SyntaxKind, ScriptTarget, type Node } from "typescript7/ast";
import {
  isCallExpression,
  isExportDeclaration,
  isIdentifier,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isMetaProperty,
} from "typescript7/ast/is";
import {
  DiagnosticCategory,
  ModuleKind,
  flattenDiagnosticMessage,
  type Diagnostic as TsDiagnostic,
} from "typescript7/sync";

import { compiler } from "../util/compiler.js";
import type { Diagnostic, ExecutionError } from "./types.js";

/** Number of wrapper lines that precede agent code. */
export const WRAPPER_HEADER_LINES = 1;

/** Result of preparing code. */
export type PreparedCode =
  | { ok: true; moduleBase64: string; js: string }
  | { ok: false; error: ExecutionError; violations?: string[] };

/**
 * Wrap agent code for transpilation and execution.
 *
 * @param {String} code - agent code
 * @return {String} module source
 */
export function wrapForExecution(code: string): string {
  return `export default async function __oagMcpMain(sdk, console) {\n${code}\n}\n`;
}

/**
 * Wrap agent code for type checking against the global `sdk` declaration.
 *
 * @param {String} code - agent code
 * @return {String} TypeScript source
 */
export function wrapForTypecheck(code: string): string {
  return `export {}; async function __oagMcpMain() {\n${code}\n}\n`;
}

/**
 * Convert a TypeScript diagnostic to agent coordinates.
 *
 * @param {Object} d - diagnostic
 * @return {Object|undefined} mapped diagnostic
 */
export function mapDiagnostic(d: TsDiagnostic): Diagnostic {
  const message = flattenDiagnosticMessage(d, "\n");
  const pos = d.startPosition;
  if (!d.fileName || !pos) {
    return { line: 0, column: 0, code: d.code, message };
  }
  return {
    line: Math.max(pos.line + 1 - WRAPPER_HEADER_LINES, 1),
    column: pos.character + 1,
    code: d.code,
    message,
  };
}

/** Module-loading constructs agent code may not use, and how to name them. */
const MODULE_LOADERS: ReadonlyArray<[(n: Node) => boolean, string]> = [
  [
    (n) =>
      isCallExpression(n) && n.expression.kind === SyntaxKind.ImportKeyword,
    "dynamic import()",
  ],
  [
    (n) => isMetaProperty(n) && n.keywordToken === SyntaxKind.ImportKeyword,
    "import.meta",
  ],
  [
    (n) =>
      isCallExpression(n) &&
      isIdentifier(n.expression) &&
      n.expression.text === "require",
    "require()",
  ],
  [
    (n) =>
      isImportDeclaration(n) ||
      isImportEqualsDeclaration(n) ||
      (isExportDeclaration(n) && Boolean(n.moduleSpecifier)),
    "module import",
  ],
];

/**
 * Find module-loading constructs in agent code.
 *
 * @param {String} code - agent code
 * @param {String} language - "typescript" or "javascript"
 * @return {Array} violation descriptions with line numbers
 */
export function findViolations(
  code: string,
  language: "typescript" | "javascript",
): string[] {
  const retained = compiler().createSourceFile(
    language === "typescript" ? "/agent.ts" : "/agent.js",
    wrapForExecution(code),
  );
  try {
    const sf = retained.sourceFile;
    const out: string[] = [];
    const visit = (n: Node): undefined => {
      const loader = MODULE_LOADERS.find(([matches]) => matches(n));
      if (loader) {
        const line =
          sf.getLineAndCharacterOfPosition(n.getStart(sf)).line +
          1 -
          WRAPPER_HEADER_LINES;
        out.push(`${loader[1]} at line ${line}`);
      }
      n.forEachChild(visit);
      return undefined;
    };
    visit(sf);
    return out;
  } finally {
    retained.dispose();
  }
}

/**
 * Validate and transpile agent code into a base64 ES module.
 *
 * @param {String} code - agent code
 * @param {String} language - "typescript" or "javascript"
 * @param {Number} maxBytes - maximum accepted code size
 * @return {Object} prepared code or error
 */
export function prepareCode(
  code: string,
  language: "typescript" | "javascript",
  maxBytes: number,
): PreparedCode {
  if (Buffer.byteLength(code) > maxBytes) {
    return {
      ok: false,
      error: {
        type: "resource_limit",
        reason: "code_too_large",
        message: `Code is ${Buffer.byteLength(code)} bytes; the limit is ${maxBytes}`,
      },
    };
  }
  const result = compiler().transpileModule(wrapForExecution(code), {
    fileName: language === "typescript" ? "/agent.ts" : "/agent.js",
    reportDiagnostics: true,
    compilerOptions: {
      target: ScriptTarget.ES2022,
      module: ModuleKind.ESNext,
      allowJs: true,
      sourceMap: false,
      removeComments: false,
    },
  });
  const syntax = (result.diagnostics ?? [])
    .filter((d) => d.category === DiagnosticCategory.Error)
    .map(mapDiagnostic);
  if (syntax.length > 0) {
    return {
      ok: false,
      error: {
        type: "syntax_error",
        message: `Code has ${syntax.length} syntax error(s): ${syntax[0].message} (line ${syntax[0].line})`,
        diagnostics: syntax.slice(0, 10),
      },
    };
  }
  const violations = findViolations(code, language);
  if (violations.length > 0) {
    return {
      ok: false,
      violations,
      error: {
        type: "permission_denied",
        reason: "import_not_allowed",
        message: `Imports are not allowed; use the provided \`sdk\` binding instead (${violations.slice(0, 3).join("; ")})`,
      },
    };
  }
  return {
    ok: true,
    js: result.outputText,
    moduleBase64: Buffer.from(result.outputText).toString("base64"),
  };
}
