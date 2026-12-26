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
  defineTestApp,
  type ComponentRegistration,
  type TestConvex,
  type TestConvexForDataModel,
  type TestConvexSim,
  type TestConvexSimForDataModel,
} from "../src/index.js";
import { normalizeAndCloneConvexValue } from "../src/engine/values.js";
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
  test("TestConvex, TestConvexForDataModel, and ComponentRegistration unify with TestConvexSim and stay assignable to stock convex-test", () => {
    const checkSimAndStockAssignability = (
      simRoot: TestConvex<typeof schema>,
      simAccessor: TestConvexForDataModel<any>,
      stockRoot: StockTestConvex<typeof schema>,
      stockAccessor: StockTestConvexForDataModel<any>,
      stockReg: StockComponentRegistration<any>,
    ) => {
      const fromConvexTest: ReturnType<typeof convexTest<typeof schema["tables"]>> =
        simRoot;
      const backToTestConvex: TestConvex<typeof schema> = fromConvexTest;
      const asSimAlias: TestConvexSim<typeof schema> = simRoot;
      const asStockRoot: StockTestConvex<typeof schema> = simRoot;
      const asStockAccessor: StockTestConvexForDataModel<any> = simAccessor;
      const simReg: ComponentRegistration<any> = stockReg;

      // @ts-expect-error stock TestConvex lacks convex-sim extensions
      const rejectStockToSimRoot: TestConvex<typeof schema> = stockRoot;
      // @ts-expect-error stock TestConvexForDataModel lacks convex-sim extensions
      const rejectStockToSimAccessor: TestConvexForDataModel<any> = stockAccessor;

      const app = defineTestApp({ schema });
      const { createTest } = app.defineModules({
        items: {
          add: app.mutation({
            args: { name: v.string(), rank: v.number() },
            handler: async (ctx, { name, rank }) => {
              return await ctx.db.insert("items", { name, rank });
            },
          }),
        },
      });
      const created: TestConvex<typeof schema> = createTest();
      const createdAsConvexTest: ReturnType<
        typeof convexTest<typeof schema["tables"]>
      > = created;

      const withId: TestConvexForDataModel<any> = created.withIdentity({
        subject: "u1",
      });
      const withIdAlias: TestConvexSimForDataModel<any> = withId;
      const withMeta = withId.withRequestMetadata({
        ip: "127.0.0.1",
      });
      const snap = withMeta.snapshot();
      const forked: TestConvex<typeof schema> = snap.fork();
      const racePromise = withMeta.race([]);
      const advancePromise = withMeta.advanceTime(0);
      const profilePromise = withMeta.profile(async () => 1);
      withMeta.dispose();

      return {
        backToTestConvex,
        asSimAlias,
        asStockRoot,
        asStockAccessor,
        simReg,
        rejectStockToSimRoot,
        rejectStockToSimAccessor,
        createdAsConvexTest,
        withIdAlias,
        forked,
        racePromise,
        advancePromise,
        profilePromise,
      };
    };

    expect(typeof checkSimAndStockAssignability).toBe("function");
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

describe("drop-in compatibility: runInComponent, nested error serialization, modules mutation, and unsupportedTypeError", () => {
  test("t.runInComponent executes directly inside a registered component and respects withIdentity", async () => {
    const compSchema = defineSchema({
      counters: defineTable({
        key: v.string(),
        val: v.number(),
        owner: v.optional(v.string()),
      }),
    });
    const compModules = {
      "./convex/_generated/api.js": async () => ({}),
    };
    const t = convexTest(schema, modules);
    t.registerComponent("sub", compSchema, compModules);
    try {
      const id = await t
        .withIdentity({ subject: "alice" })
        .runInComponent("sub", async (ctx) => {
          const identity = await ctx.auth.getUserIdentity();
          return await ctx.db.insert("counters", {
            key: "hits",
            val: 7,
            owner: identity?.subject,
          });
        });

      const doc = await t.runInComponent("sub", async (ctx) =>
        ctx.db.get("counters", id),
      );
      expect(doc).toMatchObject({ key: "hits", val: 7, owner: "alice" });
    } finally {
      t.dispose();
    }
  });

  test("nested ctx.runQuery / runMutation / runAction serialize custom Error subclasses to plain Error while preserving ConvexError.data", async () => {
    class CustomDomainError extends Error {
      code = "E_CUSTOM";
      constructor(msg: string) {
        super(msg);
        this.name = "CustomDomainError";
      }
    }

    const errApi = (anyApi as any).errs;
    const errsModule = {
      qCustom: queryGeneric({
        args: {},
        handler: async () => {
          throw new CustomDomainError("query-boom");
        },
      }),
      mCustom: mutationGeneric({
        args: {},
        handler: async () => {
          throw new CustomDomainError("mutation-boom");
        },
      }),
      aCustom: actionGeneric({
        args: {},
        handler: async () => {
          throw new CustomDomainError("action-boom");
        },
      }),
      qConvex: queryGeneric({
        args: {},
        handler: async () => {
          throw new ConvexError({ kind: "nested-q", code: 400 });
        },
      }),
      mConvex: mutationGeneric({
        args: {},
        handler: async () => {
          throw new ConvexError({ kind: "nested-m", code: 409 });
        },
      }),
      aConvex: actionGeneric({
        args: {},
        handler: async () => {
          throw new ConvexError({ kind: "nested-a", code: 503 });
        },
      }),
    };

    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/errs.js": async () => errsModule,
    });
    try {
      const inspectCaught = async (fn: () => Promise<unknown>) => {
        try {
          await fn();
          return null;
        } catch (err) {
          return err;
        }
      };

      const fromQuery = await t.query(async (ctx) => {
        const custom = await inspectCaught(() =>
          ctx.runQuery(errApi.qCustom, {}),
        );
        const convex = await inspectCaught(() =>
          ctx.runQuery(errApi.qConvex, {}),
        );
        return {
          customProtoIsError: Object.getPrototypeOf(custom) === Error.prototype,
          customMsg: (custom as Error).message,
          customCode: (custom as { code?: unknown }).code ?? null,
          convexIsInstance: convex instanceof ConvexError,
          convexData: (convex as ConvexError<any>).data,
        };
      });
      expect(fromQuery).toEqual({
        customProtoIsError: true,
        customMsg: "query-boom",
        customCode: null,
        convexIsInstance: true,
        convexData: { kind: "nested-q", code: 400 },
      });

      const fromMutation = await t.mutation(async (ctx) => {
        const customQ = await inspectCaught(() =>
          ctx.runQuery(errApi.qCustom, {}),
        );
        const customM = await inspectCaught(() =>
          ctx.runMutation(errApi.mCustom, {}),
        );
        const convexM = await inspectCaught(() =>
          ctx.runMutation(errApi.mConvex, {}),
        );
        return {
          qProtoIsError: Object.getPrototypeOf(customQ) === Error.prototype,
          mProtoIsError: Object.getPrototypeOf(customM) === Error.prototype,
          mMsg: (customM as Error).message,
          mCode: (customM as { code?: unknown }).code ?? null,
          convexIsInstance: convexM instanceof ConvexError,
          convexData: (convexM as ConvexError<any>).data,
        };
      });
      expect(fromMutation).toEqual({
        qProtoIsError: true,
        mProtoIsError: true,
        mMsg: "mutation-boom",
        mCode: null,
        convexIsInstance: true,
        convexData: { kind: "nested-m", code: 409 },
      });

      const fromAction = await t.action(async (ctx) => {
        const customQ = await inspectCaught(() =>
          ctx.runQuery(errApi.qCustom, {}),
        );
        const customM = await inspectCaught(() =>
          ctx.runMutation(errApi.mCustom, {}),
        );
        const customA = await inspectCaught(() =>
          ctx.runAction(errApi.aCustom, {}),
        );
        const convexA = await inspectCaught(() =>
          ctx.runAction(errApi.aConvex, {}),
        );
        return {
          qProtoIsError: Object.getPrototypeOf(customQ) === Error.prototype,
          mProtoIsError: Object.getPrototypeOf(customM) === Error.prototype,
          aProtoIsError: Object.getPrototypeOf(customA) === Error.prototype,
          aMsg: (customA as Error).message,
          aCode: (customA as { code?: unknown }).code ?? null,
          convexIsInstance: convexA instanceof ConvexError,
          convexData: (convexA as ConvexError<any>).data,
        };
      });
      expect(fromAction).toEqual({
        qProtoIsError: true,
        mProtoIsError: true,
        aProtoIsError: true,
        aMsg: "action-boom",
        aCode: null,
        convexIsInstance: true,
        convexData: { kind: "nested-a", code: 503 },
      });
    } finally {
      t.dispose();
    }
  });

  test("mutating a user-provided modules object is visible to the next convexTest() instance", async () => {
    const dynModules: Record<string, () => Promise<any>> = {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/a.js": async () => ({
        ping: queryGeneric({ args: {}, handler: async () => "a-v1" }),
      }),
    };

    const t1 = convexTest(schema, dynModules);
    try {
      expect(await t1.query((anyApi as any).a.ping, {})).toBe("a-v1");
    } finally {
      t1.dispose();
    }

    dynModules["./convex/b.js"] = async () => ({
      pong: queryGeneric({ args: {}, handler: async () => "b-added" }),
    });
    dynModules["./convex/a.js"] = async () => ({
      ping: queryGeneric({ args: {}, handler: async () => "a-v2" }),
    });

    const t2 = convexTest(schema, dynModules);
    try {
      expect(await t2.query((anyApi as any).a.ping, {})).toBe("a-v2");
      expect(await t2.query((anyApi as any).b.pong, {})).toBe("b-added");
    } finally {
      t2.dispose();
    }
  });

  test("unsupportedTypeError formatting matches Convex SDK for Map, Set, Function, and Symbol", () => {
    expect(() => normalizeAndCloneConvexValue(new Map(), "insert")).toThrow(
      /^Map\[\] is not a supported Convex type\.$/,
    );
    expect(() => normalizeAndCloneConvexValue(new Set(), "insert")).toThrow(
      /^Set\[\] is not a supported Convex type\.$/,
    );
    expect(() =>
      normalizeAndCloneConvexValue(() => {}, "insert"),
    ).toThrow(/^Function "\[Function\]" is not a supported Convex type\.$/);
    expect(() =>
      normalizeAndCloneConvexValue(Symbol("tok"), "insert"),
    ).toThrow(/^Symbol "Symbol\(tok\)" is not a supported Convex type\.$/);
  });
});
