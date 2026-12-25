# Changelog

All notable changes to `convex-sim` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
`convex-sim` uses `<convexMajor>.<convexMinor>.<ourPatch>` versioning: `MAJOR.MINOR` tracks the targeted `convex` SDK minor release, and `PATCH` increments for `convex-sim` fixes and upstream `convex-test` conformance updates.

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
