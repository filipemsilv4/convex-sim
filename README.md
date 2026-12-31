# convex-sim

Drop-in replacement for `convex-test` backed by a copy-on-write B+Tree engine in TypeScript. Same API, 100% upstream conformance, faster test runs, and real database snapshots.

## Install

```sh
npm install -D convex-test@npm:convex-sim
```

Keep both names inlined in `vitest.config.ts` so default `convex/` discovery works on pnpm too:

```ts
server: { deps: { inline: ["convex-test", "convex-sim"] } }
```

## Benchmarks

**Real-world drop-in (zero code changes):** `get-convex/rag` (full suite, 119 tests, full Vitest run with `--typecheck`). Lower is faster.

| Runner | Wall time | Relative time | Speedup |
| --- | ---: | --- | ---: |
| `convex-sim` | 1.88s | ████▌ | 4.33× |
| `convex-test` | 8.17s | ████████████████████ | baseline |

**With `snapshot()` / `fork()`** (500-test `@convex-dev/workflow` suite in Node.js, seed once in `beforeAll` instead of per test):

| Runner | Time | Relative time | Speedup |
| --- | ---: | --- | ---: |
| `convex-sim` + `snapshot()`/`fork()` | 60ms | ▏ | 97.97× |
| `convex-sim` (drop-in) | 0.32s | █ | 18.47× |
| `convex-test` | 5.88s | ████████████████████ | baseline |

See [full benchmarks](#official-convex-repositories) for all 8 official `get-convex/*` repos, `@edge-runtime/vm` numbers, and memory usage.

## Beyond drop-in

```ts
let base: WorldSnapshot;
beforeAll(async () => {
  using seed = convexTest(schema);
  await seed.mutation(api.fixtures.seedOrg, { members: 1_000 });
  base = seed.snapshot();
});

test("isolated fork", async () => {
  using t = base.fork();
  await t.mutation(api.members.deactivate, { email: "alice@example.com" });
});
```

Also included: `t.race()` for deterministic OCC conflict testing, `t.advanceTime()` for stepping scheduled functions without fake timers, and `t.profile()` to catch full-table scans.

## Warnings

**Early release.** Passes 100% of upstream `convex-test@0.0.76` (1,250/1,250 tests across Node and Edge), all 6 official `get-convex/*` repos on `0.0.75`+ (2,584/2,584 tests, 0 type errors), and randomized comparisons against the real `convex-local-backend` in CI. Like `convex-test`, full-text and vector search use simple in-memory scans. See [Compatibility](https://github.com/filipemsilv4/convex-sim/blob/main/COMPATIBILITY.md) and [Defaults & Differences](https://github.com/filipemsilv4/convex-sim/blob/main/DEFAULTS.md).

# "The Slop Line"

Everything below this line was written by LLMs.

[![CI](https://github.com/filipemsilv4/convex-sim/actions/workflows/ci.yml/badge.svg)](https://github.com/filipemsilv4/convex-sim/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](https://github.com/filipemsilv4/convex-sim/blob/main/LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org)

## What actually is this?

`convex-sim` is a TypeScript storage and execution engine for testing Convex backends in-process. Instead of scanning plain JS object maps and bouncing every database call through `JSON.stringify` / `JSON.parse`, it implements a transactional in-memory database tuned for V8 (with conformance tests under `convex/` and adapted compatibility portions in `src/engine/transactionMetrics.ts`, `src/engine/validators.ts`, `src/harness/context.ts`, `src/harness/fastCtx.ts`, and `src/harness/runtime.ts` from Apache-2.0 [`convex/convex-test`](https://github.com/convex/convex-test)):

- **Persistent owner-tagged copy-on-write (CoW) B+Trees:** Order-32 B+Trees with exact Convex 9-tag heterogeneous key ordering (`undefined < null < Int64 < Float64 < Boolean < String < Bytes < Array < Object`, IEEE-754 `-0 < +0` and `NaN > +Infinity`, UTF-8 string byte ordering). Nodes owned by the active transaction mutate in place (zero extra copies during bulk seeding); `t.snapshot()` bumps the owner epoch and copies only per-table root references (`O(tables)`, independent of row count) so subsequent writes copy only the modified root-to-leaf path.
- **Specialized `StringBTree` primary index:** Primary `_id` tables use a dedicated string-keyed B+Tree that compares strings directly without heterogeneous key-tuple allocation or comparator dispatch.
- **Lazy secondary and `_creationTime` indexes:** Secondary indexes and `by_creation_time` trees materialize on first query rather than on every seed insert, avoiding wasted index maintenance for tables and indexes a test never queries.
- **Zero-JSON direct `fastCtx` execution with transparent wrapper fallback:** Queries, mutations, actions, HTTP actions, and `t.run()` execute directly against in-memory Convex values without per-syscall JSON roundtrips. If user tests wrap `globalThis.Convex` (`syscall` / `asyncSyscall` / `jsSyscall`), `convex-sim` preserves the wrapper across new `convexTest()` instances and automatically falls back to the syscall bridge until unwrapped.
- **Raw same-realm intrinsics:** Captures unwrapped `Object` and `Array` intrinsics (`RawObject`, `RawArray`) to bypass `@edge-runtime/vm`'s `Proxy` traps on hot-path value cloning and validation.
- **O(1) linked-list FIFO transaction mutex:** Serializes transactions per database without `Array.shift()` overhead.
- **Closure-compiled O(1) union validators:** Compiles `defineSchema()` validators once into specialized closures (including O(1) discriminated `v.union` dispatch by literal tag), with zero `eval` or `new Function` so it stays CSP-safe in `@edge-runtime/vm`.
- **Transactional persistent min-heap scheduler:** Stages `ctx.scheduler.runAfter` / `runAt` jobs inside the active transaction so rolled-back mutations never leak timers, and supports stepping scheduled jobs chronologically via a virtual clock.

## Why a separate package?

Replacing `convex-test`'s plain JS object-map store and JSON syscall bridge with a persistent owner-tagged copy-on-write B+Tree engine, lazy indexes, a zero-JSON execution harness, a transactional scheduler, and simulation APIs (`snapshot()`/`fork()`, `t.race()`, virtual clock, profiler) is a full storage and execution core replacement rather than a small incremental PR.

Shipping `convex-sim` as a separate Apache-2.0 package lets teams adopt it immediately with a 1-line `package.json` alias while keeping upstream conformance lockstep via [UPSTREAM.json](https://github.com/filipemsilv4/convex-sim/blob/main/UPSTREAM.json) and `scripts/sync-upstream.mjs --verify` in CI. Upstreaming fixes or converging with `convex/convex-test` is welcome.

## Full Install & Setup

### 1-line drop-in swap (zero code changes)

Alias `convex-test` to `convex-sim` in `package.json`:

```json
{
  "devDependencies": {
    "convex-test": "npm:convex-sim@^1.52.0"
  }
}
```

Or via your package manager:

```bash
# pnpm
pnpm add -D convex-test@npm:convex-sim

# npm
npm install -D convex-test@npm:convex-sim

# yarn
yarn add -D convex-test@npm:convex-sim

# bun
bun add -d convex-test@npm:convex-sim
```

The `npm:` alias already ships full TypeScript declarations for both the standard `convex-test` API and `convex-sim`'s simulation primitives (`t.snapshot()`, `t.race()`, `t.advanceTime()`, `t.profile()`). Under npm semver rules, `^0.0.76` acted like an exact pin, whereas `^1.52.0` pulls minor `convex-sim` updates (for newer `convex` SDK minors and conformance updates) automatically; pin `"1.52.0"` without `^` if you prefer strict version pinning.

Inline both `convex-test` and `convex-sim` in `vitest.config.ts` so Vite transforms `import.meta.glob` for default `convex/` module discovery across all package managers (including pnpm, where the `convex-test` alias resolves via symlink to `convex-sim`):

```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "edge-runtime", // or "node"
    server: {
      deps: {
        inline: ["convex-test", "convex-sim"],
      },
    },
  },
});
```

### Direct install (explicit package name)

```bash
pnpm add -D convex-sim
```

```ts
import { convexTest } from "convex-sim";
```

## Benchmarks

### Official Convex Repositories

Tested with zero edits to any repo code: `bench/oss-bench.mjs` swaps `convex-sim`'s built `dist/` into `node_modules/convex-test/dist/` (runtime-equivalent to `"convex-test": "npm:convex-sim@^1.52.0"`), on Apple M1 Pro (Node `v24.18.0`, 1 warmup + 3 timed runs, sequential). Verified across all 55 upstream `convex-test@0.0.76` conformance test files (`110/110` file runs, `1,250/1,250` tests across Node.js and `@edge-runtime/vm`), `convex-sim`'s own 11 test files (`21/21` file runs, `401/401` tests; `131/131` file runs / `1,651/1,651` tests total), 8 official `get-convex/*` repositories (`7,606` active tests), and a live differential oracle against `convex-local-backend`.

#### Repos targeting `convex-test@0.0.75` / `0.0.76` (2,584 / 2,584 active tests passing, 0 `--typecheck` errors)

Real-world **Full-Suite Wall Time** ranges from **1.15× to 4.33× faster** (**1.37× to 5.64×** worker-sum `tests` time; **16.41s vs 29.19s** combined wall / **53.60s vs 108.20s** combined `tests`) across the 6 modern `get-convex/*` repos:

| Repository | Pinned | Tests | Wall time (stock -> sim) | Relative time | Speedup (wall / `tests`) |
| --- | --- | ---: | ---: | --- | ---: |
| [`get-convex/rag`](https://github.com/get-convex/rag) (`9262dbc`) | `0.0.76` | 119 / 119 | `8.17 s` -> `1.88 s` | `████▌░░░░░░░░░░░░░░░` 23% | **4.33×** / **5.64×** |
| [`get-convex/aggregate`](https://github.com/get-convex/aggregate) (`fcf1832`) | `0.0.76` | 128 / 128 | `2.08 s` -> `1.18 s` | `███████████▍░░░░░░░░` 57% | **1.77×** / **2.29×** |
| [`get-convex/agent`](https://github.com/get-convex/agent) (`f0eb948`) | `0.0.75` | 1,393 / 1,393 | `12.4 s` -> `8.03 s` | `█████████████░░░░░░░` 65% | **1.54×** / **2.05×** |
| [`get-convex/better-auth`](https://github.com/get-convex/better-auth) (`e6bbde4`) | `0.0.76` | 460 / 460 *(40 skipped)* | `3.21 s` -> `2.49 s` | `███████████████▌░░░░` 78% | **1.29×** / **1.37×** |
| [`get-convex/workpool`](https://github.com/get-convex/workpool) (`e082377`) | `0.0.75` | 311 / 311 | `2.05 s` -> `1.68 s` | `████████████████▍░░░` 82% | **1.22×** / **1.46×** |
| [`get-convex/workflow`](https://github.com/get-convex/workflow) (`c97c44b`) | `0.0.76` | 173 / 173 | `1.31 s` -> `1.14 s` | `█████████████████▍░░` 87% | **1.15×** / **1.44×** |
| **Combined (6 repos)** | `0.0.75`+ | **2,584 / 2,584** | **`29.2 s` -> `16.4 s`** | `███████████▎░░░░░░░░` 56% | **1.78×** / **2.02×** |

#### Older-baseline official repos (100% identical pass/fail counts vs stock `convex-test@0.0.76`)

| Repository | Pinned | Tests | Wall time (`0.0.76` -> sim) | Relative time | Speedup vs `0.0.76` (wall / `tests`) |
| --- | --- | ---: | ---: | --- | ---: |
| [`get-convex/convex-helpers`](https://github.com/get-convex/convex-helpers) (`d7a2b73`) | `0.0.54` | 4,819 *(4,816 pass / 3 fail = `0.0.76`)* | `47.4 s` -> `22.2 s` *(pinned `42.5 s`)* | `█████████▍░░░░░░░░░░` 47% | **2.13×** / **1.86×** *(vs pinned: **1.91×** / **1.71×**)* |
| [`get-convex/rate-limiter`](https://github.com/get-convex/rate-limiter) (`6a70fc5`) | `0.0.62` | 203 *(198 pass / 5 fail = `0.0.76`, 0 type errors)* | `1.14 s` -> `1.15 s` *(pinned `1.04 s`)* | `████████████████████` 101% | **0.99×** / **1.79×** *(vs pinned: **0.90×** / **1.68×**)* |

#### Biggest single-file real-world wall-time drops (0-edit drop-in)

```text
get-convex/rag            index.test.ts (14 tests)
  convex-test@0.0.76      ████████████████████████████████████████  7.97 s wall  (7.25 s tests)
  convex-sim v1.52.3      █████████▌                                1.89 s wall  (1.11 s tests)  4.21× wall / 6.54× tests

get-convex/agent          durable.test.ts (90 tests)
  convex-test@0.0.75      ████████████████████████████████████████  7.68 s wall  (6.97 s tests)
  convex-sim v1.52.3      ███████████▊                              2.26 s wall  (1.52 s tests)  3.40× wall / 4.59× tests

get-convex/convex-helpers stream.property.test.ts (47 tests)
  convex-test@0.0.76      ████████████████████████████████████████ 45.82 s wall (44.98 s tests)
  convex-sim v1.52.3      █████████████████▌                       20.03 s wall (19.36 s tests)  2.29× wall / 2.32× tests

get-convex/aggregate      worker.test.ts (43 tests)
  convex-test@0.0.76      ████████████████████████████████████████  1.93 s wall  (1.28 s tests)
  convex-sim v1.52.3      ████████████████████████▉                 1.20 s wall  (0.54 s tests)  1.61× wall / 2.36× tests

get-convex/better-auth    adapter.test.ts (148 tests)
  convex-test@0.0.76      ████████████████████████████████████████  2.26 s wall  (1.41 s tests)
  convex-sim v1.52.3      █████████████████████████▋                1.45 s wall  (0.58 s tests)  1.56× wall / 2.41× tests
```

Full machine-recorded OSS data lives in [bench/oss-results.json](https://github.com/filipemsilv4/convex-sim/blob/main/bench/oss-results.json), and methodology + reproduction commands (`pnpm bench:oss` and `pnpm bench`) are in [bench/README.md](https://github.com/filipemsilv4/convex-sim/blob/main/bench/README.md).

---

## Simulation Primitives

All `convex-test@0.0.76` APIs (`convexTest`, `defineTestApp`, `t.query`, `t.mutation`, `t.action`, `t.run`, `t.fetch`, `t.withIdentity`, `t.withRequestMetadata`, `t.registerComponent`, `t.jwks`, `t.finishInProgressScheduledFunctions`, `t.finishAllScheduledFunctions`, and all 5 scheduled-function lifecycle helpers) work with the same interface. `convex-sim` adds four simulation primitives:

### Row-Count-Independent Snapshots (`O(tables)`), Forking & Disposal

`t.snapshot()` captures an immutable snapshot independent of row count (`O(tables)`) across all registered components, `_storage` blobs, the scheduler heap, virtual clock offset, and `lastCommitTs`.

```ts
import { beforeAll, expect, test } from "vitest";
import { convexTest, type WorldSnapshot } from "convex-sim";
import schema from "./convex/schema";
import { api } from "./convex/_generated/api";

let base: WorldSnapshot;

beforeAll(async () => {
  using seed = convexTest(schema);
  await seed.mutation(api.fixtures.seedEnterpriseOrg, { members: 1_000 });
  base = seed.snapshot();
});

test("isolated fork with zero re-seeding", async () => {
  using t = base.fork();
  await t.mutation(api.members.deactivate, { email: "alice@example.com" });

  // Roll back in O(tables) without allocating a new fork
  t.restore(base);
  const member = await t.query(api.members.byEmail, { email: "alice@example.com" });
  expect(member?.active).toBe(true);
}); // t[Symbol.dispose]() disarms any pending timers automatically
```

### Deterministic OCC Concurrency Testing (`t.race()`)

Run concurrent mutations against the same immutable base snapshot `S0`, then commit in order: overlapping read intervals produce an `OccConflictError` with structured conflict details, while disjoint mutations rebase cleanly with strictly increasing `commitTs`.

```ts
import { expect } from "vitest";
import { convexTest, OccConflictError } from "convex-sim";
import schema from "./convex/schema";
import { api } from "./convex/_generated/api";

const t = convexTest(schema);
const accountId = await t.mutation(api.accounts.create, { name: "checking", balance: 100 });

const outcome = await t.race(
  [
    [api.accounts.withdraw, { id: accountId, amount: 60 }],
    [api.accounts.withdraw, { id: accountId, amount: 80 }],
  ],
  { order: "both", throwOnConflict: false },
);

expect(outcome.committed).toHaveLength(1);
expect(outcome.conflicts).toHaveLength(1);
expect(outcome.conflicts[0]!.error).toBeInstanceOf(OccConflictError);
expect(outcome.reverse?.committed[0]?.index).toBe(1);
```

### Virtual Clock (`t.advanceTime()` / `t.drainScheduled()`)

Step scheduled functions chronologically without `vi.useFakeTimers()` or real wall-clock sleeps. `Date.now()`, `new Date()`, and `Date()` stay in lockstep across queries, mutations, actions, and HTTP actions.

```ts
const t = convexTest(schema);
await t.mutation(api.jobs.scheduleChain, {});

// Runs due jobs in chronological order up to +5,000 ms
await t.advanceTime(5_000, { maxSteps: 10_000 });

// Or drain all jobs due at the current virtual timestamp
await t.drainScheduled({ maxSteps: 10_000 });
```

### Query Profiler (`t.profile()` / `t.explain()`)

Catch accidental full-table scans and assert scanned vs returned rows and bytes read across any block of calls.

```ts
const report = await t.profile(async () => {
  return await t.query(api.articles.listByAuthor, { author: "alice" });
});
// `t.explain(fn)` is an alias for `t.profile(fn)`.

expect(report.fullTableScans).toHaveLength(0);
expect(report.totalRowsScanned).toBeLessThanOrEqual(50);
expect(report.totalRowsReturned).toBe(10);
expect(report.totalBytesRead).toBeGreaterThan(0);
```

---

## Scale & Memory Stress Benchmarks

Head-to-head synthetic scale workloads comparing built `convex-sim` (`dist/index.js`) against stock `convex-test@0.0.76` with identical `schemaValidation: true` and `transactionLimits: true`, in isolated Node.js subprocesses and in-process `@edge-runtime/vm` (`EdgeVM`) instances (Apple M1 Pro, Node `v24.18.0`, `@edge-runtime/vm@5.0.0`, 1 warmup + 5 timed runs, 100% checksum-equivalent; shorter `█` bar = faster relative to stock `100%`).

| Workload | Node (stock -> sim) | Relative time | Speedup | ΔRSS (stock -> sim) | Δheap (stock -> sim) | EdgeVM speedup |
| --- | ---: | --- | ---: | ---: | ---: | ---: |
| **B1** Org Directory Pagination (6.3k docs, 60× paginate) | `2451.7 ms` -> `22.7 ms` | `▏░░░░░░░░░░░░░░░░░░░` 0.9% | **107.80×** | `+60.0 MB` -> `+26.1 MB` | `+7.2 MB` -> `+6.2 MB` | **1544.31×** (`26.3 s` -> `17.0 ms`) |
| **B2** Batched Offboarding Drain (3k rows, batches of 50) | `670.2 ms` -> `20.8 ms` | `▋░░░░░░░░░░░░░░░░░░░` 3.1% | **32.29×** | `+31.3 MB` -> `+23.5 MB` | `+5.0 MB` -> `+3.6 MB` | - |
| **B3** 500-Test Multi-Component Suite (`@convex-dev/workflow`, drop-in) | `5881.4 ms` -> `318.4 ms` | `█░░░░░░░░░░░░░░░░░░░` 5.4% | **18.47×** | `+84.7 MB` -> `+30.7 MB` | `+4.2 MB` -> `+4.9 MB` | **39.90×** (`14.7 s` -> `367.9 ms`) |
| **B3** 500-Test Multi-Component Suite (`+ snapshot()/fork()`) | `5881.4 ms` -> `60.0 ms` | `▏░░░░░░░░░░░░░░░░░░░` 1.0% | **97.97×** | `+84.7 MB` -> `+33.3 MB` *(500 live forks)* | `+4.2 MB` -> `+8.6 MB` *(500 live forks)* | **315.08×** (`14.7 s` -> `46.6 ms`) |
| **B4** Small-Table Union CRUD (50 rows, 500 ops, 8-variant union) | `168.5 ms` -> `17.0 ms` | `██░░░░░░░░░░░░░░░░░░` 10.1% | **9.91×** | `+25.3 MB` -> `+17.8 MB` | `+3.4 MB` -> `+3.7 MB` | **37.38×** (`612.2 ms` -> `16.4 ms`) |
| **B5** 10k Compound Range & Reverse Seek (5 orgs) | `1826.5 ms` -> `38.8 ms` | `▍░░░░░░░░░░░░░░░░░░░` 2.1% | **47.09×** | `+99.6 MB` -> `+33.4 MB` | `+8.0 MB` -> `+7.9 MB` | - |

Reproduce in one command (regenerates `bench/results.json` and `bench/RESULTS.md`):

```bash
pnpm build && pnpm bench
```

Full `min / max` ranges, seed vs query phase breakdowns, peak RSS + retained V8 `heapUsed` numbers, and equivalence checksums are in [bench/RESULTS.md](https://github.com/filipemsilv4/convex-sim/blob/main/bench/RESULTS.md).

---

## Fidelity Fixes & Upstream Issues

Core stock `convex-test@0.0.76` bugs fixed in `convex-sim` and verified both side-by-side in [tests/fidelity-matrix.test.ts](https://github.com/filipemsilv4/convex-sim/blob/main/tests/fidelity-matrix.test.ts) and differentially against `convex-local-backend` in [tests/oracle/differential.test.ts](https://github.com/filipemsilv4/convex-sim/blob/main/tests/oracle/differential.test.ts) (see [DEFAULTS.md](https://github.com/filipemsilv4/convex-sim/blob/main/DEFAULTS.md) for the full list of documented bug fixes and differences vs `convex-test@0.0.76`):

| # | Area | Stock `convex-test@0.0.76` Bug | `convex-sim` Behavior (Matches `convex-local-backend`) |
| --- | --- | --- | --- |
| **1** | `.filter()` ordering (`$gt`/`$gte`/`$lt`/`$lte`) | Raw JS `<` / `>` breaks heterogeneous ordering, `-0 < +0`, `NaN > +Infinity`, and astral UTF-8 | Exact Convex 9-tag total order, `-0 < +0`, `NaN > +Infinity`, UTF-8 byte order |
| **2** | `.filter()` `$neg` operator | Throws `not implemented` | Evaluates `q.neg(...)` natively |
| **3** | `1.0/queryCleanup` & `1.0/count` | `queryCleanup` is a no-op (leaks open query streams) | Closes and removes the cursor immediately; subsequent reads throw `Bad queryId` |
| **4** | `ctx.storage.getMetadata(id)` | Throws unimplemented syscall `1.0/storageGetMetadata` | Returns `{ storageId, sha256, size, contentType }` with lowercase hex `sha256` (base64 in `_storage`), or `null` when missing |
| **5** | Search index schema validation | Silently scans undeclared search indexes and `filterFields` | Rejects undeclared search indexes and undeclared `filterFields` |
| **6** | Rolled-back `scheduler` timer leak | Arms `setTimeout` before commit; throwing mutations leak timers | Stages scheduled jobs transactionally; rollback arms 0 timers |
| **7** | `cancel_job` on terminal jobs | Overwrites `"success"` / `"failed"` jobs to `"canceled"` | Preserves terminal `"success"` and `"failed"` states |

- **Upstream issues addressed** on [`convex/convex-test`](https://github.com/convex/convex-test/issues): [#48](https://github.com/convex/convex-test/issues/48), [#152](https://github.com/convex/convex-test/issues/152), [#153](https://github.com/convex/convex-test/issues/153), [#158](https://github.com/convex/convex-test/issues/158), [#186](https://github.com/convex/convex-test/issues/186), [#187](https://github.com/convex/convex-test/issues/187), [#250](https://github.com/convex/convex-test/issues/250), [#274](https://github.com/convex/convex-test/issues/274), [#280](https://github.com/convex/convex-test/issues/280).
- **Upstream community PR capabilities included** (exact scope):
  - `ctx.storage.getMetadata` support inspired by [#231](https://github.com/convex/convex-test/pull/231)
  - `$neg` filter operator from [#240](https://github.com/convex/convex-test/pull/240)
  - `1.0/queryCleanup` leak-free cursor cleanup ([#262](https://github.com/convex/convex-test/pull/262))
  - `completedTime` on succeeded/failed scheduled jobs and terminal cancel no-op ([#266](https://github.com/convex/convex-test/pull/266))
  - `snapshot()` / `fork()` / `dispose()` ([#281](https://github.com/convex/convex-test/pull/281)); `restore()` is a `convex-sim` addition

---

## Differential Oracle vs `convex-local-backend`

| Dimension | `convex-sim` | Stock `convex-test` | `convex-local-backend` |
| --- | --- | --- | --- |
| **Execution model** | In-process TypeScript CoW B+Tree simulator | In-process JS object-map mock | Out-of-process native SQLite daemon |
| **Index queries** | `O(log N + K)` persistent B+Tree seeks | `O(N)` full-table scan + sort | Native B-Tree indexes |
| **Snapshots `snapshot()` / `fork()`** | Yes (`O(tables)`, independent of row count, across all components) | No | No |
| **Deterministic OCC `t.race()`** | Yes (read-interval conflict + disjoint rebase) | No | Real concurrent HTTP requests |
| **Virtual clock** | Built-in transactional `t.advanceTime()` | Vitest fake timers only | Real wall clock |
| **Query profiler** | Built-in `t.profile()` / `t.explain()` | No | Backend logs / dashboard |
| **Runtime support** | Node.js >= 22 & `@edge-runtime/vm` | Node.js & `@edge-runtime/vm` | Native OS binary (`darwin` / `linux` / `windows`) |
| **License** | `Apache-2.0` | `Apache-2.0` | `FSL-1.1-Apache-2.0` |

`convex-sim` stays 100% Apache-2.0 by running `convex-local-backend` strictly out-of-process over HTTP (`ConvexHttpClient`) in CI as a black-box differential correctness oracle. Every push and PR runs `25` deterministic seeded `fast-check` fuzz runs (`seed: 20261225`) covering randomized mutations, heterogeneous index range bounds, `.filter()` expressions, cursor `.paginate()` loops, and core fidelity invariants against both engines (`CONVEX_ORACLE=1 pnpm test:oracle`).

---

## Versioning & Upstream Tracking

- **Version scheme:** `<convexMajor>.<convexMinor>.<ourPatch>` (currently **`1.52.3`**, targeting `convex@1.52`).
- **Peer dependency range:** `"convex": "^1.46.0"` with zero deep imports into `convex/*` internals (guarded by [tests/sdk-surface-parity.test.ts](https://github.com/filipemsilv4/convex-sim/blob/main/tests/sdk-surface-parity.test.ts)).
- **npm dist-tags:** `latest`, `convex-1.52`, and `compat-convex-test-0.0.76`.
- **Upstream manifest:** [UPSTREAM.json](https://github.com/filipemsilv4/convex-sim/blob/main/UPSTREAM.json) pins exact `convex`, `convex-test@0.0.76`, and `convex-local-backend` versions, commit SHAs, and SHA-256 hashes for every synced conformance file under `convex/` (verified in CI by `node scripts/sync-upstream.mjs --verify`).

---

## License & Credits

Licensed under the **Apache License, Version 2.0**. See [LICENSE](https://github.com/filipemsilv4/convex-sim/blob/main/LICENSE) and [NOTICE.txt](https://github.com/filipemsilv4/convex-sim/blob/main/NOTICE.txt).

Upstream conformance tests under `convex/` are synced from [`convex/convex-test`](https://github.com/convex/convex-test) (`Apache-2.0`, Copyright 2024 Convex, Inc.) and hash-tracked in [UPSTREAM.json](https://github.com/filipemsilv4/convex-sim/blob/main/UPSTREAM.json). Adapted source portions from Apache-2.0 `convex/convex-test` are attributed in `src/engine/transactionMetrics.ts`, `src/engine/validators.ts`, `src/harness/context.ts`, `src/harness/fastCtx.ts`, and `src/harness/runtime.ts` (see [NOTICE.txt](https://github.com/filipemsilv4/convex-sim/blob/main/NOTICE.txt)).

- [COMPATIBILITY.md](https://github.com/filipemsilv4/convex-sim/blob/main/COMPATIBILITY.md) (runtime, SDK, subpath exports, and ecosystem compatibility matrix)
- [DEFAULTS.md](https://github.com/filipemsilv4/convex-sim/blob/main/DEFAULTS.md) (defaults and intentional differences from stock `convex-test@0.0.76`)
- [CONTRIBUTING.md](https://github.com/filipemsilv4/convex-sim/blob/main/CONTRIBUTING.md) (local development, oracle runs, and contribution ground rules)
- [CHANGELOG.md](https://github.com/filipemsilv4/convex-sim/blob/main/CHANGELOG.md) (release history)
- [SECURITY.md](https://github.com/filipemsilv4/convex-sim/blob/main/SECURITY.md) (vulnerability reporting)
