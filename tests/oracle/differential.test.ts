import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "../../src/index.js";
import schema from "./fixtures/convex/schema.js";
import * as oracleModule from "./fixtures/convex/oracle.js";

const INSTANCE_NAME = "convex-sim-oracle";
const INSTANCE_SECRET =
  "4361726e697461732c206c69746572616c6c79206d65616e696e6720226c6974";

function findOracleBinary(): string | null {
  if (process.env.CONVEX_ORACLE_BIN) {
    if (fs.existsSync(process.env.CONVEX_ORACLE_BIN)) {
      return process.env.CONVEX_ORACLE_BIN;
    }
    throw new Error(
      `CONVEX_ORACLE_BIN does not exist: ${process.env.CONVEX_ORACLE_BIN}`,
    );
  }
  const cacheDir = path.join(os.homedir(), ".cache", "convex", "binaries");
  if (!fs.existsSync(cacheDir)) {
    return null;
  }
  const entries = fs
    .readdirSync(cacheDir)
    .map((name) => path.join(cacheDir, name, "convex-local-backend"))
    .filter((bin) => fs.existsSync(bin))
    .sort()
    .reverse();
  return entries[0] ?? null;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Could not allocate free port")));
        return;
      }
      const port = addr.port;
      server.close(() => resolve(port));
    });
  });
}

async function waitForBackendReady(url: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/version`);
      if (res.ok) {
        return;
      }
    } catch {
      void 0;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`convex-local-backend failed to become ready at ${url}`);
}

function canonicalize(value: unknown): unknown {
  if (value === undefined) return { $t: "undefined" };
  if (value === null) return null;
  if (typeof value === "bigint") return { $t: "bigint", v: value.toString() };
  if (typeof value === "number") {
    if (Number.isNaN(value)) return { $t: "nan" };
    if (Object.is(value, -0)) return { $t: "-0" };
    if (!Number.isFinite(value)) return { $t: "inf", v: value > 0 ? "+" : "-" };
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return { $t: "bytes", v: Array.from(new Uint8Array(value)) };
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = canonicalize((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

const oracleEnabled = process.env.CONVEX_ORACLE === "1";

describe.skipIf(!oracleEnabled)(
  "black-box differential correctness oracle vs real convex-local-backend",
  () => {
    let backendProc: ChildProcess | null = null;
    let tmpDir: string | null = null;
    let client: ConvexHttpClient;
    let sim: ReturnType<typeof convexTest>;

    const qRef = (name: string) =>
      makeFunctionReference<"query", any, any>(`oracle:${name}`);
    const mRef = (name: string) =>
      makeFunctionReference<"mutation", any, any>(`oracle:${name}`);
    const aRef = (name: string) =>
      makeFunctionReference<"action", any, any>(`oracle:${name}`);

    beforeAll(async () => {
      const binary = findOracleBinary();
      if (!binary) {
        throw new Error(
          "No convex-local-backend binary found. Set CONVEX_ORACLE_BIN or cache it under ~/.cache/convex/binaries/.",
        );
      }

      const [port, sitePort] = await Promise.all([
        getFreePort(),
        getFreePort(),
      ]);
      const url = `http://127.0.0.1:${port}`;
      const siteUrl = `http://127.0.0.1:${sitePort}`;

      const adminKey = execFileSync(
        binary,
        [
          "keygen",
          "admin-key",
          "--instance-name",
          INSTANCE_NAME,
          "--instance-secret",
          INSTANCE_SECRET,
        ],
        { encoding: "utf8" },
      ).trim();

      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "convex-sim-oracle-"));
      const fixtureConvexDir = path.resolve(
        path.dirname(new URL(import.meta.url).pathname),
        "fixtures",
        "convex",
      );
      fs.cpSync(fixtureConvexDir, path.join(tmpDir, "convex"), {
        recursive: true,
      });

      const repoRoot = path.resolve(
        path.dirname(new URL(import.meta.url).pathname),
        "..",
        "..",
      );
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          name: "oracle-fixture",
          type: "module",
          dependencies: { convex: "^1.52.0" },
        }),
      );
      fs.symlinkSync(
        path.join(repoRoot, "node_modules"),
        path.join(tmpDir, "node_modules"),
        "dir",
      );

      const dbFile = path.join(tmpDir, "backend.sqlite3");
      const storageDir = path.join(tmpDir, "storage");
      fs.mkdirSync(storageDir, { recursive: true });

      backendProc = spawn(
        binary,
        [
          "--interface",
          "127.0.0.1",
          "--port",
          String(port),
          "--site-proxy-port",
          String(sitePort),
          "--convex-origin",
          url,
          "--convex-site",
          siteUrl,
          "--instance-name",
          INSTANCE_NAME,
          "--instance-secret",
          INSTANCE_SECRET,
          "--local-storage",
          storageDir,
          "--disable-beacon",
          dbFile,
        ],
        {
          cwd: tmpDir,
          stdio: "pipe",
        },
      );

      await waitForBackendReady(url);

      const convexBin = path.join(repoRoot, "node_modules", ".bin", "convex");
      execFileSync(
        convexBin,
        ["deploy", "--typecheck", "disable", "--codegen", "disable"],
        {
          cwd: tmpDir,
          env: {
            ...process.env,
            CONVEX_SELF_HOSTED_URL: url,
            CONVEX_SELF_HOSTED_ADMIN_KEY: adminKey,
          },
          stdio: "pipe",
        },
      );

      client = new ConvexHttpClient(url);
      sim = convexTest(schema, {
        "./convex/_generated/api.js": async () => ({}),
        "./convex/oracle.js": async () => oracleModule,
      });
    }, 60_000);

    afterAll(async () => {
      sim?.dispose();
      if (backendProc) {
        const proc = backendProc;
        backendProc = null;
        if (proc.exitCode === null) {
          proc.kill("SIGTERM");
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              if (proc.exitCode === null) {
                proc.kill("SIGKILL");
              }
              resolve();
            }, 3_000);
            proc.once("exit", () => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
      }
      if (tmpDir) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        tmpDir = null;
      }
    });

    test("Fidelity 1: .filter() $lt/$lte/$gt/$gte total order matches real convex-local-backend", async () => {
      await Promise.all([
        sim.mutation(mRef("fidelity1_seed"), {}),
        client.mutation(mRef("fidelity1_seed"), {}),
      ]);

      const [simRes, realRes] = await Promise.all([
        sim.query(qRef("fidelity1_query"), {}),
        client.query(qRef("fidelity1_query"), {}),
      ]);

      expect(simRes).toEqual(realRes);
    });

    test("Fidelity 2: .filter() $neg operator matches real convex-local-backend", async () => {
      await Promise.all([
        sim.mutation(mRef("fidelity2_seed"), {}),
        client.mutation(mRef("fidelity2_seed"), {}),
      ]);

      const [simRes, realRes] = await Promise.all([
        sim.query(qRef("fidelity2_query"), {}),
        client.query(qRef("fidelity2_query"), {}),
      ]);

      expect(simRes).toEqual(realRes);
    });

    test("Fidelity 3: 1.0/queryCleanup and 1.0/count match real convex-local-backend", async () => {
      await Promise.all([
        sim.mutation(mRef("fidelity2_seed"), {}),
        client.mutation(mRef("fidelity2_seed"), {}),
      ]);

      const [simRes, realRes] = await Promise.all([
        sim.query(qRef("fidelity3_queryCleanupAndCount"), {}),
        client.query(qRef("fidelity3_queryCleanupAndCount"), {}),
      ]);

      expect(simRes).toEqual(realRes);
    });

    test("Fidelity 4: ctx.storage.getMetadata(id) matches real convex-local-backend", async () => {
      const [simRes, realRes] = await Promise.all([
        sim.action(aRef("fidelity4_storageGetMetadata"), {}),
        client.action(aRef("fidelity4_storageGetMetadata"), {}),
      ]);

      expect(simRes).toEqual(realRes);
    });

    test("Fidelity 5: search index schema validation matches real convex-local-backend", async () => {
      await Promise.all([
        sim.mutation(mRef("fidelity5_seedArticles"), {}),
        client.mutation(mRef("fidelity5_seedArticles"), {}),
      ]);

      await expect(
        sim.query(qRef("fidelity5_undeclaredSearchIndex"), {}),
      ).rejects.toThrow(/nonexistent_index/);
      await expect(
        client.query(qRef("fidelity5_undeclaredSearchIndex"), {}),
      ).rejects.toThrow(/nonexistent_index/);

      await expect(
        sim.query(qRef("fidelity5_undeclaredFilterField"), {}),
      ).rejects.toThrow(/author/);
      await expect(
        client.query(qRef("fidelity5_undeclaredFilterField"), {}),
      ).rejects.toThrow(/author/);
    });

    test("Fidelity 6: rollback of scheduled function in throwing mutation matches real convex-local-backend", async () => {
      await Promise.all([
        sim.mutation(mRef("clearLogs"), {}),
        client.mutation(mRef("clearLogs"), {}),
      ]);

      await expect(
        sim.mutation(mRef("fidelity6_scheduleAndThrow"), {}),
      ).rejects.toThrow(/rollback-triggered/);
      await expect(
        client.mutation(mRef("fidelity6_scheduleAndThrow"), {}),
      ).rejects.toThrow(/rollback-triggered/);

      await sim.drainScheduled();
      await new Promise((r) => setTimeout(r, 300));

      const [simLogs, realLogs] = await Promise.all([
        sim.query(qRef("listLogs"), {}),
        client.query(qRef("listLogs"), {}),
      ]);
      expect(simLogs).toEqual([]);
      expect(realLogs).toEqual([]);
    });

    test("Fidelity 7: cancel_job on terminal (success/failed) jobs matches real convex-local-backend", async () => {
      const [simIds, realIds] = await Promise.all([
        sim.mutation(mRef("fidelity7_scheduleJobs"), {}),
        client.mutation(mRef("fidelity7_scheduleJobs"), {}),
      ]);

      await sim.drainScheduled();
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const st = await client.query(qRef("fidelity7_getJobStates"), realIds);
        if (
          st.ok !== "pending" &&
          st.ok !== "inProgress" &&
          st.fail !== "pending" &&
          st.fail !== "inProgress"
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }

      await Promise.all([
        sim.mutation(mRef("fidelity7_cancelJobs"), simIds),
        client.mutation(mRef("fidelity7_cancelJobs"), realIds),
      ]);

      const [simStates, realStates] = await Promise.all([
        sim.query(qRef("fidelity7_getJobStates"), simIds),
        client.query(qRef("fidelity7_getJobStates"), realIds),
      ]);

      expect(simStates).toEqual(realStates);
      expect(simStates).toEqual({ ok: "success", fail: "failed" });
    });

    test("Fidelity 8: Promise.all interleaving runQuery/runMutation with parent db ops matches real convex-local-backend", async () => {
      const [simMutRes, realMutRes] = await Promise.all([
        sim.mutation(mRef("fidelity8_promiseAllMutationInterleave"), {}),
        client.mutation(mRef("fidelity8_promiseAllMutationInterleave"), {}),
      ]);

      expect(simMutRes).toEqual(realMutRes);
      expect(simMutRes.finalLogs).toContain("seed");
      expect(simMutRes.finalLogs).toContain("child-ok");
      expect(simMutRes.finalLogs).toContain("parent-ok");
      expect(simMutRes.finalLogs).toContain("parent-survived");
      expect(simMutRes.finalLogs).not.toContain("child-rolled-back");

      const [simQueryRes, realQueryRes] = await Promise.all([
        sim.query(qRef("fidelity8_promiseAllQueryInterleave"), {}),
        client.query(qRef("fidelity8_promiseAllQueryInterleave"), {}),
      ]);

      expect(simQueryRes).toEqual(realQueryRes);
    });

    test("fast-check randomized differential fuzzing: mutations, heterogeneous index ranges, .filter(), and .paginate()", async () => {
      const heterogeneousValueArb: fc.Arbitrary<{
        hasVal: boolean;
        val?: any;
      }> = fc.oneof(
        fc.constant({ hasVal: false }),
        fc.constant({ hasVal: true, val: null }),
        fc.bigInt({ min: -1000n, max: 1000n }).map((v) => ({
          hasVal: true,
          val: v,
        })),
        fc.constant({ hasVal: true, val: -0 }),
        fc.constant({ hasVal: true, val: 0 }),
        fc.constant({ hasVal: true, val: Number.NaN }),
        fc
          .double({ min: -100, max: 100, noNaN: true, noDefaultInfinity: true })
          .map((v) => ({ hasVal: true, val: v })),
        fc.boolean().map((v) => ({ hasVal: true, val: v })),
        fc
          .constantFrom(
            "",
            "a",
            "b",
            "z",
            "\uE000",
            "\u{10000}",
            "\u{1F680}",
            "a\u{10000}",
            "a\uE000",
          )
          .map((v) => ({ hasVal: true, val: v })),
        fc
          .uint8Array({ minLength: 0, maxLength: 4 })
          .map((arr) => ({ hasVal: true, val: arr.slice().buffer })),
        fc
          .record({
            n: fc.integer({ min: -5, max: 5 }),
            s: fc.constantFrom("x", "y"),
          })
          .map((v) => ({ hasVal: true, val: v })),
      );

      const groupArb = fc.constantFrom("g1", "g2");
      const keyPool = ["k0", "k1", "k2", "k3", "k4", "k5", "k6", "k7"];
      const keyArb = fc.constantFrom(...keyPool);

      const opArb = fc.oneof(
        fc
          .record({
            key: keyArb,
            group: groupArb,
            rank: heterogeneousValueArb,
            num: fc.integer({ min: -10, max: 10 }),
            payload: heterogeneousValueArb,
          })
          .map((r) => ({
            kind: "insert",
            key: r.key,
            group: r.group,
            hasRank: r.rank.hasVal,
            ...(r.rank.hasVal ? { rank: r.rank.val } : {}),
            num: r.num,
            hasPayload: r.payload.hasVal,
            ...(r.payload.hasVal ? { payload: r.payload.val } : {}),
          })),
        fc
          .record({
            key: keyArb,
            num: fc.integer({ min: -10, max: 10 }),
            setRank: fc.boolean(),
            rank: heterogeneousValueArb,
          })
          .map((r) => ({
            kind: "patch",
            key: r.key,
            num: r.num,
            setRank: r.setRank,
            hasRank: r.rank.hasVal,
            ...(r.rank.hasVal ? { rank: r.rank.val } : {}),
          })),
        fc
          .record({
            key: keyArb,
            group: groupArb,
            rank: heterogeneousValueArb,
            num: fc.integer({ min: -10, max: 10 }),
            payload: heterogeneousValueArb,
          })
          .map((r) => ({
            kind: "replace",
            key: r.key,
            group: r.group,
            hasRank: r.rank.hasVal,
            ...(r.rank.hasVal ? { rank: r.rank.val } : {}),
            num: r.num,
            hasPayload: r.payload.hasVal,
            ...(r.payload.hasVal ? { payload: r.payload.val } : {}),
          })),
        fc.record({ key: keyArb }).map((r) => ({
          kind: "delete",
          key: r.key,
        })),
      );

      const querySpecArb = fc.record({
        group: groupArb,
        order: fc.constantFrom("asc" as const, "desc" as const),
        lowerOp: fc.option(fc.constantFrom("gt" as const, "gte" as const), {
          nil: undefined,
        }),
        lower: heterogeneousValueArb,
        upperOp: fc.option(fc.constantFrom("lt" as const, "lte" as const), {
          nil: undefined,
        }),
        upper: heterogeneousValueArb,
        filterOp: fc.option(
          fc.constantFrom("lt" as const, "gt" as const, "negLt" as const),
          { nil: undefined },
        ),
        filterVal: heterogeneousValueArb,
        negCutoff: fc.integer({ min: -10, max: 10 }),
        pageSize: fc.integer({ min: 1, max: 4 }),
      });

      await fc.assert(
        fc.asyncProperty(
          fc.array(opArb, { minLength: 3, maxLength: 16 }),
          fc.array(querySpecArb, { minLength: 2, maxLength: 5 }),
          async (ops, queries) => {
            const usedKeys = new Set<string>();
            const dedupedOps = ops.map((op, idx) =>
              op.kind === "insert"
                ? {
                    ...op,
                    key: usedKeys.has(op.key)
                      ? `u_${idx}`
                      : (usedKeys.add(op.key), op.key),
                  }
                : op,
            );

            await Promise.all([
              sim.mutation(mRef("fuzz_reset"), {}),
              client.mutation(mRef("fuzz_reset"), {}),
            ]);

            await Promise.all([
              sim.mutation(mRef("fuzz_applyBatch"), { ops: dedupedOps }),
              client.mutation(mRef("fuzz_applyBatch"), { ops: dedupedOps }),
            ]);

            for (const q of queries) {
              const args: Record<string, any> = {
                group: q.group,
                order: q.order,
              };
              if (q.lowerOp) {
                args.lowerOp = q.lowerOp;
                args.hasLowerVal = q.lower.hasVal;
                if (q.lower.hasVal) args.lowerVal = q.lower.val;
              }
              if (q.upperOp) {
                args.upperOp = q.upperOp;
                args.hasUpperVal = q.upper.hasVal;
                if (q.upper.hasVal) args.upperVal = q.upper.val;
              }
              if (q.filterOp) {
                args.filterOp = q.filterOp;
                if (q.filterOp === "negLt") {
                  args.hasFilterVal = true;
                  args.filterVal = q.negCutoff;
                } else {
                  args.hasFilterVal = q.filterVal.hasVal;
                  if (q.filterVal.hasVal) args.filterVal = q.filterVal.val;
                }
              }

              const [simRows, realRows] = await Promise.all([
                sim.query(qRef("fuzz_queryIndex"), args),
                client.query(qRef("fuzz_queryIndex"), args),
              ]);
              expect(canonicalize(simRows)).toEqual(canonicalize(realRows));

              const collectPages = async (
                runQuery: (a: any) => Promise<any>,
              ): Promise<string[][]> => {
                const pages: string[][] = [];
                let cursor: string | null = null;
                for (let step = 0; step < 30; step++) {
                  const res = await runQuery({
                    group: q.group,
                    order: q.order,
                    pageSize: q.pageSize,
                    cursor,
                  });
                  pages.push(res.keys);
                  if (res.isDone) break;
                  cursor = res.continueCursor;
                }
                return pages;
              };

              const [simPages, realPages] = await Promise.all([
                collectPages((a) => sim.query(qRef("fuzz_paginateAll"), a)),
                collectPages((a) => client.query(qRef("fuzz_paginateAll"), a)),
              ]);
              expect(simPages.filter((p) => p.length > 0)).toEqual(
                realPages.filter((p) => p.length > 0),
              );
              expect(simPages.flat()).toEqual(realPages.flat());
            }
          },
        ),
        { numRuns: 25, seed: 20261225 },
      );
    }, 90_000);
  },
);
