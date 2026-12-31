import { afterEach, describe, expect, test, vi } from "vitest";
import { defineSchema, defineTable, httpRouter } from "convex/server";
import { v } from "convex/values";
import {
  convexTest,
  defineTestApp,
  onScheduledFunctionFailed,
  settleScheduledFunctions,
  unfinishedScheduledFunctions,
  type ScheduledFunctionFailureEvent,
} from "../src/index.js";
import { PersistentDatabase } from "../src/engine/database.js";
import counterTest from "../convex/counter/test.js";

const schema = defineSchema({
  items: defineTable({
    name: v.string(),
    count: v.number(),
    commitTs: v.optional(v.int64()),
  }).index("by_name", ["name"]),
  logs: defineTable({
    msg: v.string(),
    at: v.number(),
  }),
});

const app = defineTestApp({
  schema,
  components: {
    counter: counterTest,
  },
});

let actionGateResolve: (() => void) | null = null;
let actionStartedResolve: (() => void) | null = null;

const { api, internal, createTest } = app.defineModules({
  items: {
    add: app.mutation({
      args: { name: v.string(), count: v.number() },
      returns: v.id("items"),
      handler: async (ctx, args) => {
        return await ctx.db.insert("items", {
          name: args.name,
          count: args.count,
          commitTs: ctx.db.vars.commitTs as unknown as bigint,
        });
      },
    }),
    bump: app.mutation({
      args: { id: v.id("items"), delta: v.number() },
      returns: v.null(),
      handler: async (ctx, { id, delta }) => {
        const doc = await ctx.db.get(id);
        if (!doc) throw new Error("missing");
        await ctx.db.patch(id, { count: doc.count + delta });
        return null;
      },
    }),
    list: app.query({
      args: {},
      handler: async (ctx) => {
        return await ctx.db.query("items").collect();
      },
    }),
    byName: app.query({
      args: { name: v.string() },
      handler: async (ctx, { name }) => {
        return await ctx.db
          .query("items")
          .withIndex("by_name", (q) => q.eq("name", name))
          .collect();
      },
    }),
    snapshotTs: app.query({
      args: {},
      handler: async (ctx) => ctx.meta.getSnapshotTs(),
    }),
    addCounter: app.mutation({
      args: { name: v.string(), count: v.number() },
      returns: v.null(),
      handler: async (ctx, args) => {
        await ctx.runMutation(app.components.counter.public.add, args);
        return null;
      },
    }),
    readCounter: app.query({
      args: { name: v.string() },
      returns: v.number(),
      handler: async (ctx, args) => {
        return await ctx.runQuery(app.components.counter.public.count, args);
      },
    }),
    storeBlob: app.mutation({
      args: { text: v.string() },
      returns: v.id("_storage"),
      handler: async (ctx, { text }) => {
        return await ctx.storage.store(new Blob([text], { type: "text/plain" }));
      },
    }),
    readBlob: app.mutation({
      args: { id: v.id("_storage") },
      returns: v.union(v.string(), v.null()),
      handler: async (ctx, { id }) => {
        const blob = await ctx.storage.get(id);
        return blob ? await blob.text() : null;
      },
    }),
    scheduleLog: app.mutation({
      args: { delayMs: v.number(), msg: v.string() },
      returns: v.id("_scheduled_functions"),
      handler: async (ctx, { delayMs, msg }): Promise<any> => {
        return await ctx.scheduler.runAfter(
          delayMs,
          internal.items.writeLog,
          { msg },
        );
      },
    }),
    writeLog: app.internalMutation({
      args: { msg: v.string() },
      returns: v.null(),
      handler: async (ctx, { msg }) => {
        await ctx.db.insert("logs", { msg, at: Date.now() });
        return null;
      },
    }),
    listLogs: app.query({
      args: {},
      handler: async (ctx) => await ctx.db.query("logs").collect(),
    }),
    scheduleBlockingAction: app.mutation({
      args: {},
      returns: v.id("_scheduled_functions"),
      handler: async (ctx): Promise<any> => {
        return await ctx.scheduler.runAfter(
          0,
          internal.items.blockingAction,
          {},
        );
      },
    }),
    blockingAction: app.internalAction({
      args: {},
      returns: v.null(),
      handler: async () => {
        actionStartedResolve?.();
        await new Promise<void>((resolve) => {
          actionGateResolve = resolve;
        });
        return null;
      },
    }),
    failingImmediateJob: app.internalMutation({
      args: {},
      handler: async () => {
        throw new Error("snapshot-restore-boom");
      },
    }),
    scheduleFailingImmediate: app.mutation({
      args: {},
      returns: v.id("_scheduled_functions"),
      handler: async (ctx): Promise<any> => {
        return await ctx.scheduler.runAfter(
          0,
          internal.items.failingImmediateJob,
          {},
        );
      },
    }),
  },
});

const disposeSymbol: typeof Symbol.dispose =
  (Symbol as unknown as { dispose?: typeof Symbol.dispose }).dispose ??
  (Symbol.for("Symbol.dispose") as unknown as typeof Symbol.dispose);

afterEach(() => {
  vi.useRealTimers();
  actionGateResolve?.();
  actionGateResolve = null;
  actionStartedResolve = null;
});

describe("Row-count-independent O(tables) snapshots, branching forks, restore, and dispose", () => {
  test("O(tables) branching isolation across multiple forks (mutations, indexes, deletes)", async () => {
    const t = createTest();
    try {
      const baseId = await t.mutation(api.items.add, { name: "base", count: 1 });
      const snap = t.snapshot();

      const forkA = snap.fork();
      const forkB = snap.fork();
      const forkC = snap.fork();

      try {
        await forkA.mutation(api.items.bump, { id: baseId, delta: 10 });
        await forkA.mutation(api.items.add, { name: "onlyA", count: 100 });

        await forkB.run(async (ctx) => {
          await ctx.db.delete(baseId);
        });
        await forkB.mutation(api.items.add, { name: "onlyB", count: 200 });

        await t.mutation(api.items.add, { name: "onlyParent", count: 300 });

        const listA = await forkA.query(api.items.list, {});
        expect(listA.map((d) => [d.name, d.count])).toEqual([
          ["base", 11],
          ["onlyA", 100],
        ]);
        expect(await forkA.query(api.items.byName, { name: "onlyB" })).toEqual(
          [],
        );

        const listB = await forkB.query(api.items.list, {});
        expect(listB.map((d) => [d.name, d.count])).toEqual([["onlyB", 200]]);
        expect(await forkB.query(api.items.byName, { name: "base" })).toEqual(
          [],
        );

        const listC = await forkC.query(api.items.list, {});
        expect(listC.map((d) => [d.name, d.count])).toEqual([["base", 1]]);

        const listParent = await t.query(api.items.list, {});
        expect(listParent.map((d) => [d.name, d.count])).toEqual([
          ["base", 1],
          ["onlyParent", 300],
        ]);

        const forkD = snap.fork();
        try {
          const listD = await forkD.query(api.items.list, {});
          expect(listD.map((d) => [d.name, d.count])).toEqual([["base", 1]]);
        } finally {
          forkD.dispose();
        }
      } finally {
        forkA.dispose();
        forkB.dispose();
        forkC.dispose();
      }
    } finally {
      t.dispose();
    }
  });

  test("multi-component snapshot/fork/restore isolation (component DB, _storage, counters, commitTs)", async () => {
    const t = createTest();
    try {
      const rootItemId = await t.mutation(api.items.add, {
        name: "root",
        count: 5,
      });
      await t.mutation(api.items.addCounter, { name: "hits", count: 10 });
      const baseBlobId = await t.mutation(api.items.storeBlob, {
        text: "hello-snapshot",
      });
      const baseCommitTs = await t.query(api.items.snapshotTs, {});
      expect(baseCommitTs).toBeGreaterThan(0n);

      const snap = t.snapshot();

      const forkA = snap.fork();
      const forkB = snap.fork();
      try {
        const idA = await forkA.mutation(api.items.add, {
          name: "branch-a",
          count: 1,
        });
        await forkA.mutation(api.items.addCounter, { name: "hits", count: 50 });
        const blobA = await forkA.mutation(api.items.storeBlob, {
          text: "blob-a",
        });
        const commitTsA = await forkA.query(api.items.snapshotTs, {});

        const idB = await forkB.mutation(api.items.add, {
          name: "branch-b",
          count: 2,
        });
        await forkB.mutation(api.items.addCounter, { name: "hits", count: 7 });
        const blobB = await forkB.mutation(api.items.storeBlob, {
          text: "blob-b",
        });

        expect(idA).toBe(idB);
        expect(blobA).toBe(blobB);

        expect(
          await forkA.query(api.items.readCounter, { name: "hits" }),
        ).toBe(60);
        expect(
          await forkB.query(api.items.readCounter, { name: "hits" }),
        ).toBe(17);
        expect(await t.query(api.items.readCounter, { name: "hits" })).toBe(10);

        expect(commitTsA).toBeGreaterThan(baseCommitTs);
        expect(await t.query(api.items.snapshotTs, {})).toBe(baseCommitTs);

        expect(
          await forkA.mutation(api.items.readBlob, { id: baseBlobId }),
        ).toBe("hello-snapshot");
        expect(
          await forkB.mutation(api.items.readBlob, { id: baseBlobId }),
        ).toBe("hello-snapshot");
        expect(await forkA.mutation(api.items.readBlob, { id: blobA })).toBe(
          "blob-a",
        );
        expect(await forkB.mutation(api.items.readBlob, { id: blobB })).toBe(
          "blob-b",
        );
        expect(await t.mutation(api.items.readBlob, { id: blobA })).toBeNull();

        await t.mutation(api.items.bump, { id: rootItemId, delta: 999 });
        await t.mutation(api.items.addCounter, { name: "hits", count: 500 });
        const parentOnlyBlob = await t.mutation(api.items.storeBlob, {
          text: "temp-parent",
        });
        await t.run(async (ctx) => {
          await ctx.storage.delete(baseBlobId);
        });

        t.restore(snap);

        expect(await t.query(api.items.snapshotTs, {})).toBe(baseCommitTs);
        expect(await t.query(api.items.readCounter, { name: "hits" })).toBe(10);
        expect(await t.mutation(api.items.readBlob, { id: baseBlobId })).toBe(
          "hello-snapshot",
        );
        expect(
          await t.mutation(api.items.readBlob, { id: parentOnlyBlob }),
        ).toBeNull();

        const idAfterRestore = await t.mutation(api.items.add, {
          name: "after-restore",
          count: 3,
        });
        expect(idAfterRestore).toBe(idA);
      } finally {
        forkA.dispose();
        forkB.dispose();
      }
    } finally {
      t.dispose();
    }
  });

  test("snap.fork() is inert by default (autoArmScheduler: false) vs autoArmScheduler: true", async () => {
    vi.useFakeTimers();
    const t = createTest();
    try {
      await t.mutation(api.items.scheduleLog, {
        delayMs: 500,
        msg: "scheduled-job",
      });
      const snap = t.snapshot();

      const inertFork = snap.fork();
      const armedFork = snap.fork({ autoArmScheduler: true });
      try {
        vi.advanceTimersByTime(1_000);
        await armedFork.finishInProgressScheduledFunctions();
        await inertFork.finishInProgressScheduledFunctions();

        const armedLogs = await armedFork.query(api.items.listLogs, {});
        expect(armedLogs.map((l) => l.msg)).toEqual(["scheduled-job"]);

        const inertLogsBefore = await inertFork.query(api.items.listLogs, {});
        expect(inertLogsBefore).toEqual([]);

        await inertFork.drainScheduled();
        const inertLogsAfter = await inertFork.query(api.items.listLogs, {});
        expect(inertLogsAfter.map((l) => l.msg)).toEqual(["scheduled-job"]);
      } finally {
        inertFork.dispose();
        armedFork.dispose();
      }
    } finally {
      t.dispose();
    }
  });

  test("forbids snapshot() and restore() during uncommitted transactions", async () => {
    const t = createTest();
    try {
      const snap = t.snapshot();

      await expect(
        t.run(async (ctx) => {
          await ctx.db.insert("items", { name: "pending", count: 1 });
          t.snapshot();
        }),
      ).rejects.toThrow(/transaction is in progress/i);

      await expect(
        t.run(async () => {
          t.restore(snap);
        }),
      ).rejects.toThrow(/transaction is in progress/i);

      await expect(
        t.query(async () => {
          t.snapshot();
        }),
      ).rejects.toThrow(/transaction is in progress/i);
    } finally {
      t.dispose();
    }
  });

  test("forbids snapshot() and restore() while scheduled functions are in flight", async () => {
    const t = createTest();
    try {
      const snap = t.snapshot();
      const started = new Promise<void>((resolve) => {
        actionStartedResolve = resolve;
      });

      await t.mutation(api.items.scheduleBlockingAction, {});
      await started;

      expect(() => t.snapshot()).toThrow(/scheduled functions are in progress/i);
      expect(() => t.restore(snap)).toThrow(
        /scheduled functions are in progress/i,
      );

      actionGateResolve?.();
      await t.finishInProgressScheduledFunctions();

      const snap2 = t.snapshot();
      t.restore(snap2);
      t.restore(snap);
    } finally {
      t.dispose();
    }
  });

  test("multiple restore() calls reset DB, pending jobs, and virtual clock offset cleanly", async () => {
    vi.useFakeTimers();
    const T0 = 1_700_000_000_000;
    vi.setSystemTime(T0);

    const t = createTest();
    try {
      await t.mutation(api.items.add, { name: "seed", count: 1 });
      await t.mutation(api.items.scheduleLog, {
        delayMs: 5_000,
        msg: "delayed-task",
      });
      const t0 = await t.action(async () => Date.now());
      expect(t0).toBe(T0);
      const snap = t.snapshot();

      await t.advanceTime(10_000);
      await t.mutation(api.items.add, { name: "round1", count: 2 });
      const logsRound1 = await t.query(api.items.listLogs, {});
      expect(logsRound1.map((l) => l.msg)).toEqual(["delayed-task"]);
      const tRound1 = await t.action(async () => Date.now());
      expect(tRound1).toBe(T0 + 10_000);

      t.restore(snap);
      expect((await t.query(api.items.list, {})).map((d) => d.name)).toEqual([
        "seed",
      ]);
      expect(await t.query(api.items.listLogs, {})).toEqual([]);
      const tRestored1 = await t.action(async () => Date.now());
      expect(tRestored1).toBe(T0);

      await t.advanceTime(6_000);
      expect(
        (await t.query(api.items.listLogs, {})).map((l) => l.msg),
      ).toEqual(["delayed-task"]);
      expect(await t.action(async () => Date.now())).toBe(T0 + 6_000);

      t.restore(snap);
      expect(await t.query(api.items.listLogs, {})).toEqual([]);
      expect((await t.query(api.items.list, {})).map((d) => d.name)).toEqual([
        "seed",
      ]);
      expect(await t.action(async () => Date.now())).toBe(T0);
    } finally {
      t.dispose();
    }
  });

  test("dispose() and [Symbol.dispose]() disarm timers and reject subsequent operations", async () => {
    vi.useFakeTimers();
    const t1 = createTest();
    await t1.mutation(api.items.scheduleLog, {
      delayMs: 100,
      msg: "should-not-fire",
    });
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    const snap = t1.snapshot();
    t1.dispose();
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(500);
    await expect(t1.query(api.items.listLogs, {})).rejects.toThrow(/disposed/i);
    expect(() => t1.snapshot()).toThrow(/disposed/i);
    expect(() => t1.restore(snap)).toThrow(/disposed/i);

    const t2 = snap.fork({ autoArmScheduler: true });
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    t2[disposeSymbol]();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(500);
    await expect(t2.query(api.items.listLogs, {})).rejects.toThrow(/disposed/i);
  });

  test("snapshot and fork work with default convexTest() instances too", async () => {
    const http = httpRouter();
    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/http.js": async () => ({ default: http }),
    });
    try {
      await t.run(async (ctx) => {
        await ctx.db.insert("items", { name: "plain", count: 42 });
      });
      const snap = t.snapshot();
      const f = snap.fork();
      try {
        await f.run(async (ctx) => {
          await ctx.db.insert("items", { name: "forked", count: 99 });
        });
        const parentRows = await t.run(async (ctx) =>
          ctx.db.query("items").collect(),
        );
        const forkRows = await f.run(async (ctx) =>
          ctx.db.query("items").collect(),
        );
        expect(parentRows.map((r) => r.name)).toEqual(["plain"]);
        expect(forkRows.map((r) => r.name)).toEqual(["plain", "forked"]);
      } finally {
        f.dispose();
      }
    } finally {
      t.dispose();
    }
  });

  test("cross-instance restore() syncs schema validation and transactionLimits from snapshot", async () => {
    const strictSchema = defineSchema({
      items: defineTable({
        name: v.string(),
        count: v.number(),
      }),
    });
    const looseSchema = defineSchema({
      items: defineTable({
        name: v.string(),
        count: v.optional(v.number()),
      }),
    });

    const source = convexTest({
      schema: strictSchema,
      modules: { "./convex/_generated/api.js": async () => ({}) },
      transactionLimits: { documentsWritten: 1 },
    });
    const dest = convexTest({
      schema: looseSchema,
      modules: { "./convex/_generated/api.js": async () => ({}) },
      transactionLimits: false,
    });
    try {
      await source.run(async (ctx) => {
        await ctx.db.insert("items", { name: "from-source", count: 1 });
      });
      const snap = source.snapshot();

      dest.restore(snap as any);

      await expect(
        dest.run(async (ctx) => {
          await ctx.db.insert("items", { name: "missing-count" } as any);
        }),
      ).rejects.toThrow(/Missing required field `count`/);

      await expect(
        dest.run(async (ctx) => {
          await ctx.db.insert("items", { name: "one", count: 1 });
          await ctx.db.insert("items", { name: "two", count: 2 });
        }),
      ).rejects.toThrow(/Wrote too many documents/i);
    } finally {
      source.dispose();
      dest.dispose();
    }
  });

  test("t.snapshot() -> t.restore(snap) with a pending failing runAfter(0) job keeps onScheduledFunctionFailed and settleScheduledFunctions working cleanly", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const globalEvents: ScheduledFunctionFailureEvent[] = [];
    const instanceEvents: ScheduledFunctionFailureEvent[] = [];
    const unsubGlobal = onScheduledFunctionFailed((evt) => {
      globalEvents.push(evt);
    });

    const t = createTest();
    const unsubInstance = onScheduledFunctionFailed(t, (evt) => {
      instanceEvents.push(evt);
    });

    try {
      const jobId = await t.mutation(api.items.scheduleFailingImmediate, {});
      const snap = t.snapshot();

      await settleScheduledFunctions();
      expect(globalEvents).toHaveLength(1);
      expect(instanceEvents).toHaveLength(1);
      expect(globalEvents[0]!.jobId).toBe(jobId);

      t.restore(snap);
      expect(unfinishedScheduledFunctions()).toContain(
        "items:failingImmediateJob",
      );

      await settleScheduledFunctions();
      expect(unfinishedScheduledFunctions()).toEqual([]);
      expect(globalEvents).toHaveLength(2);
      expect(instanceEvents).toHaveLength(2);
      expect((globalEvents[1]!.error as Error).message).toBe(
        "snapshot-restore-boom",
      );
    } finally {
      unsubGlobal();
      unsubInstance();
      t.dispose();
      errSpy.mockRestore();
    }
  });

  test("fork shared lazy index and CoW isolation hold across >= 1,000 rows including delta-index and > 25% delta clearing paths", async () => {
    const bigSchema = defineSchema({
      rows: defineTable({
        cat: v.string(),
        rank: v.number(),
        label: v.string(),
      })
        .index("by_cat_rank", ["cat", "rank"])
        .index("by_rank", ["rank"]),
    });

    const t = convexTest({
      schema: bigSchema,
      modules: { "./convex/_generated/api.js": async () => ({}) },
      transactionLimits: false,
    });
    const cats = ["a", "b", "c", "d"] as const;

    const baseIds: any[] = [];
    let forkUntouched: ReturnType<typeof t.snapshot> extends { fork: () => infer F } ? F : never;
    let forkSmallDelta: typeof forkUntouched | null = null;
    let forkOverflowDelta: typeof forkUntouched | null = null;
    let forkNested: typeof forkUntouched | null = null;

    try {
      await t.run(async (ctx) => {
        for (let i = 0; i < 1200; i++) {
          const id = await ctx.db.insert("rows", {
            cat: cats[i % cats.length]!,
            rank: i,
            label: `base-${i}`,
          });
          baseIds.push(id);
        }
      });

      const baseSnap = t.snapshot();
      forkUntouched = baseSnap.fork();
      forkSmallDelta = baseSnap.fork();
      forkOverflowDelta = baseSnap.fork();

      await forkSmallDelta.run(async (ctx) => {
        for (let i = 0; i < 5; i++) {
          await ctx.db.insert("rows", {
            cat: "a",
            rank: 10_000 + i,
            label: `small-ins-${i}`,
          });
        }
        for (let i = 0; i < 5; i++) {
          await ctx.db.patch(baseIds[i * 4], {
            rank: 20_000 + i,
            label: `small-patch-${i}`,
          });
        }
        for (let i = 5; i < 8; i++) {
          await ctx.db.replace(baseIds[i * 4], {
            cat: "b",
            rank: 30_000 + i,
            label: `small-rep-${i}`,
          });
        }
        await ctx.db.delete(baseIds[32]);
        await ctx.db.delete(baseIds[36]);
      });

      const smallSnap = forkSmallDelta.snapshot();
      forkNested = smallSnap.fork();

      await forkNested.run(async (ctx) => {
        await ctx.db.insert("rows", {
          cat: "a",
          rank: 99_999,
          label: "nested-only",
        });
        await ctx.db.delete(baseIds[0]);
      });

      await forkOverflowDelta.run(async (ctx) => {
        for (let i = 0; i < 360; i++) {
          if (i % 3 === 0) {
            await ctx.db.patch(baseIds[i], {
              rank: 50_000 + i,
              label: `overflow-patch-${i}`,
            });
          } else if (i % 3 === 1) {
            await ctx.db.replace(baseIds[i], {
              cat: "d",
              rank: 60_000 + i,
              label: `overflow-rep-${i}`,
            });
          } else {
            await ctx.db.delete(baseIds[i]);
          }
        }
      });

      const untouchedAll = await forkUntouched.query((ctx) =>
        ctx.db.query("rows").collect(),
      );
      expect(untouchedAll).toHaveLength(1200);
      const untouchedCatA = await forkUntouched.query((ctx) =>
        ctx.db
          .query("rows")
          .withIndex("by_cat_rank", (q) => q.eq("cat", "a"))
          .collect(),
      );
      expect(untouchedCatA).toHaveLength(300);
      expect(untouchedCatA[0]!.label).toBe("base-0");
      expect(untouchedCatA[299]!.label).toBe("base-1196");

      const smallCatA = await forkSmallDelta.query((ctx) =>
        ctx.db
          .query("rows")
          .withIndex("by_cat_rank", (q) => q.eq("cat", "a"))
          .collect(),
      );
      expect(smallCatA).toHaveLength(300 + 5 - 3 - 2);
      expect(smallCatA.slice(-5).map((r) => r.label)).toEqual([
        "small-patch-0",
        "small-patch-1",
        "small-patch-2",
        "small-patch-3",
        "small-patch-4",
      ]);
      const smallTop3Desc = await forkSmallDelta.query((ctx) =>
        ctx.db.query("rows").order("desc").take(3),
      );
      expect(smallTop3Desc.map((r) => r.label)).toEqual([
        "small-ins-4",
        "small-ins-3",
        "small-ins-2",
      ]);

      const overflowAll = await forkOverflowDelta.query((ctx) =>
        ctx.db.query("rows").collect(),
      );
      expect(overflowAll).toHaveLength(1200 - 120);
      const overflowTopRank = await forkOverflowDelta.query((ctx) =>
        ctx.db.query("rows").withIndex("by_rank").order("desc").take(3),
      );
      expect(overflowTopRank.map((r) => r.rank)).toEqual([
        60_358,
        60_355,
        60_352,
      ]);

      const nestedCatA = await forkNested.query((ctx) =>
        ctx.db
          .query("rows")
          .withIndex("by_cat_rank", (q) => q.eq("cat", "a"))
          .order("desc")
          .take(2),
      );
      expect(nestedCatA.map((r) => r.label)).toEqual([
        "nested-only",
        "small-patch-4",
      ]);

      forkNested.restore(baseSnap);
      const restoredBaseCatA = await forkNested.query((ctx) =>
        ctx.db
          .query("rows")
          .withIndex("by_cat_rank", (q) => q.eq("cat", "a"))
          .take(3),
      );
      expect(restoredBaseCatA.map((r) => r.label)).toEqual([
        "base-0",
        "base-4",
        "base-8",
      ]);

      forkNested.restore(smallSnap);
      const restoredSmallCatA = await forkNested.query((ctx) =>
        ctx.db
          .query("rows")
          .withIndex("by_cat_rank", (q) => q.eq("cat", "a"))
          .collect(),
      );
      expect(restoredSmallCatA).toHaveLength(300);

      const rootCatA = await t.query((ctx) =>
        ctx.db
          .query("rows")
          .withIndex("by_cat_rank", (q) => q.eq("cat", "a"))
          .collect(),
      );
      expect(rootCatA).toHaveLength(300);
      expect(rootCatA[0]!.label).toBe("base-0");
      expect(rootCatA[299]!.label).toBe("base-1196");
    } finally {
      forkNested?.dispose();
      forkOverflowDelta?.dispose();
      forkSmallDelta?.dispose();
      forkUntouched!?.dispose();
      t.dispose();
    }
  });

  test("lazy component DBs and exact-size B+Tree copies survive fork-of-fork, restore, and t.race()", async () => {
    const compSchema = defineSchema({
      entries: defineTable({ key: v.string(), n: v.number() }).index("by_key", [
        "key",
      ]),
    });
    const rootSchema = defineSchema({
      rootRows: defineTable({ k: v.string(), n: v.number() }).index("by_k", [
        "k",
      ]),
    });
    const emptyMods = { "./convex/_generated/api.js": async () => ({}) };

    const base = convexTest(rootSchema, emptyMods);
    base.registerComponent("compA", compSchema, emptyMods);
    base.registerComponent("compB", compSchema, emptyMods);

    let fork1: ReturnType<ReturnType<typeof base.snapshot>["fork"]> | null =
      null;
    let fork2: ReturnType<ReturnType<typeof base.snapshot>["fork"]> | null =
      null;
    try {
      await base.run(async (ctx) => {
        for (let i = 0; i < 80; i++) {
          await ctx.db.insert("rootRows", {
            k: `r-${String(i).padStart(3, "0")}`,
            n: i,
          });
        }
      });
      await base.runInComponent("compA", async (ctx) => {
        await ctx.db.insert("entries", { key: "a-seed", n: 10 });
      });
      await base.runInComponent("compB", async (ctx) => {
        await ctx.db.insert("entries", { key: "b-seed", n: 20 });
      });

      const snap0 = base.snapshot();
      fork1 = snap0.fork();

      await fork1.run(async (ctx) => {
        const existing = await ctx.db.query("rootRows").collect();
        for (let i = 0; i < 40; i++) {
          await ctx.db.delete(existing[i]!._id);
        }
        for (let i = 80; i < 120; i++) {
          await ctx.db.insert("rootRows", {
            k: `r-${String(i).padStart(3, "0")}`,
            n: i,
          });
        }
      });

      const snap1 = fork1.snapshot();
      fork2 = snap1.fork();

      const compBInFork2 = await fork2.runInComponent("compB", (ctx) =>
        ctx.db.query("entries").collect(),
      );
      expect(compBInFork2.map((e) => [e.key, e.n])).toEqual([["b-seed", 20]]);

      const raceRes = await fork2.race([
        async (ctx) => {
          const rows = await ctx.db
            .query("rootRows")
            .withIndex("by_k", (q) => q.eq("k", "r-050"))
            .collect();
          if (rows[0]) {
            await ctx.db.patch(rows[0]._id, { n: 500 });
          }
          return "racer1";
        },
        async (ctx) => {
          const rows = await ctx.db
            .query("rootRows")
            .withIndex("by_k", (q) => q.eq("k", "r-050"))
            .collect();
          if (rows[0]) {
            await ctx.db.patch(rows[0]._id, { n: 600 });
          }
          return "racer2";
        },
      ]);
      expect(raceRes.committed).toHaveLength(1);
      expect(raceRes.conflicts).toHaveLength(1);

      fork2.restore(snap0);
      const restoredRootCount = await fork2.query(
        async (ctx) => (await ctx.db.query("rootRows").collect()).length,
      );
      expect(restoredRootCount).toBe(80);
      const restoredCompA = await fork2.runInComponent("compA", (ctx) =>
        ctx.db.query("entries").collect(),
      );
      expect(restoredCompA.map((e) => [e.key, e.n])).toEqual([["a-seed", 10]]);

      const baseRootCount = await base.query(
        async (ctx) => (await ctx.db.query("rootRows").collect()).length,
      );
      expect(baseRootCount).toBe(80);
    } finally {
      fork2?.dispose();
      fork1?.dispose();
      base.dispose();
    }
  });

  test("single-table wipe after snapshot materializes CoW _tables overlay so old table rows are not retained", () => {
    const db = new PersistentDatabase(null, "");
    const ids: string[] = [];
    db.startTransaction(false);
    for (let i = 0; i < 64; i++) {
      ids.push(db.insert("items", { i }, 1_000 + i));
    }
    db.commit(1n);

    const snap = db.snapshot();
    const oldTableRef = snap.state.tables.get("items");
    expect(oldTableRef?.byId.size).toBe(64);

    db.startTransaction(false);
    for (let i = 0; i < ids.length; i++) {
      db.delete("items", ids[i]!);
    }
    db.commit(2n);

    const internal = db as unknown as {
      _tables: Map<string, { byId: { size: number } }>;
      _tablesShared: boolean;
      _tableOverlayName: string | null;
    };
    expect(internal._tablesShared).toBe(false);
    expect(internal._tableOverlayName).toBeNull();
    expect(internal._tables.get("items")).not.toBe(oldTableRef);
    expect(internal._tables.get("items")?.byId.size).toBe(0);
    expect(snap.state.tables.get("items")?.byId.size).toBe(64);
  });
});
