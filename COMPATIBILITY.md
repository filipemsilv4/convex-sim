# Compatibility Matrix

This document tracks `convex-sim`'s verified compatibility across upstream `convex-test`, official `get-convex/*` repositories, the `convex` SDK, ecosystem component packages, JavaScript runtimes, and the `convex-local-backend` differential oracle.

Exact pinned versions, commit SHAs, and conformance file hashes are machine-recorded in [UPSTREAM.json](https://github.com/filipemsilv4/convex-sim/blob/main/UPSTREAM.json).

---

## 1. Upstream `convex-test` & Official OSS Parity

| Metric | Status |
| --- | --- |
| **Upstream baseline** | `convex-test@0.0.76` (tag `v0.0.76`, commit `62c3a44a828988a17af1e980c54eaca7b32684d7`) |
| **Synced upstream conformance tests** | 55 upstream test files executed across both `node` and `edge` Vitest projects (**110/110** file runs, **1,250/1,250** passing) |
| **`convex-sim` test suite** | 11 test files (10 across both `node` and `edge`, plus 1 Node-only built-`dist/` check: **21/21** file runs, **244/244** passing: snapshots/forks, OCC races, virtual clock, profiler, SDK parity, ecosystem components, fidelity matrix, drop-in and built-`dist/` compatibility, engine and transaction invariants; **131/131** file runs / **1,494/1,494** tests total with upstream conformance) |
| **Differential oracle suite** | **8/8** passing (`CONVEX_ORACLE=1 pnpm test:oracle`, including `25` deterministic seeded `fast-check` runs) |
| **Official `get-convex/*` OSS repos** | **6/6** repos targeting `convex-test@0.0.75`/`0.0.76` pass 100% (**2,584/2,584** active tests, **0** `--typecheck` errors: `agent` and `workpool` tested against their pinned `0.0.75`; `rag`, `aggregate`, `workflow`, and `better-auth` against `0.0.76`); **2/2** older-pinned repos (`convex-helpers` pinned `0.0.54`, `rate-limiter` pinned `0.0.62`, `5,022` active tests) match stock `convex-test@0.0.76` pass/fail counts 100% identically (`7,606` active tests total) |
| **Drop-in alias support** | `"convex-test": "npm:convex-sim@^1.52.0"` with zero code changes |

### Exported Surface & Drop-in Subpath Parity

- **Root entrypoint (`convex-sim` / aliased `convex-test`):** Exports every public symbol from `convex-test@0.0.76` (`convexTest`, `defineTestApp`, `TestApp`, `TestAppDefinition`, `TestConvex`, `TestConvexRoot`, `TestConvexForDataModel`, `TestConvexForDataModelAndIdentity`, `ComponentRegistration`, `DeploymentJwks`, `DeploymentJwk`, plus all 5 scheduled-function lifecycle helpers) alongside `convex-sim`'s simulation extensions (`WorldSnapshot`, `ForkOptions`, `RaceCandidate`, `RaceOptions`, `RaceResult`, `OccConflictError`, `OccConflictDetails`, `ProfileReport`, `QueryProfileEntry`, `TransactionMetrics`, `UnfinishedScheduledFunction`).
- **Transaction metrics subpath (`convex-test/dist/transactionMetrics`, `convex-test/dist/transactionMetrics.js`, and `convex-sim/transactionMetrics`):** Exported via code-split ESM (`tsup --splitting`) so `dist/index.js` and `dist/transactionMetrics.js` share the exact same `TransactionMetricsTracker` class instance. User tests that spy on `TransactionMetricsTracker.prototype` (such as `trackWrite`) intercept `convexTest` transactions identically to stock `convex-test` (verified in [tests/dropin-compat.test.ts](https://github.com/filipemsilv4/convex-sim/blob/main/tests/dropin-compat.test.ts) and [tests/node-only/dist-compat.test.ts](https://github.com/filipemsilv4/convex-sim/blob/main/tests/node-only/dist-compat.test.ts)).
- **`globalThis.Convex` wrapper compatibility:** When user tests or tooling wrap `globalThis.Convex` (`syscall`, `asyncSyscall`, `jsSyscall`), `convex-sim` preserves the active wrapper across newly created `convexTest()` instances and transparently routes queries, mutations, actions, and `t.run()` through the syscall bridge so custom interceptors observe every syscall. Once unwrapped, execution automatically resumes on the zero-JSON `fastCtx` path (verified in [tests/dropin-compat.test.ts](https://github.com/filipemsilv4/convex-sim/blob/main/tests/dropin-compat.test.ts)).

Intentional bug fixes where `convex-sim` matches `convex-local-backend` instead of stock `convex-test@0.0.76` are documented in [DEFAULTS.md](https://github.com/filipemsilv4/convex-sim/blob/main/DEFAULTS.md) and proven in [tests/fidelity-matrix.test.ts](https://github.com/filipemsilv4/convex-sim/blob/main/tests/fidelity-matrix.test.ts).

---

## 2. `convex` SDK Compatibility

| Property | Value |
| --- | --- |
| **`peerDependencies.convex`** | `^1.46.0` |
| **Tested & targeted SDK version** | `convex@1.52.0` |
| **Deep imports into `convex/*`** | **Zero**: imports strictly from public `convex/server` and `convex/values` entrypoints |
| **Versioning scheme** | `<convexMajor>.<convexMinor>.<ourPatch>` (e.g. `1.52.0` for `convex@1.52`) |
| **npm dist-tags** | `latest`, `convex-1.52`, `compat-convex-test-0.0.76` |

### Automated SDK Context Surface-Parity Guard

Every CI run executes [tests/sdk-surface-parity.test.ts](https://github.com/filipemsilv4/convex-sim/blob/main/tests/sdk-surface-parity.test.ts), which harvests reference context shapes directly from `convex/server`'s public `queryGeneric`, `mutationGeneric`, `actionGeneric`, and `httpActionGeneric` entrypoints (with zero deep imports) and asserts exact key, method, and prototype-symbol equality against `convex-sim`'s zero-JSON `fastCtx` across all 5 execution contexts:

1. **Query context** (`ctx.db`, `ctx.db.system`, `ctx.db.table()`, `ctx.db.system.table()`, `QueryInitializer`, `Query`, `ctx.auth`, `ctx.storage`, `ctx.meta`, `ctx.runQuery`)
2. **Mutation context** (Query context + `ctx.db.vars`, `ctx.scheduler`, `ctx.runMutation`)
3. **Action context** (`ctx.auth`, `ctx.storage`, `ctx.scheduler`, `ctx.meta`, `ctx.runQuery`, `ctx.runMutation`, `ctx.runAction`, `ctx.vectorSearch`)
4. **HTTP Action context** (Action context invoked via `t.fetch()`)
5. **`t.run()` context** (Mutation `db`/`auth`/`scheduler`/`meta` + Action `storage`)

---

## 3. Ecosystem Packages Verified in CI

All packages below are installed, exercised in [tests/ecosystem-components.test.ts](https://github.com/filipemsilv4/convex-sim/blob/main/tests/ecosystem-components.test.ts) on both `node` and `edge-runtime`, and verified to have **zero `peerDependencies` conflicts** when `convex-sim` is used directly or aliased as `convex-test`:

| Package | Verified Version | Exercised Features |
| --- | --- | --- |
| `@convex-dev/workflow` | `0.4.10` | Multi-step durable workflows, nested component registration (`workpool`), scheduled step resumption, `snapshot()`/`fork()` isolation |
| `@convex-dev/workpool` | `0.4.14` | Parallel action/mutation dispatch, `onComplete` callbacks (`vOnCompleteArgs`), scheduler draining |
| `@convex-dev/resend` | `0.2.10` | Component registration, test-mode transactional email enqueueing |
| `convex-helpers` | `0.1.140` | `customMutation` + `customCtx`, `Triggers` (`triggers.wrapDB`), `wrapDatabaseWriter` row-level security, `filter` helper |

> Note for Vitest setup: include `server: { deps: { inline: ["convex-test", "convex-sim"] } }` so Vite transforms `import.meta.glob` across pnpm symlinks as well as npm, yarn, and bun. For `@edge-runtime/vm` users with `convex-helpers`, also include `"convex-helpers"` in `inline` (see [vitest.config.ts](https://github.com/filipemsilv4/convex-sim/blob/main/vitest.config.ts)).

---

## 4. JavaScript Runtime & Test Runner Support

| Runtime / Tool | Supported Range | CI Verified Versions | Notes |
| --- | --- | --- | --- |
| **Node.js** | `>= 22.0.0` | Node 22, 24 ([ci.yml](https://github.com/filipemsilv4/convex-sim/blob/main/.github/workflows/ci.yml)) | Matches `convex@1.52.0` and CI matrix; pure ESM (`"type": "module"`), zero native `.node` addons |
| **Vitest** | `>= 3.0.0` | `3.2.4` (plus `4.x` and `5.x` across official OSS repos) | Works with both `environment: "node"` and `environment: "edge-runtime"` |
| **`@edge-runtime/vm`** | `>= 5.0.0` | `5.0.0` | CSP-safe: zero `eval` / `new Function`; uses `node:async_hooks` (`AsyncLocalStorage`), which is natively supported by both Node.js and `@edge-runtime/vm` |
| **TypeScript** | `>= 5.5` | `5.9.3` | Ships `.d.ts` declarations and sourcemaps (`dist/index.d.ts`, `dist/transactionMetrics.d.ts`), verified under strict `--lib es2022,dom` with `--skipLibCheck false` in CI |

---

## 5. Differential Correctness Oracle (`convex-local-backend`)

| Property | Value |
| --- | --- |
| **Oracle binary** | `convex-local-backend` (`precompiled-2026-12-17-eff3605`) |
| **License boundary** | Strictly out-of-process black-box HTTP client (`ConvexHttpClient`); zero source code copied or linked |
| **CI job** | Runs on every push, PR, and release tag in [ci.yml](https://github.com/filipemsilv4/convex-sim/blob/main/.github/workflows/ci.yml) and [release.yml](https://github.com/filipemsilv4/convex-sim/blob/main/.github/workflows/release.yml) (`oracle` job) |
| **Test file** | [tests/oracle/differential.test.ts](https://github.com/filipemsilv4/convex-sim/blob/main/tests/oracle/differential.test.ts) (`8/8` tests) |
| **Coverage** | Core fidelity invariants (heterogeneous `.filter()` ordering, `$neg`, `queryCleanup`/`count`, `storage.getMetadata` hex vs `_storage` base64 `sha256`, search index validation, rolled-back scheduler atomicity, terminal `cancel_job`) + `25` deterministic seeded `fast-check` fuzz runs (`seed: 20261225`) across mutations (`insert`/`patch`/`replace`/`delete`), heterogeneous index range bounds (`gt`/`gte`/`lt`/`lte`), `.filter()`, and cursor `.paginate()` |

Run locally against a cached or explicit binary:

```bash
# Auto-detects ~/.cache/convex/binaries/ or uses CONVEX_ORACLE_BIN
CONVEX_ORACLE=1 pnpm test:oracle
```
