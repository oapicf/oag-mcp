"use strict";
/**
 * Builds dist/ once, before any integration test runs. The tests start the
 * CLI from bin/oag-mcp.js, which loads dist/, and `make test-integration` does
 * not build first, so without this they would test whatever was built last.
 * The hook is registered at the top level, so it belongs to Mocha's root
 * suite and runs before every test in every file.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

import { ROOT } from "./helpers/env.js";

const require = createRequire(import.meta.url);

before(function () {
  this.timeout(120000);
  // The `typescript7` package's tsc, the same compiler as `make build`.
  const tsc = path.join(
    path.dirname(require.resolve("typescript7/package.json")),
    "bin",
    "tsc",
  );
  execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json"], {
    cwd: ROOT,
    stdio: "inherit",
  });
});
