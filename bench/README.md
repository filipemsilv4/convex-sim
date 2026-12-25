# convex-sim Benchmarks

`convex-sim` maintains two complementary, reproducible benchmark suites:

1. **Official Convex OSS Drop-in Suite (`pnpm bench:oss` / `bench/oss-bench.mjs`)** measuring real-world Vitest test suites across 8 pinned `get-convex/*` repositories with zero code changes.
2. **Scale & Memory Stress Suite (`pnpm bench` / `bench/run.mjs`)** measuring synthetic database-heavy workloads (`B1`-`B5`) across Node.js and in-process `@edge-runtime/vm`.

---

## 1. Official Convex OSS Drop-in Suite (`pnpm bench:oss`)

Clones 8 pinned `get-convex/*` repositories at exact commit SHAs into `os.tmpdir()/convex-sim-oss-bench`, swaps in built `convex-sim` (`dist/`) with zero edits to the repository's tests, verifies `--typecheck` and test pass/fail parity, benchmarks stock `convex-test` vs `convex-sim`, restores stock, and cleans up the temporary directory.

### Running

```bash
pnpm build
pnpm bench:oss

# Quick subset check (merges updated entries into bench/oss-results.json)
node bench/oss-bench.mjs --repos rag,aggregate
```

### Methodology

- **Sequential execution:** One repository and one Vitest invocation run at a time so CPU cores are never contested across repos.
- **Iterations:** `1` warmup run + `3` timed runs per measurement; tables and charts report the **median** alongside full per-run sample arrays in [oss-results.json](./oss-results.json).
- **Full-Suite Wall Time (primary metric):** End-to-end wall-clock latency of `npx vitest run` measured with `performance.now()`. This includes Vitest startup, module transform, worker scheduling, and test execution, so it reflects the actual developer wait time.
- **Vitest `tests` Time (sum across test files):** The sum over test files of `endTime - startTime` from Vitest's JSON report (`--reporter=json`), which aggregates execution time across parallel worker threads/processes (and can therefore exceed wall time on multi-core runs). Reporting both wall time and JSON-report `tests` time separates framework/transform overhead from `convex-test` engine CPU time across Vitest 3, 4, and 5.
- **Heaviest hotspot file:** Each repo also benchmarks its single heaviest `convex-test` test file sequentially to show how much time `convex-sim` saves on database-intensive suites.
- **Older-baseline repos:** `get-convex/convex-helpers` (pinned `0.0.54`) and `get-convex/rate-limiter` (pinned `0.0.62`) are benchmarked against both their pinned version and stock `convex-test@0.0.76`. Both comparisons are recorded in [oss-results.json](./oss-results.json).

### Outputs

- `bench/oss-results.json` (raw samples, medians, `--typecheck` status, and pass/fail counts)

---

## 2. Scale & Memory Stress Suite (`pnpm bench`)

Runs 5 database-intensive workloads (`B1`-`B5`) comparing built `convex-sim` (`dist/index.js`) against stock `convex-test@0.0.76` with identical `schemaValidation: true` and `transactionLimits: true`.

### Running

```bash
pnpm build
pnpm bench
```

### Methodology

- **Iterations & statistics:** `1` warmup + `5` timed runs per workload. Tables report **median** along with **`min / max`** across the 5 samples (rather than a `p95` percentile, which is not meaningful at `N = 5`).
- **Node.js isolation:** Each engine and workload runs in its own isolated child process (`node --expose-gc`) so `globalThis.Convex`, V8 inline caches, and memory footprints never bleed across engines.
- **In-process `@edge-runtime/vm` execution:** `B1`, `B3`, and `B4` also run in-process inside separate `EdgeVM` instances (`EdgeRuntime === "edge-runtime"`, `typeof require === "undefined"`), exercising the same code path used by Vitest's `edge-runtime` environment.
- **Dual memory reporting (Retained V8 `heapUsed` + Isolated Post-GC `ΔRSS` / Peak RSS):** Each memory probe runs in an isolated subprocess with `--expose-gc`, forces `3x global.gc()` before and after while keeping live state reachable, and reports **both**:
  - **Retained V8 `heapUsed` (`ΔheapUsed` / post-GC `heapUsed`):** Measures live JS objects retained after GC. `convex-sim` is near parity with stock `convex-test` here (within ~1-2 MB, because B+Tree nodes trade a small amount of tree metadata against stock's object maps).
  - **Post-GC `ΔRSS` & Peak RSS:** Measures OS-committed resident pages. `convex-sim` is substantially lower on large read/query workloads (`B1`, `B5`) because avoiding full-table copies, sorts, and JSON roundtrips drastically reduces transient allocation spikes that expand V8's committed RSS.
- **Equivalence verification:** Every workload asserts deep strict equality on deterministic checksums across engines and runtimes.

### Outputs

- `bench/results.json` (raw samples, phase breakdowns, RSS and V8 heap probes, checksums)
- `bench/RESULTS.md` (human-readable report)
