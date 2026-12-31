# Defaults & Behavioral Differences

`convex-sim` is a drop-in replacement for `convex-test@0.0.76`. This document lists every configurable default and every intentional behavioral difference from stock `convex-test@0.0.76`.

---

## 1. Default Module Glob Resolution

When `convexTest(schema)` is called without an explicit `modules` argument, `convex-sim` resolves your project's `convex/` directory via Vite's `import.meta.glob`:

- **Published package (`dist/index.js`):** Uses `import.meta.glob(["../../../convex/**/*.*s", "/convex/**/*.*s"])`, covering both standard `node_modules/convex-sim/dist/index.js` layout and Vitest root-relative `/convex/` paths. This rewrite is applied automatically during `pnpm build` by [scripts/rewrite-dist-glob.mjs](https://github.com/filipemsilv4/convex-sim/blob/main/scripts/rewrite-dist-glob.mjs).
- **Vitest `server.deps.inline`:** Include `inline: ["convex-test", "convex-sim"]` in `vitest.config.ts` so Vite transforms `import.meta.glob` reliably across pnpm (which resolves `convex-test` symlinks to `convex-sim`), npm, yarn, and bun.
- **In-repo / source execution (`src/index.ts`):** Uses `import.meta.glob("../convex/**/*.*s")`.
- **Custom layouts or monorepos:** Pass an explicit `modules` map (`convexTest(schema, import.meta.glob("./convex/**/*.*s"))`) or use `defineTestApp({ schema, components }).defineModules(...)`.

---

## 2. Scheduler Auto-Arming on `snapshot().fork()`

| Creation path | Default `autoArmScheduler` | Behavior |
| --- | --- | --- |
| `convexTest(...)` / `createTest()` | `true` | Matches stock `convex-test`: scheduled functions arm timers immediately on commit. |
| `snapshot.fork()` | `false` | **Inert by default.** Pending scheduled jobs captured in the snapshot do not immediately arm timers on the fork, preventing timer storms when spawning dozens of forks from a seeded fixture. |

A forked instance's pending scheduled jobs execute as soon as you call `t.advanceTime()`, `t.drainScheduled()`, `t.finishAllScheduledFunctions()`, schedule a new job, or pass `{ autoArmScheduler: true }` to `snapshot.fork({ autoArmScheduler: true })`.

---

## 3. Virtual Clock Safety Guard (`maxSteps`)

Both `t.advanceTime(ms, options)` and `t.drainScheduled(options)` default to **`maxSteps: 10_000`**.

- If a self-rescheduling job chain executes more than `maxSteps` scheduled functions in a single call, `convex-sim` aborts with a descriptive error instead of hanging the test worker.
- `advanceTime()` tracks the real clock plus a virtual offset; use fake timers (`vi.useFakeTimers()`) when asserting exact 1 ms boundary timing.
- Override for legitimately long job chains:

```ts
await t.advanceTime(60_000, { maxSteps: 50_000 });
await t.drainScheduled({ maxSteps: 25_000 });
```

---

## 4. OCC Concurrency Mode (`serial` vs `t.race()`)

- **Normal calls (`t.query`, `t.mutation`, `t.action`, `t.run`):** Run in **`serial`** mode by default with zero read-interval tracking overhead, matching stock `convex-test` execution semantics.
- **Concurrent simulation (`t.race(candidates, options)`):** Opt-in deterministic OCC mode. Activates read-interval tracking across all registered components, runs each candidate against the immutable base snapshot `S0`, detects read/write interval collisions, and rebases disjoint mutations with strictly monotonic `commitTs` (`commitTs_B > commitTs_A`).
- **`t.race()` option defaults:**
  - `order`: `"declared"` (commits `A -> B` on the current instance; pass `"both"` to also evaluate `B -> A` on an isolated fork and return `result.reverse`).
  - `throwOnConflict`: `false` (records `OccConflictError` entries in `result.conflicts` and `result.results`; pass `true` to throw on the first conflict).

---

## 5. Transaction Limits Default

Matches stock `convex-test@0.0.76`:

- `convexTest(schema, modules)` and `convexTest({ schema, modules })` default to `transactionLimits: false`.
- Pass `transactionLimits: true` to enable Convex production transaction limits, or pass a `Partial<TransactionMetrics>` object to customize specific thresholds.
- Table counts (`1.0/count`) use B+Tree counts (`bytesRead: 0`).
- Note that filtered query read accounting (`.filter().collect()`, `.take()`, `.first()`, `.unique()`) intentionally matches `convex-local-backend` rather than stock `convex-test@0.0.76`; see Section 7 below.

---

## 6. `vectorSearch` Validation

- Undeclared vector indexes, empty vectors, and non-finite vector entries (`NaN`, `±Infinity`) are always rejected.
- When a stored document's vector length differs from the query vector length, `vectorSearch` throws a dimension-mismatch error (`Expected a vector with dimensions <N>, received <M>.`) unless the query vector matches the schema's declared `dimensions` (in which case only the mismatched document is skipped). When stored documents and the query vector share the same length, matching upstream `convex-test@0.0.76` conformance tests continues to succeed.

---

## 7. Intentional Bug Fixes & Differences vs Stock `convex-test@0.0.76`

In the cases below, stock `convex-test@0.0.76` diverges from real `convex-local-backend` or has known simulator bugs. `convex-sim` intentionally matches `convex-local-backend`. Core fidelity invariants are locked by both [tests/fidelity-matrix.test.ts](https://github.com/filipemsilv4/convex-sim/blob/main/tests/fidelity-matrix.test.ts) and the live differential oracle in [tests/oracle/differential.test.ts](https://github.com/filipemsilv4/convex-sim/blob/main/tests/oracle/differential.test.ts):

| # | Behavior | Stock `convex-test@0.0.76` | `convex-sim` (Matches `convex-local-backend`) |
| --- | --- | --- | --- |
| **1** | `.filter()` `$gt`/`$gte`/`$lt`/`$lte` | Uses JS `<` / `>` (wrong for heterogeneous types, `-0` vs `+0`, `NaN`, astral UTF-8) | Exact Convex 9-tag total order, `-0 < +0`, `NaN > +Infinity`, UTF-8 byte ordering |
| **2** | `.filter()` `$neg` (`q.neg(...)`) | Throws `not implemented` | Evaluates numeric negation accurately |
| **3** | `1.0/queryCleanup` & `1.0/count` | `queryCleanup` is a no-op (leaks open query streams) | Releases the query cursor immediately; subsequent `queryStreamNext` throws `Bad queryId` |
| **4** | `ctx.storage.getMetadata(id)` | Throws unimplemented syscall `1.0/storageGetMetadata` | Returns `{ storageId, sha256, size, contentType }` with lowercase hex `sha256` (while `_storage` stores base64 `sha256`), or `null` when missing |
| **5** | Search index schema checks | Silently scans undeclared search indexes and undeclared `filterFields` | Throws when the search index or any `eq` filter field is not declared in the schema |
| **6** | Rolled-back `ctx.scheduler.runAfter` / `runAt` | Arms `setTimeout` before commit; throwing mutations leak live timers | Stages scheduled jobs transactionally; rollback arms 0 timers |
| **7** | `ctx.scheduler.cancel(id)` on terminal jobs | Overwrites `"success"` / `"failed"` jobs to `"canceled"` | Preserves terminal `"success"` and `"failed"` states |
| **8** | Filtered query read metrics (`.filter().collect()` / `.take()` / `.first()` / `.unique()`) | Counts only matched/returned rows toward `documentsRead` and `bytesRead` | Counts every scanned document and its bytes toward `documentsRead` and `bytesRead` (matching `.paginate()` and `convex-local-backend`; queries near `transactionLimits` that pass on stock can throw here) |
| **9** | Action `ctx.storage.store(..., { sha256 })` verification | Ignores mismatched `sha256` option | Rejects when the computed SHA-256 does not match the provided `sha256` |
| **10** | Scheduled job `completedTime` field | Records `completedTime` only on `"failed"` jobs; omits it on `"success"` | Records `completedTime` on `"success"` and `"failed"` jobs (`"canceled"` jobs still omit it, unlike `convex-local-backend`) |
| **11** | Jobs made due by `vi.setSystemTime(...)` | Can remain stranded when draining scheduled functions | Drains cleanly on `finishAllScheduledFunctions()` |
| **12** | Long-delay timers (`> 2^31 - 1` ms / ~24.8 days) | Overflows Node/JS 32-bit `setTimeout` delay and fires immediately | Stays pending via timer chunking until the scheduled timestamp is actually reached |
| **13** | Own `"__proto__"` keys on documents and objects | Mutates object prototypes or drops own `"__proto__"` fields during serialization | Preserves own `"__proto__"` properties safely via `Object.defineProperty` without prototype pollution |
| **14** | `endCursor` pagination when the row at `endCursor` is deleted | Sets `isDone: true` and `continueCursor: "_end_cursor"` even when later rows exist | Preserves `isDone: false` and `continueCursor: endCursor` (matching `convex-local-backend`) |
| **15** | `NaN` `_creationTime` index ordering | Falls through to `_id` tie-breaking cleanly | Falls through to `_id` tie-breaking instead of colliding in secondary and `by_creation_time` comparators |
| **16** | Generated `_id` counter scope | Uses one shared counter across all tables | Uses one counter per table (starting at `10000` per table) for bounded ID pooling and O(1) lookup |
| **17** | Sparse arrays (`[1, , 2]`) in values | Serializes empty holes as `null` | Rejects sparse array holes as unsupported `undefined` values |
| **18** | Action `ctx.vectorSearch` transaction isolation | Reads uncommitted writes from unrelated concurrent transactions | Reads committed state only unless invoked inside an active transaction on the same instance (`t.action` nested inside `t.run` still sees the caller's writes; detached actions outliving `t.run` see committed state only) |

---

## 8. Search & Vector Scoring Baselines

- **Full-text search (`withSearchIndex`):** Validates declared index names and `filterFields`, enforces Convex search limits, and performs deterministic token matching/scoring in memory. It does not embed Tantivy, so exact BM25 tie-breaking scores may differ from production.
- **Vector search (`ctx.vectorSearch`):** Validates declared index names and vector dimensions (not `filterFields`) and computes deterministic `Float32` cosine similarity in memory. It does not run an approximate nearest-neighbor index.
