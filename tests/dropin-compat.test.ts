import { afterEach, describe, expect, test, vi } from "vitest";
import {
  actionGeneric,
  anyApi,
  defineSchema,
  defineTable,
  mutationGeneric,
  queryGeneric,
} from "convex/server";
import { ConvexError, v } from "convex/values";
import {
  convexTest,
  type ComponentRegistration,
  type TestConvex,
  type TestConvexForDataModel,
  type TestConvexSim,
  type TestConvexSimForDataModel,
} from "../src/index.js";
import type {
  ComponentRegistration as StockComponentRegistration,
  TestConvex as StockTestConvex,
  TestConvexForDataModel as StockTestConvexForDataModel,
} from "convex-test";
import { TransactionMetricsTracker } from "../src/transactionMetrics.js";

const schema = defineSchema({
  items: defineTable({
    name: v.string(),
    rank: v.number(),
  }).index("by_rank", ["rank"]),
});

const itemsApi = (anyApi as any).items;

const itemsModule = {
  add: mutationGeneric({
    args: { name: v.string(), rank: v.number() },
    handler: async (ctx, { name, rank }) => {
      return await ctx.db.insert("items", { name, rank });
    },
  }),
  getById: queryGeneric({
    args: { id: v.id("items") },
    handler: async (ctx, { id }) => {
      return await ctx.db.get("items", id);
    },
  }),
  listByRank: queryGeneric({
    args: { minRank: v.number() },
    handler: async (ctx, { minRank }) => {
      return await ctx.db
        .query("items")
        .withIndex("by_rank", (q) => q.gte("rank", minRank))
        .collect();
    },
  }),
  pageByRank: queryGeneric({
    args: { numItems: v.number() },
    handler: async (ctx, { numItems }) => {
      return await ctx.db
        .query("items")
        .withIndex("by_rank")
        .paginate({ cursor: null, numItems });
    },
  }),
  addAndReadViaAction: actionGeneric({
    args: { name: v.string(), rank: v.number() },
    handler: async (ctx, { name, rank }): Promise<{ id: any; count: number }> => {
      const id = await ctx.runMutation(itemsApi.add, { name, rank });
      const rows = await ctx.runQuery(itemsApi.listByRank, { minRank: 0 });
      return { id, count: rows.length };
    },
  }),
  failWithConvexError: mutationGeneric({
    args: { code: v.string() },
    handler: async (_ctx, { code }) => {
      throw new ConvexError({ code, retryable: false });
    },
  }),
};

const modules = {
  "./convex/_generated/api.js": async () => ({}),
  "./convex/items.js": async () => itemsModule,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("drop-in compatibility: globalThis.Convex wrapper preservation and syscall fallback", () => {
  test("wrapping globalThis.Convex (preserving jsSyscall) intercepts syscalls across query, mutation, action, and run, and survives new convexTest() instances", async () => {
    const t1 = convexTest(schema, modules);
    const g = globalThis as unknown as { Convex: Record<string, any> };
    const inner = g.Convex;
    expect(inner).toBeDefined();

    const syncOps: string[] = [];
    const asyncOps: string[] = [];

    g.Convex = {
      get syscall() {
        const f = inner.syscall as (op: string, json: string) => string;
        return (op: string, json: string) => {
          syncOps.push(op);
          return f(op, json);
        };
      },
      get asyncSyscall() {
        const f = inner.asyncSyscall as (
          op: string,
          json: string,
        ) => Promise<string>;
        return async (op: string, json: string) => {
          asyncOps.push(op);
          return await f(op, json);
        };
      },
      get jsSyscall() {
        return inner.jsSyscall;
      },
    };

    try {
      const t2 = convexTest(schema, modules);
      expect(g.Convex).not.toBe(inner);

      const id1 = await t2.mutation(itemsApi.add, { name: "a", rank: 1 });
      expect(asyncOps).toContain("1.0/insert");

      const id2 = await t2.run(async (ctx) => {
        const id = await ctx.db.insert("items", { name: "b", rank: 2 });
        const doc = await ctx.db.get("items", id);
        expect(doc?.name).toBe("b");
        await ctx.db.patch("items", id, { name: "b2" });
        return id;
      });
      expect(asyncOps).toContain("1.0/get");
      expect(asyncOps).toContain("1.0/shallowMerge");

      const fetched = await t2.query(itemsApi.getById, { id: id1 });
      expect(fetched?.name).toBe("a");

      const list = await t2.query(itemsApi.listByRank, { minRank: 1 });
      expect(list.map((d: any) => d.name)).toEqual(["a", "b2"]);
      expect(syncOps).toContain("1.0/queryStream");
      expect(asyncOps).toContain("1.0/queryStreamNext");

      const page = await t2.query(itemsApi.pageByRank, { numItems: 1 });
      expect(page.page).toHaveLength(1);
      expect(page.isDone).toBe(false);
      expect(asyncOps).toContain("1.0/queryPage");

      const actionRes = await t2.action(itemsApi.addAndReadViaAction, {
        name: "c",
        rank: 3,
      });
      expect(actionRes.count).toBe(3);
      expect(asyncOps).toContain("1.0/actions/mutation");
      expect(asyncOps).toContain("1.0/actions/query");

      await expect(
        t2.mutation(itemsApi.failWithConvexError, { code: "E_TEST" }),
      ).rejects.toMatchObject({
        data: { code: "E_TEST", retryable: false },
      });

      const doc2 = await t2.query(itemsApi.getById, { id: id2 });
      expect(doc2?.name).toBe("b2");

      t1.dispose();
      t2.dispose();
    } finally {
      g.Convex = inner;
    }

    syncOps.length = 0;
    asyncOps.length = 0;
    const t3 = convexTest(schema, modules);
    try {
      const id = await t3.mutation(itemsApi.add, { name: "fast", rank: 10 });
      const doc = await t3.query(itemsApi.getById, { id });
      expect(doc?.name).toBe("fast");
      expect(syncOps).toEqual([]);
      expect(asyncOps).toEqual([]);
    } finally {
      t3.dispose();
    }
  });

  test("strict globalThis.Convex wrapper rejecting unknown ops sees zero probe calls and stays intact", async () => {
    const t1 = convexTest(schema, modules);
    const g = globalThis as unknown as { Convex: Record<string, any> };
    const inner = g.Convex;

    const observedSyncOps: string[] = [];
    const observedAsyncOps: string[] = [];

    const assertKnownOp = (op: string) => {
      if (!op.startsWith("1.0/")) {
        throw new Error(`Unexpected unknown syscall op: ${op}`);
      }
    };

    const wrapper = {
      syscall: (op: string, json: string) => {
        observedSyncOps.push(op);
        assertKnownOp(op);
        return inner.syscall(op, json);
      },
      asyncSyscall: async (op: string, json: string) => {
        observedAsyncOps.push(op);
        assertKnownOp(op);
        return await inner.asyncSyscall(op, json);
      },
      jsSyscall: async (op: string, args: Record<string, any>) => {
        assertKnownOp(op);
        return await inner.jsSyscall(op, args);
      },
    };

    g.Convex = wrapper;

    try {
      const t2 = convexTest(schema, modules);
      expect(g.Convex).toBe(wrapper);
      expect(observedSyncOps).toEqual([]);
      expect(observedAsyncOps).toEqual([]);

      const id = await t2.mutation(itemsApi.add, { name: "strict", rank: 7 });
      const report = await t2.profile(() =>
        t2.query(itemsApi.getById, { id }),
      );
      expect(report.result?.name).toBe("strict");
      expect(report.queries.some((q) => q.sourceType === "Get")).toBe(true);
      expect(observedAsyncOps).toContain("1.0/insert");
      expect(observedAsyncOps).toContain("1.0/get");
      expect(observedSyncOps.every((op) => op.startsWith("1.0/"))).toBe(true);
      expect(observedAsyncOps.every((op) => op.startsWith("1.0/"))).toBe(true);

      observedAsyncOps.length = 0;
      const raceRes = await t2.race([
        async (ctx) => ctx.db.insert("items", { name: "race-a", rank: 10 }),
        async (ctx) => ctx.db.insert("items", { name: "race-b", rank: 11 }),
      ]);
      expect(raceRes.committed).toHaveLength(2);
      expect(observedAsyncOps).toContain("1.0/insert");

      t1.dispose();
      t2.dispose();
    } finally {
      g.Convex = inner;
    }
  });

  test("direct mutation of globalThis.Convex.syscall works without TypeError and triggers syscall mode", async () => {
    const t = convexTest(schema, modules);
    const g = globalThis as unknown as { Convex: Record<string, any> };
    const origSyscall = g.Convex.syscall;
    const origAsyncSyscall = g.Convex.asyncSyscall;
    const seenSync: string[] = [];
    const seenAsync: string[] = [];

    try {
      g.Convex.syscall = (op: string, json: string) => {
        seenSync.push(op);
        return origSyscall(op, json);
      };
      g.Convex.asyncSyscall = async (op: string, json: string) => {
        seenAsync.push(op);
        return await origAsyncSyscall(op, json);
      };

      const id = await t.mutation(itemsApi.add, { name: "direct-mut", rank: 9 });
      const rows = await t.query(itemsApi.listByRank, { minRank: 1 });
      expect(rows.some((r: any) => r._id === id)).toBe(true);
      expect(seenAsync).toContain("1.0/insert");
      expect(seenSync).toContain("1.0/queryStream");
    } finally {
      g.Convex.syscall = origSyscall;
      g.Convex.asyncSyscall = origAsyncSyscall;
    }

    seenSync.length = 0;
    seenAsync.length = 0;
    const id2 = await t.mutation(itemsApi.add, { name: "fast-again", rank: 12 });
    const doc2 = await t.query(itemsApi.getById, { id: id2 });
    expect(doc2?.name).toBe("fast-again");
    expect(seenSync).toEqual([]);
    expect(seenAsync).toEqual([]);
    t.dispose();
  });
});

describe("drop-in compatibility: TypeScript declaration parity and structural assignability", () => {
  test("TestConvex, TestConvexForDataModel, and ComponentRegistration are structurally compatible with stock convex-test", () => {
    const checkStockToSim = (
      stockRoot: StockTestConvex<typeof schema>,
      stockAccessor: StockTestConvexForDataModel<any>,
      stockReg: StockComponentRegistration<any>,
    ) => {
      const simRoot: TestConvex<typeof schema> = stockRoot;
      const simAccessor: TestConvexForDataModel<any> = stockAccessor;
      const simReg: ComponentRegistration<any> = stockReg;
      const backToStockRoot: StockTestConvex<typeof schema> = simRoot;
      const backToStockAccessor: StockTestConvexForDataModel<any> = simAccessor;
      const backToStockReg: StockComponentRegistration<any> = simReg;
      return { backToStockRoot, backToStockAccessor, backToStockReg };
    };

    const checkSimRichChaining = (sim: TestConvexSim<typeof schema>) => {
      const asStock: StockTestConvex<typeof schema> = sim;
      const asSimBase: TestConvex<typeof schema> = sim;
      const withId: TestConvexSimForDataModel<any> = sim.withIdentity({
        subject: "u1",
      });
      const withMeta: TestConvexSimForDataModel<any> = withId.withRequestMetadata({
        ip: "127.0.0.1",
      });
      const snap = withMeta.snapshot();
      const forked: TestConvexSim<typeof schema> = snap.fork();
      return { asStock, asSimBase, forked };
    };

    expect(typeof checkStockToSim).toBe("function");
    expect(typeof checkSimRichChaining).toBe("function");
  });
});

describe("drop-in compatibility: TransactionMetricsTracker subpath export", () => {
  test("spying on TransactionMetricsTracker.prototype.trackWrite intercepts convexTest writes", async () => {
    const observedSizes: number[] = [];
    const origTrackWrite = TransactionMetricsTracker.prototype.trackWrite;
    vi.spyOn(
      TransactionMetricsTracker.prototype,
      "trackWrite",
    ).mockImplementation(function (this: TransactionMetricsTracker, size: number) {
      observedSizes.push(size);
      return origTrackWrite.call(this, size);
    });

    const t = convexTest(schema, modules);
    try {
      await t.mutation(itemsApi.add, { name: "tracked", rank: 1 });
      expect(observedSizes.length).toBeGreaterThan(0);
      expect(observedSizes[0]).toBeGreaterThan(0);
    } finally {
      t.dispose();
    }
  });
});
