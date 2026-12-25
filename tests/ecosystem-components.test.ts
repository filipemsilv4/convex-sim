import { afterEach, describe, expect, test, vi } from "vitest";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { Workpool, vOnCompleteArgs } from "@convex-dev/workpool";
import workpoolTest from "@convex-dev/workpool/test";
import { WorkflowManager, vWorkflowId } from "@convex-dev/workflow";
import workflowTest from "@convex-dev/workflow/test";
import { Resend } from "@convex-dev/resend";
import resendTest from "@convex-dev/resend/test";
import {
  customCtx,
  customMutation,
} from "convex-helpers/server/customFunctions";
import { Triggers } from "convex-helpers/server/triggers";
import { wrapDatabaseWriter } from "convex-helpers/server/rowLevelSecurity";
import { filter } from "convex-helpers/server/filter";
import { defineTestApp, type TestConvexSim } from "../src/index.js";

const schema = defineSchema({
  results: defineTable({
    key: v.string(),
    value: v.any(),
  }).index("by_key", ["key"]),
  tasks: defineTable({
    owner: v.string(),
    title: v.string(),
    done: v.boolean(),
  }).index("by_owner", ["owner"]),
  auditLog: defineTable({
    op: v.string(),
    title: v.string(),
  }),
});

const app = defineTestApp({
  schema,
  components: {
    workpool: workpoolTest,
    workflow: workflowTest,
    resend: resendTest,
  },
});

const pool = new Workpool(app.components.workpool, {
  maxParallelism: 5,
  logLevel: "ERROR",
});

const workflow = new WorkflowManager(app.components.workflow);

const resend = new Resend(app.components.resend, {
  apiKey: "re_test_key",
  testMode: true,
});

const triggers = new Triggers<any>();
triggers.register("tasks", async (ctx, change) => {
  const doc = change.newDoc ?? change.oldDoc;
  if (doc) {
    await ctx.db.insert("auditLog", {
      op: change.operation,
      title: doc.title,
    });
  }
});

const triggeredMutation = customMutation(
  app.mutation,
  customCtx(triggers.wrapDB),
);

const rlsMutation = customMutation(
  app.mutation,
  customCtx(async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    const owner = identity?.subject ?? "anonymous";
    return {
      owner,
      db: wrapDatabaseWriter({ owner }, ctx.db, {
        tasks: {
          insert: async ({ owner: current }, doc) => doc.owner === current,
          modify: async ({ owner: current }, doc) => doc.owner === current,
        },
      }),
    };
  }),
);

const { api, internal, createTest: _createTest } = app.defineModules({
  work: {
    doubleNumber: app.internalAction({
      args: { n: v.number() },
      returns: v.number(),
      handler: async (_ctx, { n }) => n * 2,
    }),
    saveResult: app.internalMutation({
      args: { key: v.string(), value: v.any() },
      returns: v.null(),
      handler: async (ctx, { key, value }) => {
        await ctx.db.insert("results", { key, value });
        return null;
      },
    }),
    readResult: app.internalQuery({
      args: { key: v.string() },
      returns: v.any(),
      handler: async (ctx, { key }) => {
        const doc = await ctx.db
          .query("results")
          .withIndex("by_key", (q) => q.eq("key", key))
          .first();
        return doc?.value ?? null;
      },
    }),
    onPoolComplete: app.internalMutation({
      args: vOnCompleteArgs(v.string()),
      returns: v.null(),
      handler: async (ctx, { context, result }) => {
        await ctx.db.insert("results", {
          key: `pool:${context}`,
          value: result.kind === "success" ? result.returnValue : result.kind,
        });
        return null;
      },
    }),
    enqueueWork: app.mutation({
      args: { n: v.number(), tag: v.string() },
      returns: v.string(),
      handler: async (ctx, { n, tag }): Promise<string> => {
        return await pool.enqueueAction(
          ctx,
          internal.work.doubleNumber,
          { n },
          {
            onComplete: internal.work.onPoolComplete,
            context: tag,
          },
        );
      },
    }),
    poolStatus: app.query({
      args: { workId: v.string() },
      handler: async (ctx, { workId }) => {
        return await pool.status(ctx, workId as any);
      },
    }),
    multiStepWorkflow: workflow.define({
      args: { seed: v.number() },
      returns: v.object({ doubled: v.number(), persisted: v.number() }),
      handler: async (step, { seed }): Promise<{ doubled: number; persisted: number }> => {
        const doubled = await step.runAction(internal.work.doubleNumber, {
          n: seed,
        });
        await step.runMutation(internal.work.saveResult, {
          key: "wf-step",
          value: doubled + 1,
        });
        const persisted = (await step.runQuery(internal.work.readResult, {
          key: "wf-step",
        })) as number;
        return { doubled, persisted };
      },
    }),
    approvalWorkflow: workflow.define({
      args: { requestId: v.string() },
      returns: v.string(),
      handler: async (step, { requestId }): Promise<string> => {
        const decision = await step.awaitEvent<{ approved: boolean }>({
          name: "approval",
        });
        const outcome = decision.approved
          ? `approved:${requestId}`
          : `rejected:${requestId}`;
        await step.runMutation(internal.work.saveResult, {
          key: `decision:${requestId}`,
          value: outcome,
        });
        return outcome;
      },
    }),
    startMultiStep: app.mutation({
      args: { seed: v.number() },
      returns: v.string(),
      handler: async (ctx, { seed }): Promise<string> => {
        return await workflow.start(ctx, internal.work.multiStepWorkflow, {
          seed,
        });
      },
    }),
    startApproval: app.mutation({
      args: { requestId: v.string() },
      returns: v.string(),
      handler: async (ctx, { requestId }): Promise<string> => {
        return await workflow.start(ctx, internal.work.approvalWorkflow, {
          requestId,
        });
      },
    }),
    sendApproval: app.mutation({
      args: { workflowId: vWorkflowId, approved: v.boolean() },
      returns: v.null(),
      handler: async (ctx, { workflowId, approved }) => {
        await workflow.sendEvent(ctx, {
          workflowId,
          name: "approval",
          value: { approved },
        });
        return null;
      },
    }),
    workflowStatus: app.query({
      args: { workflowId: vWorkflowId },
      handler: async (ctx, { workflowId }) => {
        return await workflow.status(ctx, workflowId);
      },
    }),
    sendEmail: app.mutation({
      args: { subject: v.string() },
      returns: v.string(),
      handler: async (ctx, { subject }) => {
        return await resend.sendEmail(ctx, {
          from: "noreply@example.com",
          to: "delivered@resend.dev",
          subject,
          html: "<p>Hello from convex-sim</p>",
        });
      },
    }),
    cancelEmail: app.mutation({
      args: { emailId: v.string() },
      returns: v.null(),
      handler: async (ctx, { emailId }) => {
        await resend.cancelEmail(ctx, emailId as any);
        return null;
      },
    }),
    emailStatus: app.query({
      args: { emailId: v.string() },
      handler: async (ctx, { emailId }) => {
        return await resend.status(ctx, emailId as any);
      },
    }),
    createTaskTriggered: triggeredMutation({
      args: { owner: v.string(), title: v.string() },
      handler: async (ctx, { owner, title }) => {
        return await ctx.db.insert("tasks", { owner, title, done: false });
      },
    }),
    updateTaskTriggered: triggeredMutation({
      args: { id: v.id("tasks"), title: v.string() },
      handler: async (ctx, { id, title }) => {
        await ctx.db.patch(id, { title });
      },
    }),
    createTaskRls: rlsMutation({
      args: { owner: v.string(), title: v.string() },
      handler: async (ctx, { owner, title }) => {
        return await ctx.db.insert("tasks", { owner, title, done: false });
      },
    }),
    filterIncompleteTasks: app.query({
      args: { prefix: v.string() },
      handler: async (ctx, { prefix }) => {
        return await filter(
          ctx.db.query("tasks"),
          (task) => !task.done && task.title.startsWith(prefix),
        ).collect();
      },
    }),
    listResults: app.query({
      args: {},
      handler: async (ctx) => await ctx.db.query("results").collect(),
    }),
    listAudit: app.query({
      args: {},
      handler: async (ctx) => await ctx.db.query("auditLog").collect(),
    }),
  },
});

const createTest = (options?: Parameters<typeof _createTest>[0]) =>
  _createTest(options) as TestConvexSim<typeof schema>;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ecosystem components & convex-helpers integration", () => {
  test("@convex-dev/workpool enqueues actions, executes them, and runs onComplete", async () => {
    const t = createTest();
    try {
      const workId = await t.mutation(api.work.enqueueWork, {
        n: 21,
        tag: "job-1",
      });
      await t.advanceTime(60_000);

      const status = await t.query(api.work.poolStatus, { workId });
      expect(status).toEqual({ state: "finished" });

      const results = await t.query(api.work.listResults, {});
      expect(results).toContainEqual(
        expect.objectContaining({ key: "pool:job-1", value: 42 }),
      );
    } finally {
      t.dispose();
    }
  });

  test("@convex-dev/workflow executes multi-step durable workflow (action -> mutation -> query)", async () => {
    const t = createTest();
    try {
      const workflowId = await t.mutation(api.work.startMultiStep, {
        seed: 10,
      });
      await t.advanceTime(60_000);

      const status = await t.query(api.work.workflowStatus, {
        workflowId: workflowId as any,
      });
      expect(status).toEqual({
        type: "completed",
        result: { doubled: 20, persisted: 21 },
      });
    } finally {
      t.dispose();
    }
  });

  test("t.snapshot() + snap.fork() isolates @convex-dev/workflow multi-component state across branches", async () => {
    const t = createTest();
    try {
      const workflowId = await t.mutation(api.work.startApproval, {
        requestId: "req-42",
      });
      await t.advanceTime(10_000);

      const pausedStatus = await t.query(api.work.workflowStatus, {
        workflowId: workflowId as any,
      });
      expect(pausedStatus.type).toBe("inProgress");

      const snap = t.snapshot();

      const forkApprove = snap.fork();
      const forkReject = snap.fork();
      try {
        await forkApprove.mutation(api.work.sendApproval, {
          workflowId: workflowId as any,
          approved: true,
        });
        await forkApprove.advanceTime(30_000);

        await forkReject.mutation(api.work.sendApproval, {
          workflowId: workflowId as any,
          approved: false,
        });
        await forkReject.advanceTime(30_000);

        expect(
          await forkApprove.query(api.work.workflowStatus, {
            workflowId: workflowId as any,
          }),
        ).toEqual({ type: "completed", result: "approved:req-42" });

        expect(
          await forkReject.query(api.work.workflowStatus, {
            workflowId: workflowId as any,
          }),
        ).toEqual({ type: "completed", result: "rejected:req-42" });

        const parentStatus = await t.query(api.work.workflowStatus, {
          workflowId: workflowId as any,
        });
        expect(parentStatus.type).toBe("inProgress");
        expect(await t.query(api.work.listResults, {})).toEqual([]);
      } finally {
        forkApprove.dispose();
        forkReject.dispose();
      }
    } finally {
      t.dispose();
    }
  });

  test("@convex-dev/resend enqueues, sends via mocked fetch, and cancels emails", async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({ data: [{ id: "re_mock_001" }] }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const t = createTest();
    try {
      const emailId1 = await t.mutation(api.work.sendEmail, {
        subject: "Welcome",
      });
      const emailId2 = await t.mutation(api.work.sendEmail, {
        subject: "Cancel Me",
      });

      await t.mutation(api.work.cancelEmail, { emailId: emailId2 });
      const canceledStatus = await t.query(api.work.emailStatus, {
        emailId: emailId2,
      });
      expect(canceledStatus?.status).toBe("cancelled");

      await t.advanceTime(60_000);

      const sentStatus = await t.query(api.work.emailStatus, {
        emailId: emailId1,
      });
      expect(sentStatus?.status).toBe("sent");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      t.dispose();
    }
  });

  test("convex-helpers customMutation, Triggers, wrapDatabaseWriter (RLS), and filter work end-to-end", async () => {
    const t = createTest();
    try {
      const taskId = await t.mutation(api.work.createTaskTriggered, {
        owner: "alice",
        title: "alpha-1",
      });
      await t.mutation(api.work.updateTaskTriggered, {
        id: taskId,
        title: "alpha-1-updated",
      });

      const audits = await t.query(api.work.listAudit, {});
      expect(audits.map((a) => [a.op, a.title])).toEqual([
        ["insert", "alpha-1"],
        ["update", "alpha-1-updated"],
      ]);

      const asAlice = t.withIdentity({ subject: "alice" });
      await asAlice.mutation(api.work.createTaskRls, {
        owner: "alice",
        title: "alpha-2",
      });
      await expect(
        asAlice.mutation(api.work.createTaskRls, {
          owner: "bob",
          title: "beta-1",
        }),
      ).rejects.toThrow("insert access not allowed");

      const asBob = t.withIdentity({ subject: "bob" });
      await asBob.mutation(api.work.createTaskRls, {
        owner: "bob",
        title: "beta-2",
      });

      const filtered = await t.query(api.work.filterIncompleteTasks, {
        prefix: "alpha-",
      });
      expect(filtered.map((d) => d.title)).toEqual([
        "alpha-1-updated",
        "alpha-2",
      ]);
    } finally {
      t.dispose();
    }
  });
});
