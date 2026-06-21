# Committed integration + contract tests

This directory is a private workspace package (`@s0nderlabs/anima-integration-tests`,
never published) holding **deterministic, CI-safe** cross-package tests. They run
in CI on every PR via `bun run test:integration` and again pre-publish in
`release.yml`. None require live 0G, real funds, a real chain, or host secrets.

## Why this exists

The unit tests under `packages/*/src` cover each component in isolation; the
manual `/e2e full` tmux drive covers the live brain on real mainnet funds. The
**gap between them** — where every surface (TUI, Telegram, sandbox, web) actually
meets the harness — had no automated gate. These tests close that gap.

Note: `test/local/*` is **gitignored** (it mixes in scripts that hit real APIs and
may carry secrets). Those scripts are local-only and can never run in CI. The
tests here are committed ports of the CI-safe subset, so the gate lives in the
repo, not on one machine.

## What's covered

| File | Locks down |
|---|---|
| `eip191-parity.test.ts` | The browser's hand-copied EIP-191 digests (`apps/web/lib/gateway/hash.ts`) stay byte-identical to the gateway's (`packages/gateway/src/auth.ts`). Drift = silent web 401. Includes signed round-trips through the real verifiers. |
| `webapp-transport.test.ts` | The whole web path: real relay + real tunnel-client + real gateway server + real EIP-191 verification + SSE, with a stub brain. Signed chat 200, tampered 401, SSE tool events, signed/unsigned `/sync`, `/admin/*` blocked, offline slug 502. |
| `sse-contract.test.ts` | The SSE wire format: the real `ssePayload` producer round-trips through BOTH real consumer parsers (TUI + web) identically. A one-char format change breaks live tool rows on both surfaces. |
| `harness-drive.test.ts` | The dispatch/permission/approval heart (mirrors `build-runtime.ts` `onToolCall`): real `describePermissionCheck` + `PermissionService` + `ApprovalRelay` + `HookBus` + tools. Every hard floor (redactEnv, PathGuard) + the full approval lifecycle (allow / deny / allow-session). |
| `changeset-version-lock.test.ts` | The changesets `fixed` group equals the set of published packages, so a new package can't silently fall out of version-lock (the v0.21.x sibling-skew class). |

## Conventions (learned the hard way)

- **Import discipline.** Reach `core` by package name (`@s0nderlabs/anima-core`,
  it's symlinked). Reach `gateway`/`relay`/`plugin-webapp`/`plugin-system` by
  **relative path** to source (`../../packages/...`). Importing the gateway
  **barrel by package name** eagerly loads the full runtime graph
  (`eth-crypto` → `@ethereumjs/util` → `@noble/curves` ESM) which throws under
  `bun:test`; relative source imports and the `StubRuntime` path avoid it. For
  pure helpers, import the specific source file (e.g.
  `@s0nderlabs/anima-gateway/src/auth`), not the barrel.
- **Hermetic.** Bind servers on port `0`; tear everything down in `afterAll`/
  `afterEach`. No fixed ports, no shared global state, no network egress.
- **No 0G, no mock-0G.** The policy forbids faking 0G Compute/Storage to *claim
  integration*. These tests use behavior doubles (`StubRuntime`, a scripted
  executor) to test the harness plumbing — they assert nothing about 0G.

## Running

```bash
bun run test:integration          # all of the above
bun test ./test/integration/<file> # one file
```
