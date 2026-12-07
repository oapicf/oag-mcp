"use strict";
import path from "node:path";

import referee from "@sinonjs/referee";

import { OagMcpError } from "../../lib/errors.js";
import { closeCompiler, compiler } from "../../lib/util/compiler.js";
import { tmpDir } from "../helpers/paths.js";

const { assert } = referee;

describe("compiler - compiler", function () {
  this.timeout(30000);

  afterEach(function () {
    closeCompiler();
  });

  it("should start one compiler and reuse it", function () {
    const api = compiler();
    assert(compiler() === api);
    assert.match(
      api.transpileModule("const a: number = 1;").outputText,
      /^const a = 1;$/m,
    );
  });

  it("should report a compiler that cannot start, and start one later", function () {
    closeCompiler();
    let err: unknown;
    try {
      compiler({ tsserverPath: path.join(tmpDir(), "no-such-tsc") });
    } catch (e) {
      err = e;
    }
    assert(err instanceof OagMcpError);
    assert.equals((err as OagMcpError).code, "TYPESCRIPT_UNAVAILABLE");
    assert.match((err as OagMcpError).hint!, /optional dependency/);
    assert.match(compiler().transpileModule("1;").outputText, /^1;$/m);
  });

  it("should start a new compiler after one is closed, even if closing fails", function () {
    const api = compiler();
    Object.defineProperty(api, "close", {
      value: () => {
        throw new Error("already gone");
      },
    });
    closeCompiler();
    assert(compiler() !== api);
  });
});
