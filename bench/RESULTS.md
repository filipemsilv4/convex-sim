# convex-sim Benchmark Results

Head-to-head reproducible benchmark of built `convex-sim` (`dist/index.js`) against stock npm `convex-test@0.0.76` with identical `schemaValidation: true` and `transactionLimits: true`, across both **Node.js** (isolated subprocesses) and **in-process `@edge-runtime/vm`**.

## Environment

| Property | Value |
| --- | --- |
| **CPU** | Apple M1 Pro (10 logical cores) |
| **RAM** | 16 GB |
| **OS / Arch** | `darwin-arm64` (kernel `27.2.0`) |
| **Node.js** | `v24.18.0` |
| **`convex-sim`** | `1.52.3` (built `dist/index.js`) |
| **`convex-test`** | `0.0.76` |
| **`convex`** | `1.52.0` |
| **`@convex-dev/workflow`** | `0.4.10` (`@convex-dev/workpool@0.4.14`) |
| **`@edge-runtime/vm`** | `5.0.0` |
| **Iterations** | 1 warmup + 5 timed runs per workload (Node.js: isolated subprocess per engine; `@edge-runtime/vm`: in-process `EdgeVM` per engine) |
| **Recorded** | `2026-12-31T12:58:32.838Z` |

## Node.js Results (B1-B5)

All timings are **end-to-end wall-clock milliseconds** (including seeding + execution) unless noted in the phase breakdown, shown as **median (min / max)** across 5 timed runs. Lower is better.

| Workload | Stock `convex-test@0.0.76` med (min / max) | `convex-sim` drop-in med (min / max) | Speedup (drop-in) | `convex-sim` + `snapshot()/fork()` med (min / max) | Speedup (+ snapshot) |
| --- | ---: | ---: | ---: | ---: | ---: |
| **B1** Org Directory Pagination (3k members, 300 teams, 3k records) | 2451.7 ms (2437.4 / 2516.5) | 22.7 ms (17.8 / 28.9) | **107.80×** | - | - |
| **B2** Batched Org Offboarding Drain (3k rows, batches of 50) | 670.2 ms (660.8 / 676.5) | 20.8 ms (20.4 / 24.9) | **32.29×** | - | - |
| **B3** 500-Test Multi-Component Suite (10 tables + `@convex-dev/workflow`, 4 DBs) | 5881.4 ms (5779.6 / 6005.2) | 318.4 ms (304.8 / 321.5) | **18.47×** | 60.0 ms (54.0 / 66.7) | **97.97×** |
| **B4** Small-Table CRUD & 8-Variant Union Validation (50 rows, 500 ops) | 168.5 ms (160.2 / 171.5) | 17.0 ms (15.5 / 18.5) | **9.91×** | - | - |
| **B5** 10k Compound Range Queries & Reverse Cursor Seek (5 orgs) | 1826.5 ms (1808.5 / 1924.5) | 38.8 ms (37.7 / 52.7) | **47.09×** | - | - |

### Node.js Phase Breakdown (Seed vs Active Operations, Median)

| Workload | Phase | Stock `convex-test` | `convex-sim` | Phase Speedup |
| --- | --- | ---: | ---: | ---: |
| **B1** | Seed (3k members + 300 teams + 3k records) | 136.2 ms | 14.2 ms | **9.59×** |
| **B1** | Queries (60× paginate + 20× desc take + 50× first) | 2315.5 ms | 8.5 ms | **271.30×** |
| **B2** | Seed (3k org records) | 52.4 ms | 7.5 ms | **7.02×** |
| **B2** | Scheduled Drain (60 batches × 50 deletes) | 614.7 ms | 13.5 ms | **45.46×** |
| **B3** | Seed / Fixture Setup (drop-in vs snapshot) | 5341.3 ms | 241.0 ms / 1.6 ms | **22.16×** / **3411.87×** |
| **B3** | 500 Isolated Test Bodies (drop-in vs snapshot) | 542.6 ms | 75.8 ms / 58.5 ms | **7.16×** / **9.28×** |
| **B4** | 500 Mixed Validated CRUD Ops (8-variant `v.union`) | 164.9 ms | 16.6 ms | **9.96×** |
| **B5** | Seed (10k audit events across 5 orgs) | 186.7 ms | 23.8 ms | **7.86×** |
| **B5** | Queries (100 ranges + 50 desc takes + 20 desc pages) | 1641.2 ms | 15.2 ms | **108.00×** |

### Isolated Memory Footprint (Node.js: Post-GC `ΔRSS` / Peak RSS & Retained V8 `heapUsed`)

Each measurement runs in its own isolated Node subprocess (`--expose-gc`), measures baseline RSS and V8 `heapUsed` after 3× `global.gc()`, executes the workload while holding the live test state reachable, forces 3× `global.gc()`, and reports both **isolated post-GC `ΔRSS` / Peak RSS** and **retained V8 `ΔheapUsed` (post-GC `heapUsed`)** side by side.

Retained V8 `heapUsed` is near parity between both engines (within ~1-2 MB, because persistent B+Tree nodes carry modest structural overhead alongside stored documents). Post-GC `ΔRSS` and Peak RSS are substantially lower in `convex-sim` on large read workloads (`B1`, `B5`) because avoiding full-table copies, sorts, and JSON roundtrips prevents transient allocation spikes from expanding OS-committed pages.

| Workload | Stock ΔRSS / Peak RSS | Stock Δheap (post-GC) | `convex-sim` ΔRSS / Peak RSS | `convex-sim` Δheap (post-GC) |
| --- | ---: | ---: | ---: | ---: |
| **B1** Org Directory (6.3k rows retained) | +60.0 MB / 124.6 MB | +7.2 MB (14.5 MB) | +26.1 MB / 91.2 MB | +6.2 MB (14.0 MB) |
| **B2** Offboarding Drain (drained to 0 rows) | +31.3 MB / 95.8 MB | +5.0 MB (12.3 MB) | +23.5 MB / 88.6 MB | +3.6 MB (11.4 MB) |
| **B3** 500-Test Multi-Component Suite (drop-in, 4 DBs) | +84.7 MB / 153.2 MB | +4.2 MB (11.8 MB) | +30.7 MB / 100.5 MB | +4.9 MB (13.0 MB) |
| **B3** 500-Test Multi-Component Suite (`+ snapshot()/fork()`, 500 live forks retained) | +84.7 MB / 153.2 MB | +4.2 MB (11.8 MB) | +33.3 MB / 103.0 MB | +8.6 MB (16.7 MB) |
| **B4** Small-Table Union CRUD (500 ops) | +25.3 MB / 89.9 MB | +3.4 MB (10.8 MB) | +17.8 MB / 82.9 MB | +3.7 MB (11.6 MB) |
| **B5** 10k Compound Range Events (10k rows retained) | +99.6 MB / 167.0 MB | +8.0 MB (15.3 MB) | +33.4 MB / 98.5 MB | +7.9 MB (15.8 MB) |

## In-Process `@edge-runtime/vm` Results (B1, B3, B4)

Executed in-process inside separate `EdgeVM` instances (`EdgeRuntime === "edge-runtime"`, `typeof require === "undefined"`) with the exact same workloads and schema, shown as **median (min / max)** across 5 timed runs.

| Workload | Stock `convex-test@0.0.76` med (min / max) | `convex-sim` drop-in med (min / max) | Speedup (drop-in) | `convex-sim` + `snapshot()/fork()` med (min / max) | Speedup (+ snapshot) |
| --- | ---: | ---: | ---: | ---: | ---: |
| **B1** Org Directory Pagination | 26260.4 ms (25945.0 / 26454.8) | 17.0 ms (15.7 / 21.1) | **1544.31×** | - | - |
| **B3** 500-Test Multi-Component Suite | 14676.1 ms (14599.7 / 14787.3) | 367.9 ms (363.1 / 373.9) | **39.90×** | 46.6 ms (45.2 / 49.5) | **315.08×** |
| **B4** Small-Table Union CRUD | 612.2 ms (600.8 / 715.5) | 16.4 ms (15.2 / 21.5) | **37.38×** | - | - |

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
