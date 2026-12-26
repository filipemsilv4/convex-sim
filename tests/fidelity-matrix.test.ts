import { afterEach, describe, expect, test, vi } from "vitest";
import { defineSchema, defineTable, internalMutationGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest as simTest } from "../src/index.js";
import { convexTest as stockTest } from "convex-test";

const schema = defineSchema({
  values: defineTable({
    label: v.string(),
    val: v.optional(v.any()),
  }),
  nums: defineTable({
    x: v.number(),
  }),
  articles: defineTable({
    title: v.string(),
    category: v.string(),
    author: v.string(),
  }).searchIndex("search_title", {
    searchField: "title",
    filterFields: ["category"],
  }),
  vectors: defineTable({
    label: v.string(),
    embedding: v.array(v.number()),
  }).vectorIndex("by_embedding", {
    vectorField: "embedding",
    dimensions: 4,
  }),
  logs: defineTable({
    msg: v.string(),
  }),
});

let simRunCount = 0;

function makeModules(onJobRun: () => void) {
  const jobsModule = {
    noopJob: internalMutationGeneric({
      args: { msg: v.string() },
      handler: async (ctx, { msg }) => {
        onJobRun();
        await ctx.db.insert("logs", { msg });
      },
    }),
    failingJob: internalMutationGeneric({
      args: {},
      handler: async () => {
        throw new Error("intentional-job-failure");
      },
    }),
  };

  return {
    "./convex/_generated/api.js": async () => ({}),
    "./convex/jobs.js": async () => jobsModule,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("fidelity matrix: 7 stock convex-test@0.0.76 bugs fixed in convex-sim", () => {
  test("1. .filter() $gt/$gte/$lt/$lte uses Convex total order (heterogeneous, -0/+0, NaN, null/undefined, astral UTF-8)", async () => {
    const seed = async (ctx: any) => {
      await ctx.db.insert("values", { label: "undef", val: undefined });
      await ctx.db.insert("values", { label: "null", val: null });
      await ctx.db.insert("values", { label: "neg5", val: -5 });
      await ctx.db.insert("values", { label: "neg0", val: -0 });
      await ctx.db.insert("values", { label: "pos0", val: 0 });
      await ctx.db.insert("values", { label: "nan", val: Number.NaN });
      await ctx.db.insert("values", { label: "boolFalse", val: false });
      await ctx.db.insert("values", { label: "pua", val: "\uE000" });
      await ctx.db.insert("values", { label: "astral", val: "\u{10000}" });
    };

    const runChecks = async (t: any) => {
      await t.run(seed);
      return await t.query(async (ctx: any) => {
        const ltNeg5 = await ctx.db
          .query("values")
          .filter((q: any) => q.lt(q.field("val"), -5))
          .collect();
        const ltPos0 = await ctx.db
          .query("values")
          .filter((q: any) => q.lt(q.field("val"), 0))
          .collect();
        const gtInf = await ctx.db
          .query("values")
          .filter((q: any) => q.gt(q.field("val"), Number.POSITIVE_INFINITY))
          .collect();
        const gtPua = await ctx.db
          .query("values")
          .filter((q: any) => q.gt(q.field("val"), "\uE000"))
          .collect();
        return {
          ltNeg5: ltNeg5.map((d: any) => d.label),
          ltPos0: ltPos0.map((d: any) => d.label),
          gtInf: gtInf.map((d: any) => d.label),
          gtPua: gtPua.map((d: any) => d.label),
        };
      });
    };

    const sim = simTest(schema, makeModules(() => {}));
    const stock = stockTest(schema, makeModules(() => {}));
    try {
      const simRes = await runChecks(sim);
      const stockRes = await runChecks(stock);

      expect(simRes.ltNeg5).toEqual(["undef", "null"]);
      expect(simRes.ltPos0).toEqual(["undef", "null", "neg5", "neg0"]);
      expect(simRes.gtInf).toEqual(["nan", "boolFalse", "pua", "astral"]);
      expect(simRes.gtPua).toEqual(["astral"]);

      expect(stockRes.ltNeg5).toEqual([]);
      expect(stockRes.ltPos0).not.toContain("neg0");
      expect(stockRes.gtInf).toEqual([]);
      expect(stockRes.gtPua).toEqual([]);
    } finally {
      sim.dispose();
    }
  });

  test("2. .filter() $neg operator works in convex-sim and throws 'not implemented' in stock convex-test", async () => {
    const sim = simTest(schema, makeModules(() => {}));
    const stock = stockTest(schema, makeModules(() => {}));

    try {
      await sim.run(async (ctx) => {
        await ctx.db.insert("nums", { x: 5 });
        await ctx.db.insert("nums", { x: -3 });
      });
      await stock.run(async (ctx) => {
        await ctx.db.insert("nums", { x: 5 });
        await ctx.db.insert("nums", { x: -3 });
      });

      const simRes = await sim.query(async (ctx) =>
        ctx.db
          .query("nums")
          .filter((q) => q.eq(q.neg(q.field("x")), -5))
          .collect(),
      );
      expect(simRes.map((d) => d.x)).toEqual([5]);

      await expect(
        stock.query(async (ctx) =>
          ctx.db
            .query("nums")
            .filter((q) => q.eq(q.neg(q.field("x")), -5))
            .collect(),
        ),
      ).rejects.toThrow(/not implemented/i);
    } finally {
      sim.dispose();
    }
  });

  test("3. 1.0/queryCleanup closes iterators and 1.0/count returns exact count without leaking", async () => {
    const sim = simTest(schema, makeModules(() => {}));
    try {
      await sim.run(async (ctx) => {
        await ctx.db.insert("nums", { x: 1 });
        await ctx.db.insert("nums", { x: 2 });
        await ctx.db.insert("nums", { x: 3 });
      });

      const simCheck = await sim.query(async () => {
        const Convex = (globalThis as any).Convex;
        const count = JSON.parse(
          await Convex.asyncSyscall(
            "1.0/count",
            JSON.stringify({ table: "nums" }),
          ),
        );
        const { queryId } = JSON.parse(
          Convex.syscall(
            "1.0/queryStream",
            JSON.stringify({
              query: {
                source: {
                  type: "FullTableScan",
                  tableName: "nums",
                  order: "asc",
                },
                operators: [],
              },
            }),
          ),
        );
        Convex.syscall("1.0/queryCleanup", JSON.stringify({ queryId }));
        let nextAfterCleanupError: string | null = null;
        try {
          await Convex.asyncSyscall(
            "1.0/queryStreamNext",
            JSON.stringify({ queryId }),
          );
        } catch (err) {
          nextAfterCleanupError = (err as Error).message;
        }
        return { count, nextAfterCleanupError };
      });

      expect(simCheck.count).toBe(3);
      expect(simCheck.nextAfterCleanupError).toMatch(/Bad queryId/i);
    } finally {
      sim.dispose();
    }

    const stock = stockTest(schema, makeModules(() => {}));
    await stock.run(async (ctx) => {
      await ctx.db.insert("nums", { x: 1 });
      await ctx.db.insert("nums", { x: 2 });
      await ctx.db.insert("nums", { x: 3 });
    });

    const stockCheck = await stock.query(async () => {
      const Convex = (globalThis as any).Convex;
      const count = JSON.parse(
        await Convex.asyncSyscall(
          "1.0/count",
          JSON.stringify({ table: "nums" }),
        ),
      );
      const { queryId } = JSON.parse(
        Convex.syscall(
          "1.0/queryStream",
          JSON.stringify({
            query: {
              source: {
                type: "FullTableScan",
                tableName: "nums",
                order: "asc",
              },
              operators: [],
            },
          }),
        ),
      );
      Convex.syscall("1.0/queryCleanup", JSON.stringify({ queryId }));
      const leakedRow = JSON.parse(
        await Convex.asyncSyscall(
          "1.0/queryStreamNext",
          JSON.stringify({ queryId }),
        ),
      );
      return { count, leakedRow };
    });

    expect(stockCheck.count).toBe(3);
    expect(stockCheck.leakedRow.done).toBe(false);
    expect(stockCheck.leakedRow.value.x).toBe(1);
  });

  test("4. ctx.storage.getMetadata(id) works in convex-sim and throws unimplemented syscall in stock convex-test", async () => {
    const sim = simTest(schema, makeModules(() => {}));
    const stock = stockTest(schema, makeModules(() => {}));

    try {
      const payload = new Blob(["hello metadata"], { type: "text/plain" });

      const simId = await sim.run(async (ctx) => ctx.storage.store(payload));
      const simMeta = await sim.query(async (ctx) =>
        ctx.storage.getMetadata(simId),
      );
      const simSysDoc = await sim.query(async (ctx) =>
        ctx.db.system.get("_storage", simId),
      );

      expect(simMeta).not.toBeNull();
      expect(simMeta!.storageId).toBe(simId);
      expect(simMeta!.contentType).toBe("text/plain");
      expect(simMeta!.size).toBe(14);
      expect(simMeta!.sha256).toMatch(/^[0-9a-f]{64}$/);

      expect(simSysDoc).toMatchObject({
        _id: simId,
        contentType: "text/plain",
        size: 14,
      });
      expect(typeof simSysDoc!.sha256).toBe("string");
      expect(typeof simSysDoc!._creationTime).toBe("number");

      expect(
        await sim.query(async (ctx) =>
          ctx.storage.getMetadata("000000000000000000000000_storage" as any),
        ),
      ).toBeNull();

      const stockId = await stock.run(async (ctx) =>
        ctx.storage.store(payload),
      );
      await expect(
        stock.query(async (ctx) => ctx.storage.getMetadata(stockId)),
      ).rejects.toThrow(/1\.0\/storageGetMetadata/);
    } finally {
      sim.dispose();
    }
  });

  test("5. search index schema validation rejects undeclared search index and undeclared filterField", async () => {
    const sim = simTest(schema, makeModules(() => {}));
    const stock = stockTest(schema, makeModules(() => {}));

    try {
      const seed = async (ctx: any) => {
        await ctx.db.insert("articles", {
          title: "hello world",
          category: "tech",
          author: "alice",
        });
      };
      await sim.run(seed);
      await stock.run(seed);

      await expect(
        sim.query(async (ctx) =>
          ctx.db
            .query("articles")
            .withSearchIndex("nonexistent_index" as any, (q: any) =>
              q.search("title", "hello"),
            )
            .collect(),
        ),
      ).rejects.toThrow(/not declared in the schema/i);

      const stockUndeclaredIdx = await stock.query(async (ctx) =>
        ctx.db
          .query("articles")
          .withSearchIndex("nonexistent_index" as any, (q: any) =>
            q.search("title", "hello"),
          )
          .collect(),
      );
      expect(stockUndeclaredIdx).toHaveLength(1);

      await expect(
        sim.query(async (ctx) =>
          ctx.db
            .query("articles")
            .withSearchIndex("search_title", (q: any) =>
              q.search("title", "hello").eq("author", "alice"),
            )
            .collect(),
        ),
      ).rejects.toThrow(/not in filterFields/i);

      const stockUndeclaredFilter = await stock.query(async (ctx) =>
        ctx.db
          .query("articles")
          .withSearchIndex("search_title", (q: any) =>
            q.search("title", "hello").eq("author", "alice"),
          )
          .collect(),
      );
      expect(stockUndeclaredFilter).toHaveLength(1);
    } finally {
      sim.dispose();
    }
  });

  test("6. rollback timer leak in 1.0/schedule: throwing mutation leaks timer in stock, rolls back atomically in convex-sim", async () => {
    vi.useFakeTimers();
    simRunCount = 0;

    const sim = simTest(schema, makeModules(() => {
      simRunCount += 1;
    }));
    const stock = stockTest(schema, makeModules(() => {}));

    try {
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

      setTimeoutSpy.mockClear();
      await expect(
        sim.mutation(async (ctx) => {
          await ctx.scheduler.runAfter(0, "jobs:noopJob" as any, {
            msg: "rolled-back",
          });
          throw new Error("abort-tx");
        }),
      ).rejects.toThrow("abort-tx");
      const simTimersArmed = setTimeoutSpy.mock.calls.length;
      expect(simTimersArmed).toBe(0);

      await sim.finishAllScheduledFunctions(vi.runAllTimers);
      expect(simRunCount).toBe(0);
      expect(
        await sim.query(async (ctx) => ctx.db.query("logs").collect()),
      ).toEqual([]);

      setTimeoutSpy.mockClear();
      await expect(
        stock.mutation(async (ctx) => {
          await ctx.scheduler.runAfter(0, "jobs:noopJob" as any, {
            msg: "rolled-back",
          });
          throw new Error("abort-tx");
        }),
      ).rejects.toThrow("abort-tx");
      const stockTimersArmed = setTimeoutSpy.mock.calls.length;
      expect(stockTimersArmed).toBeGreaterThan(0);

      await stock.finishAllScheduledFunctions(vi.runAllTimers);
    } finally {
      sim.dispose();
    }
  });

  test("7. cancel_job on terminal job (success/failed) preserves terminal state in convex-sim, overwrites to canceled in stock", async () => {
    vi.useFakeTimers();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const sim = simTest(schema, makeModules(() => {}));
    const stock = stockTest(schema, makeModules(() => {}));

    try {
      const runScenario = async (t: any) => {
        const { okId, failId } = await t.mutation(async (ctx: any) => {
          const okId = await ctx.scheduler.runAfter(
            0,
            "jobs:noopJob" as any,
            { msg: "ok" },
          );
          const failId = await ctx.scheduler.runAfter(
            0,
            "jobs:failingJob" as any,
            {},
          );
          return { okId, failId };
        });

        await t.finishAllScheduledFunctions(vi.runAllTimers);

        await t.mutation(async (ctx: any) => {
          await ctx.scheduler.cancel(okId);
          await ctx.scheduler.cancel(failId);
        });

        return await t.query(async (ctx: any) => ({
          ok: (await ctx.db.system.get("_scheduled_functions", okId))?.state
            ?.kind,
          fail: (await ctx.db.system.get("_scheduled_functions", failId))?.state
            ?.kind,
        }));
      };

      const simStates = await runScenario(sim);
      const stockStates = await runScenario(stock);

      expect(simStates).toEqual({ ok: "success", fail: "failed" });
      expect(stockStates).toEqual({ ok: "canceled", fail: "canceled" });
    } finally {
      sim.dispose();
      errSpy.mockRestore();
    }
  });

  test("8. vectorSearch rejects wrong-dimension query vector against stored docs while skipping mismatched docs when query matches schema dimensions", async () => {
    const sim = simTest(schema, makeModules(() => {}));
    try {
      await sim.run(async (ctx) => {
        await ctx.db.insert("vectors", {
          label: "dim4",
          embedding: [1, 0, 0, 0],
        });
        await ctx.db.insert("vectors", {
          label: "dim2-bad",
          embedding: [1, 0],
        });
      });

      const validHits = await sim.action(async (ctx) =>
        ctx.vectorSearch("vectors", "by_embedding", {
          vector: [1, 0, 0, 0],
          limit: 5,
        }),
      );
      expect(validHits).toHaveLength(1);

      await expect(
        sim.action(async (ctx) =>
          ctx.vectorSearch("vectors", "by_embedding", {
            vector: [1, 0, 0],
            limit: 5,
          }),
        ),
      ).rejects.toThrow(/Expected a vector with dimensions 4, received 3\./);
    } finally {
      sim.dispose();
    }
  });

  test("9. endCursor pagination preserves isDone: false and continueCursor: endCursor when last row before endCursor is deleted", async () => {
    const sim = simTest(schema, makeModules(() => {}));
    try {
      const ids = await sim.run(async (ctx) => {
        const id1 = await ctx.db.insert("nums", { x: 1 });
        const id2 = await ctx.db.insert("nums", { x: 2 });
        const id3 = await ctx.db.insert("nums", { x: 3 });
        return { id1, id2, id3 };
      });

      const initialPage = await sim.query(async (ctx) =>
        ctx.db.query("nums").paginate({ cursor: null, numItems: 2 }),
      );
      expect(initialPage.page.map((d) => d.x)).toEqual([1, 2]);
      expect(initialPage.isDone).toBe(false);
      const endCursor = initialPage.continueCursor;

      await sim.run(async (ctx) => {
        await ctx.db.delete(ids.id2);
      });

      const refreshedPage = await sim.query(async (ctx) =>
        ctx.db
          .query("nums")
          .paginate({ cursor: null, endCursor, numItems: 2 }),
      );
      expect(refreshedPage.page.map((d) => d.x)).toEqual([1]);
      expect(refreshedPage.isDone).toBe(false);
      expect(refreshedPage.continueCursor).toBe(endCursor);

      const nextPage = await sim.query(async (ctx) =>
        ctx.db
          .query("nums")
          .paginate({ cursor: refreshedPage.continueCursor, numItems: 2 }),
      );
      expect(nextPage.page.map((d) => d.x)).toEqual([3]);
      expect(nextPage.isDone).toBe(true);
    } finally {
      sim.dispose();
    }
  });
});
