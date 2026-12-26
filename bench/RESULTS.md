# convex-sim Benchmark Results

Head-to-head reproducible benchmark of built `convex-sim` (`dist/index.js`) against stock npm `convex-test@0.0.76` with identical `schemaValidation: true` and `transactionLimits: true`, across both **Node.js** (isolated subprocesses) and **in-process `@edge-runtime/vm`**.

## Environment

| Property | Value |
| --- | --- |
| **CPU** | Apple M1 Pro (10 logical cores) |
| **RAM** | 16 GB |
| **OS / Arch** | `darwin-arm64` (kernel `27.2.0`) |
| **Node.js** | `v24.18.0` |
| **`convex-sim`** | `1.52.2` (built `dist/index.js`) |
| **`convex-test`** | `0.0.76` |
| **`convex`** | `1.52.0` |
| **`@convex-dev/workflow`** | `0.4.10` (`@convex-dev/workpool@0.4.14`) |
| **`@edge-runtime/vm`** | `5.0.0` |
| **Iterations** | 1 warmup + 5 timed runs per workload (Node.js: isolated subprocess per engine; `@edge-runtime/vm`: in-process `EdgeVM` per engine) |
| **Recorded** | `2026-12-26T11:49:18.723Z` |

## Node.js Results (B1-B5)

All timings are **end-to-end wall-clock milliseconds** (including seeding + execution) unless noted in the phase breakdown, shown as **median (min / max)** across 5 timed runs. Lower is better.

| Workload | Stock `convex-test@0.0.76` med (min / max) | `convex-sim` drop-in med (min / max) | Speedup (drop-in) | `convex-sim` + `snapshot()/fork()` med (min / max) | Speedup (+ snapshot) |
| --- | ---: | ---: | ---: | ---: | ---: |
| **B1** Org Directory Pagination (3k members, 300 teams, 3k records) | 4917.7 ms (4653.9 / 7304.3) | 38.3 ms (27.0 / 41.6) | **128.56×** | - | - |
| **B2** Batched Org Offboarding Drain (3k rows, batches of 50) | 1035.7 ms (798.0 / 1230.4) | 48.9 ms (42.8 / 54.8) | **21.18×** | - | - |
| **B3** 500-Test Multi-Component Suite (10 tables + `@convex-dev/workflow`, 4 DBs) | 17669.2 ms (11867.5 / 28031.8) | 400.4 ms (385.4 / 597.3) | **44.13×** | 82.7 ms (69.8 / 104.6) | **213.63×** |
| **B4** Small-Table CRUD & 8-Variant Union Validation (50 rows, 500 ops) | 201.3 ms (186.6 / 634.8) | 21.9 ms (20.9 / 28.1) | **9.19×** | - | - |
| **B5** 10k Compound Range Queries & Reverse Cursor Seek (5 orgs) | 2688.7 ms (2209.1 / 4125.7) | 44.5 ms (41.8 / 54.0) | **60.39×** | - | - |

### Node.js Phase Breakdown (Seed vs Active Operations, Median)

| Workload | Phase | Stock `convex-test` | `convex-sim` | Phase Speedup |
| --- | --- | ---: | ---: | ---: |
| **B1** | Seed (3k members + 300 teams + 3k records) | 184.7 ms | 19.0 ms | **9.71×** |
| **B1** | Queries (60× paginate + 20× desc take + 50× first) | 4563.0 ms | 17.7 ms | **257.14×** |
| **B2** | Seed (3k org records) | 71.5 ms | 13.5 ms | **5.30×** |
| **B2** | Scheduled Drain (60 batches × 50 deletes) | 931.6 ms | 34.8 ms | **26.74×** |
| **B3** | Seed / Fixture Setup (drop-in vs snapshot) | 15168.8 ms | 296.9 ms / 2.1 ms | **51.09×** / **7212.78×** |
| **B3** | 500 Isolated Test Bodies (drop-in vs snapshot) | 1655.4 ms | 102.8 ms / 80.2 ms | **16.10×** / **20.63×** |
| **B4** | 500 Mixed Validated CRUD Ops (8-variant `v.union`) | 197.3 ms | 21.4 ms | **9.23×** |
| **B5** | Seed (10k audit events across 5 orgs) | 222.9 ms | 25.6 ms | **8.70×** |
| **B5** | Queries (100 ranges + 50 desc takes + 20 desc pages) | 2482.4 ms | 18.5 ms | **134.26×** |

### Isolated Memory Footprint (Node.js: Post-GC `ΔRSS` / Peak RSS & Retained V8 `heapUsed`)

Each measurement runs in its own isolated Node subprocess (`--expose-gc`), measures baseline RSS and V8 `heapUsed` after 3× `global.gc()`, executes the workload while holding the live test state reachable, forces 3× `global.gc()`, and reports both **isolated post-GC `ΔRSS` / Peak RSS** and **retained V8 `ΔheapUsed` (post-GC `heapUsed`)** side by side.

Retained V8 `heapUsed` is near parity between both engines (within ~1-2 MB, because persistent B+Tree nodes carry modest structural overhead alongside stored documents). Post-GC `ΔRSS` and Peak RSS are substantially lower in `convex-sim` on large read workloads (`B1`, `B5`) because avoiding full-table copies, sorts, and JSON roundtrips prevents transient allocation spikes from expanding OS-committed pages.

| Workload | Stock ΔRSS / Peak RSS | Stock Δheap (post-GC) | `convex-sim` ΔRSS / Peak RSS | `convex-sim` Δheap (post-GC) |
| --- | ---: | ---: | ---: | ---: |
| **B1** Org Directory (6.3k rows retained) | +84.8 MB / 152.8 MB | +7.2 MB (14.5 MB) | +22.0 MB / 87.3 MB | +6.0 MB (13.8 MB) |
| **B2** Offboarding Drain (drained to 0 rows) | +31.0 MB / 95.9 MB | +5.0 MB (12.3 MB) | +22.0 MB / 87.3 MB | +3.5 MB (11.3 MB) |
| **B3** 500-Test Multi-Component Suite (drop-in, 4 DBs) | +71.7 MB / 140.7 MB | +4.2 MB (11.8 MB) | +29.4 MB / 99.2 MB | +4.7 MB (12.8 MB) |
| **B3** 500-Test Multi-Component Suite (`+ snapshot()/fork()`, 500 live forks retained) | +71.7 MB / 140.7 MB | +4.2 MB (11.8 MB) | +33.9 MB / 103.5 MB | +9.4 MB (17.5 MB) |
| **B4** Small-Table Union CRUD (500 ops) | +25.5 MB / 90.2 MB | +3.4 MB (10.8 MB) | +17.5 MB / 82.0 MB | +3.5 MB (11.3 MB) |
| **B5** 10k Compound Range Events (10k rows retained) | +86.9 MB / 154.3 MB | +8.0 MB (15.3 MB) | +33.9 MB / 99.0 MB | +7.7 MB (15.5 MB) |

## In-Process `@edge-runtime/vm` Results (B1, B3, B4)

Executed in-process inside separate `EdgeVM` instances (`EdgeRuntime === "edge-runtime"`, `typeof require === "undefined"`) with the exact same workloads and schema, shown as **median (min / max)** across 5 timed runs.

| Workload | Stock `convex-test@0.0.76` med (min / max) | `convex-sim` drop-in med (min / max) | Speedup (drop-in) | `convex-sim` + `snapshot()/fork()` med (min / max) | Speedup (+ snapshot) |
| --- | ---: | ---: | ---: | ---: | ---: |
| **B1** Org Directory Pagination | 34914.2 ms (28587.5 / 60115.2) | 29.6 ms (25.9 / 103.0) | **1179.00×** | - | - |
| **B3** 500-Test Multi-Component Suite | 19846.0 ms (16730.2 / 47178.3) | 413.3 ms (377.9 / 550.6) | **48.01×** | 46.9 ms (46.7 / 49.0) | **423.40×** |
| **B4** Small-Table Union CRUD | 627.0 ms (623.5 / 633.6) | 17.5 ms (16.8 / 18.0) | **35.87×** | - | - |

## Result Equivalence Verification

Every workload asserts strict deep equality on deterministic checksums (row counts, page counts, ordering invariants, aggregate field sums) between stock `convex-test@0.0.76` and `convex-sim` across both Node.js and in-process `@edge-runtime/vm`:

- **B1**: `{"pagesRead":60,"paginatedRows":3000,"scoreSum":151500,"descTaken":500,"amountSum":1210040,"firstHits":50,"firstScoreSum":2453}` - **PASS** (Node stock === Node sim === EdgeVM stock === EdgeVM sim)
- **B2**: `{"seeded":3000,"batchSize":50,"remaining":0}` - **PASS** (Node stock === Node sim)
- **B3**: `{"testCount":500,"checksumSum":106500}` - **PASS** (stock === sim drop-in === sim snapshot/fork across Node & EdgeVM)
- **B4**: `{"opsExecuted":500,"finalCount":110,"readRows":7099,"prioritySum":194,"finalPointsSum":648}` - **PASS** (Node stock === Node sim === EdgeVM stock === EdgeVM sim)
- **B5**: `{"rangeHits":8376,"rangeLatencySum":1076575,"descRows":500,"descLatencySum":65810,"reversePages":20,"reversePaginatedRows":500,"reverseLatencySum":63575}` - **PASS** (Node stock === Node sim)

## Methodology & Reproduction

- **Identical configuration:** Both engines run with `defineSchema(..., { schemaValidation: true })` and `convexTest({ schema, modules, transactionLimits: true })`.
- **Execution isolation:** In Node.js, stock `convex-test` and `convex-sim` each execute in separate child processes so `globalThis.Convex`, V8 inline caches, and heap/RSS never interfere across engines. In `@edge-runtime/vm`, each engine runs in-process inside its own `EdgeVM` instance.
- **Deterministic timers for B2:** Scheduled drain (`ctx.scheduler.runAfter(0, ...)` + `t.finishAllScheduledFunctions(runAllTimers)`) uses a deterministic fake timer shim matching `vi.useFakeTimers()` / `vi.runAllTimers()` so OS `setTimeout(0)` jitter does not distort CPU timings.
- **Reproduce in one command:**

```bash
pnpm build && pnpm bench
```

`pnpm bench` executes `node --expose-gc bench/run.mjs`, verifies all equivalence assertions, and regenerates `bench/results.json` and `bench/RESULTS.md`.
