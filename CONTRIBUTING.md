# Contributing to `convex-sim`

Thank you for your interest in `convex-sim`!

## Ground Rules

1. **Apache-2.0 license boundary:** Do not copy or link code from `get-convex/convex-backend` (`FSL-1.1-Apache-2.0`). We use the precompiled `convex-local-backend` binary strictly as an out-of-process black-box differential test oracle.
2. **Upstream conformance first:** Every change must pass 100% of the synced `convex/convex-test` conformance suite (`convex/`) on both `node` and `edge-runtime`, plus the SDK surface-parity test, drop-in compatibility tests, upstream hash check, and differential oracle tests.
3. **Verify claims with data:** Any performance claim or optimization must include reproducible numbers from `pnpm bench` (median, `min / max`, post-GC `ΔRSS`, and retained V8 `heapUsed` across Node.js and in-process `@edge-runtime/vm`) or `pnpm bench:oss` (full-suite wall time and worker-sum `tests` time on pinned `get-convex/*` repos).
4. **No `new Function` / `eval`:** Validators and query helpers must stay CSP-safe for `@edge-runtime/vm`.

## Local Development

```sh
pnpm install
pnpm run verify:upstream
pnpm typecheck
pnpm build
pnpm test
```

### Running the Differential Oracle

Point `CONVEX_ORACLE_BIN` at a `convex-local-backend` binary (or let the harness auto-detect `~/.cache/convex/binaries/`):

```sh
CONVEX_ORACLE=1 pnpm test:oracle
```

### Verifying & Syncing Upstream Conformance Tests

Check that every file under `convex/` matches its recorded hash in `UPSTREAM.json` (read-only CI check):

```sh
pnpm run verify:upstream
# or directly:
node scripts/sync-upstream.mjs --verify
```

Re-sync pristine upstream files from the pinned `convex/convex-test` commit (or a local checkout with `--local-upstream <path>`):

```sh
pnpm sync-upstream
```

### Running Benchmarks

```sh
# Scale & memory stress suite (regenerates bench/results.json and bench/RESULTS.md)
pnpm build && pnpm bench

# Official 8-repo get-convex/* drop-in suite (regenerates bench/oss-results.json)
pnpm build && pnpm bench:oss

# Quick subset of official repos
node bench/oss-bench.mjs --repos rag,aggregate
```

See [bench/README.md](./bench/README.md) for full benchmark methodology.

## Versioning

`convex-sim` tracks the targeted `convex` SDK minor release directly in its version number (`<convexMajor>.<convexMinor>.<ourPatch>`):

- `MAJOR.MINOR` matches the targeted `convex` SDK minor release (e.g. `1.52.x` for `convex@1.52`).
- `PATCH` increments for `convex-sim` fixes and upstream `convex-test` conformance updates.
- `UPSTREAM.json` pins the exact `convex`, `convex-test`, and `convex-local-backend` commits/tags verified by CI, and releases publish matching `convex-<major>.<minor>` and `compat-convex-test-<version>` npm dist-tags.
