# AGENTS-extras.md

Project-specific conventions for oag-mcp, in addition to [AGENTS.md](AGENTS.md).
AGENTS.md is refreshed from the shared generator-node template by
`make update-dotfiles`; this file is not, so keep oag-mcp-only guidance here.

## Where types live

TypeScript types are placed by what kind of type they are, not by where they
happen to be used first:

| Kind of type | Location | Examples |
| --- | --- | --- |
| A replaceable contract: an interface meant to have other implementations, with the types of its inputs and outputs | `lib/<module>/types.ts` | `Executor`, `ExecutionRequest` in `lib/executor/types.ts`; `CredentialProvider`, `CredentialContext` in `lib/upstream/types.ts` |
| Data shared between stages or modules | `lib/types.ts` | `MethodRecord`, `OperationBinding`, `PreparedSdkInfo`, `Principal` |
| A function's own options and result | next to the function | `PrepareOptions`, `ServeOptions`, `RunningServer` |
| Types derived from a zod schema (`z.infer`) | next to the schema | `Config`, `AuthorizationRule` |
| Types used inside one module only | in that file | `ResolvedSecurity`, `DenoRuntime` |

Guidelines:

- `types.ts` files are type-only: interfaces and type aliases, no classes,
  functions or values. Runtime code such as an error class stays with its
  implementation (e.g. `UpstreamAuthError` in `lib/upstream/credentials.ts`).
- Implementations live next to their code, not in `types.ts`, and declare
  the contract they fulfil: `class DenoExecutor implements Executor`,
  `class ServiceIdentityCredentialProvider implements CredentialProvider`.
- Callers depend on the contract, not the implementation: import
  `Executor` from `lib/executor/types.ts`, never from `deno-executor.ts`.
- Dependencies point one way: a module's `types.ts` may import from
  `lib/types.ts`, but `lib/types.ts` never imports from a module.
- Public contracts are re-exported from `lib/index.ts` for programmatic users.

## The TypeScript compiler

OAG-MCP runs TypeScript 7's native compiler, installed under the npm alias
`typescript7`. TypeScript 6 is installed as `typescript` only because
ESLint's TypeScript support and TypeDoc still need it
([ADR 10](docs/decisions/0010-typescript-7-native-compiler.md)).

- In `lib/`, import compiler types and helpers from `typescript7/*`
  (`typescript7/sync`, `typescript7/ast`, `typescript7/ast/is`, …), never
  from `typescript`: that would be the old compiler, and nothing would
  warn.
- Reach the compiler through `compiler()` in `lib/util/compiler.ts`, never
  `new API()`: there is one compiler process per OAG-MCP process.
- Each compiler request is a round trip to that process. Do not ask for the
  same thing repeatedly in a loop: cache it, or batch independent requests
  with `compiler().batch(...)` and the requests' `.gen` forms, as
  `lib/prepare/analyze.ts` does.
- Pass compiler options as enum values (`ScriptTarget.ES2022`), not strings:
  the 7.1 compiler fails the request with an internal panic on an option of
  the wrong type.
