"use strict";
/**
 * The TypeScript compiler, shared by SDK preparation and agent code checks.
 *
 * TypeScript 7 is a native (Go) compiler. Its API is not a library loaded
 * into this process: it runs the compiler as a child process and talks to it
 * over pipes, synchronously. One compiler process serves the whole OAG-MCP
 * process, started on first use and stopped by {@link closeCompiler}.
 *
 * @module util/compiler
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { API } from "typescript7/sync";

import { OagMcpError } from "../errors.js";

let api: API | undefined;

/**
 * The installed compiler binary: in the platform package that npm installs
 * with TypeScript as an optional dependency, such as
 * `@typescript/typescript-darwin-arm64`.
 *
 * @private
 */
function _installedCompiler(): string {
  const fromTypeScript = createRequire(
    createRequire(import.meta.url).resolve("typescript7/package.json"),
  );
  const pkg = fromTypeScript.resolve(
    `@typescript/typescript-${process.platform}-${process.arch}/package.json`,
  );
  return path.join(
    path.dirname(pkg),
    "lib",
    process.platform === "win32" ? "tsc.exe" : "tsc",
  );
}

/**
 * The compiler, started on first use.
 *
 * @param {Object} spawn - how to start the compiler when it is not running,
 *   such as `tsserverPath` for a specific binary; the installed one by default
 * @return {Object} the TypeScript API
 */
export function compiler(spawn: { tsserverPath?: string } = {}): API {
  if (!api) {
    try {
      // The API does not handle a compiler that fails to spawn: the child
      // process's error event goes unhandled and would crash OAG-MCP. Check
      // the binary first, so a broken install is reported as an error.
      const tsserverPath = spawn.tsserverPath ?? _installedCompiler();
      fs.accessSync(tsserverPath, fs.constants.X_OK);
      api = new API({ tsserverPath });
      // The process starts lazily: make one request so a missing or broken
      // compiler fails here, with a clear error, not mid-analysis.
      api.transpileModule("");
    } catch (err) {
      api = undefined;
      throw new OagMcpError(
        "TYPESCRIPT_UNAVAILABLE",
        `The TypeScript compiler could not be started: ${(err as Error).message}`,
        {
          hint: "Reinstall oag-mcp without --no-optional or --omit=optional: npm installs the compiler for your platform as an optional dependency (@typescript/typescript-<platform>-<arch>).",
          cause: err,
        },
      );
    }
  }
  return api;
}

/**
 * Stop the compiler process. The next {@link compiler} call starts a new one.
 * Used at shutdown, and after a failed request, since a compiler that failed
 * may have exited.
 */
export function closeCompiler(): void {
  const current = api;
  api = undefined;
  try {
    current?.close();
  } catch {
    // The process has already gone; nothing to close.
  }
}
