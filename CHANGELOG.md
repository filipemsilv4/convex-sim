# Changelog

All notable changes to `convex-sim` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
`convex-sim` uses `<convexMajor>.<convexMinor>.<ourPatch>` versioning: `MAJOR.MINOR` tracks the targeted `convex` SDK minor release, and `PATCH` increments for `convex-sim` fixes and upstream `convex-test` conformance updates.

## [1.52.3] - 2026-12-31

### Performance & Memory

- **64-arm CSP-safe `CloneObjectIC` sharding and bitpacked `DocEntry.sizeAndSlot` (`src/engine/values.ts`, `src/engine/types.ts`, `src/engine/database.ts`):**
  - Sharded hot `{ ...src }` object cloning across four dedicated 64-arm lexical switch helpers (63 polymorphic slots + overflow arm 63, covering up to 252 shapes without megamorphic V8 IC cliffs; up to `-34%` faster on 64-270 table schemas) and bitpacked the clone slot into `DocEntry.sizeAndSlot` with zero extra bytes per document (safe for system table documents above 1 MiB / 16 MiB).
  - Hoisted cold fallback closures out of `_tryBuildDoc`, `_patchFast`, `buildDocFromCapturedAndShape`, and `patch` to keep hot write-path variables out of heap closure contexts.
- **Prefix-bucketed index materialization, out-of-range write overlay bypass, and faster queries/writes (`src/engine/database.ts`, `src/engine/btree.ts`, `src/engine/filters.ts`, `src/harness/context.ts`):**
  - Added prefix-bucketed bulk index construction (`buildSortedIndexTree`) with exact Convex UTF-8 string ordering, in-pass `_creationTime` monotonicity checks, and stable typed-array sub-sorting.
  - Added an out-of-range uncommitted write overlay bypass (`<= 8` entries, checking both old and new keys) for `collect()`, `take(n > 2)`, `paginate()`, and `count()`.
  - Eliminated redundant `tableNameFromId` and `trackExistingDocRead` lookups on `patch()`, `replace()`, and `delete()` via `onReadExisting` and `StringBTree.setAndGetPrev()` / `deleteAndGetPrev()`.
  - Evaluated `withSearchIndex` equality filters before tokenizing search text, replaced full sort in `vectorSearch` with an exact size-`k` min-heap, and replaced bare `Math.*` calls on hot paths with captured `RawMath`.
- **Lower per-fork memory and faster snapshots (`src/engine/btree.ts`, `src/engine/database.ts`, `src/harness/runtime.ts`, `src/harness/scheduler.ts`):**
  - Replaced array-spread/slice copies in non-owned B+Tree mutations with exact-size copy loops, made untouched component databases and empty schedulers lazy on `fork()`, and added 1-slot CoW overlays for `_tables` and `SharedCounters.nextDocIds` (`-18%` retained bytes per live fork on 500-fork suites), automatically materializing the `_tables` overlay when a table shrinks significantly or is wiped so deleted rows are not retained.

### Fixed

- **Scheduler `finishAllScheduledFunctions` idle-spin regression (`src/harness/scheduler.ts`, `src/harness/context.ts`):**
  - Fixed a `v1.52.1` regression where `finishAllScheduledFunctions()` spun 20 real `setTimeout(..., 0)` OS timer turns whenever far-future real-timer jobs (e.g. 10s-300s cleanup timers) remained pending after immediate jobs finished (`~2.7x` faster on `get-convex/agent` `durable.test.ts` vs `v1.52.2`). Preserves full idle-turn behavior for fake-timer jobs, near-expiry real timers (`<= 250 ms`), and concurrent in-flight transactions.
  - Persisted original host `setTimeout`, `clearTimeout`, and `Date.now` bindings on the global isolation state so calling `vi.resetModules()` while `vi.useFakeTimers()` is active never corrupts real-timer detection or causes hangs after `vi.useRealTimers()`.
- **Vector search isolation and limit edge cases (`src/engine/database.ts`, `src/engine/filters.ts`, `src/harness/fastCtx.ts`, `DEFAULTS.md`):**
  - Restricted `ctx.vectorSearch()` inside actions to committed documents only (matching `convex-local-backend` and preventing dirty reads from concurrent uncommitted mutations), while keeping uncommitted reads visible inside mutation transactions.
  - Normalized `NaN`, non-positive, fractional, and `Infinity` `limit` values in `ctx.vectorSearch()` to match `Array.prototype.slice` semantics while preserving dimension-mismatch validation.
- **Lazy scheduler error parity (`src/harness/runtime.ts`):**
  - Preserved `drainScheduled` errors from `settleScheduledFunctions(t)` when called on a disposed instance or inside an active transaction even if no jobs were previously scheduled.

## [1.52.2] - 2026-12-26

### Performance & Memory

- **Eliminated old-space `WeakMap` minor-GC promotion (`src/harness/runtime.ts`, `src/harness/context.ts`, `scripts/check-slop.mjs`):**
  - Removed the three per-world module-level `WeakMap`s (`accessorToGlobal`, `globalMakeHooks`, `worldSnapshotInternals`) in favor of native ES2023 `#private` fields on internal classes (`RuntimeHooks`, `ConvexGlobalImpl`, `WorldSnapshotImpl`) and a non-enumerable `Symbol` brand on public accessors (preserving own, enumerable, `this`-free methods for destructuring and `{ ...t }`). Cuts 500-test multi-component drop-in `ΔRSS` by ~85% (now lower than stock `convex-test@0.0.76`) and adds a static AST guardrail in `scripts/check-slop.mjs` forbidding new per-world/per-call `WeakMap`s.
- **Lazy runtime, scheduler, and direct-AST schema compilation (`src/harness/scheduler.ts`, `src/engine/validators.ts`):**
  - Converted all 9 `Scheduler` collections to lazy allocation with an integer `_txDepth`, depth-tagged nested staging, and a frozen `EMPTY_SCHEDULER_SNAPSHOT` singleton.
  - Lazily instantiate `SyscallBridge` on first syscall and validate `defineSchema()` synchronously directly on the live validator AST (skipping eager `.export()` across large schemas; `~11x` faster cold 270-table schema parse) with lazy per-table `CompiledTableMeta` and `WritePlan`.
- **Zero-copy CoW snapshots, shared/delta lazy indexes, and direct leaf scans (`src/engine/btree.ts`, `src/engine/database.ts`, `src/harness/fastCtx.ts`):**
  - Added `freeze()`, `rangeSnapshot()`, append-aware leaf splitting, and a cleared module-level `SHARED_INSERT_SCRATCH` to `PersistentBTree` and `StringBTree`.
  - Added `PersistentDatabase.fromSnapshot()` and zero-copy CoW `snapshot()` / `fork()` / `restore()`, plus shared and incremental delta lazy index materialization across forks (with automatic `baseTable`/`deltaIds` memory-pin clearing at `>25%` delta or full materialization).
  - Added direct B+Tree leaf scanning for `collect()` / `take()` when no uncommitted overlay writes exist, monomorphic `fastCtx` object layouts, allocation-free global proxy identity checks (`__lookupGetter__`/`__lookupSetter__`), CoW global override caching, and single-ALS-entry top-level UDF execution.
- **Unified CSP-safe value pipeline, compiled filters, and bounded ID pooling (`src/engine/values.ts`, `src/engine/filters.ts`, `src/engine/intrinsics.ts`):**
  - Added a bounded key-shape trie (`<= 2,048` nodes) with `null`-only pre-sorted templates (`sortedTemplate`), fused single-pass validated writes, `{ ...doc }` read cloning, smaller `DocEntry` layout, bounded `internNestedKeys` caching, compiled CSP-safe `.filter()` and `withSearchIndex` evaluators, bounded generated document ID pooling (`<= 16,384`) with O(1) `validIdToTable`, dynamic `globalThis.Buffer?.byteLength` (zero `node:buffer` import; pure-JS surrogate-exact fallback), and centralized same-realm intrinsics in `src/engine/intrinsics.ts`.

### Fixed

- **Single-read getter invariant & re-entrant normalization (`src/engine/values.ts`, `src/engine/database.ts`, `src/harness/runtime.ts`, `src/harness/fastCtx.ts`):**
  - Strictly read property getters once across `insert`, `replace`, `patch`, `args`, `return`, `nestedReturn`, `convexError`, and `ctx.scheduler.runAfter`/`runAt`, including on circular inputs (first-pass reusable `AncestorTracker` reporting `.self` without stack overflow), throwing getters, and schema/validation fallbacks (preserving unmutated `"original object"` error text and never wasting document IDs or `_creationTime`).
  - Made in-flight normalization metadata re-entrancy-safe so getters calling `t.mutation()`/`t.query()` cannot clobber `hadPending` (`commitTs`) or `size`, and re-checked target document state after user getters run in `db.patch` / `db.replace`.
- **Query, index, and schema parity (`src/engine/validators.ts`, `src/engine/database.ts`, `src/engine/filters.ts`):**
  - Fixed `NaN` `_creationTime` tie-breaking in secondary and `by_creation_time` index comparators.
  - Observed late `.index()` / `.searchIndex()` / `.vectorIndex()` additions on both existing and newly created `convexTest(schema)` instances while snapshotting `schema.tables` at construction time, keeping the first entry on duplicate index names (matching `convex-test@0.0.76`), validating malformed live validators synchronously, and supporting `constructor`/`toString` literal fields in discriminated `v.union`.
  - Fixed chained `.limit()`/`.take()` tightening, sequential `.limit().filter()` operator ordering, non-positive/`NaN` limits in `collect()`/`first()`/`unique()`, `profileOut` recording strictly after `onRead` limit checks, and per-word lowercasing in search tokenization.
- **Cross-world isolation & `t.profile()` lifecycle (`src/harness/runtime.ts`, `src/harness/fastCtx.ts`, `src/harness/context.ts`):**
  - Guarded all `AsyncLocalStorage` frame lookups by `convexGlobal` identity so concurrent `convexTest()` worlds never leak `auth`, component auth, `requestMetadata`, `pagination`, or `storage` state across instances.
  - Fixed `t.profile()` continuations outliving their outer UDF frame so global reads/writes fall through safely to base globals instead of throwing or reading stale overrides.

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
