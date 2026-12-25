import { describe, expect, test } from "vitest";
import {
  actionGeneric,
  defineSchema,
  defineTable,
  httpActionGeneric,
  httpRouter,
  mutationGeneric,
  queryGeneric,
} from "convex/server";
import { v } from "convex/values";
import { convexTest } from "../src/index.js";

const schema = defineSchema({
  items: defineTable({ name: v.string() }).index("by_name", ["name"]),
});

function sortedOwnKeys(obj: object): string[] {
  return Object.keys(obj).sort();
}

function sortedPublicMethods(obj: object): string[] {
  const names = new Set<string>();
  let cur: object | null = obj;
  while (cur && cur !== Object.prototype) {
    for (const key of Object.getOwnPropertyNames(cur)) {
      if (key === "constructor") continue;
      const desc = Object.getOwnPropertyDescriptor(cur, key);
      if (desc && typeof desc.value === "function") {
        names.add(key);
      }
    }
    cur = Object.getPrototypeOf(cur);
  }
  return Array.from(names).sort();
}

function sortedProtoSymbols(obj: object): symbol[] {
  const syms = new Set<symbol>();
  let cur: object | null = obj;
  while (cur && cur !== Object.prototype) {
    for (const s of Object.getOwnPropertySymbols(cur)) {
      syms.add(s);
    }
    cur = Object.getPrototypeOf(cur);
  }
  return Array.from(syms);
}

function snapshotQueryCtx(ctx: any) {
  const qi = ctx.db.query("items");
  const q = qi.fullTableScan();
  return {
    topKeys: sortedOwnKeys(ctx),
    dbKeys: sortedOwnKeys(ctx.db),
    dbSystemKeys: sortedOwnKeys(ctx.db.system),
    dbTableMethods: sortedPublicMethods(ctx.db.table("items")),
    dbSystemTableMethods: sortedPublicMethods(ctx.db.system.table("_storage")),
    queryInitMethods: sortedPublicMethods(qi),
    queryInitSymbols: sortedProtoSymbols(qi),
    queryMethods: sortedPublicMethods(q),
    querySymbols: sortedProtoSymbols(q),
    authKeys: sortedOwnKeys(ctx.auth),
    storageKeys: sortedOwnKeys(ctx.storage),
    metaKeys: sortedOwnKeys(ctx.meta),
    runQueryType: typeof ctx.runQuery,
  };
}

function snapshotMutationCtx(ctx: any) {
  return {
    ...snapshotQueryCtx(ctx),
    dbVarsKeys: sortedOwnKeys(ctx.db.vars),
    schedulerKeys: sortedOwnKeys(ctx.scheduler),
    runMutationType: typeof ctx.runMutation,
  };
}

function snapshotActionCtx(ctx: any) {
  return {
    topKeys: sortedOwnKeys(ctx),
    authKeys: sortedOwnKeys(ctx.auth),
    storageKeys: sortedOwnKeys(ctx.storage),
    schedulerKeys: sortedOwnKeys(ctx.scheduler),
    metaKeys: sortedOwnKeys(ctx.meta),
    runQueryType: typeof ctx.runQuery,
    runMutationType: typeof ctx.runMutation,
    runActionType: typeof ctx.runAction,
    vectorSearchType: typeof ctx.vectorSearch,
  };
}

type CapturedQueryShape = ReturnType<typeof snapshotQueryCtx>;
type CapturedMutationShape = ReturnType<typeof snapshotMutationCtx>;
type CapturedActionShape = ReturnType<typeof snapshotActionCtx>;

async function harvestConvexServerShapes() {
  let refQuery!: CapturedQueryShape;
  let refMutation!: CapturedMutationShape;
  let refAction!: CapturedActionShape;
  let refHttpAction!: CapturedActionShape;

  const qFn = queryGeneric({
    handler: (ctx: any) => {
      refQuery = snapshotQueryCtx(ctx);
      return null;
    },
  }) as unknown as { invokeQuery: (args: string) => Promise<string> };

  const mFn = mutationGeneric({
    handler: (ctx: any) => {
      refMutation = snapshotMutationCtx(ctx);
      return null;
    },
  }) as unknown as { invokeMutation: (args: string) => Promise<string> };

  const aFn = actionGeneric({
    handler: (ctx: any) => {
      refAction = snapshotActionCtx(ctx);
      return null;
    },
  }) as unknown as {
    invokeAction: (requestId: string, args: string) => Promise<string>;
  };

  const hFn = httpActionGeneric(async (ctx: any) => {
    refHttpAction = snapshotActionCtx(ctx);
    return new Response("ok");
  }) as unknown as {
    invokeHttpAction: (reqJson: string) => Promise<string>;
  };

  await qFn.invokeQuery("[]");
  await mFn.invokeMutation("[]");
  await aFn.invokeAction("parity-req-1", "[]");
  await hFn.invokeHttpAction(
    JSON.stringify({
      url: "https://parity.convex.site/probe",
      method: "GET",
      headers: [],
    }),
  );

  return { refQuery, refMutation, refAction, refHttpAction };
}

describe("SDK surface parity across all 5 Convex context shapes", () => {
  test("fastCtx matches convex/server reference contexts for Query, Mutation, Action, HTTP Action, and t.run()", async () => {
    const { refQuery, refMutation, refAction, refHttpAction } =
      await harvestConvexServerShapes();

    let simHttpAction!: CapturedActionShape;
    const http = httpRouter();
    http.route({
      path: "/probe",
      method: "GET",
      handler: httpActionGeneric(async (ctx: any) => {
        simHttpAction = snapshotActionCtx(ctx);
        return new Response("ok");
      }),
    });

    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/http.js": async () => ({ default: http }),
    });

    try {
      let simQuery!: CapturedQueryShape;
      let simMutation!: CapturedMutationShape;
      let simAction!: CapturedActionShape;
      let simRun!: CapturedMutationShape;

      await t.query(async (ctx) => {
        simQuery = snapshotQueryCtx(ctx);
      });
      await t.mutation(async (ctx) => {
        simMutation = snapshotMutationCtx(ctx);
      });
      await t.action(async (ctx) => {
        simAction = snapshotActionCtx(ctx);
      });
      const res = await t.fetch("/probe");
      expect(res.status).toBe(200);
      await t.run(async (ctx) => {
        simRun = snapshotMutationCtx(ctx);
      });

      expect(simQuery).toEqual(refQuery);
      expect(simMutation).toEqual(refMutation);
      expect(simAction).toEqual(refAction);
      expect(simHttpAction).toEqual(refHttpAction);
      expect(simRun).toEqual({
        ...refMutation,
        storageKeys: refAction.storageKeys,
        runQueryType: "function",
        runMutationType: "function",
      });
    } finally {
      t.dispose();
    }
  });
});
