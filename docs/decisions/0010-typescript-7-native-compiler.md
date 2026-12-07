# 10. The TypeScript 7 native compiler, as a separate process

Status: proposed, on TypeScript 7.1 RC; to be accepted with 7.1 stable

## Context

OAG-MCP uses the TypeScript compiler while preparing an SDK, to bind methods
by static analysis ([ADR 4](0004-bind-methods-by-static-analysis.md)),
render signatures and types for `search`, and emit declarations, and on
every `execute` call, to type-check agent code against those declarations.

TypeScript 7 is a native port of the compiler, written in Go. Its 7.0
release had no programmatic API. 7.1 brings a new one, which is not a
library loaded into the caller's process: it starts the native compiler as a
child process and talks to it over pipes. Nodes, types and symbols live in
that process, and each request is a round trip. TypeScript 6 remains
available, but receives no new development.

## Decision

OAG-MCP uses TypeScript 7's API through one compiler process per OAG-MCP
process (`lib/util/compiler.ts`):

- The compiler starts on first use, from the platform package npm installs
  with TypeScript (`@typescript/typescript-<platform>-<arch>`), and stops when
  the server stops. A missing or unusable binary stops start-up with
  `TYPESCRIPT_UNAVAILABLE`.
- Agent code is type-checked by replacing one file in a snapshot that holds
  the SDK's declarations, so they are parsed and bound once, not per call.
- Analysis caches what it renders and resolves, and asks for an interface's
  members in one batch, to keep round trips down.
- The package is installed under the npm alias `typescript7`, because
  ESLint's TypeScript support and TypeDoc still require TypeScript 6 under
  the name `typescript`. The build's `tsc` is TypeScript 7.

## Consequences

- On GitHub's REST API (1,563 operations, 1,286 SDK methods), preparation
  takes 11 seconds instead of 15.5, a type check about 45 ms instead of 57,
  and OAG-MCP's own memory 350 MB instead of 1.5 GB, with the rest in the
  compiler process. Declaration emit is three times faster; analysis is
  still about twice as slow, at 5 seconds, because of round trips.
- Analysis produces the same methods, signatures, examples and bindings as
  with TypeScript 6, with one difference: enum values are listed in the order
  the SDK declares them, where TypeScript 6's order followed internal type
  ids. On GitHub's API, 616 of 621 enums now match the OpenAPI document's
  order, against 427 before.
- There is one more process. It inherits OAG-MCP's environment, as esbuild's
  does; it is trusted code from the TypeScript package, and runs no code
  from the SDK. Its stdout is a pipe to OAG-MCP, so the stdio transport stays
  clean; a compiler crash message goes to stderr.
- The package is about 35 MB per platform (a 5 MB package and a 30 MB
  binary), against 24 MB for TypeScript 6, and TypeScript's lib files come
  from the compiler's own installation instead of being copied into the
  workspace.
- Two TypeScript versions are installed until ESLint's TypeScript support
  and TypeDoc support TypeScript 7; then `typescript7` can become
  `typescript`.
- The 7.1 API is new. In the release candidate, a compiler option of the
  wrong type crashes the compiler process instead of returning an error, and
  a binary that fails to start emits an unhandled error, which OAG-MCP avoids
  by checking the binary first.
