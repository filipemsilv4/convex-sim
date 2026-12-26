import {
  actionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
} from "convex/server";
import { v } from "convex/values";

const writeLogRef = makeFunctionReference<
  "mutation",
  { msg: string },
  null
>("oracle:writeLog");

const failingJobRef = makeFunctionReference<
  "mutation",
  Record<string, never>,
  null
>("oracle:failingJob");

const getStorageDocRef = makeFunctionReference<
  "query",
  { id: string },
  any
>("oracle:getStorageDoc");

const fidelity8ChildReadLogsRef = makeFunctionReference<
  "query",
  Record<string, never>,
  string[]
>("oracle:fidelity8_childReadLogs");

const fidelity8ChildWriteLogRef = makeFunctionReference<
  "mutation",
  { msg: string; shouldThrow: boolean },
  string
>("oracle:fidelity8_childWriteLog");

export const fidelity1_seed = mutationGeneric({
  args: {},
  handler: async (ctx) => {
    const existing = await ctx.db.query("values").collect();
    for (const doc of existing) {
      await ctx.db.delete(doc._id);
    }
    const entries: Array<{ label: string; val?: any }> = [
      { label: "undef" },
      { label: "null", val: null },
      { label: "intNeg", val: -10n },
      { label: "intPos", val: 10n },
      { label: "neg5", val: -5 },
      { label: "neg0", val: -0 },
      { label: "pos0", val: 0 },
      { label: "pos5", val: 5 },
      { label: "nan", val: Number.NaN },
      { label: "boolFalse", val: false },
      { label: "boolTrue", val: true },
      { label: "pua", val: "\uE000" },
      { label: "astral", val: "\u{10000}" },
      { label: "bytes", val: new Uint8Array([1, 2, 3]).buffer },
      { label: "arr", val: [1, 2] },
      { label: "obj", val: { a: 1 } },
    ];
    for (const entry of entries) {
      await ctx.db.insert("values", entry);
    }
    return null;
  },
});

export const fidelity1_query = queryGeneric({
  args: {},
  handler: async (ctx) => {
    const ltNeg5 = await ctx.db
      .query("values")
      .filter((q) => q.lt(q.field("val"), -5))
      .collect();
    const lteNeg5 = await ctx.db
      .query("values")
      .filter((q) => q.lte(q.field("val"), -5))
      .collect();
    const ltPos0 = await ctx.db
      .query("values")
      .filter((q) => q.lt(q.field("val"), 0))
      .collect();
    const gtInf = await ctx.db
      .query("values")
      .filter((q) => q.gt(q.field("val"), Number.POSITIVE_INFINITY))
      .collect();
    const gtPua = await ctx.db
      .query("values")
      .filter((q) => q.gt(q.field("val"), "\uE000"))
      .collect();
    const gtePua = await ctx.db
      .query("values")
      .filter((q) => q.gte(q.field("val"), "\uE000"))
      .collect();
    return {
      ltNeg5: ltNeg5.map((d: any) => d.label),
      lteNeg5: lteNeg5.map((d: any) => d.label),
      ltPos0: ltPos0.map((d: any) => d.label),
      gtInf: gtInf.map((d: any) => d.label),
      gtPua: gtPua.map((d: any) => d.label),
      gtePua: gtePua.map((d: any) => d.label),
    };
  },
});

export const fidelity2_seed = mutationGeneric({
  args: {},
  handler: async (ctx) => {
    const existing = await ctx.db.query("nums").collect();
    for (const doc of existing) {
      await ctx.db.delete(doc._id);
    }
    for (const x of [-3, 0, 5, 12]) {
      await ctx.db.insert("nums", { x });
    }
    return null;
  },
});

export const fidelity2_query = queryGeneric({
  args: {},
  handler: async (ctx) => {
    const eqNeg5 = await ctx.db
      .query("nums")
      .filter((q) => q.eq(q.neg(q.field("x")), -5))
      .collect();
    const ltZero = await ctx.db
      .query("nums")
      .filter((q) => q.lt(q.neg(q.field("x")), 0))
      .collect();
    return {
      eqNeg5: eqNeg5.map((d: any) => d.x),
      ltZero: ltZero.map((d: any) => d.x),
    };
  },
});

export const fidelity3_queryCleanupAndCount = queryGeneric({
  args: {},
  handler: async () => {
    const Convex = (globalThis as any).Convex;
    const count = JSON.parse(
      await Convex.asyncSyscall("1.0/count", JSON.stringify({ table: "nums" })),
    );
    const { queryId } = JSON.parse(
      Convex.syscall(
        "1.0/queryStream",
        JSON.stringify({
          query: {
            source: { type: "FullTableScan", tableName: "nums", order: "asc" },
            operators: [],
          },
        }),
      ),
    );
    Convex.syscall("1.0/queryCleanup", JSON.stringify({ queryId }));
    let threwAfterCleanup = false;
    try {
      await Convex.asyncSyscall(
        "1.0/queryStreamNext",
        JSON.stringify({ queryId }),
      );
    } catch {
      threwAfterCleanup = true;
    }
    return { count, threwAfterCleanup };
  },
});

export const getStorageDoc = queryGeneric({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    return await ctx.db.system.get("_storage", id as any);
  },
});

export const fidelity4_storageGetMetadata = actionGeneric({
  args: {},
  handler: async (ctx) => {
    const blob = new Blob(["hello oracle"], { type: "text/plain" });
    const storageId = await ctx.storage.store(blob);
    const meta = await ctx.storage.getMetadata(storageId);
    const sysDoc = await ctx.runQuery(getStorageDocRef, { id: storageId });
    return {
      metaExists: meta !== null,
      metaKeys: meta ? Object.keys(meta).sort() : [],
      metaSize: meta?.size ?? null,
      metaContentType: meta?.contentType ?? null,
      metaSha256Type: typeof meta?.sha256,
      metaSha256Value: meta?.sha256 ?? null,
      sysSize: sysDoc?.size ?? null,
      sysContentType: sysDoc?.contentType ?? null,
      sysSha256Value: sysDoc?.sha256 ?? null,
      sysHasCreationTime: typeof sysDoc?._creationTime === "number",
    };
  },
});

export const fidelity5_seedArticles = mutationGeneric({
  args: {},
  handler: async (ctx) => {
    const existing = await ctx.db.query("articles").collect();
    for (const doc of existing) {
      await ctx.db.delete(doc._id);
    }
    await ctx.db.insert("articles", {
      title: "hello oracle search",
      category: "tech",
      author: "alice",
    });
    return null;
  },
});

export const fidelity5_undeclaredSearchIndex = queryGeneric({
  args: {},
  handler: async (ctx) => {
    return await ctx.db
      .query("articles")
      .withSearchIndex("nonexistent_index" as any, (q: any) =>
        q.search("title", "hello"),
      )
      .collect();
  },
});

export const fidelity5_undeclaredFilterField = queryGeneric({
  args: {},
  handler: async (ctx) => {
    return await ctx.db
      .query("articles")
      .withSearchIndex("search_title", (q: any) =>
        q.search("title", "hello").eq("author", "alice"),
      )
      .collect();
  },
});

export const writeLog = internalMutationGeneric({
  args: { msg: v.string() },
  handler: async (ctx, { msg }) => {
    await ctx.db.insert("logs", { msg });
    return null;
  },
});

export const failingJob = internalMutationGeneric({
  args: {},
  handler: async () => {
    throw new Error("intentional-oracle-failure");
  },
});

export const clearLogs = mutationGeneric({
  args: {},
  handler: async (ctx) => {
    const existing = await ctx.db.query("logs").collect();
    for (const doc of existing) {
      await ctx.db.delete(doc._id);
    }
    return null;
  },
});

export const listLogs = queryGeneric({
  args: {},
  handler: async (ctx) => {
    const docs = await ctx.db.query("logs").collect();
    return docs.map((d: any) => d.msg);
  },
});

export const fidelity6_scheduleAndThrow = mutationGeneric({
  args: {},
  handler: async (ctx) => {
    await ctx.scheduler.runAfter(0, writeLogRef, { msg: "must-rollback" });
    throw new Error("rollback-triggered");
  },
});

export const fidelity7_scheduleJobs = mutationGeneric({
  args: {},
  handler: async (ctx) => {
    const okId = await ctx.scheduler.runAfter(0, writeLogRef, {
      msg: "job-ok",
    });
    const failId = await ctx.scheduler.runAfter(0, failingJobRef, {});
    return { okId, failId };
  },
});

export const fidelity7_cancelJobs = mutationGeneric({
  args: { okId: v.id("_scheduled_functions"), failId: v.id("_scheduled_functions") },
  handler: async (ctx, { okId, failId }) => {
    await ctx.scheduler.cancel(okId);
    await ctx.scheduler.cancel(failId);
    return null;
  },
});

export const fidelity7_getJobStates = queryGeneric({
  args: { okId: v.id("_scheduled_functions"), failId: v.id("_scheduled_functions") },
  handler: async (ctx, { okId, failId }) => {
    const ok = await ctx.db.system.get("_scheduled_functions", okId);
    const fail = await ctx.db.system.get("_scheduled_functions", failId);
    return {
      ok: ok?.state?.kind ?? null,
      fail: fail?.state?.kind ?? null,
    };
  },
});

export const fuzz_reset = mutationGeneric({
  args: {},
  handler: async (ctx) => {
    const existing = await ctx.db.query("items").collect();
    for (const doc of existing) {
      await ctx.db.delete(doc._id);
    }
    return null;
  },
});

export const fuzz_applyBatch = mutationGeneric({
  args: {
    ops: v.array(v.any()),
  },
  handler: async (ctx, { ops }) => {
    const findItemByKey = (key: string) =>
      ctx.db
        .query("items")
        .withIndex("by_key", (q) => q.eq("key", key))
        .first();

    for (const op of ops) {
      if (op.kind === "insert") {
        const doc: Record<string, any> = {
          key: op.key,
          group: op.group,
          num: op.num,
        };
        if (op.hasRank) {
          doc.rank = op.rank;
        }
        if (op.hasPayload) {
          doc.payload = op.payload;
        }
        await ctx.db.insert("items", doc);
      } else if (op.kind === "patch") {
        const existing = await findItemByKey(op.key);
        if (existing) {
          const patch: Record<string, any> = { num: op.num };
          if (op.setRank) {
            patch.rank = op.hasRank ? op.rank : undefined;
          }
          await ctx.db.patch(existing._id, patch);
        }
      } else if (op.kind === "replace") {
        const existing = await findItemByKey(op.key);
        if (existing) {
          const replacement: Record<string, any> = {
            key: op.key,
            group: op.group,
            num: op.num,
          };
          if (op.hasRank) {
            replacement.rank = op.rank;
          }
          if (op.hasPayload) {
            replacement.payload = op.payload;
          }
          await ctx.db.replace(existing._id, replacement);
        }
      } else if (op.kind === "delete") {
        const existing = await findItemByKey(op.key);
        if (existing) {
          await ctx.db.delete(existing._id);
        }
      }
    }
    return null;
  },
});

export const fuzz_queryIndex = queryGeneric({
  args: {
    group: v.string(),
    order: v.union(v.literal("asc"), v.literal("desc")),
    lowerOp: v.optional(v.union(v.literal("gt"), v.literal("gte"))),
    lowerVal: v.optional(v.any()),
    hasLowerVal: v.optional(v.boolean()),
    upperOp: v.optional(v.union(v.literal("lt"), v.literal("lte"))),
    upperVal: v.optional(v.any()),
    hasUpperVal: v.optional(v.boolean()),
    filterOp: v.optional(
      v.union(v.literal("lt"), v.literal("gt"), v.literal("negLt")),
    ),
    filterVal: v.optional(v.any()),
    hasFilterVal: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    let q: any = ctx.db.query("items").withIndex("by_group_rank", (idx) => {
      let b: any = idx.eq("group", args.group);
      if (args.lowerOp) {
        const vLow = args.hasLowerVal ? args.lowerVal : undefined;
        b = args.lowerOp === "gt" ? b.gt("rank", vLow) : b.gte("rank", vLow);
      }
      if (args.upperOp) {
        const vHigh = args.hasUpperVal ? args.upperVal : undefined;
        b = args.upperOp === "lt" ? b.lt("rank", vHigh) : b.lte("rank", vHigh);
      }
      return b;
    });

    q = q.order(args.order);

    if (args.filterOp === "lt") {
      const fv = args.hasFilterVal ? args.filterVal : undefined;
      q = q.filter((f: any) => f.lt(f.field("rank"), fv));
    } else if (args.filterOp === "gt") {
      const fv = args.hasFilterVal ? args.filterVal : undefined;
      q = q.filter((f: any) => f.gt(f.field("rank"), fv));
    } else if (args.filterOp === "negLt") {
      const fv = typeof args.filterVal === "number" ? args.filterVal : 0;
      q = q.filter((f: any) => f.lt(f.neg(f.field("num")), fv));
    }

    const docs = await q.collect();
    return docs.map((d: any) => ({
      key: d.key,
      group: d.group,
      hasRank: "rank" in d,
      rank: d.rank,
      num: d.num,
      hasPayload: "payload" in d,
      payload: d.payload,
    }));
  },
});

export const fuzz_paginateAll = queryGeneric({
  args: {
    group: v.string(),
    order: v.union(v.literal("asc"), v.literal("desc")),
    pageSize: v.number(),
    cursor: v.union(v.string(), v.null()),
  },
  handler: async (ctx, { group, order, pageSize, cursor }) => {
    const res = await ctx.db
      .query("items")
      .withIndex("by_group_rank", (q) => q.eq("group", group))
      .order(order)
      .paginate({ numItems: pageSize, cursor });
    return {
      isDone: res.isDone,
      continueCursor: res.continueCursor,
      keys: res.page.map((d: any) => d.key),
    };
  },
});

export const fidelity8_childReadLogs = internalQueryGeneric({
  args: {},
  handler: async (ctx) => {
    const docs = await ctx.db.query("logs").collect();
    return docs.map((d: any) => d.msg);
  },
});

export const fidelity8_childWriteLog = internalMutationGeneric({
  args: { msg: v.string(), shouldThrow: v.boolean() },
  handler: async (ctx, { msg, shouldThrow }) => {
    await ctx.db.insert("logs", { msg });
    if (shouldThrow) {
      throw new Error(`child-fail:${msg}`);
    }
    return msg;
  },
});

export const fidelity8_promiseAllQueryInterleave = queryGeneric({
  args: {},
  handler: async (ctx) => {
    const [childMsgs, parentMsgs] = await Promise.all([
      (ctx as any).runQuery(fidelity8ChildReadLogsRef, {}),
      (async () => {
        const first = await ctx.db.query("logs").first();
        const all = await ctx.db.query("logs").collect();
        return {
          firstMsg: first?.msg ?? null,
          allMsgs: all.map((d: any) => d.msg),
        };
      })(),
    ]);
    return { childMsgs, parentMsgs };
  },
});

export const fidelity8_promiseAllMutationInterleave = mutationGeneric({
  args: {},
  handler: async (ctx) => {
    const existing = await ctx.db.query("logs").collect();
    for (const doc of existing) {
      await ctx.db.delete(doc._id);
    }
    await ctx.db.insert("logs", { msg: "seed" });

    const [childOk, parentOk] = await Promise.all([
      (ctx as any).runMutation(fidelity8ChildWriteLogRef, {
        msg: "child-ok",
        shouldThrow: false,
      }),
      (async () => {
        await ctx.db.insert("logs", { msg: "parent-ok" });
        return "parent-ok";
      })(),
    ]);

    const [childFailed, parentSurvived] = await Promise.all([
      (ctx as any)
        .runMutation(fidelity8ChildWriteLogRef, {
          msg: "child-rolled-back",
          shouldThrow: true,
        })
        .catch(() => "caught-child-error"),
      (async () => {
        await ctx.db.insert("logs", { msg: "parent-survived" });
        return "parent-survived";
      })(),
    ]);

    const finalLogs = (await ctx.db.query("logs").collect()).map(
      (d: any) => d.msg,
    );
    return {
      childOk,
      parentOk,
      childFailed,
      parentSurvived,
      finalLogs,
    };
  },
});
