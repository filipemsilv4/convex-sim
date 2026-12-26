import { describe, expect, test } from "vitest";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { defineTestApp, OccConflictError } from "../src/index.js";

const schema = defineSchema({
  accounts: defineTable({
    name: v.string(),
    balance: v.number(),
    commitTs: v.optional(v.int64()),
  }).index("by_name", ["name"]),
  scores: defineTable({
    org: v.string(),
    score: v.number(),
    label: v.string(),
  }).index("by_org_score", ["org", "score"]),
  events: defineTable({
    tag: v.string(),
    commitTs: v.optional(v.int64()),
  }),
  audit: defineTable({
    msg: v.string(),
  }),
});

const app = defineTestApp({ schema });

let orphanWroteResolve: (() => void) | null = null;
let orphanReleaseResolve: (() => void) | null = null;

const { api, internal, createTest } = app.defineModules({
  ops: {
    readAccountByName: app.query({
      args: { name: v.string() },
      handler: async (ctx, { name }) => {
        return await ctx.db
          .query("accounts")
          .withIndex("by_name", (q) => q.eq("name", name))
          .unique();
      },
    }),
    withdrawUsingNestedQuery: app.mutation({
      args: { name: v.string(), amount: v.number() },
      returns: v.number(),
      handler: async (ctx, { name, amount }): Promise<number> => {
        const acct = (await ctx.runQuery(api.ops.readAccountByName, {
          name,
        })) as { _id: any; balance: number } | null;
        if (!acct) throw new Error("missing account");
        await ctx.db.patch(acct._id, { balance: acct.balance - amount });
        return acct.balance - amount;
      },
    }),
    depositDirect: app.mutation({
      args: { id: v.id("accounts"), amount: v.number() },
      handler: async (ctx, { id, amount }) => {
        const acct = await ctx.db.get(id);
        if (!acct) throw new Error("missing account");
        await ctx.db.patch(id, { balance: acct.balance + amount });
        return acct.balance + amount;
      },
    }),
    recordAudit: app.internalMutation({
      args: { msg: v.string() },
      returns: v.null(),
      handler: async (ctx, { msg }) => {
        await ctx.db.insert("audit", { msg });
        return null;
      },
    }),
    suspendedOrphanChild: app.internalMutation({
      args: {},
      returns: v.null(),
      handler: async (ctx) => {
        await ctx.db.insert("audit", { msg: "unawaited-orphan" });
        orphanWroteResolve?.();
        await new Promise<void>((resolve) => {
          orphanReleaseResolve = resolve;
        });
        return null;
      },
    }),
  },
});

describe("deterministic OCC t.race()", () => {
  test("disjoint blind inserts into the same table both commit with distinct _id, _creationTime, and commitTs_B > commitTs_A", async () => {
    const t = createTest();
    try {
      const res = await t.race([
        async (ctx) => {
          const id = await ctx.db.insert("events", {
            tag: "A",
            commitTs: ctx.db.vars.commitTs as unknown as bigint,
          });
          return { id, ts: ctx.db.vars.commitTs };
        },
        async (ctx) => {
          const id = await ctx.db.insert("events", {
            tag: "B",
            commitTs: ctx.db.vars.commitTs as unknown as bigint,
          });
          return { id, ts: ctx.db.vars.commitTs };
        },
      ]);

      expect(res.conflicts).toEqual([]);
      expect(res.committed).toHaveLength(2);
      expect(res.results[0]?.status).toBe("committed");
      expect(res.results[1]?.status).toBe("committed");

      const valA = (
        res.results[0] as { status: "committed"; value: { id: string; ts: bigint } }
      ).value;
      const valB = (
        res.results[1] as { status: "committed"; value: { id: string; ts: bigint } }
      ).value;

      expect(valA.id).not.toBe(valB.id);
      expect(typeof valA.ts).toBe("bigint");
      expect(typeof valB.ts).toBe("bigint");
      expect(valB.ts).toBeGreaterThan(valA.ts);

      const docs = await t.run(async (ctx) => ctx.db.query("events").collect());
      expect(docs).toHaveLength(2);
      const docA = docs.find((d) => d.tag === "A")!;
      const docB = docs.find((d) => d.tag === "B")!;
      expect(docA._id).not.toBe(docB._id);
      expect(docA._creationTime).not.toBe(docB._creationTime);
      expect(docB.commitTs!).toBeGreaterThan(docA.commitTs!);
    } finally {
      t.dispose();
    }
  });

  test("conflicting db.get + db.patch on the same document returns structured OccConflictError", async () => {
    const t = createTest();
    try {
      const acctId = await t.run(async (ctx) =>
        ctx.db.insert("accounts", { name: "alice", balance: 100 }),
      );

      const res = await t.race([
        async (ctx) => {
          const doc = await ctx.db.get(acctId);
          await ctx.db.patch(acctId, { balance: doc!.balance - 30 });
          return "A-won";
        },
        async (ctx) => {
          const doc = await ctx.db.get(acctId);
          await ctx.db.patch(acctId, { balance: doc!.balance - 40 });
          return "B-won";
        },
      ]);

      expect(res.committed).toEqual([{ index: 0, result: "A-won" }]);
      expect(res.conflicts).toHaveLength(1);
      expect(res.conflicts[0]!.index).toBe(1);

      const err = res.conflicts[0]!.error;
      expect(err).toBeInstanceOf(OccConflictError);
      expect(err.details.tableName).toBe("accounts");
      expect(err.details.indexName).toBe("by_id");
      expect(err.details.conflictingId).toBe(acctId);
      expect(err.details.readInterval).toMatchObject({
        tableName: "accounts",
        indexName: "by_id",
        fields: ["_id"],
        lower: { key: [acctId], inclusive: true },
        upper: { key: [acctId], inclusive: true },
      });

      const finalDoc = await t.run(async (ctx) => ctx.db.get(acctId));
      expect(finalDoc!.balance).toBe(70);
    } finally {
      t.dispose();
    }
  });

  test("conflicting compound index range read vs insert into range, vs non-conflicting insert outside range", async () => {
    const t = createTest();
    try {
      await t.run(async (ctx) => {
        await ctx.db.insert("scores", { org: "acme", score: 10, label: "s10" });
        await ctx.db.insert("scores", { org: "acme", score: 40, label: "s40" });
      });

      const conflictRes = await t.race([
        async (ctx) =>
          await ctx.db.insert("scores", { org: "acme", score: 25, label: "in" }),
        async (ctx) => {
          const rows = await ctx.db
            .query("scores")
            .withIndex("by_org_score", (q) =>
              q.eq("org", "acme").gte("score", 10).lte("score", 50),
            )
            .collect();
          return rows.length;
        },
      ]);

      expect(conflictRes.committed).toHaveLength(1);
      expect(conflictRes.conflicts).toHaveLength(1);
      expect(conflictRes.conflicts[0]!.error).toBeInstanceOf(OccConflictError);
      expect(conflictRes.conflicts[0]!.error.details.tableName).toBe("scores");
      expect(conflictRes.conflicts[0]!.error.details.indexName).toBe(
        "by_org_score",
      );

      const okRes = await t.race([
        async (ctx) =>
          await ctx.db.insert("scores", {
            org: "acme",
            score: 100,
            label: "out",
          }),
        async (ctx) => {
          const rows = await ctx.db
            .query("scores")
            .withIndex("by_org_score", (q) =>
              q.eq("org", "acme").gte("score", 10).lte("score", 50),
            )
            .collect();
          return rows.length;
        },
      ]);

      expect(okRes.conflicts).toEqual([]);
      expect(okRes.committed).toHaveLength(2);
    } finally {
      t.dispose();
    }
  });

  test("non-conflicting narrowed range read: first() and take(2) narrow upper bound so insert past key2 does not conflict", async () => {
    const t = createTest();
    try {
      await t.run(async (ctx) => {
        await ctx.db.insert("scores", { org: "acme", score: 1, label: "k1" });
        await ctx.db.insert("scores", { org: "acme", score: 2, label: "k2" });
        await ctx.db.insert("scores", { org: "acme", score: 5, label: "k5" });
      });

      const noConflictTake = await t.race([
        async (ctx) =>
          await ctx.db.insert("scores", { org: "acme", score: 9, label: "k9" }),
        async (ctx) => {
          const top2 = await ctx.db
            .query("scores")
            .withIndex("by_org_score", (q) => q.eq("org", "acme"))
            .take(2);
          return top2.map((d) => d.score);
        },
      ]);

      expect(noConflictTake.conflicts).toEqual([]);
      expect(noConflictTake.committed).toHaveLength(2);
      expect(noConflictTake.committed[1]!.result).toEqual([1, 2]);

      const noConflictFirst = await t.race([
        async (ctx) =>
          await ctx.db.insert("scores", { org: "acme", score: 3, label: "k3" }),
        async (ctx) => {
          const first = await ctx.db
            .query("scores")
            .withIndex("by_org_score", (q) => q.eq("org", "acme"))
            .first();
          return first?.score ?? null;
        },
      ]);

      expect(noConflictFirst.conflicts).toEqual([]);
      expect(noConflictFirst.committed).toHaveLength(2);
      expect(noConflictFirst.committed[1]!.result).toBe(1);

      const mustConflict = await t.race([
        async (ctx) =>
          await ctx.db.insert("scores", { org: "acme", score: 0, label: "k0" }),
        async (ctx) => {
          const top2 = await ctx.db
            .query("scores")
            .withIndex("by_org_score", (q) => q.eq("org", "acme"))
            .take(2);
          return top2.map((d) => d.score);
        },
      ]);

      expect(mustConflict.conflicts).toHaveLength(1);
      expect(mustConflict.conflicts[0]!.error.details.indexName).toBe(
        "by_org_score",
      );

      const noConflictDesc = await t.race([
        async (ctx) =>
          await ctx.db.insert("scores", {
            org: "acme",
            score: -5,
            label: "km5",
          }),
        async (ctx) => {
          const top2Desc = await ctx.db
            .query("scores")
            .withIndex("by_org_score", (q) => q.eq("org", "acme"))
            .order("desc")
            .take(2);
          return top2Desc.map((d) => d.score);
        },
      ]);
      expect(noConflictDesc.conflicts).toEqual([]);
      expect(noConflictDesc.committed).toHaveLength(2);
    } finally {
      t.dispose();
    }
  });

  test("paginate() lookahead key triggers OCC conflict when deleted in a racing transaction", async () => {
    const t = createTest();
    try {
      const thirdId = await t.run(async (ctx) => {
        await ctx.db.insert("scores", { org: "acme", score: 10, label: "s10" });
        await ctx.db.insert("scores", { org: "acme", score: 20, label: "s20" });
        return await ctx.db.insert("scores", {
          org: "acme",
          score: 30,
          label: "s30",
        });
      });

      const res = await t.race([
        async (ctx) => {
          await ctx.db.delete(thirdId);
          return "deleted-lookahead";
        },
        async (ctx) => {
          const page = await ctx.db
            .query("scores")
            .withIndex("by_org_score", (q) => q.eq("org", "acme"))
            .paginate({ cursor: null, numItems: 2 });
          return { count: page.page.length, isDone: page.isDone };
        },
      ]);

      expect(res.committed).toEqual([{ index: 0, result: "deleted-lookahead" }]);
      expect(res.conflicts).toHaveLength(1);
      expect(res.conflicts[0]!.index).toBe(1);
      expect(res.conflicts[0]!.error).toBeInstanceOf(OccConflictError);
      expect(res.conflicts[0]!.error.details.indexName).toBe("by_org_score");
    } finally {
      t.dispose();
    }
  });

  test('order: "both" evaluates A->B and B->A independently without polluting t', async () => {
    const t = createTest();
    try {
      const acctId = await t.run(async (ctx) =>
        ctx.db.insert("accounts", { name: "bob", balance: 100 }),
      );

      const res = await t.race(
        [
          async (ctx) => {
            const doc = await ctx.db.get(acctId);
            await ctx.db.patch(acctId, { balance: doc!.balance + 10 });
            return "A";
          },
          async (ctx) => {
            const doc = await ctx.db.get(acctId);
            await ctx.db.patch(acctId, { balance: doc!.balance + 50 });
            return "B";
          },
        ],
        { order: "both" },
      );

      expect(res.committed).toEqual([{ index: 0, result: "A" }]);
      expect(res.conflicts).toHaveLength(1);
      expect(res.conflicts[0]!.index).toBe(1);

      expect(res.reverse).toBeDefined();
      expect(res.reverse!.committed).toEqual([{ index: 1, result: "B" }]);
      expect(res.reverse!.conflicts).toHaveLength(1);
      expect(res.reverse!.conflicts[0]!.index).toBe(0);

      const doc = await t.run(async (ctx) => ctx.db.get(acctId));
      expect(doc!.balance).toBe(110);
    } finally {
      t.dispose();
    }
  });

  test("throwOnConflict: true throws OccConflictError", async () => {
    const t = createTest();
    try {
      const acctId = await t.run(async (ctx) =>
        ctx.db.insert("accounts", { name: "carol", balance: 50 }),
      );

      await expect(
        t.race(
          [
            async (ctx) => {
              const doc = await ctx.db.get(acctId);
              await ctx.db.patch(acctId, { balance: doc!.balance + 1 });
            },
            async (ctx) => {
              const doc = await ctx.db.get(acctId);
              await ctx.db.patch(acctId, { balance: doc!.balance + 2 });
            },
          ],
          { throwOnConflict: true },
        ),
      ).rejects.toBeInstanceOf(OccConflictError);
    } finally {
      t.dispose();
    }
  });

  test("conflicting candidate's staged scheduled jobs and _storage blobs are discarded on conflict", async () => {
    const t = createTest();
    try {
      const acctId = await t.run(async (ctx) =>
        ctx.db.insert("accounts", { name: "dave", balance: 100 }),
      );

      let loserBlobId: string | null = null;
      let winnerBlobId: string | null = null;

      const res = await t.race([
        async (ctx) => {
          const doc = await ctx.db.get(acctId);
          await ctx.db.patch(acctId, { balance: doc!.balance - 10 });
          await ctx.scheduler.runAfter(0, internal.ops.recordAudit, {
            msg: "winner-job",
          });
          winnerBlobId = await ctx.storage.store(
            new Blob(["winner-file"], { type: "text/plain" }),
          );
          return "winner";
        },
        async (ctx) => {
          const doc = await ctx.db.get(acctId);
          await ctx.db.patch(acctId, { balance: doc!.balance - 20 });
          await ctx.scheduler.runAfter(0, internal.ops.recordAudit, {
            msg: "loser-job",
          });
          loserBlobId = await ctx.storage.store(
            new Blob(["loser-file"], { type: "text/plain" }),
          );
          return "loser";
        },
      ]);

      expect(res.committed).toHaveLength(1);
      expect(res.conflicts).toHaveLength(1);

      await t.drainScheduled();

      const audits = await t.run(async (ctx) => ctx.db.query("audit").collect());
      expect(audits.map((a) => a.msg)).toEqual(["winner-job"]);

      expect(winnerBlobId).not.toBeNull();
      expect(loserBlobId).not.toBeNull();
      const [winnerText, loserText] = await t.run(async (ctx) => {
        const w = await ctx.storage.get(winnerBlobId as any);
        const l = await ctx.storage.get(loserBlobId as any);
        return [w ? await w.text() : null, l ? await l.text() : null];
      });
      expect(winnerText).toBe("winner-file");
      expect(loserText).toBeNull();
    } finally {
      t.dispose();
    }
  });

  test("nested ctx.runQuery inside a t.race() candidate preserves OCC read intervals and detects conflict", async () => {
    const t = createTest();
    try {
      const acctId = await t.run(async (ctx) =>
        ctx.db.insert("accounts", { name: "erin", balance: 200 }),
      );

      const res = await t.race([
        [api.ops.depositDirect, { id: acctId, amount: 25 }],
        [api.ops.withdrawUsingNestedQuery, { name: "erin", amount: 50 }],
      ]);

      expect(res.committed).toEqual([{ index: 0, result: 225 }]);
      expect(res.conflicts).toHaveLength(1);
      expect(res.conflicts[0]!.index).toBe(1);
      expect(res.conflicts[0]!.error).toBeInstanceOf(OccConflictError);
      expect(res.conflicts[0]!.error.details.tableName).toBe("accounts");
      expect(res.conflicts[0]!.error.details.indexName).toBe("by_name");
      expect(res.conflicts[0]!.error.details.conflictingId).toBe(acctId);

      const finalDoc = await t.run(async (ctx) => ctx.db.get(acctId));
      expect(finalDoc!.balance).toBe(225);
    } finally {
      t.dispose();
    }
  });

  test("t.race() holds an exclusive lock so concurrently queued ordinary mutations are preserved", async () => {
    const t = createTest();
    try {
      let trial0Started!: () => void;
      const trial0StartedPromise = new Promise<void>((resolve) => {
        trial0Started = resolve;
      });
      let releaseTrial0!: () => void;
      const trial0Gate = new Promise<void>((resolve) => {
        releaseTrial0 = resolve;
      });

      const racePromise = t.race([
        async (ctx) => {
          trial0Started();
          await trial0Gate;
          return await ctx.db.insert("events", { tag: "race-0" });
        },
        async (ctx) => {
          return await ctx.db.insert("events", { tag: "race-1" });
        },
      ]);

      await trial0StartedPromise;

      const ordinaryMutation = t.mutation(internal.ops.recordAudit, {
        msg: "queued-during-race",
      });

      releaseTrial0();

      const [raceRes] = await Promise.all([racePromise, ordinaryMutation]);
      expect(raceRes.conflicts).toEqual([]);
      expect(raceRes.committed).toHaveLength(2);

      const events = await t.run(async (ctx) => ctx.db.query("events").collect());
      expect(events.map((e) => e.tag)).toEqual(["race-0", "race-1"]);

      const audits = await t.run(async (ctx) => ctx.db.query("audit").collect());
      expect(audits.map((a) => a.msg)).toEqual(["queued-during-race"]);
    } finally {
      t.dispose();
    }
  });

  test("t.race() rolls back and ignores unawaited orphan child layers inside a candidate", async () => {
    const t = createTest();
    let orphanPromise: Promise<unknown> | null = null;
    try {
      const res = await t.race([
        async (ctx) => {
          await ctx.db.insert("events", { tag: "parent-write" });
          const wrote = new Promise<void>((resolve) => {
            orphanWroteResolve = resolve;
          });
          orphanPromise = ctx.runMutation(internal.ops.suspendedOrphanChild, {});
          orphanPromise.catch(() => {});
          await wrote;
          return "candidate-0";
        },
        async (ctx) => {
          await ctx.db.insert("events", { tag: "candidate-1-write" });
          return "candidate-1";
        },
      ]);

      expect(res.conflicts).toEqual([]);
      expect(res.committed).toEqual([
        { index: 0, result: "candidate-0" },
        { index: 1, result: "candidate-1" },
      ]);

      const events = await t.run(async (ctx) => ctx.db.query("events").collect());
      expect(events.map((e) => e.tag)).toEqual([
        "parent-write",
        "candidate-1-write",
      ]);
      const audits = await t.run(async (ctx) => ctx.db.query("audit").collect());
      expect(audits).toEqual([]);

      orphanReleaseResolve?.();
      if (orphanPromise) {
        await expect(orphanPromise).rejects.toThrow(/no longer active/i);
      }
    } finally {
      orphanReleaseResolve?.();
      orphanWroteResolve = null;
      orphanReleaseResolve = null;
      t.dispose();
    }
  });

  test("t.race() detects OCC conflict on reads inside useStaleSnapshot: true nested query", async () => {
    const t = createTest();
    try {
      const acctId = await t.run(async (ctx) =>
        ctx.db.insert("accounts", { name: "stale-occ", balance: 100 }),
      );

      const res = await t.race([
        async (ctx) => {
          await ctx.db.patch(acctId, { balance: 200 });
          return "writer-won";
        },
        async (ctx) => {
          await ctx.db.insert("audit", { msg: "before-stale-read" });
          const acct = await ctx.runQuery(
            api.ops.readAccountByName,
            { name: "stale-occ" },
            { useStaleSnapshot: true },
          );
          await ctx.db.insert("audit", {
            msg: `saw-${acct?.balance ?? "none"}`,
          });
          return acct?.balance ?? null;
        },
      ]);

      expect(res.committed).toEqual([{ index: 0, result: "writer-won" }]);
      expect(res.conflicts).toHaveLength(1);
      expect(res.conflicts[0]!.index).toBe(1);
      expect(res.conflicts[0]!.error).toBeInstanceOf(OccConflictError);
      expect(res.conflicts[0]!.error.details.tableName).toBe("accounts");
      expect(res.conflicts[0]!.error.details.indexName).toBe("by_name");
    } finally {
      t.dispose();
    }
  });
});
