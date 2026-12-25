# convex-sim Benchmark Results

Head-to-head reproducible benchmark of built `convex-sim` (`dist/index.js`) against stock npm `convex-test@0.0.76` with identical `schemaValidation: true` and `transactionLimits: true`, across both **Node.js** (isolated subprocesses) and **in-process `@edge-runtime/vm`**.

## Environment

| Property | Value |
| --- | --- |
| **CPU** | Apple M1 Pro (10 logical cores) |
| **RAM** | 16 GB |
| **OS / Arch** | `darwin-arm64` (kernel `27.2.0`) |
| **Node.js** | `v24.18.0` |
| **`convex-sim`** | `1.52.0` (built `dist/index.js`) |
| **`convex-test`** | `0.0.76` |
| **`convex`** | `1.52.0` |
| **`@convex-dev/workflow`** | `0.4.10` (`@convex-dev/workpool@0.4.14`) |
| **`@edge-runtime/vm`** | `5.0.0` |
| **Iterations** | 1 warmup + 5 timed runs per workload (Node.js: isolated subprocess per engine; `@edge-runtime/vm`: in-process `EdgeVM` per engine) |
| **Recorded** | `2026-12-26T02:06:34.383Z` |

## Node.js Results (B1-B5)

All timings are **end-to-end wall-clock milliseconds** (including seeding + execution) unless noted in the phase breakdown, shown as **median (min / max)** across 5 timed runs. Lower is better.

| Workload | Stock `convex-test@0.0.76` med (min / max) | `convex-sim` drop-in med (min / max) | Speedup (drop-in) | `convex-sim` + `snapshot()/fork()` med (min / max) | Speedup (+ snapshot) |
| --- | ---: | ---: | ---: | ---: | ---: |
| **B1** Org Directory Pagination (3k members, 300 teams, 3k records) | 2547.9 ms (2456.9 / 2911.4) | 33.7 ms (31.5 / 36.5) | **75.54×** | - | - |
| **B2** Batched Org Offboarding Drain (3k rows, batches of 50) | 704.4 ms (689.3 / 727.6) | 32.0 ms (31.4 / 34.3) | **22.00×** | - | - |
| **B3** 500-Test Multi-Component Suite (10 tables + `@convex-dev/workflow`, 4 DBs) | 8471.7 ms (5928.7 / 11822.4) | 656.4 ms (622.0 / 979.8) | **12.91×** | 96.0 ms (91.0 / 101.9) | **88.21×** |
| **B4** Small-Table CRUD & 8-Variant Union Validation (50 rows, 500 ops) | 188.7 ms (182.2 / 303.3) | 50.2 ms (37.5 / 57.5) | **3.76×** | - | - |
| **B5** 10k Compound Range Queries & Reverse Cursor Seek (5 orgs) | 4153.4 ms (4116.2 / 4881.6) | 187.4 ms (126.3 / 214.6) | **22.17×** | - | - |

### Node.js Phase Breakdown (Seed vs Active Operations, Median)

| Workload | Phase | Stock `convex-test` | `convex-sim` | Phase Speedup |
| --- | --- | ---: | ---: | ---: |
| **B1** | Seed (3k members + 300 teams + 3k records) | 141.3 ms | 21.4 ms | **6.59×** |
| **B1** | Queries (60× paginate + 20× desc take + 50× first) | 2407.5 ms | 12.1 ms | **198.23×** |
| **B2** | Seed (3k org records) | 53.2 ms | 11.9 ms | **4.48×** |
| **B2** | Scheduled Drain (60 batches × 50 deletes) | 650.9 ms | 20.5 ms | **31.78×** |
| **B3** | Seed / Fixture Setup (drop-in vs snapshot) | 7604.7 ms | 531.4 ms / 2.1 ms | **14.31×** / **3652.58×** |
| **B3** | 500 Isolated Test Bodies (drop-in vs snapshot) | 866.8 ms | 124.3 ms / 94.0 ms | **6.97×** / **9.22×** |
| **B4** | 500 Mixed Validated CRUD Ops (8-variant `v.union`) | 184.4 ms | 47.4 ms | **3.89×** |
| **B5** | Seed (10k audit events across 5 orgs) | 365.1 ms | 64.3 ms | **5.68×** |
| **B5** | Queries (100 ranges + 50 desc takes + 20 desc pages) | 3774.7 ms | 83.7 ms | **45.12×** |

### Isolated Memory Footprint (Node.js: Post-GC `ΔRSS` / Peak RSS & Retained V8 `heapUsed`)

Each measurement runs in its own isolated Node subprocess (`--expose-gc`), measures baseline RSS and V8 `heapUsed` after 3× `global.gc()`, executes the workload while holding the live test state reachable, forces 3× `global.gc()`, and reports both **isolated post-GC `ΔRSS` / Peak RSS** and **retained V8 `ΔheapUsed` (post-GC `heapUsed`)** side by side.

Retained V8 `heapUsed` is near parity between both engines (within ~1-2 MB, because persistent B+Tree nodes carry modest structural overhead alongside stored documents). Post-GC `ΔRSS` and Peak RSS are substantially lower in `convex-sim` on large read workloads (`B1`, `B5`) because avoiding full-table copies, sorts, and JSON roundtrips prevents transient allocation spikes from expanding OS-committed pages.

| Workload | Stock ΔRSS / Peak RSS | Stock Δheap (post-GC) | `convex-sim` ΔRSS / Peak RSS | `convex-sim` Δheap (post-GC) |
| --- | ---: | ---: | ---: | ---: |
| **B1** Org Directory (6.3k rows retained) | +69.5 MB / 134.2 MB | +7.2 MB (14.5 MB) | +24.7 MB / 89.6 MB | +6.5 MB (14.1 MB) |
| **B2** Offboarding Drain (drained to 0 rows) | +31.0 MB / 95.9 MB | +5.0 MB (12.3 MB) | +23.0 MB / 88.0 MB | +3.5 MB (11.1 MB) |
| **B3** 500-Test Multi-Component Suite (drop-in, 4 DBs) | +76.9 MB / 146.1 MB | +4.2 MB (11.8 MB) | +178.0 MB / 247.3 MB | +4.7 MB (12.6 MB) |
| **B3** 500-Test Multi-Component Suite (`+ snapshot()/fork()`, 500 live forks retained) | +76.9 MB / 146.1 MB | +4.2 MB (11.8 MB) | +63.1 MB / 132.2 MB | +19.7 MB (27.7 MB) |
| **B4** Small-Table Union CRUD (500 ops) | +25.0 MB / 89.6 MB | +3.4 MB (10.8 MB) | +25.4 MB / 90.0 MB | +3.5 MB (11.1 MB) |
| **B5** 10k Compound Range Events (10k rows retained) | +95.7 MB / 162.2 MB | +7.9 MB (15.3 MB) | +36.0 MB / 100.8 MB | +9.2 MB (16.8 MB) |

## In-Process `@edge-runtime/vm` Results (B1, B3, B4)

Executed in-process inside separate `EdgeVM` instances (`EdgeRuntime === "edge-runtime"`, `typeof require === "undefined"`) with the exact same workloads and schema, shown as **median (min / max)** across 5 timed runs.

| Workload | Stock `convex-test@0.0.76` med (min / max) | `convex-sim` drop-in med (min / max) | Speedup (drop-in) | `convex-sim` + `snapshot()/fork()` med (min / max) | Speedup (+ snapshot) |
| --- | ---: | ---: | ---: | ---: | ---: |
| **B1** Org Directory Pagination | 26950.0 ms (26606.1 / 27295.5) | 32.3 ms (29.1 / 35.0) | **835.36×** | - | - |
| **B3** 500-Test Multi-Component Suite | 15099.9 ms (14927.6 / 15195.2) | 758.4 ms (744.2 / 762.0) | **19.91×** | 110.8 ms (107.8 / 114.6) | **136.26×** |
| **B4** Small-Table Union CRUD | 624.1 ms (613.2 / 666.7) | 30.8 ms (29.0 / 34.2) | **20.27×** | - | - |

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
