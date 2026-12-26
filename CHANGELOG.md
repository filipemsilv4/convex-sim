# Changelog

All notable changes to `convex-sim` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
`convex-sim` uses `<convexMajor>.<convexMinor>.<ourPatch>` versioning: `MAJOR.MINOR` tracks the targeted `convex` SDK minor release, and `PATCH` increments for `convex-sim` fixes and upstream `convex-test` conformance updates.

## [1.52.1] - 2026-12-26

### Fixed

- **Concurrent parent/nested transactions (`src/harness/runtime.ts`, `src/harness/fastCtx.ts`, `src/harness/context.ts`, `src/engine/database.ts`):**
  - Queued parent `ctx.db.*`, `ctx.storage.*`, `ctx.scheduler.*`, `ctx.meta.getTransactionMetrics()`, and sibling `ctx.runQuery` / `ctx.runMutation` operations in FIFO order behind active nested transactions when run concurrently via `Promise.all(...)`, with a zero-closure fast path when uncontended and deferred cursor opening for `[Symbol.asyncIterator]()` and `1.0/queryStream`.
  - Fixed a deadlock when an inactive descendant frame invokes a captured ancestor `ctx` while a sibling holds the parent lock.
  - Eagerly clone function arguments, `transactionLimits`, action scheduler arguments, and `storage.store(..., { sha256 })` options synchronously before any `await` so subsequent caller mutations cannot alias in-flight calls.
  - Cleaned up deferred syscall query cursors on startup errors and on top-level transaction completion so leaked cursors cannot bleed across transactions.
  - Fixed `FastQuery.collect()` to transition to closed state even when `startQuery()` throws.
  - Reject starting a writable mutation or `t.run()` transaction inside a read-only query transaction instead of silently rolling it back on query exit.
  - Preserved OCC read-interval recording in `t.race()` across `ctx.runQuery(..., { useStaleSnapshot: true })` queries.
- **TypeScript drop-in assignability (`src/harness/runtime.ts`):**
  - Unified `TestConvexForDataModel`, `TestConvexRoot`, and `TestConvex<S>` with `TestConvexSim*` so `TestConvex<typeof schema>` and `ReturnType<typeof convexTest<typeof schema["tables"]>>` (as well as `defineTestApp().defineModules().createTest()` and `withIdentity()` / `withRequestMetadata()` chaining) are bidirectionally assignable while preserving contravariant `ComponentRegistration<Api>` compatibility.
- **Scheduler per-job timers and idle-turn yielding (`src/harness/scheduler.ts`):**
  - Replaced the single multiplexed wakeup timer with per-job timer handles (`_jobTimers`) while retaining the persistent min-heap for `O(tables)` `snapshot()` / `fork()` / `restore()` and virtual-clock stepping.
  - Yielded through real timers on `finishAllScheduledFunctions()` idle turns so microtask-driven advancers and near-expiry real timers match `convex-test@0.0.76`.
  - Overdue `ctx.scheduler.runAt(...)` jobs now fire in exact registration order.
  - `vi.setSystemTime(...)` followed by `vi.advanceTimersByTime(...)` fires only timers whose delay elapsed instead of sweeping unrelated future jobs.
  - `vi.getTimerCount()` and `vi.runOnlyPendingTimers()` reflect all individually armed scheduled jobs.
  - Far-future real-timer jobs stay isolated on their own real `setTimeout` handles when mixed with immediate real-timer jobs or fake-timer jobs.
  - Calling `ctx.scheduler.cancel(id)` transactionally clears the job's armed timer on commit (and preserves it on rollback).
  - Calling `t.dispose()` while `finishAllScheduledFunctions()` is pumping immediately aborts and settles cleanly without throwing timer-restored errors.
- **Drop-in parity and engine fidelity (`src/harness/runtime.ts`, `src/harness/fastCtx.ts`, `src/engine/values.ts`, `src/engine/filters.ts`, `src/engine/database.ts`):**
  - Exposed `t.runInComponent(componentPath, fn)` on the runtime test accessor for full drop-in parity with `convex-test@0.0.76`.
  - Serialized non-`ConvexError` exceptions across nested `ctx.runQuery` / `ctx.runMutation` / `ctx.runAction` boundaries into plain `Error` instances while preserving `ConvexError` instances and normalized `.data`.
  - Invalidated cached resolvers when user-provided `modules` objects are mutated between `convexTest()` calls.
  - Matched Convex SDK `unsupportedTypeError` formatting for `Map`, `Set`, `Function`, and `Symbol` values.
  - Added dimension-mismatch error reporting in `ctx.vectorSearch` when stored and query vector lengths differ and the query length does not match declared index dimensions.
  - Fixed `endCursor` pagination when the last row before `endCursor` is deleted so `isDone: false` and `continueCursor: endCursor` match `convex-local-backend`.

## [1.52.0] - 2026-12-25

Initial public release targeting `convex@1.52.0` with `convex-test@0.0.76` conformance parity.

### Added

- **Persistent storage & execution engine:**
  - Owner-tagged copy-on-write (CoW) order-32 B+Trees with Convex 9-tag heterogeneous key ordering (`undefined < null < Int64 < Float64 < Boolean < String < Bytes < Array < Object`, IEEE-754 `-0 < +0` and `NaN > +Infinity`, UTF-8 string byte order).
  - Specialized `StringBTree` primary `_id` index and lazy secondary / `_creationTime` index materialization.
  - Zero-JSON direct `fastCtx` execution path with automatic fallback to the syscall bridge whenever user tests wrap `globalThis.Convex`.
  - Closure-compiled schema validators with `O(1)` discriminated `v.union` dispatch and zero `eval` / `new Function` usage (CSP-safe in `@edge-runtime/vm`).
  - Transactional persistent min-heap scheduler and transaction limit tracking (adapted from Apache-2.0 `convex/convex-test` in `src/engine/transactionMetrics.ts`, `src/engine/validators.ts`, `src/harness/context.ts`, `src/harness/fastCtx.ts`, and `src/harness/runtime.ts`).
- **Simulation primitives:**
  - `t.snapshot()`, `snapshot.fork()`, `t.restore()`, and `Symbol.dispose` / `Symbol.asyncDispose` cleanup with snapshot capture independent of row count (`O(tables)`).
  - `t.race()` deterministic optimistic concurrency control (OCC) testing with read-interval conflict detection (`OccConflictError`) and disjoint rebase.
  - `t.advanceTime()` and `t.drainScheduled()` transactional virtual clock with `maxSteps` loop protection.
  - `t.profile()` and `t.explain()` query profiler reporting full-table scans, rows scanned vs returned, and bytes read.
- **Drop-in compatibility & subpath parity:**
  - Works as a 1-line `package.json` alias (`"convex-test": "npm:convex-sim@^1.52.0"`) or direct install.
  - Exports `convex-sim/transactionMetrics`, `convex-test/dist/transactionMetrics`, and `convex-test/dist/transactionMetrics.js` backed by the same code-split `TransactionMetricsTracker` class instance.
- **Verification & benchmarks:**
  - 100% pass rate across all 55 upstream `convex-test@0.0.76` conformance test files (`110/110` file runs / `1,250/1,250` tests across Node.js and `@edge-runtime/vm`), plus `convex-sim`'s own 11 test suites (`21/21` file runs / `244/244` tests; `131/131` file runs / `1,494/1,494` tests total).
  - Documented bug fixes and differences vs `convex-test@0.0.76` matching `convex-local-backend`, verified side-by-side and against an out-of-process `convex-local-backend` differential oracle (`25` deterministic seeded `fast-check` fuzz runs in CI).
  - Hash-verified upstream conformance tracking in `UPSTREAM.json` (`scripts/sync-upstream.mjs --verify`).
  - Reproducible synthetic scale/memory benchmarks (`bench/run.mjs`) and official 8-repo `get-convex/*` drop-in benchmarks (`bench/oss-bench.mjs`).
