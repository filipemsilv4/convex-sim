import { afterEach, describe, expect, test, vi } from "vitest";
import {
  anyApi,
  defineSchema,
  defineTable,
  httpActionGeneric,
  httpRouter,
  internalMutationGeneric,
  mutationGeneric,
  queryGeneric,
} from "convex/server";
import { v } from "convex/values";
import {
  abandonScheduledFunctions,
  cancelScheduledFunctions,
  convexTest,
  defineTestApp,
  onScheduledFunctionFailed,
  settleScheduledFunctions,
  unfinishedScheduledFunctions,
  type ScheduledFunctionFailureEvent,
} from "../src/index.js";
import { PersistentBTree } from "../src/engine/btree.js";
import { Scheduler } from "../src/harness/scheduler.js";

const schema = defineSchema({
  ticks: defineTable({
    label: v.string(),
    at: v.number(),
  }),
  entries: defineTable({
    slug: v.string(),
    seq: v.number(),
    group: v.string(),
  })
    .index("by_slug", ["slug"])
    .index("by_group_seq", ["group", "seq"]),
});

const app = defineTestApp({ schema });

let reentrantRef: { advanceTime: (ms: number) => Promise<void> } | null = null;
let reentrantError: unknown = null;
let slowActionStarted: (() => void) | null = null;
let slowActionRelease: (() => void) | null = null;
let slowActionShouldFail = false;
let slowActionScheduleFollowUp = false;

const { api, internal, createTest } = app.defineModules({
  clock: {
    nowQuery: app.query({
      args: {},
      handler: async () => ({
        now: Date.now(),
        ctor: new Date().getTime(),
        str: Date(),
      }),
    }),
    nowMutation: app.mutation({
      args: {},
      handler: async () => ({
        now: Date.now(),
        ctor: new Date().getTime(),
        str: Date(),
      }),
    }),
    nowAction: app.action({
      args: {},
      handler: async () => ({
        now: Date.now(),
        ctor: new Date().getTime(),
        str: Date(),
      }),
    }),
    scheduleStep1: app.mutation({
      args: {},
      handler: async (ctx) => {
        await ctx.scheduler.runAfter(1_000, internal.clock.step1, {});
      },
    }),
    step1: app.internalMutation({
      args: {},
      handler: async (ctx) => {
        await ctx.db.insert("ticks", {
          label: "job1",
          at: Date.now(),
        });
        await ctx.scheduler.runAfter(2_000, internal.clock.step2, {});
      },
    }),
    step2: app.internalMutation({
      args: {},
      handler: async (ctx) => {
        await ctx.db.insert("ticks", {
          label: "job2",
          at: Date.now(),
        });
      },
    }),
    startRecurringMutation: app.mutation({
      args: { intervalMs: v.number() },
      handler: async (ctx, { intervalMs }) => {
        await ctx.scheduler.runAfter(intervalMs, internal.clock.recurringTick, {
          intervalMs,
          n: 1,
        });
      },
    }),
    recurringTick: app.internalMutation({
      args: { intervalMs: v.number(), n: v.number() },
      handler: async (ctx, { intervalMs, n }) => {
        await ctx.db.insert("ticks", {
          label: `tick-${n}`,
          at: Date.now(),
        });
        await ctx.scheduler.runAfter(intervalMs, internal.clock.recurringTick, {
          intervalMs,
          n: n + 1,
        });
      },
    }),
    startRecurringAction: app.mutation({
      args: { intervalMs: v.number() },
      handler: async (ctx, { intervalMs }) => {
        await ctx.scheduler.runAt(
          Date.now() + intervalMs,
          internal.clock.recurringAction,
          { intervalMs, n: 1 },
        );
      },
    }),
    recurringAction: app.internalAction({
      args: { intervalMs: v.number(), n: v.number() },
      handler: async (ctx, { intervalMs, n }) => {
        const now = Date.now();
        await ctx.runMutation(internal.clock.recordTick, {
          label: `action-${n}`,
          at: now,
        });
        await ctx.scheduler.runAt(
          Date.now() + intervalMs,
          internal.clock.recurringAction,
          { intervalMs, n: n + 1 },
        );
      },
    }),
    recordTick: app.internalMutation({
      args: {
        label: v.string(),
        at: v.number(),
      },
      handler: async (ctx, args) => {
        await ctx.db.insert("ticks", args);
      },
    }),
    runaway: app.internalMutation({
      args: {},
      handler: async (ctx) => {
        await ctx.scheduler.runAfter(0, internal.clock.runaway, {});
      },
    }),
    startRunaway: app.mutation({
      args: {},
      handler: async (ctx) => {
        await ctx.scheduler.runAfter(0, internal.clock.runaway, {});
      },
    }),
    reentrantJob: app.internalMutation({
      args: {},
      handler: async () => {
        try {
          await reentrantRef?.advanceTime(1_000);
        } catch (err) {
          reentrantError = err;
        }
      },
    }),
    scheduleReentrant: app.mutation({
      args: {},
      handler: async (ctx) => {
        await ctx.scheduler.runAfter(100, internal.clock.reentrantJob, {});
      },
    }),
    failingJob: app.internalMutation({
      args: {},
      handler: async () => {
        throw new Error("boom-scheduled");
      },
    }),
    scheduleSucceedingAndFailing: app.mutation({
      args: {},
      handler: async (ctx): Promise<{ okId: any; failId: any; canceledId: any }> => {
        const okId = await ctx.scheduler.runAfter(
          500,
          internal.clock.recordTick,
          { label: "ok", at: 0 },
        );
        const failId = await ctx.scheduler.runAfter(
          1_000,
          internal.clock.failingJob,
          {},
        );
        const canceledId = await ctx.scheduler.runAfter(
          1_500,
          internal.clock.recordTick,
          { label: "never", at: 0 },
        );
        await ctx.scheduler.cancel(canceledId);
        return { okId, failId, canceledId };
      },
    }),
    cancelInMutation: app.mutation({
      args: { id: v.id("_scheduled_functions") },
      handler: async (ctx, { id }) => {
        await ctx.scheduler.cancel(id);
      },
    }),
    cancelInAction: app.action({
      args: { id: v.id("_scheduled_functions") },
      handler: async (ctx, { id }) => {
        await ctx.scheduler.cancel(id);
      },
    }),
    listTicks: app.query({
      args: {},
      handler: async (ctx) => await ctx.db.query("ticks").collect(),
    }),
    whoamiQuery: app.query({
      args: {},
      handler: async (ctx) => {
        const id = await ctx.auth.getUserIdentity();
        return id ? { subject: id.subject, name: id.name ?? null } : null;
      },
    }),
    whoamiAndMetaMutation: app.mutation({
      args: {},
      handler: async (ctx) => {
        const id = await ctx.auth.getUserIdentity();
        const meta = await ctx.meta.getRequestMetadata();
        return {
          subject: id?.subject ?? null,
          ip: meta.ip,
          userAgent: meta.userAgent,
          scheduledFunctionId: meta.scheduledFunctionId,
          hasAuthToken: meta.authToken !== null,
        };
      },
    }),
    callExternalFetchAction: app.action({
      args: {},
      handler: async () => {
        const res = await fetch("https://example.test/callback");
        return await res.json();
      },
    }),
    scheduleImmediateChain: app.mutation({
      args: { label: v.string() },
      handler: async (ctx, { label }) => {
        await ctx.scheduler.runAfter(0, internal.clock.immediateStep1, {
          label,
        });
      },
    }),
    immediateStep1: app.internalMutation({
      args: { label: v.string() },
      handler: async (ctx, { label }) => {
        await ctx.db.insert("ticks", {
          label: `${label}-1`,
          at: Date.now(),
        });
        await ctx.scheduler.runAfter(0, internal.clock.recordTick, {
          label: `${label}-2`,
          at: Date.now(),
        });
      },
    }),
    scheduleFailing: app.mutation({
      args: { delayMs: v.number() },
      handler: async (ctx, { delayMs }): Promise<any> => {
        return await ctx.scheduler.runAfter(
          delayMs,
          internal.clock.failingJob,
          {},
        );
      },
    }),
    scheduleSlowAction: app.mutation({
      args: {},
      handler: async (ctx): Promise<any> => {
        return await ctx.scheduler.runAfter(0, internal.clock.slowAction, {});
      },
    }),
    slowAction: app.internalAction({
      args: {},
      handler: async (ctx) => {
        slowActionStarted?.();
        await new Promise<void>((resolve) => {
          slowActionRelease = resolve;
        });
        if (slowActionScheduleFollowUp) {
          await ctx.scheduler.runAfter(0, internal.clock.recordTick, {
            label: "should-not-schedule-after-cancel",
            at: 0,
          });
        }
        if (slowActionShouldFail) {
          throw new Error("slow-action-boom");
        }
      },
    }),
    scheduleFutureTick: app.mutation({
      args: { delayMs: v.number(), label: v.string() },
      handler: async (ctx, { delayMs, label }): Promise<any> => {
        return await ctx.scheduler.runAfter(
          delayMs,
          internal.clock.recordTick,
          { label, at: 0 },
        );
      },
    }),
    nestedInsertEntry: app.internalMutation({
      args: { slug: v.string(), seq: v.number(), group: v.string() },
      handler: async (ctx, args) => {
        return await ctx.db.insert("entries", args);
      },
    }),
    interleavedUniqueInsert500: app.mutation({
      args: { count: v.number() },
      handler: async (ctx, { count }) => {
        let duplicateCount = 0;
        for (let i = 0; i < count; i++) {
          const slug = `item-${String(i).padStart(4, "0")}`;
          const existing = await ctx.db
            .query("entries")
            .withIndex("by_slug", (q) => q.eq("slug", slug))
            .first();
          if (existing !== null) {
            duplicateCount += 1;
          } else {
            await ctx.db.insert("entries", {
              slug,
              seq: i,
              group: i % 2 === 0 ? "even" : "odd",
            });
          }
        }
        const hit = await ctx.db
          .query("entries")
          .withIndex("by_slug", (q) => q.eq("slug", "item-0250"))
          .first();
        const descTop = await ctx.db
          .query("entries")
          .withIndex("by_group_seq", (q) => q.eq("group", "even"))
          .order("desc")
          .take(3);
        return {
          duplicateCount,
          hitSeq: hit?.seq ?? -1,
          descTopSeqs: descTop.map((d) => d.seq),
        };
      },
    }),
    interleavedNestedMergeAndMidCursor: app.mutation({
      args: {},
      handler: async (ctx) => {
        for (let i = 0; i < 25; i++) {
          await ctx.db.insert("entries", {
            slug: `k-${String(i).padStart(3, "0")}`,
            seq: i,
            group: "g1",
          });
        }
        const before = await ctx.db
          .query("entries")
          .withIndex("by_slug", (q) => q.eq("slug", "k-010"))
          .first();
        expect(before?.seq).toBe(10);

        await ctx.runMutation(internal.clock.nestedInsertEntry, {
          slug: "k-999",
          seq: 999,
          group: "g1",
        });
        const nestedHit = await ctx.db
          .query("entries")
          .withIndex("by_slug", (q) => q.eq("slug", "k-999"))
          .first();
        expect(nestedHit?.seq).toBe(999);

        const seenSlugs: string[] = [];
        for await (const doc of ctx.db
          .query("entries")
          .withIndex("by_group_seq", (q) => q.eq("group", "g1"))) {
          seenSlugs.push(doc.slug);
          await ctx.db.patch(doc._id, { seq: doc.seq + 10_000 });
          if (doc.slug === "k-005") {
            await ctx.db.insert("entries", {
              slug: "k-mid-cursor",
              seq: 5000,
              group: "g1",
            });
          }
        }

        const byIdAll = await ctx.db
          .query("entries")
          .withIndex("by_id")
          .collect();

        return {
          seenCount: seenSlugs.length,
          hasMidCursorInOriginalScan: seenSlugs.includes("k-mid-cursor"),
          finalCount: byIdAll.length,
        };
      },
    }),
  },
});

afterEach(() => {
  vi.useRealTimers();
  reentrantRef = null;
  reentrantError = null;
  slowActionRelease?.();
  slowActionStarted = null;
  slowActionRelease = null;
  slowActionShouldFail = false;
  slowActionScheduleFollowUp = false;
  abandonScheduledFunctions();
  cancelScheduledFunctions();
});

describe("virtual clock, chronological stepping, and VirtualDate", () => {
  test("chronological stepping: job 1 at T+1000 schedules job 2 via runAfter(2000), advanceTime(10000) fires both at exact times and finishes at T+10000", async () => {
    vi.useFakeTimers();
    const T0 = 1_700_000_000_000;
    vi.setSystemTime(T0);

    const t = createTest();
    try {
      await t.mutation(api.clock.scheduleStep1, {});
      await t.advanceTime(10_000);

      const ticks = await t.query(api.clock.listTicks, {});
      expect(ticks.map((r) => ({ label: r.label, at: r.at }))).toEqual([
        { label: "job1", at: T0 + 1_000 },
        { label: "job2", at: T0 + 3_000 },
      ]);

      const endNow = await t.query(api.clock.nowQuery, {});
      expect(endNow.now).toBe(T0 + 10_000);
      expect(endNow.ctor).toBe(T0 + 10_000);
    } finally {
      t.dispose();
    }
  });

  test("recurring self-rescheduling job (runAfter(5000)) fires 3 times during advanceTime(15000)", async () => {
    vi.useFakeTimers();
    const T0 = 1_700_000_000_000;
    vi.setSystemTime(T0);

    const t = createTest();
    try {
      await t.mutation(api.clock.startRecurringMutation, { intervalMs: 5_000 });
      await t.advanceTime(15_000);

      const ticks = await t.query(api.clock.listTicks, {});
      expect(ticks.map((r) => ({ label: r.label, at: r.at }))).toEqual([
        { label: "tick-1", at: T0 + 5_000 },
        { label: "tick-2", at: T0 + 10_000 },
        { label: "tick-3", at: T0 + 15_000 },
      ]);
    } finally {
      t.dispose();
    }
  });

  test("actions and HTTP actions observe VirtualDate in lockstep (no infinite loop on runAt(Date.now() + 5000))", async () => {
    vi.useFakeTimers();
    const T0 = 1_700_000_000_000;
    vi.setSystemTime(T0);

    const t = createTest();
    try {
      await t.mutation(api.clock.startRecurringAction, { intervalMs: 5_000 });
      await t.advanceTime(15_000);

      const ticks = await t.query(api.clock.listTicks, {});
      expect(ticks.map((r) => ({ label: r.label, at: r.at }))).toEqual([
        { label: "action-1", at: T0 + 5_000 },
        { label: "action-2", at: T0 + 10_000 },
        { label: "action-3", at: T0 + 15_000 },
      ]);

      await t.advanceTime(1_000);

      const qTime = await t.query(api.clock.nowQuery, {});
      const mTime = await t.mutation(api.clock.nowMutation, {});
      const aTime = await t.action(api.clock.nowAction, {});
      expect(qTime.now).toBe(T0 + 16_000);
      expect(mTime.now).toBe(T0 + 16_000);
      expect(aTime.now).toBe(T0 + 16_000);
      expect(aTime.ctor).toBe(T0 + 16_000);
      expect(aTime.str).toBe(new Date(T0 + 16_000).toString());
    } finally {
      t.dispose();
    }

    const http = httpRouter();
    http.route({
      path: "/now",
      method: "GET",
      handler: httpActionGeneric(async () => {
        return new Response(
          JSON.stringify({
            now: Date.now(),
            ctor: new Date().getTime(),
            str: Date(),
          }),
          { headers: { "content-type": "application/json" } },
        );
      }),
    });
    const tHttp = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/http.js": async () => ({ default: http }),
    });
    try {
      await tHttp.advanceTime(60_000);
      const res = await tHttp.fetch("/now");
      const body = (await res.json()) as {
        now: number;
        ctor: number;
        str: string;
      };
      expect(body.now).toBe(T0 + 60_000);
      expect(body.ctor).toBe(T0 + 60_000);
      expect(body.str).toBe(new Date(T0 + 60_000).toString());
    } finally {
      tHttp.dispose();
    }
  });

  test("escaped Date reference called outside a UDF returns real wall time (never Invalid Date)", async () => {
    const t = createTest();
    try {
      await t.advanceTime(86_400_000);
      let escapedDate: DateConstructor | null = null;

      await t.query(async () => {
        escapedDate = Date;
      });

      expect(escapedDate).not.toBeNull();
      const realBefore = Date.now();
      const fromEscapedNow = escapedDate!.now();
      const fromEscapedCtor = new escapedDate!();
      const fromEscapedCall = escapedDate!();
      const realAfter = Date.now();

      expect(Number.isNaN(fromEscapedNow)).toBe(false);
      expect(Number.isNaN(fromEscapedCtor.getTime())).toBe(false);
      expect(fromEscapedNow).toBeGreaterThanOrEqual(realBefore - 10);
      expect(fromEscapedNow).toBeLessThanOrEqual(realAfter + 10);
      expect(fromEscapedCtor.getTime()).toBeGreaterThanOrEqual(realBefore - 10);
      expect(fromEscapedCtor.getTime()).toBeLessThanOrEqual(realAfter + 10);
      expect(typeof fromEscapedCall).toBe("string");
      expect(fromEscapedCall).not.toBe("Invalid Date");
    } finally {
      t.dispose();
    }
  });

  test("real->fake timer switch drains runAfter(0) cleanly without idle-turn flakiness", async () => {
    const t = createTest();
    try {
      await t.mutation(internal.clock.recordTick, {
        label: "before",
        at: 0,
      });
      await t.run(async (ctx) => {
        await ctx.scheduler.runAfter(0, internal.clock.recordTick, {
          label: "after-switch",
          at: Date.now(),
        });
      });

      vi.useFakeTimers();
      await t.finishAllScheduledFunctions(vi.runAllTimers);

      const ticks = await t.query(api.clock.listTicks, {});
      expect(ticks.map((r) => r.label)).toEqual(["before", "after-switch"]);
    } finally {
      t.dispose();
    }
  });

  test("maxSteps guard stops runaway runAfter(0) loops cleanly", async () => {
    const t = createTest();
    try {
      await t.mutation(api.clock.startRunaway, {});
      await expect(
        t.advanceTime(0, { maxSteps: 5 }),
      ).rejects.toThrow(/exceeded maximum of 5 scheduled function steps/i);

      await expect(
        t.drainScheduled({ maxSteps: 3 }),
      ).rejects.toThrow(/exceeded maximum of 3 scheduled function steps/i);
    } finally {
      t.dispose();
    }
  });

  test("rejects negative/fractional/NaN/Infinity ms, uncommitted-tx calls, disposed instances, and re-entrant advanceTime", async () => {
    const t = createTest();
    try {
      await expect(t.advanceTime(-1)).rejects.toThrow(/non-negative integer/i);
      await expect(t.advanceTime(0.5)).rejects.toThrow(/non-negative integer/i);
      await expect(t.advanceTime(Number.NaN)).rejects.toThrow(
        /non-negative integer/i,
      );
      await expect(t.advanceTime(Number.POSITIVE_INFINITY)).rejects.toThrow(
        /non-negative integer/i,
      );

      await t.mutation(internal.clock.recordTick, {
        label: "after-fractional-reject",
        at: 1,
      });
      expect(
        (await t.query(api.clock.listTicks, {})).map((r) => r.label),
      ).toEqual(["after-fractional-reject"]);

      await expect(
        t.run(async () => {
          await t.advanceTime(100);
        }),
      ).rejects.toThrow(/transaction is in progress/i);

      await expect(
        t.run(async () => {
          await t.drainScheduled();
        }),
      ).rejects.toThrow(/transaction is in progress/i);

      reentrantRef = t;
      await t.mutation(api.clock.scheduleReentrant, {});
      await t.advanceTime(500);
      expect(reentrantError).toBeInstanceOf(Error);
      expect((reentrantError as Error).message).toMatch(/re-entrant/i);
    } finally {
      t.dispose();
    }

    await expect(t.advanceTime(100)).rejects.toThrow(/disposed/i);
    await expect(t.drainScheduled()).rejects.toThrow(/disposed/i);
  });

  test("scheduler.runAt(NaN) and invalid Date throw cleanly without poisoning subsequent scheduled jobs", async () => {
    const t = createTest();
    try {
      await expect(
        t.run(async (ctx) => {
          await ctx.scheduler.runAt(Number.NaN, internal.clock.recordTick, {
            label: "bad-nan",
            at: 0,
          });
        }),
      ).rejects.toThrow(/finite timestamp or Date/i);

      await expect(
        t.run(async (ctx) => {
          await ctx.scheduler.runAt(
            new Date("invalid"),
            internal.clock.recordTick,
            { label: "bad-date", at: 0 },
          );
        }),
      ).rejects.toThrow(/finite timestamp or Date/i);

      await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 100,
        label: "valid-after-bad-runAt",
      });
      await t.advanceTime(200);
      expect(
        (await t.query(api.clock.listTicks, {})).map((r) => r.label),
      ).toEqual(["valid-after-bad-runAt"]);
    } finally {
      t.dispose();
    }
  });

  test("fork() does not resurrect already-completed immediate jobs under backward system-time jumps", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const T1 = Date.UTC(2026, 5, 1, 12, 0, 0);
    vi.setSystemTime(T1);

    const t = createTest();
    try {
      await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 5 * 60_000,
        label: "future-5m",
      });

      vi.setSystemTime(T1 + 86_400_000);
      await t.mutation(api.clock.scheduleImmediateChain, {
        label: "ran-once",
      });

      vi.setSystemTime(T1);
      await settleScheduledFunctions();
      expect(
        (await t.query(api.clock.listTicks, {})).map((r) => r.label),
      ).toEqual(["ran-once-1", "ran-once-2"]);

      const snap = t.snapshot();
      const fork = snap.fork();
      try {
        await fork.advanceTime(2 * 86_400_000);
        const forkLabels = (await fork.query(api.clock.listTicks, {})).map(
          (r) => r.label,
        );
        expect(forkLabels).toEqual(["ran-once-1", "ran-once-2", "future-5m"]);
      } finally {
        fork.dispose();
      }
    } finally {
      t.dispose();
    }
  });

  test("finishAllScheduledFunctions drains future jobs with fixed-step timer advancer", async () => {
    vi.useFakeTimers();
    const t = createTest();
    try {
      await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 5_000,
        label: "five-seconds-later",
      });

      await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(1_000), 1_000);

      const ticks = await t.query(api.clock.listTicks, {});
      expect(ticks.map((r) => r.label)).toEqual(["five-seconds-later"]);
    } finally {
      t.dispose();
    }
  });

  test("finishAllScheduledFunctions drains near-expiry real-timer job under fake timers", async () => {
    const t = createTest();
    try {
      await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 15,
        label: "near-expiry-real",
      });

      vi.useFakeTimers();
      await t.finishAllScheduledFunctions(vi.runAllTimers);

      const ticks = await t.query(api.clock.listTicks, {});
      expect(ticks.map((r) => r.label)).toEqual(["near-expiry-real"]);
    } finally {
      t.dispose();
    }
  });

  test("finishAllScheduledFunctions yields real turns so fixed-step advancer observes microtask readiness", async () => {
    vi.useFakeTimers();
    const t = createTest();
    try {
      await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 3_000,
        label: "gated-step",
      });

      let ready = true;
      let steps = 0;
      await t.finishAllScheduledFunctions(() => {
        if (!ready) {
          return;
        }
        ready = false;
        steps += 1;
        vi.advanceTimersByTime(1_000);
        void t.finishInProgressScheduledFunctions().then(() => {
          ready = true;
        });
      });

      expect(steps).toBeGreaterThanOrEqual(3);
      const ticks = await t.query(api.clock.listTicks, {});
      expect(ticks.map((r) => r.label)).toEqual(["gated-step"]);
    } finally {
      t.dispose();
    }
  });

  test("finishAllScheduledFunctions resumes when advancer stalls initially then advances on a later turn", async () => {
    vi.useFakeTimers();
    const t = createTest();
    try {
      await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 2_000,
        label: "resumed-after-stall",
      });

      let calls = 0;
      await t.finishAllScheduledFunctions(() => {
        calls += 1;
        if (calls >= 4) {
          vi.advanceTimersByTime(2_000);
        }
      });

      expect(calls).toBeGreaterThanOrEqual(4);
      const ticks = await t.query(api.clock.listTicks, {});
      expect(ticks.map((r) => r.label)).toEqual(["resumed-after-stall"]);
    } finally {
      t.dispose();
    }
  });

  test("finishAllScheduledFunctions stops at the 21-call idle cap for stalled advancer on long delay", async () => {
    vi.useFakeTimers();
    const t = createTest();
    try {
      await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 3_600_000,
        label: "unreached-far-future",
      });

      let calls = 0;
      await t.finishAllScheduledFunctions(() => {
        calls += 1;
      });

      expect(calls).toBe(21);
      const ticks = await t.query(api.clock.listTicks, {});
      expect(ticks).toEqual([]);
    } finally {
      t.dispose();
    }
  });

  test("finishAllScheduledFunctions exits cleanly without hanging or throwing when t is disposed during idle yield", async () => {
    vi.useFakeTimers();
    const t = createTest();
    try {
      await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 60_000,
        label: "disposed-mid-idle",
      });

      let calls = 0;
      await t.finishAllScheduledFunctions(() => {
        calls += 1;
        if (calls === 2) {
          t.dispose();
        }
      });

      expect(calls).toBe(2);
    } finally {
      t.dispose();
    }
  });

  test("finishAllScheduledFunctions returns immediately when only far-future real-timer jobs remain", async () => {
    const t = createTest();
    try {
      await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 10_000,
        label: "far-future-real",
      });
      await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 0,
        label: "immediate-real",
      });

      let calls = 0;
      await t.finishAllScheduledFunctions(() => {
        calls += 1;
      });

      expect(calls).toBeLessThan(10);
      const ticks = await t.query(api.clock.listTicks, {});
      expect(ticks.map((r) => r.label)).toEqual(["immediate-real"]);
    } finally {
      t.dispose();
    }
  });

  test("finishAllScheduledFunctions skips idle spin under fake timers when only far-future real-timer jobs remain", async () => {
    const t = createTest();
    try {
      await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 60_000,
        label: "far-future-real-under-fake",
      });

      vi.useFakeTimers();
      let calls = 0;
      await t.finishAllScheduledFunctions(() => {
        calls += 1;
        vi.runAllTimers();
      });

      expect(calls).toBe(1);
      const ticks = await t.query(api.clock.listTicks, {});
      expect(ticks).toEqual([]);
    } finally {
      vi.useRealTimers();
      t.dispose();
    }
  });

  test("settleScheduledFunctions still throws on disposed or in-transaction instances with lazy null scheduler", async () => {
    const t = createTest();
    try {
      await expect(
        t.run(async () => {
          await settleScheduledFunctions(t);
        }),
      ).rejects.toThrow(
        "drainScheduled: cannot drain scheduled functions while a transaction is in progress.",
      );
      t.dispose();
      await expect(settleScheduledFunctions(t)).rejects.toThrow(
        "drainScheduled: cannot drain scheduled functions on a disposed instance.",
      );
    } finally {
      t.dispose();
    }
  });

  test("finishAllScheduledFunctions waits for concurrent in-flight mutation even with a far-future real timer pending", async () => {
    const t = createTest();
    try {
      await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 60_000,
        label: "far-future",
      });

      const mutP = t.run(async (ctx) => {
        await Promise.resolve();
        await ctx.scheduler.runAfter(0, internal.clock.recordTick, {
          label: "near",
          at: 1,
        });
      });

      await t.finishAllScheduledFunctions(() => {});
      await mutP;

      const ticks = await t.query(api.clock.listTicks, {});
      expect(ticks.map((r) => r.label)).toEqual(["near"]);
    } finally {
      t.dispose();
    }
  });

  test("vi.resetModules while fake timers are active preserves real host timers for finishAllScheduledFunctions", async () => {
    const resetMod = {
      recordTick: internalMutationGeneric({
        args: { label: v.string(), at: v.number() },
        handler: async (ctx, args) => {
          await ctx.db.insert("ticks", args);
        },
      }),
      scheduleFutureTick: mutationGeneric({
        args: { delayMs: v.number(), label: v.string() },
        handler: async (ctx, { delayMs, label }) => {
          await ctx.scheduler.runAfter(delayMs, internal.clock.recordTick, {
            label,
            at: delayMs,
          });
        },
      }),
      listTicks: queryGeneric({
        args: {},
        handler: async (ctx) => await ctx.db.query("ticks").collect(),
      }),
    };
    const resetModules = {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/clock.js": async () => resetMod,
    };

    vi.useFakeTimers();
    vi.resetModules();
    const { convexTest: reloadedConvexTest } = await import("../src/index.js");
    const tFake = reloadedConvexTest(schema, resetModules);
    let tReal: ReturnType<typeof reloadedConvexTest> | null = null;
    try {
      await tFake.mutation(api.clock.scheduleFutureTick, {
        delayMs: 5_000,
        label: "fake-after-reset",
      });
      await tFake.finishAllScheduledFunctions(
        () => vi.advanceTimersByTime(1_000),
        1_000,
      );
      const fakeTicks = await tFake.query(api.clock.listTicks, {});
      expect(fakeTicks.map((r) => r.label)).toEqual(["fake-after-reset"]);

      vi.useRealTimers();
      tReal = reloadedConvexTest(schema, resetModules);
      await tReal.mutation(api.clock.scheduleFutureTick, {
        delayMs: 10_000,
        label: "real-far-after-reset",
      });
      await tReal.finishAllScheduledFunctions(() => {});
      const realTicks = await tReal.query(api.clock.listTicks, {});
      expect(realTicks).toEqual([]);
    } finally {
      vi.useRealTimers();
      tReal?.dispose();
      tFake.dispose();
    }
  });

  test("top-level accessor auth and request metadata stay isolated when called inside t.run() or mocked fetch() in an action", async () => {
    const t = createTest();
    const alice = t
      .withIdentity({ subject: "alice", name: "Alice" })
      .withRequestMetadata({ ip: "10.0.0.1", userAgent: "alice-ua" });
    const bob = t
      .withIdentity({ subject: "bob", name: "Bob" })
      .withRequestMetadata({ ip: "10.0.0.2", userAgent: "bob-ua" });

    try {
      const insideRun = await t.run(async (ctx) => {
        const outerId = await ctx.auth.getUserIdentity();
        const outerMeta = await ctx.meta.getRequestMetadata();
        const aliceQuery = await alice.query(api.clock.whoamiQuery, {});
        const aliceMut = await alice.mutation(
          api.clock.whoamiAndMetaMutation,
          {},
        );
        const outerIdAfter = await ctx.auth.getUserIdentity();
        return { outerId, outerMeta, aliceQuery, aliceMut, outerIdAfter };
      });

      expect(insideRun.outerId).toBeNull();
      expect(insideRun.outerMeta.ip).toBeNull();
      expect(insideRun.outerIdAfter).toBeNull();
      expect(insideRun.aliceQuery).toEqual({ subject: "alice", name: "Alice" });
      expect(insideRun.aliceMut).toEqual({
        subject: "alice",
        ip: "10.0.0.1",
        userAgent: "alice-ua",
        scheduledFunctionId: null,
        hasAuthToken: true,
      });

      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async () => {
          const aliceQuery = await alice.query(api.clock.whoamiQuery, {});
          const aliceMut = await alice.mutation(
            api.clock.whoamiAndMetaMutation,
            {},
          );
          const unauthMut = await t.mutation(
            api.clock.whoamiAndMetaMutation,
            {},
          );
          return new Response(
            JSON.stringify({ aliceQuery, aliceMut, unauthMut }),
            { headers: { "content-type": "application/json" } },
          );
        });

      try {
        const result = await bob.action(api.clock.callExternalFetchAction, {});
        expect(result.aliceQuery).toEqual({ subject: "alice", name: "Alice" });
        expect(result.aliceMut).toEqual({
          subject: "alice",
          ip: "10.0.0.1",
          userAgent: "alice-ua",
          scheduledFunctionId: null,
          hasAuthToken: true,
        });
        expect(result.unauthMut).toEqual({
          subject: null,
          ip: null,
          userAgent: null,
          scheduledFunctionId: null,
          hasAuthToken: false,
        });
      } finally {
        fetchSpy.mockRestore();
      }
    } finally {
      t.dispose();
    }
  });

  test("t.dispose() while a scheduled action is in-flight produces zero unhandled rejections and clears global trackers", async () => {
    const t = createTest();
    try {
      const started = new Promise<void>((resolve) => {
        slowActionStarted = resolve;
      });
      await t.mutation(api.clock.scheduleSlowAction, {});
      await started;

      expect(unfinishedScheduledFunctions()).toEqual(["clock:slowAction"]);

      t.dispose();

      expect(unfinishedScheduledFunctions()).toEqual([]);
      await settleScheduledFunctions();

      slowActionRelease?.();
      await t.finishInProgressScheduledFunctions();
    } finally {
      t.dispose();
    }
  });

  test("completedTime recorded on both success and failure; canceling terminal jobs is a no-op", async () => {
    vi.useFakeTimers();
    const T0 = 1_700_000_000_000;
    vi.setSystemTime(T0);

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const t = createTest();
    try {
      const { okId, failId, canceledId } = await t.mutation(
        api.clock.scheduleSucceedingAndFailing,
        {},
      );

      await t.advanceTime(2_000);

      const [okJob, failJob, canceledJob] = await t.run(async (ctx) => [
        await ctx.db.system.get("_scheduled_functions", okId),
        await ctx.db.system.get("_scheduled_functions", failId),
        await ctx.db.system.get("_scheduled_functions", canceledId),
      ]);

      expect(okJob!.state).toEqual({ kind: "success" });
      expect(okJob!.completedTime).toBe(T0 + 500);

      expect(failJob!.state).toEqual({ kind: "failed" });
      expect(failJob!.completedTime).toBe(T0 + 1_000);

      expect(canceledJob!.state).toEqual({ kind: "canceled" });

      await t.mutation(api.clock.cancelInMutation, { id: okId });
      await t.mutation(api.clock.cancelInMutation, { id: failId });
      await t.mutation(api.clock.cancelInMutation, { id: canceledId });
      await t.action(api.clock.cancelInAction, { id: okId });
      await t.action(api.clock.cancelInAction, { id: failId });
      await t.action(api.clock.cancelInAction, { id: canceledId });

      const [okAfter, failAfter, canceledAfter] = await t.run(async (ctx) => [
        await ctx.db.system.get("_scheduled_functions", okId),
        await ctx.db.system.get("_scheduled_functions", failId),
        await ctx.db.system.get("_scheduled_functions", canceledId),
      ]);

      expect(okAfter!.state).toEqual({ kind: "success" });
      expect(failAfter!.state).toEqual({ kind: "failed" });
      expect(canceledAfter!.state).toEqual({ kind: "canceled" });
    } finally {
      t.dispose();
      errSpy.mockRestore();
    }
  });
});

describe("dual 0-arg global and 1-arg per-instance scheduler helpers", () => {
  test("0-arg global settleScheduledFunctions, unfinishedScheduledFunctions, and cancelScheduledFunctions across multiple instances", async () => {
    const t1 = createTest();
    const t2 = createTest();
    try {
      await t1.mutation(api.clock.scheduleImmediateChain, { label: "a" });
      await t2.mutation(api.clock.scheduleImmediateChain, { label: "b" });
      const futureJobId = await t1.mutation(api.clock.scheduleFutureTick, {
        delayMs: 60_000,
        label: "future-canceled",
      });

      expect(unfinishedScheduledFunctions()).toEqual([
        "clock:immediateStep1",
        "clock:immediateStep1",
      ]);

      const t1Unfinished = unfinishedScheduledFunctions(t1);
      expect(t1Unfinished.map((j) => j.name)).toEqual([
        "clock:immediateStep1",
        "clock:recordTick",
      ]);

      await settleScheduledFunctions();

      expect(unfinishedScheduledFunctions()).toEqual([]);
      expect(
        (await t1.query(api.clock.listTicks, {})).map((r) => r.label),
      ).toEqual(["a-1", "a-2"]);
      expect(
        (await t2.query(api.clock.listTicks, {})).map((r) => r.label),
      ).toEqual(["b-1", "b-2"]);

      cancelScheduledFunctions();
      expect(unfinishedScheduledFunctions(t1)).toEqual([]);
      const canceledJob = await t1.run((ctx) =>
        ctx.db.system.get("_scheduled_functions", futureJobId),
      );
      expect(canceledJob?.state).toEqual({ kind: "canceled" });

      await t1.advanceTime(120_000);
      await t1.drainScheduled();
      expect(
        (await t1.query(api.clock.listTicks, {})).map((r) => r.label),
      ).toEqual(["a-1", "a-2"]);

      await t1.mutation(api.clock.scheduleImmediateChain, { label: "post" });
      await settleScheduledFunctions();
      expect(
        (await t1.query(api.clock.listTicks, {})).map((r) => r.label),
      ).toEqual(["a-1", "a-2", "post-1", "post-2"]);
    } finally {
      t1.dispose();
      t2.dispose();
    }
  });

  test("vi.useFakeTimers({ toFake: ['Date'] }) with rapid multi-mutation runAfter(0) settles immediately without spinning", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 10, 3, 12));
    const t = createTest();
    try {
      for (let i = 0; i < 6; i++) {
        await t.mutation(api.clock.nowMutation, {});
      }
      await t.mutation(api.clock.scheduleImmediateChain, { label: "frozen-date" });

      await settleScheduledFunctions();
      expect(unfinishedScheduledFunctions()).toEqual([]);

      const labels = (await t.query(api.clock.listTicks, {})).map((r) => r.label);
      expect(labels).toContain("frozen-date-1");
      expect(labels).toContain("frozen-date-2");
    } finally {
      t.dispose();
    }
  });

  test("vi.useFakeTimers({ toFake: ['Date'] }) backward system-time jump does not starve due runAfter(0) jobs behind earlier future jobs", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const T1 = Date.UTC(2026, 5, 1, 12, 0, 0);
    vi.setSystemTime(T1);
    const t = createTest();
    try {
      await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 5 * 60_000,
        label: "future-5m",
      });

      vi.setSystemTime(T1 + 86_400_000);
      await t.mutation(api.clock.scheduleImmediateChain, {
        label: "after-jump",
      });

      vi.setSystemTime(T1);

      await settleScheduledFunctions();
      expect(unfinishedScheduledFunctions()).toEqual([]);

      const labels = (await t.query(api.clock.listTicks, {})).map(
        (r) => r.label,
      );
      expect(labels).toEqual(["after-jump-1", "after-jump-2"]);

      const stillPending = unfinishedScheduledFunctions(t);
      expect(stillPending.map((j) => j.name)).toEqual(["clock:recordTick"]);
    } finally {
      t.dispose();
    }
  });

  test("0-arg cancelScheduledFunctions prevents still-running jobs from earlier epoch from scheduling new jobs", async () => {
    const t = createTest();
    try {
      const started = new Promise<void>((resolve) => {
        slowActionStarted = resolve;
      });
      slowActionScheduleFollowUp = true;

      await t.mutation(api.clock.scheduleSlowAction, {});
      await started;

      expect(unfinishedScheduledFunctions()).toEqual(["clock:slowAction"]);

      cancelScheduledFunctions();

      slowActionRelease?.();
      await settleScheduledFunctions();
      await t.finishInProgressScheduledFunctions();

      expect(unfinishedScheduledFunctions()).toEqual([]);
      expect(await t.query(api.clock.listTicks, {})).toEqual([]);
    } finally {
      t.dispose();
    }
  });

  test("1-arg per-instance cancelScheduledFunctions, settleScheduledFunctions, and abandonScheduledFunctions", async () => {
    const t = createTest();
    try {
      await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 30_000,
        label: "later-1",
      });
      await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 40_000,
        label: "later-2",
      });

      const canceledCount = await cancelScheduledFunctions(t);
      expect(canceledCount).toBe(2);
      expect(unfinishedScheduledFunctions(t)).toEqual([]);

      await t.mutation(api.clock.scheduleImmediateChain, { label: "inst" });
      await settleScheduledFunctions(t);
      expect(
        (await t.query(api.clock.listTicks, {})).map((r) => r.label),
      ).toEqual(["inst-1", "inst-2"]);

      vi.useFakeTimers();
      await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 500,
        label: "abandoned-inst",
      });
      abandonScheduledFunctions(t);
      vi.advanceTimersByTime(1_000);
      await t.finishInProgressScheduledFunctions();
      expect(
        (await t.query(api.clock.listTicks, {})).map((r) => r.label),
      ).toEqual(["inst-1", "inst-2"]);
    } finally {
      t.dispose();
    }
  });

  test("0-arg abandonScheduledFunctions stops settleScheduledFunctions from waiting and suppresses global failure reporting", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const globalFailures: ScheduledFunctionFailureEvent[] = [];
    const unsubGlobal = onScheduledFunctionFailed((job) => {
      globalFailures.push(job);
    });

    const t = createTest();
    try {
      const started = new Promise<void>((resolve) => {
        slowActionStarted = resolve;
      });
      slowActionShouldFail = true;

      await t.mutation(api.clock.scheduleSlowAction, {});
      await started;

      expect(unfinishedScheduledFunctions()).toEqual(["clock:slowAction"]);

      abandonScheduledFunctions();
      expect(unfinishedScheduledFunctions()).toEqual([]);

      await settleScheduledFunctions();

      slowActionRelease?.();
      await t.finishInProgressScheduledFunctions();
      expect(globalFailures).toEqual([]);
    } finally {
      unsubGlobal();
      t.dispose();
      errSpy.mockRestore();
    }
  });

  test("onScheduledFunctionFailed supports both 1-arg global and 2-arg per-instance listeners with { name, error, jobId, componentPath, udfPath, args }", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const globalEvents: ScheduledFunctionFailureEvent[] = [];
    const instanceEvents: ScheduledFunctionFailureEvent[] = [];

    const unsubGlobal = onScheduledFunctionFailed((job) => {
      globalEvents.push(job);
    });
    const t = createTest();
    const unsubInstance = onScheduledFunctionFailed(t, (job) => {
      instanceEvents.push(job);
    });

    try {
      const failId = await t.mutation(api.clock.scheduleFailing, {
        delayMs: 0,
      });
      await settleScheduledFunctions();

      expect(globalEvents).toHaveLength(1);
      expect(instanceEvents).toHaveLength(1);

      for (const evt of [globalEvents[0]!, instanceEvents[0]!]) {
        expect(evt.name).toBe("clock:failingJob");
        expect(evt.jobId).toBe(failId);
        expect(evt.componentPath).toBe("");
        expect(evt.udfPath).toBe("clock:failingJob");
        expect(evt.args).toEqual({});
        expect(evt.error).toBeInstanceOf(Error);
        expect((evt.error as Error).message).toBe("boom-scheduled");
      }

      await t.mutation(api.clock.scheduleFailing, { delayMs: 25 });
      await new Promise((resolve) => setTimeout(resolve, 60));
      await t.finishInProgressScheduledFunctions();
      expect(globalEvents).toHaveLength(1);
      expect(instanceEvents).toHaveLength(2);

      unsubGlobal();
      unsubInstance();
      await t.mutation(api.clock.scheduleFailing, { delayMs: 0 });
      await settleScheduledFunctions();
      expect(globalEvents).toHaveLength(1);
      expect(instanceEvents).toHaveLength(2);
    } finally {
      unsubGlobal();
      unsubInstance();
      t.dispose();
      errSpy.mockRestore();
    }
  });

  test("throwing onScheduledFunctionFailed listener still marks the scheduled job as failed", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const t = createTest();
    const unsub = onScheduledFunctionFailed(t, () => {
      throw new Error("listener-explosion");
    });

    try {
      const failId = await t.mutation(api.clock.scheduleFailing, {
        delayMs: 0,
      });
      await settleScheduledFunctions(t);

      const job = await t.run((ctx) =>
        ctx.db.system.get("_scheduled_functions", failId),
      );
      expect(job?.state).toEqual({ kind: "failed" });
      expect(typeof job?.completedTime).toBe("number");
    } finally {
      unsub();
      t.dispose();
      errSpy.mockRestore();
    }
  });
});

describe("intra-transaction overlay B+Tree and owner-tagged CoW B+Tree immutability", () => {
  test("500 interleaved indexed first() + insert() inside one mutation completes with exact correctness", async () => {
    const t = createTest();
    try {
      const res = await t.mutation(api.clock.interleavedUniqueInsert500, {
        count: 500,
      });

      expect(res.duplicateCount).toBe(0);
      expect(res.hitSeq).toBe(250);
      expect(res.descTopSeqs).toEqual([498, 496, 494]);

      const committedCount = await t.run(async (ctx) => {
        const all = await ctx.db.query("entries").collect();
        return all.length;
      });
      expect(committedCount).toBe(500);
    } finally {
      t.dispose();
    }
  });

  test("nested layer commit, by_id overlay index tree, and mid-cursor writes remain snapshot-consistent", async () => {
    const t = createTest();
    try {
      await t.run(async (ctx) => {
        for (let i = 0; i < 5; i++) {
          await ctx.db.insert("entries", {
            slug: `committed-${i}`,
            seq: -10 - i,
            group: "g1",
          });
        }
      });

      const res = await t.mutation(
        api.clock.interleavedNestedMergeAndMidCursor,
        {},
      );
      expect(res.seenCount).toBe(31);
      expect(res.hasMidCursorInOriginalScan).toBe(false);
      expect(res.finalCount).toBe(32);
    } finally {
      t.dispose();
    }
  });

  test("owner-tagged CoW PersistentBTree preserves snapshot immutability across splits, borrows, merges, and full drains", () => {
    const cmp = (a: number, b: number) => a - b;
    let tree = new PersistentBTree<number, string>(cmp);

    for (let i = 0; i < 600; i++) {
      const k = (i * 37) % 600;
      tree = tree.set(k, `v-${k}`);
    }
    expect(tree.size).toBe(600);

    const snap1 = tree.clone();
    expect(snap1.size).toBe(600);

    for (let i = 0; i < 600; i += 2) {
      tree = tree.set(i, `updated-${i}`);
    }
    for (let i = 1; i < 600; i += 2) {
      tree = tree.delete(i);
    }
    for (let i = 600; i < 800; i++) {
      tree = tree.set(i, `extra-${i}`);
    }
    expect(tree.size).toBe(500);

    const snap2 = tree.clone();
    for (let i = 0; i < 800; i++) {
      tree = tree.delete(i);
    }
    expect(tree.size).toBe(0);
    expect([...tree.range(null, null, "asc")]).toEqual([]);

    expect(snap1.size).toBe(600);
    const s1Asc = [...snap1.range(null, null, "asc")];
    const s1Desc = [...snap1.range(null, null, "desc")];
    expect(s1Asc.length).toBe(600);
    expect(s1Desc.length).toBe(600);
    for (let i = 0; i < 600; i++) {
      expect(s1Asc[i]).toEqual([i, `v-${i}`]);
      expect(s1Desc[599 - i]).toEqual([i, `v-${i}`]);
      expect(snap1.get(i)).toBe(`v-${i}`);
    }

    let snap1Mut = snap1.clone();
    for (let i = 0; i < 600; i++) {
      snap1Mut = snap1Mut.delete(i);
    }
    expect(snap1Mut.size).toBe(0);
    expect(snap1.size).toBe(600);

    expect(snap2.size).toBe(500);
    for (let i = 0; i < 600; i++) {
      if (i % 2 === 0) {
        expect(snap2.get(i)).toBe(`updated-${i}`);
      } else {
        expect(snap2.get(i)).toBeUndefined();
      }
    }
    for (let i = 600; i < 800; i++) {
      expect(snap2.get(i)).toBe(`extra-${i}`);
    }
  });

  test("database snapshot()/fork() immutability under heavy bulk inserts, patches, and full drains on both original and fork", async () => {
    const t = createTest();
    try {
      await t.run(async (ctx) => {
        for (let i = 0; i < 300; i++) {
          await ctx.db.insert("entries", {
            slug: `row-${String(i).padStart(4, "0")}`,
            seq: i,
            group: i % 3 === 0 ? "a" : i % 3 === 1 ? "b" : "c",
          });
        }
      });

      const snap = t.snapshot();
      const fork = snap.fork();
      try {
        await t.run(async (ctx) => {
          const groupA = await ctx.db
            .query("entries")
            .withIndex("by_group_seq", (q) => q.eq("group", "a"))
            .collect();
          for (const doc of groupA) {
            await ctx.db.delete(doc._id);
          }
          const groupB = await ctx.db
            .query("entries")
            .withIndex("by_group_seq", (q) => q.eq("group", "b"))
            .collect();
          for (const doc of groupB) {
            await ctx.db.patch(doc._id, { seq: doc.seq + 10_000 });
          }
          for (let i = 300; i < 400; i++) {
            await ctx.db.insert("entries", {
              slug: `orig-${i}`,
              seq: i,
              group: "orig",
            });
          }
        });

        await fork.run(async (ctx) => {
          const all = await ctx.db.query("entries").collect();
          expect(all.length).toBe(300);
          for (const doc of all) {
            await ctx.db.delete(doc._id);
          }
          for (let i = 0; i < 50; i++) {
            await ctx.db.insert("entries", {
              slug: `fork-${i}`,
              seq: i,
              group: "fork",
            });
          }
        });

        const origCount = await t.run(async (ctx) =>
          (await ctx.db.query("entries").collect()).length,
        );
        expect(origCount).toBe(300);

        const forkCount = await fork.run(async (ctx) =>
          (await ctx.db.query("entries").collect()).length,
        );
        expect(forkCount).toBe(50);

        const freshFork = snap.fork();
        try {
          const freshRows = await freshFork.run(async (ctx) =>
            ctx.db
              .query("entries")
              .withIndex("by_slug")
              .collect(),
          );
          expect(freshRows.length).toBe(300);
          expect(freshRows[0]!.slug).toBe("row-0000");
          expect(freshRows[299]!.slug).toBe("row-0299");
          expect(freshRows[1]!.seq).toBe(1);
        } finally {
          freshFork.dispose();
        }
      } finally {
        fork.dispose();
      }
    } finally {
      t.dispose();
    }
  });
});

describe("per-job timer scheduler regressions", () => {
  test("overdue runAt jobs fire in exact registration order [1, 2]", async () => {
    vi.useFakeTimers();
    const T0 = 1_700_000_000_000;
    vi.setSystemTime(T0);

    const t = createTest();
    try {
      await t.run(async (ctx) => {
        await ctx.scheduler.runAt(T0 - 100, internal.clock.recordTick, {
          label: "first-registered",
          at: 1,
        });
        await ctx.scheduler.runAt(T0 - 200, internal.clock.recordTick, {
          label: "second-registered",
          at: 2,
        });
      });

      vi.runOnlyPendingTimers();
      await t.finishInProgressScheduledFunctions();

      const ticks = await t.query(api.clock.listTicks, {});
      expect(ticks.map((r) => r.at)).toEqual([1, 2]);
    } finally {
      t.dispose();
    }
  });

  test("vi.setSystemTime(+500) followed by vi.advanceTimersByTime(110) fires only the 100ms job and not the 200ms job", async () => {
    vi.useFakeTimers();
    const T0 = 1_700_000_000_000;
    vi.setSystemTime(T0);

    const t = createTest();
    try {
      await t.run(async (ctx) => {
        await ctx.scheduler.runAfter(100, internal.clock.recordTick, {
          label: "at-100ms",
          at: 100,
        });
        await ctx.scheduler.runAfter(200, internal.clock.recordTick, {
          label: "at-200ms",
          at: 200,
        });
      });

      vi.setSystemTime(T0 + 500);
      vi.advanceTimersByTime(110);
      await t.finishInProgressScheduledFunctions();

      const midTicks = await t.query(api.clock.listTicks, {});
      expect(midTicks.map((r) => r.label)).toEqual(["at-100ms"]);

      vi.advanceTimersByTime(100);
      await t.finishInProgressScheduledFunctions();

      const endTicks = await t.query(api.clock.listTicks, {});
      expect(endTicks.map((r) => r.label)).toEqual(["at-100ms", "at-200ms"]);
    } finally {
      t.dispose();
    }
  });

  test("vi.getTimerCount() reports 3 for 3 scheduled jobs and vi.runOnlyPendingTimers() fires all 3", async () => {
    vi.useFakeTimers();
    const t = createTest();
    try {
      await t.run(async (ctx) => {
        await ctx.scheduler.runAfter(1_000, internal.clock.recordTick, {
          label: "t1",
          at: 1,
        });
        await ctx.scheduler.runAfter(2_000, internal.clock.recordTick, {
          label: "t2",
          at: 2,
        });
        await ctx.scheduler.runAfter(3_000, internal.clock.recordTick, {
          label: "t3",
          at: 3,
        });
      });

      expect(vi.getTimerCount()).toBe(3);

      vi.runOnlyPendingTimers();
      await t.finishInProgressScheduledFunctions();

      expect(vi.getTimerCount()).toBe(0);
      const ticks = await t.query(api.clock.listTicks, {});
      expect(ticks.map((r) => r.label)).toEqual(["t1", "t2", "t3"]);
    } finally {
      t.dispose();
    }
  });

  test("real-timer runAfter(60_000) stays isolated when mixed with real runAfter(0) and fake runAfter(120_000)", async () => {
    const t = createTest();
    try {
      await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 60_000,
        label: "real-60s-should-not-run",
      });
      await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 0,
        label: "real-0ms",
      });

      vi.useFakeTimers();
      await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 120_000,
        label: "fake-120s",
      });

      await t.finishAllScheduledFunctions(vi.runAllTimers);
      vi.useRealTimers();

      const ticks = await t.query(api.clock.listTicks, {});
      const labels = ticks.map((r) => r.label).sort();
      expect(labels).toEqual(["fake-120s", "real-0ms"]);
    } finally {
      t.dispose();
    }
  });

  test("t.dispose() followed by vi.useRealTimers() during active finishAllScheduledFunctions pump settles cleanly", async () => {
    vi.useFakeTimers();
    const t = createTest();
    try {
      const started = new Promise<void>((resolve) => {
        slowActionStarted = resolve;
      });
      await t.mutation(api.clock.scheduleSlowAction, {});

      const drainPromise = t.finishAllScheduledFunctions(vi.runAllTimers);
      await started;

      t.dispose();
      vi.useRealTimers();

      await expect(drainPromise).resolves.toBeUndefined();
      slowActionRelease?.();
    } finally {
      slowActionRelease?.();
      t.dispose();
    }
  });

  test("ctx.scheduler.cancel(id) clears timer on commit and preserves timer on rollback", async () => {
    vi.useFakeTimers();
    const t = createTest();
    try {
      const jobId = await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 1_000,
        label: "cancel-test",
      });
      expect(vi.getTimerCount()).toBe(1);

      await expect(
        t.mutation(async (ctx) => {
          await ctx.scheduler.cancel(jobId);
          throw new Error("rollback-cancel");
        }),
      ).rejects.toThrow("rollback-cancel");
      expect(vi.getTimerCount()).toBe(1);

      await t.mutation(api.clock.cancelInMutation, { id: jobId });
      expect(vi.getTimerCount()).toBe(0);

      vi.advanceTimersByTime(5_000);
      await t.finishInProgressScheduledFunctions();
      expect(await t.query(api.clock.listTicks, {})).toEqual([]);
    } finally {
      t.dispose();
    }
  });

  test("nested scheduler rollback at depth >= 2 drops child job and child cancel while preserving parent job", async () => {
    const nestedSchema = defineSchema({
      ticks: defineTable({ label: v.string() }),
    });
    const nestedApi = anyApi as any;
    const mod = {
      record: internalMutationGeneric({
        args: { label: v.string() },
        handler: async (ctx, { label }) => {
          await ctx.db.insert("ticks", { label });
        },
      }),
      depth2ScheduleAndFail: internalMutationGeneric({
        args: { parentJobId: v.id("_scheduled_functions") },
        handler: async (ctx, { parentJobId }) => {
          await ctx.scheduler.runAfter(10, nestedApi.nested.record, {
            label: "job-B-from-depth2",
          });
          await ctx.scheduler.cancel(parentJobId);
          throw new Error("depth2-boom");
        },
      }),
      depth1CallDepth2: internalMutationGeneric({
        args: { parentJobId: v.id("_scheduled_functions") },
        handler: async (ctx, { parentJobId }) => {
          await ctx.runMutation(nestedApi.nested.depth2ScheduleAndFail, {
            parentJobId,
          });
        },
      }),
      parentOrchestrator: mutationGeneric({
        args: {},
        handler: async (ctx) => {
          const jobA = await ctx.scheduler.runAfter(
            10,
            nestedApi.nested.record,
            { label: "job-A-from-parent" },
          );
          let caughtMsg = "";
          try {
            await ctx.runMutation(nestedApi.nested.depth1CallDepth2, {
              parentJobId: jobA,
            });
          } catch (err) {
            caughtMsg = (err as Error).message;
          }
          return { caughtMsg };
        },
      }),
      listTicks: queryGeneric({
        args: {},
        handler: async (ctx) => await ctx.db.query("ticks").collect(),
      }),
    };

    const t = convexTest(nestedSchema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/nested.js": async () => mod,
    });
    try {
      const res = await t.mutation(nestedApi.nested.parentOrchestrator, {});
      expect(res.caughtMsg).toContain("depth2-boom");

      await t.advanceTime(100);
      const rows = await t.query(nestedApi.nested.listTicks, {});
      expect(rows.map((r: any) => r.label)).toEqual(["job-A-from-parent"]);
    } finally {
      t.dispose();
    }
  });

  test("snapshot after scheduling and canceling jobs does not alias EMPTY_SCHEDULER_SNAPSHOT or reset _nextSeq on restore", async () => {
    const fakeGlobal = {
      _disposed: false,
      _clockOffsetMs: 0,
      transactionManager: {
        getLastCommitTs: () => 0n,
        isInTransaction: () => false,
      },
    } as any;
    const scheduler = new Scheduler(fakeGlobal, false);
    try {
      const freshEmptySnap = scheduler.snapshot();
      expect(freshEmptySnap.nextSeq).toBe(0);

      scheduler.startTransaction();
      scheduler.stageJob({
        jobId: "10000_scheduled_functions" as any,
        componentPath: "",
        functionPath: { componentPath: "", udfPath: "a:b" },
        args: {},
        name: "a:b",
        scheduledTime: 10_000,
      });
      scheduler.commit(false);

      scheduler.startTransaction();
      scheduler.stageCancel("10000_scheduled_functions" as any);
      scheduler.commit(false);

      const idleAfterCancelSnap = scheduler.snapshot();
      expect(idleAfterCancelSnap).not.toBe(freshEmptySnap);
      expect(idleAfterCancelSnap.nextSeq).toBe(1);

      scheduler.startTransaction();
      scheduler.stageJob({
        jobId: "10001_scheduled_functions" as any,
        componentPath: "",
        functionPath: { componentPath: "", udfPath: "a:c" },
        args: {},
        name: "a:c",
        scheduledTime: 20_000,
      });
      scheduler.commit(false);
      expect(scheduler.snapshot().nextSeq).toBe(2);

      scheduler.restore(idleAfterCancelSnap, false);
      expect(scheduler.snapshot().nextSeq).toBe(1);

      scheduler.startTransaction();
      scheduler.stageJob({
        jobId: "10002_scheduled_functions" as any,
        componentPath: "",
        functionPath: { componentPath: "", udfPath: "a:d" },
        args: {},
        name: "a:d",
        scheduledTime: 30_000,
      });
      scheduler.commit(false);
      const afterRestoreSnap = scheduler.snapshot();
      expect(afterRestoreSnap.nextSeq).toBe(2);
    } finally {
      scheduler.dispose();
    }

    const t = createTest();
    try {
      const id1 = await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 5_000,
        label: "canceled-before-snap",
      });
      await t.mutation(api.clock.cancelInMutation, { id: id1 });
      const snap = t.snapshot();

      await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 5_000,
        label: "discarded-by-restore",
      });
      t.restore(snap);

      await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 100,
        label: "after-restore-first",
      });
      await t.mutation(api.clock.scheduleFutureTick, {
        delayMs: 100,
        label: "after-restore-second",
      });

      await t.advanceTime(200);
      const ticks = await t.query(api.clock.listTicks, {});
      expect(ticks.map((r) => r.label)).toEqual([
        "after-restore-first",
        "after-restore-second",
      ]);
    } finally {
      t.dispose();
    }
  });
});
