"use strict";
/**
 * Type-check agent TypeScript against the exposed `sdk` binding.
 *
 * Type checking is a correctness aid that returns useful diagnostics before
 * code runs; it is not an authorisation boundary.
 *
 * @module executor/typecheck
 */
import path from "node:path";

import { createFileSystemLayer } from "typescript7/fs";
import type { RawCompilerOptions } from "typescript7/proto";
import {
  DiagnosticCategory,
  type API,
  type Diagnostic as TsDiagnostic,
  type Snapshot,
} from "typescript7/sync";

import { sdkCompilerOptions } from "../prepare/bundle.js";
import { closeCompiler, compiler } from "../util/compiler.js";
import { mapDiagnostic, wrapForTypecheck } from "./code-policy.js";
import type { Diagnostic } from "./types.js";

/** The base snapshot that each check updates, and the compiler holding it. */
interface Base {
  api: API;
  snapshot: Snapshot;
  /** The synthetic program's project id within the snapshot. */
  projectId: Parameters<Snapshot["getProgram"]>[0];
}

/**
 * Type-checks agent code against the prepared SDK declarations.
 *
 * The first check builds a snapshot holding a program of the `sdk` binding
 * and a placeholder for the agent code. Each check then runs the compiler on
 * that snapshot with only the agent file replaced, served from memory and
 * never written to disk, so the SDK's declarations are parsed and bound once.
 * Building a fresh program per check instead is ten times slower on a large
 * SDK (577 ms against 41 ms for GitHub's 1,500-operation API).
 */
export class AgentTypeChecker {
  private readonly agentFile: string;
  private readonly bindingFile: string;
  private readonly options: RawCompilerOptions;
  private base: Base | undefined;

  /**
   * @param {String} sdkDir - workspace sdk/ directory (contains types/ and sdk-binding.d.ts)
   */
  constructor(sdkDir: string) {
    this.agentFile = path.join(sdkDir, "__agent__.ts");
    this.bindingFile = path.join(sdkDir, "sdk-binding.d.ts");
    this.options = {
      ...sdkCompilerOptions(),
      noEmit: true,
      strict: true,
      noImplicitAny: false,
      noUnusedLocals: false,
      noUnusedParameters: false,
      noImplicitReturns: false,
      allowUnreachableCode: true,
    };
  }

  /**
   * The base snapshot, built on first use and again after the compiler
   * restarted.
   *
   * @private
   */
  private _base(): Base {
    const api = compiler();
    if (this.base?.api !== api) {
      const snapshot = api.createSnapshot({
        createPrograms: [
          {
            rootFiles: [this.bindingFile, this.agentFile],
            compilerOptions: this.options,
          },
        ],
        fileSystem: createFileSystemLayer([
          [this.agentFile, wrapForTypecheck("")],
        ]),
      });
      this.base = {
        api,
        snapshot,
        projectId: snapshot.operation.createdPrograms[0].getProject().id,
      };
    }
    return this.base;
  }

  /**
   * Type-check agent code.
   *
   * @param {String} code - agent TypeScript (function body)
   * @return {Array} diagnostics (empty when the code type-checks)
   */
  check(code: string): Diagnostic[] {
    let diags: TsDiagnostic[] = [];
    try {
      const base = this._base();
      base.api.runWithTemporaryFileUpdate(
        base.snapshot,
        this.agentFile,
        wrapForTypecheck(code),
        (snapshot) => {
          const program = snapshot.getProgram(base.projectId)!;
          diags = [
            ...program.getSyntacticDiagnostics(this.agentFile),
            ...program.getSemanticDiagnostics(this.agentFile),
          ];
        },
      );
    } catch (err) {
      // A compiler that failed may have exited: start a new one next time.
      this.base = undefined;
      closeCompiler();
      throw err;
    }
    return diags
      .filter((d) => d.category === DiagnosticCategory.Error)
      .map(mapDiagnostic)
      .slice(0, 10);
  }

  /** Build the base snapshot so the first agent call is fast. */
  warmUp(): void {
    this.check("return 1;");
  }
}
