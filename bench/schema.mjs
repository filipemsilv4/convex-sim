import {
  defineSchema,
  defineTable,
  internalMutationGeneric,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
} from "convex/server";
import { v } from "convex/values";

const taskPayloadValidator = v.union(
  v.object({
    kind: v.literal("feature"),
    epicKey: v.string(),
    estimateHours: v.number(),
    flagName: v.optional(v.string()),
    acceptanceCriteria: v.array(v.string()),
  }),
  v.object({
    kind: v.literal("bug"),
    severity: v.union(
      v.literal("low"),
      v.literal("medium"),
      v.literal("high"),
      v.literal("critical"),
    ),
    reproSteps: v.array(v.string()),
    affectedVersion: v.string(),
    customerImpactCount: v.number(),
  }),
  v.object({
    kind: v.literal("chore"),
    area: v.string(),
    automated: v.boolean(),
    scheduleCron: v.optional(v.string()),
  }),
  v.object({
    kind: v.literal("incident"),
    incidentCode: v.string(),
    startedAt: v.number(),
    mitigatedAt: v.optional(v.number()),
    responders: v.array(v.string()),
    rootCauseSummary: v.string(),
  }),
  v.object({
    kind: v.literal("migration"),
    sourceTable: v.string(),
    targetVersion: v.number(),
    batchSize: v.number(),
    dryRunOnly: v.boolean(),
    checksum: v.string(),
  }),
  v.object({
    kind: v.literal("review"),
    pullRequestNumber: v.number(),
    repository: v.string(),
    linesChanged: v.number(),
    requiredApprovals: v.number(),
  }),
  v.object({
    kind: v.literal("release"),
    semver: v.string(),
    channel: v.union(v.literal("canary"), v.literal("beta"), v.literal("stable")),
    rolloutPercent: v.number(),
    artifacts: v.array(v.string()),
  }),
  v.object({
    kind: v.literal("experiment"),
    hypothesis: v.string(),
    controlVariant: v.string(),
    treatmentVariants: v.array(v.string()),
    sampleSizeTarget: v.number(),
    primaryMetric: v.string(),
  }),
);

const saasSchema = defineSchema(
  {
    organizations: defineTable({
      slug: v.string(),
      name: v.string(),
      plan: v.union(v.literal("free"), v.literal("pro"), v.literal("enterprise")),
      seatLimit: v.number(),
      createdAt: v.number(),
    }).index("by_slug", ["slug"]),

    teams: defineTable({
      orgId: v.id("organizations"),
      slug: v.string(),
      name: v.string(),
      department: v.string(),
      memberCount: v.number(),
      createdAt: v.number(),
    })
      .index("by_org", ["orgId"])
      .index("by_org_created", ["orgId", "createdAt"]),

    members: defineTable({
      orgId: v.id("organizations"),
      teamId: v.id("teams"),
      email: v.string(),
      displayName: v.string(),
      role: v.union(v.literal("owner"), v.literal("admin"), v.literal("member"), v.literal("guest")),
      status: v.union(v.literal("active"), v.literal("invited"), v.literal("suspended")),
      joinedAt: v.number(),
      score: v.number(),
    })
      .index("by_org", ["orgId"])
      .index("by_org_joined", ["orgId", "joinedAt"])
      .index("by_org_role_joined", ["orgId", "role", "joinedAt"])
      .index("by_email", ["email"]),

    projects: defineTable({
      orgId: v.id("organizations"),
      teamId: v.id("teams"),
      key: v.string(),
      name: v.string(),
      status: v.union(v.literal("active"), v.literal("paused"), v.literal("archived")),
      priority: v.number(),
      updatedAt: v.number(),
    })
      .index("by_org_status", ["orgId", "status"])
      .index("by_team", ["teamId"]),

    tasks: defineTable({
      orgId: v.id("organizations"),
      projectId: v.id("projects"),
      assigneeId: v.id("members"),
      title: v.string(),
      status: v.union(
        v.literal("backlog"),
        v.literal("todo"),
        v.literal("in_progress"),
        v.literal("done"),
      ),
      priority: v.number(),
      points: v.number(),
      dueAt: v.number(),
      payload: taskPayloadValidator,
    })
      .index("by_org_status", ["orgId", "status"])
      .index("by_project", ["projectId"])
      .index("by_assignee", ["assigneeId"]),

    comments: defineTable({
      orgId: v.id("organizations"),
      taskId: v.id("tasks"),
      authorId: v.id("members"),
      body: v.string(),
      createdAt: v.number(),
    }).index("by_task", ["taskId"]),

    records: defineTable({
      orgId: v.id("organizations"),
      memberId: v.id("members"),
      category: v.string(),
      status: v.union(v.literal("open"), v.literal("approved"), v.literal("settled")),
      amount: v.number(),
      createdAt: v.number(),
      tags: v.array(v.string()),
    })
      .index("by_org_created", ["orgId", "createdAt"])
      .index("by_org_category_created", ["orgId", "category", "createdAt"]),

    auditEvents: defineTable({
      orgId: v.id("organizations"),
      actorId: v.string(),
      eventType: v.string(),
      severity: v.union(v.literal("info"), v.literal("warn"), v.literal("error")),
      ts: v.number(),
      resourceId: v.string(),
      metadata: v.object({
        region: v.string(),
        ipHash: v.string(),
        latencyMs: v.number(),
      }),
    })
      .index("by_org_ts", ["orgId", "ts"])
      .index("by_org_type_ts", ["orgId", "eventType", "ts"]),

    notifications: defineTable({
      orgId: v.id("organizations"),
      memberId: v.id("members"),
      channel: v.union(v.literal("email"), v.literal("in_app"), v.literal("slack")),
      read: v.boolean(),
      createdAt: v.number(),
      message: v.string(),
    }).index("by_member_read", ["memberId", "read"]),

    webhooks: defineTable({
      orgId: v.id("organizations"),
      url: v.string(),
      events: v.array(v.string()),
      active: v.boolean(),
      secretHash: v.string(),
      lastDeliveredAt: v.optional(v.number()),
    }).index("by_org_active", ["orgId", "active"]),
  },
  { schemaValidation: true },
);

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ROLES = ["owner", "admin", "member", "guest"];
const MEMBER_STATUSES = ["active", "invited", "suspended"];
const RECORD_CATEGORIES = ["billing", "usage", "compute", "storage", "network", "support"];
const RECORD_STATUSES = ["open", "approved", "settled"];
const TASK_STATUSES = ["backlog", "todo", "in_progress", "done"];
const SEVERITIES = ["low", "medium", "high", "critical"];
const CHANNELS = ["canary", "beta", "stable"];
const EVENT_TYPES = [
  "member.invited",
  "member.updated",
  "project.created",
  "task.completed",
  "webhook.delivered",
  "token.rotated",
];
const EVENT_SEVERITIES = ["info", "warn", "error"];
const REGIONS = ["us-east-1", "us-west-2", "eu-west-1", "ap-south-1"];

function makeTaskPayload(index) {
  const variant = index % 8;
  switch (variant) {
    case 0:
      return {
        kind: "feature",
        epicKey: `EPIC-${(index % 40) + 1}`,
        estimateHours: (index % 24) + 2,
        flagName: index % 2 === 0 ? `ff_workspace_${index % 15}` : undefined,
        acceptanceCriteria: [`criteria-a-${index}`, `criteria-b-${index % 7}`],
      };
    case 1:
      return {
        kind: "bug",
        severity: SEVERITIES[index % SEVERITIES.length],
        reproSteps: [`step-1-${index}`, "step-2-submit", "step-3-observe"],
        affectedVersion: `2.${index % 9}.${index % 20}`,
        customerImpactCount: (index % 50) + 1,
      };
    case 2:
      return {
        kind: "chore",
        area: ["ci", "deps", "docs", "lint"][index % 4],
        automated: index % 2 === 0,
        scheduleCron: index % 3 === 0 ? "0 3 * * 1" : undefined,
      };
    case 3:
      return {
        kind: "incident",
        incidentCode: `INC-${1000 + index}`,
        startedAt: 1700000000000 + index * 1000,
        mitigatedAt: index % 2 === 0 ? 1700000600000 + index * 1000 : undefined,
        responders: [`oncall-${index % 5}`, `lead-${index % 3}`],
        rootCauseSummary: `Transient queue saturation during batch ${index}`,
      };
    case 4:
      return {
        kind: "migration",
        sourceTable: ["members", "records", "auditEvents", "tasks"][index % 4],
        targetVersion: (index % 12) + 1,
        batchSize: 50 + (index % 4) * 50,
        dryRunOnly: index % 3 === 0,
        checksum: `sha256_${(index * 2654435761) >>> 0}`,
      };
    case 5:
      return {
        kind: "review",
        pullRequestNumber: 100 + index,
        repository: `acme/service-${index % 6}`,
        linesChanged: 15 + (index % 400),
        requiredApprovals: (index % 3) + 1,
      };
    case 6:
      return {
        kind: "release",
        semver: `1.${index % 20}.${index % 10}`,
        channel: CHANNELS[index % CHANNELS.length],
        rolloutPercent: ((index % 10) + 1) * 10,
        artifacts: [`bundle-${index}.tar.gz`, `manifest-${index}.json`],
      };
    default:
      return {
        kind: "experiment",
        hypothesis: `Variant ${index % 5} improves onboarding completion`,
        controlVariant: "baseline",
        treatmentVariants: ["variant_a", "variant_b"],
        sampleSizeTarget: 500 + (index % 10) * 100,
        primaryMetric: "activation_rate_7d",
      };
  }
}

const fnRefs = {
  directory: {
    paginateMembers: makeFunctionReference("directory:paginateMembers"),
    recentRecords: makeFunctionReference("directory:recentRecords"),
    firstMemberAfter: makeFunctionReference("directory:firstMemberAfter"),
  },
  offboarding: {
    drainBatch: makeFunctionReference("offboarding:drainBatch"),
  },
  tasks: {
    listByStatus: makeFunctionReference("tasks:listByStatus"),
    listByProject: makeFunctionReference("tasks:listByProject"),
    getTask: makeFunctionReference("tasks:getTask"),
    createTask: makeFunctionReference("tasks:createTask"),
    patchTask: makeFunctionReference("tasks:patchTask"),
    deleteTask: makeFunctionReference("tasks:deleteTask"),
  },
  events: {
    rangeQuery: makeFunctionReference("events:rangeQuery"),
    recentBefore: makeFunctionReference("events:recentBefore"),
    paginateReverse: makeFunctionReference("events:paginateReverse"),
  },
};

const directoryModule = {
  paginateMembers: queryGeneric({
    args: {
      orgId: v.id("organizations"),
      numItems: v.number(),
      cursor: v.union(v.string(), v.null()),
    },
    handler: async (ctx, args) => {
      return await ctx.db
        .query("members")
        .withIndex("by_org_joined", (q) => q.eq("orgId", args.orgId))
        .paginate({ numItems: args.numItems, cursor: args.cursor });
    },
  }),
  recentRecords: queryGeneric({
    args: {
      orgId: v.id("organizations"),
      limit: v.number(),
    },
    handler: async (ctx, args) => {
      return await ctx.db
        .query("records")
        .withIndex("by_org_created", (q) => q.eq("orgId", args.orgId))
        .order("desc")
        .take(args.limit);
    },
  }),
  firstMemberAfter: queryGeneric({
    args: {
      orgId: v.id("organizations"),
      joinedAt: v.number(),
    },
    handler: async (ctx, args) => {
      return await ctx.db
        .query("members")
        .withIndex("by_org_joined", (q) =>
          q.eq("orgId", args.orgId).gte("joinedAt", args.joinedAt),
        )
        .first();
    },
  }),
};

const offboardingModule = {
  drainBatch: internalMutationGeneric({
    args: {
      orgId: v.id("organizations"),
      batchSize: v.number(),
    },
    handler: async (ctx, args) => {
      const batch = await ctx.db
        .query("records")
        .withIndex("by_org_created", (q) => q.eq("orgId", args.orgId))
        .take(args.batchSize);
      for (const doc of batch) {
        await ctx.db.delete(doc._id);
      }
      if (batch.length === args.batchSize) {
        await ctx.scheduler.runAfter(0, fnRefs.offboarding.drainBatch, args);
      }
      return batch.length;
    },
  }),
};

const tasksModule = {
  listByStatus: queryGeneric({
    args: {
      orgId: v.id("organizations"),
      status: v.union(
        v.literal("backlog"),
        v.literal("todo"),
        v.literal("in_progress"),
        v.literal("done"),
      ),
    },
    handler: async (ctx, args) => {
      return await ctx.db
        .query("tasks")
        .withIndex("by_org_status", (q) => q.eq("orgId", args.orgId).eq("status", args.status))
        .collect();
    },
  }),
  listByProject: queryGeneric({
    args: {
      projectId: v.id("projects"),
    },
    handler: async (ctx, args) => {
      return await ctx.db
        .query("tasks")
        .withIndex("by_project", (q) => q.eq("projectId", args.projectId))
        .collect();
    },
  }),
  getTask: queryGeneric({
    args: { id: v.id("tasks") },
    handler: async (ctx, args) => {
      return await ctx.db.get(args.id);
    },
  }),
  createTask: mutationGeneric({
    args: {
      orgId: v.id("organizations"),
      projectId: v.id("projects"),
      assigneeId: v.id("members"),
      title: v.string(),
      status: v.union(
        v.literal("backlog"),
        v.literal("todo"),
        v.literal("in_progress"),
        v.literal("done"),
      ),
      priority: v.number(),
      points: v.number(),
      dueAt: v.number(),
      payload: taskPayloadValidator,
    },
    handler: async (ctx, args) => {
      return await ctx.db.insert("tasks", args);
    },
  }),
  patchTask: mutationGeneric({
    args: {
      id: v.id("tasks"),
      status: v.union(
        v.literal("backlog"),
        v.literal("todo"),
        v.literal("in_progress"),
        v.literal("done"),
      ),
      priority: v.number(),
      points: v.number(),
      payload: taskPayloadValidator,
    },
    handler: async (ctx, args) => {
      const { id, ...patch } = args;
      await ctx.db.patch(id, patch);
      return id;
    },
  }),
  deleteTask: mutationGeneric({
    args: { id: v.id("tasks") },
    handler: async (ctx, args) => {
      await ctx.db.delete(args.id);
      return true;
    },
  }),
};

const eventsModule = {
  rangeQuery: queryGeneric({
    args: {
      orgId: v.id("organizations"),
      startTs: v.number(),
      endTs: v.number(),
    },
    handler: async (ctx, args) => {
      return await ctx.db
        .query("auditEvents")
        .withIndex("by_org_ts", (q) =>
          q.eq("orgId", args.orgId).gte("ts", args.startTs).lt("ts", args.endTs),
        )
        .collect();
    },
  }),
  recentBefore: queryGeneric({
    args: {
      orgId: v.id("organizations"),
      cutoffTs: v.number(),
      limit: v.number(),
    },
    handler: async (ctx, args) => {
      return await ctx.db
        .query("auditEvents")
        .withIndex("by_org_ts", (q) => q.eq("orgId", args.orgId).lte("ts", args.cutoffTs))
        .order("desc")
        .take(args.limit);
    },
  }),
  paginateReverse: queryGeneric({
    args: {
      orgId: v.id("organizations"),
      numItems: v.number(),
      cursor: v.union(v.string(), v.null()),
    },
    handler: async (ctx, args) => {
      return await ctx.db
        .query("auditEvents")
        .withIndex("by_org_ts", (q) => q.eq("orgId", args.orgId))
        .order("desc")
        .paginate({ numItems: args.numItems, cursor: args.cursor });
    },
  }),
};

const benchModules = {
  "./_generated/api.js": async () => ({}),
  "./directory.js": async () => directoryModule,
  "./offboarding.js": async () => offboardingModule,
  "./tasks.js": async () => tasksModule,
  "./events.js": async () => eventsModule,
};

async function withFakeTimers(fn) {
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  let nextTimerId = 1;
  const pending = new Map();

  globalThis.setTimeout = (callback, _delay = 0, ...args) => {
    const id = nextTimerId++;
    pending.set(id, { callback, args });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    pending.delete(id);
  };

  const runAllTimers = () => {
    let guard = 0;
    while (pending.size > 0 && guard < 10_000) {
      guard++;
      const entries = [...pending.entries()];
      pending.clear();
      for (const [, entry] of entries) {
        entry.callback(...entry.args);
      }
    }
  };

  try {
    return await fn(runAllTimers);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
}

export async function runB1(createConvexTest, now, { keepAlive = false } = {}) {
  const rng = mulberry32(101);
  const t0 = now();
  const t = createConvexTest({
    schema: saasSchema,
    modules: benchModules,
    transactionLimits: true,
  });

  const { orgId, teamIds } = await t.run(async (ctx) => {
    const id = await ctx.db.insert("organizations", {
      slug: "acme-corp",
      name: "Acme Corporation",
      plan: "enterprise",
      seatLimit: 5000,
      createdAt: 1700000000000,
    });
    const teams = [];
    for (let i = 0; i < 300; i++) {
      const tid = await ctx.db.insert("teams", {
        orgId: id,
        slug: `team-${i}`,
        name: `Team ${i}`,
        department: ["engineering", "product", "design", "sales", "ops"][i % 5],
        memberCount: 10,
        createdAt: 1700000000000 + i * 1000,
      });
      teams.push(tid);
    }
    return { orgId: id, teamIds: teams };
  });

  const memberIds = [];
  const baseTs = 1700000000000;
  for (let chunk = 0; chunk < 3; chunk++) {
    const batchIds = await t.run(async (ctx) => {
      const ids = [];
      for (let i = 0; i < 1000; i++) {
        const idx = chunk * 1000 + i;
        const joinedAt = baseTs + Math.floor(rng() * 10_000_000);
        const mid = await ctx.db.insert("members", {
          orgId,
          teamId: teamIds[idx % teamIds.length],
          email: `user${idx}@acme.test`,
          displayName: `User ${idx}`,
          role: ROLES[idx % ROLES.length],
          status: MEMBER_STATUSES[idx % MEMBER_STATUSES.length],
          joinedAt,
          score: (idx % 100) + 1,
        });
        ids.push(mid);
      }
      return ids;
    });
    for (const id of batchIds) memberIds.push(id);
  }

  for (let chunk = 0; chunk < 3; chunk++) {
    await t.run(async (ctx) => {
      for (let i = 0; i < 1000; i++) {
        const idx = chunk * 1000 + i;
        await ctx.db.insert("records", {
          orgId,
          memberId: memberIds[idx % memberIds.length],
          category: RECORD_CATEGORIES[idx % RECORD_CATEGORIES.length],
          status: RECORD_STATUSES[idx % RECORD_STATUSES.length],
          amount: ((idx * 17) % 5000) + 10,
          createdAt: baseTs + Math.floor(rng() * 10_000_000),
          tags: [`tag-${idx % 10}`, `region-${idx % 4}`],
        });
      }
    });
  }

  const tSeed = now();

  let cursor = null;
  let pagesRead = 0;
  let paginatedRows = 0;
  let scoreSum = 0;
  let prevJoinedAt = -Infinity;
  while (true) {
    const res = await t.query(fnRefs.directory.paginateMembers, {
      orgId,
      numItems: 50,
      cursor,
    });
    pagesRead++;
    for (let i = 0; i < res.page.length; i++) {
      const m = res.page[i];
      if (m.joinedAt < prevJoinedAt) {
        throw new Error("B1 pagination order violation");
      }
      prevJoinedAt = m.joinedAt;
      scoreSum += m.score;
      paginatedRows++;
    }
    if (res.isDone || pagesRead >= 60) break;
    cursor = res.continueCursor;
  }

  let descTaken = 0;
  let amountSum = 0;
  for (let i = 0; i < 20; i++) {
    const rows = await t.query(fnRefs.directory.recentRecords, {
      orgId,
      limit: 25,
    });
    descTaken += rows.length;
    for (let j = 0; j < rows.length; j++) {
      amountSum += rows[j].amount;
    }
  }

  let firstHits = 0;
  let firstScoreSum = 0;
  for (let i = 0; i < 50; i++) {
    const probeTs = baseTs + i * 195_000;
    const hit = await t.query(fnRefs.directory.firstMemberAfter, {
      orgId,
      joinedAt: probeTs,
    });
    if (hit !== null) {
      firstHits++;
      firstScoreSum += hit.score;
    }
  }

  const tEnd = now();
  const ret = {
    totalMs: tEnd - t0,
    seedMs: tSeed - t0,
    queryMs: tEnd - tSeed,
    checksum: {
      pagesRead,
      paginatedRows,
      scoreSum,
      descTaken,
      amountSum,
      firstHits,
      firstScoreSum,
    },
  };
  if (keepAlive) {
    ret._keep = t;
  } else if (typeof t.dispose === "function") {
    t.dispose();
  }
  return ret;
}

export async function runB2(createConvexTest, now, { keepAlive = false } = {}) {
  const rng = mulberry32(202);
  const t0 = now();
  const t = createConvexTest({
    schema: saasSchema,
    modules: benchModules,
    transactionLimits: true,
  });

  const { orgId, memberId } = await t.run(async (ctx) => {
    const oid = await ctx.db.insert("organizations", {
      slug: "offboard-org",
      name: "Offboarding Org",
      plan: "pro",
      seatLimit: 500,
      createdAt: 1700000000000,
    });
    const tid = await ctx.db.insert("teams", {
      orgId: oid,
      slug: "core",
      name: "Core",
      department: "engineering",
      memberCount: 1,
      createdAt: 1700000000000,
    });
    const mid = await ctx.db.insert("members", {
      orgId: oid,
      teamId: tid,
      email: "owner@offboard.test",
      displayName: "Org Owner",
      role: "owner",
      status: "active",
      joinedAt: 1700000000000,
      score: 100,
    });
    return { orgId: oid, memberId: mid };
  });

  const baseTs = 1700000000000;
  for (let chunk = 0; chunk < 3; chunk++) {
    await t.run(async (ctx) => {
      for (let i = 0; i < 1000; i++) {
        const idx = chunk * 1000 + i;
        await ctx.db.insert("records", {
          orgId,
          memberId,
          category: RECORD_CATEGORIES[idx % RECORD_CATEGORIES.length],
          status: RECORD_STATUSES[idx % RECORD_STATUSES.length],
          amount: ((idx * 31) % 10000) + 1,
          createdAt: baseTs + Math.floor(rng() * 10_000_000),
          tags: [`batch-${idx % 20}`, `tier-${idx % 3}`],
        });
      }
    });
  }

  const tSeed = now();

  await withFakeTimers(async (runAllTimers) => {
    await t.mutation(fnRefs.offboarding.drainBatch, { orgId, batchSize: 50 });
    await t.finishAllScheduledFunctions(runAllTimers, 200);
  });

  const remaining = await t.run(async (ctx) => {
    const docs = await ctx.db
      .query("records")
      .withIndex("by_org_created", (q) => q.eq("orgId", orgId))
      .collect();
    return docs.length;
  });

  const tEnd = now();
  const ret = {
    totalMs: tEnd - t0,
    seedMs: tSeed - t0,
    drainMs: tEnd - tSeed,
    checksum: {
      seeded: 3000,
      batchSize: 50,
      remaining,
    },
  };
  if (keepAlive) {
    ret._keep = t;
  } else if (typeof t.dispose === "function") {
    t.dispose();
  }
  return ret;
}

async function seedWorkspaceFixture(t) {
  return await t.run(async (ctx) => {
    const rng = mulberry32(303);
    const baseTs = 1700000000000;
    const orgId = await ctx.db.insert("organizations", {
      slug: "workspace-fixture",
      name: "Workspace Fixture Corp",
      plan: "enterprise",
      seatLimit: 200,
      createdAt: baseTs,
    });

    const teamIds = [];
    for (let i = 0; i < 8; i++) {
      teamIds.push(
        await ctx.db.insert("teams", {
          orgId,
          slug: `team-${i}`,
          name: `Team ${i}`,
          department: ["eng", "product", "design", "ops"][i % 4],
          memberCount: 8,
          createdAt: baseTs + i * 1000,
        }),
      );
    }

    const memberIds = [];
    for (let i = 0; i < 60; i++) {
      memberIds.push(
        await ctx.db.insert("members", {
          orgId,
          teamId: teamIds[i % teamIds.length],
          email: `member${i}@workspace.test`,
          displayName: `Member ${i}`,
          role: ROLES[i % ROLES.length],
          status: MEMBER_STATUSES[i % MEMBER_STATUSES.length],
          joinedAt: baseTs + Math.floor(rng() * 1_000_000),
          score: (i % 50) + 10,
        }),
      );
    }

    const projectIds = [];
    for (let i = 0; i < 12; i++) {
      projectIds.push(
        await ctx.db.insert("projects", {
          orgId,
          teamId: teamIds[i % teamIds.length],
          key: `PRJ-${i + 1}`,
          name: `Project ${i + 1}`,
          status: i % 5 === 0 ? "paused" : "active",
          priority: (i % 4) + 1,
          updatedAt: baseTs + i * 5000,
        }),
      );
    }

    const taskIds = [];
    for (let i = 0; i < 80; i++) {
      taskIds.push(
        await ctx.db.insert("tasks", {
          orgId,
          projectId: projectIds[i % projectIds.length],
          assigneeId: memberIds[i % memberIds.length],
          title: `Fixture Task ${i}`,
          status: TASK_STATUSES[i % TASK_STATUSES.length],
          priority: (i % 5) + 1,
          points: ((i % 8) + 1) * 2,
          dueAt: baseTs + (i + 1) * 86_400_000,
          payload: makeTaskPayload(i),
        }),
      );
    }

    for (let i = 0; i < 40; i++) {
      await ctx.db.insert("comments", {
        orgId,
        taskId: taskIds[i % taskIds.length],
        authorId: memberIds[i % memberIds.length],
        body: `Fixture review note ${i}`,
        createdAt: baseTs + i * 2000,
      });
    }

    for (let i = 0; i < 100; i++) {
      await ctx.db.insert("records", {
        orgId,
        memberId: memberIds[i % memberIds.length],
        category: RECORD_CATEGORIES[i % RECORD_CATEGORIES.length],
        status: RECORD_STATUSES[i % RECORD_STATUSES.length],
        amount: ((i * 19) % 2000) + 5,
        createdAt: baseTs + Math.floor(rng() * 1_000_000),
        tags: [`fixture-${i % 6}`],
      });
    }

    for (let i = 0; i < 60; i++) {
      await ctx.db.insert("auditEvents", {
        orgId,
        actorId: `actor-${i % 10}`,
        eventType: EVENT_TYPES[i % EVENT_TYPES.length],
        severity: EVENT_SEVERITIES[i % EVENT_SEVERITIES.length],
        ts: baseTs + Math.floor(rng() * 1_000_000),
        resourceId: `res-${i}`,
        metadata: {
          region: REGIONS[i % REGIONS.length],
          ipHash: `h_${i}`,
          latencyMs: 10 + (i % 90),
        },
      });
    }

    for (let i = 0; i < 24; i++) {
      await ctx.db.insert("notifications", {
        orgId,
        memberId: memberIds[i % memberIds.length],
        channel: ["email", "in_app", "slack"][i % 3],
        read: i % 2 === 0,
        createdAt: baseTs + i * 3000,
        message: `Notification ${i}`,
      });
    }

    for (let i = 0; i < 4; i++) {
      await ctx.db.insert("webhooks", {
        orgId,
        url: `https://hooks.example.test/v1/org/${i}`,
        events: ["task.completed", "member.invited"],
        active: i < 3,
        secretHash: `sec_${i}`,
        lastDeliveredAt: i % 2 === 0 ? baseTs + i * 1000 : undefined,
      });
    }

    return {
      orgId,
      firstProjectId: projectIds[0],
      firstMemberId: memberIds[0],
      firstTaskId: taskIds[0],
    };
  });
}

async function runSingleWorkspaceTest(t, wfApi, fixture, testIndex) {
  const newTaskId = await t.mutation(fnRefs.tasks.createTask, {
    orgId: fixture.orgId,
    projectId: fixture.firstProjectId,
    assigneeId: fixture.firstMemberId,
    title: `Isolated Test Task ${testIndex}`,
    status: "in_progress",
    priority: (testIndex % 5) + 1,
    points: 5,
    dueAt: 1705000000000 + testIndex * 1000,
    payload: makeTaskPayload(testIndex + 100),
  });

  await t.mutation(fnRefs.tasks.patchTask, {
    id: fixture.firstTaskId,
    status: "done",
    priority: 5,
    points: 13,
    payload: makeTaskPayload(testIndex),
  });

  const inProgress = await t.query(fnRefs.tasks.listByStatus, {
    orgId: fixture.orgId,
    status: "in_progress",
  });

  const wfPage = await t.query(wfApi.workflow.list, {
    order: "desc",
    paginationOpts: { numItems: 5, cursor: null },
  });

  const created = await t.query(fnRefs.tasks.getTask, { id: newTaskId });
  if (!created || created.title !== `Isolated Test Task ${testIndex}`) {
    throw new Error(`B3 test ${testIndex}: created task missing`);
  }

  return inProgress.length * 10 + wfPage.page.length + created.priority;
}

export async function runB3(
  createConvexTest,
  registerWorkflowComponents,
  now,
  { mode = "reseed", testCount = 500, keepAlive = false } = {},
) {
  const t0 = now();
  let checksumSum = 0;
  let isolateCount = 0;
  const kept = [];

  if (mode === "snapshot") {
    const base = createConvexTest({
      schema: saasSchema,
      modules: benchModules,
      transactionLimits: true,
    });
    const wfApi = registerWorkflowComponents(base);
    const fixture = await seedWorkspaceFixture(base);
    const snap = base.snapshot();
    const tSeed = now();

    for (let i = 0; i < testCount; i++) {
      const fork = snap.fork();
      checksumSum += await runSingleWorkspaceTest(fork, wfApi, fixture, i);
      isolateCount++;
      if (keepAlive) {
        kept.push(fork);
      } else if (typeof fork.dispose === "function") {
        fork.dispose();
      }
    }

    const tEnd = now();
    const ret = {
      totalMs: tEnd - t0,
      seedMs: tSeed - t0,
      testsMs: tEnd - tSeed,
      checksum: { testCount: isolateCount, checksumSum },
    };
    if (keepAlive) {
      ret._keep = { base, snap, kept };
    } else if (typeof base.dispose === "function") {
      base.dispose();
    }
    return ret;
  }

  let totalSeedMs = 0;
  let totalTestsMs = 0;
  for (let i = 0; i < testCount; i++) {
    const ts0 = now();
    const t = createConvexTest({
      schema: saasSchema,
      modules: benchModules,
      transactionLimits: true,
    });
    const wfApi = registerWorkflowComponents(t);
    const fixture = await seedWorkspaceFixture(t);
    const ts1 = now();
    checksumSum += await runSingleWorkspaceTest(t, wfApi, fixture, i);
    const ts2 = now();
    totalSeedMs += ts1 - ts0;
    totalTestsMs += ts2 - ts1;
    isolateCount++;
    if (keepAlive && i === testCount - 1) {
      kept.push(t);
    } else if (typeof t.dispose === "function") {
      t.dispose();
    }
  }

  const tEnd = now();
  const ret = {
    totalMs: tEnd - t0,
    seedMs: totalSeedMs,
    testsMs: totalTestsMs,
    checksum: { testCount: isolateCount, checksumSum },
  };
  if (keepAlive) {
    ret._keep = kept;
  }
  return ret;
}

export async function runB4(createConvexTest, now, { keepAlive = false } = {}) {
  const rng = mulberry32(404);
  const t0 = now();
  const t = createConvexTest({
    schema: saasSchema,
    modules: benchModules,
    transactionLimits: true,
  });

  const { orgId, projectId, memberIds, liveIds } = await t.run(async (ctx) => {
    const baseTs = 1700000000000;
    const oid = await ctx.db.insert("organizations", {
      slug: "crud-org",
      name: "CRUD Org",
      plan: "pro",
      seatLimit: 50,
      createdAt: baseTs,
    });
    const tid = await ctx.db.insert("teams", {
      orgId: oid,
      slug: "eng",
      name: "Engineering",
      department: "engineering",
      memberCount: 5,
      createdAt: baseTs,
    });
    const mids = [];
    for (let i = 0; i < 5; i++) {
      mids.push(
        await ctx.db.insert("members", {
          orgId: oid,
          teamId: tid,
          email: `dev${i}@crud.test`,
          displayName: `Dev ${i}`,
          role: "member",
          status: "active",
          joinedAt: baseTs + i * 1000,
          score: 50,
        }),
      );
    }
    const pid = await ctx.db.insert("projects", {
      orgId: oid,
      teamId: tid,
      key: "CORE",
      name: "Core Platform",
      status: "active",
      priority: 1,
      updatedAt: baseTs,
    });
    const tids = [];
    for (let i = 0; i < 50; i++) {
      tids.push(
        await ctx.db.insert("tasks", {
          orgId: oid,
          projectId: pid,
          assigneeId: mids[i % mids.length],
          title: `Task ${i}`,
          status: TASK_STATUSES[i % TASK_STATUSES.length],
          priority: (i % 5) + 1,
          points: (i % 8) + 1,
          dueAt: baseTs + i * 3600_000,
          payload: makeTaskPayload(i),
        }),
      );
    }
    return { orgId: oid, projectId: pid, memberIds: mids, liveIds: tids };
  });

  const tSeed = now();

  let opsExecuted = 0;
  let readRows = 0;
  let prioritySum = 0;
  let nextSeq = 50;

  for (let op = 0; op < 500; op++) {
    const r = rng();
    if (r < 0.4) {
      if (op % 3 === 0) {
        const list = await t.query(fnRefs.tasks.listByStatus, {
          orgId,
          status: TASK_STATUSES[op % TASK_STATUSES.length],
        });
        readRows += list.length;
      } else if (op % 3 === 1) {
        const list = await t.query(fnRefs.tasks.listByProject, { projectId });
        readRows += list.length;
      } else {
        const idx = Math.floor(rng() * liveIds.length);
        const doc = await t.query(fnRefs.tasks.getTask, { id: liveIds[idx] });
        if (doc) {
          readRows++;
          prioritySum += doc.priority;
        }
      }
    } else if (r < 0.7) {
      const idx = Math.floor(rng() * liveIds.length);
      await t.mutation(fnRefs.tasks.patchTask, {
        id: liveIds[idx],
        status: TASK_STATUSES[(op + 1) % TASK_STATUSES.length],
        priority: (op % 5) + 1,
        points: (op % 13) + 1,
        payload: makeTaskPayload(op + 7),
      });
    } else if (r < 0.9 || liveIds.length <= 30) {
      const newId = await t.mutation(fnRefs.tasks.createTask, {
        orgId,
        projectId,
        assigneeId: memberIds[nextSeq % memberIds.length],
        title: `Task ${nextSeq}`,
        status: TASK_STATUSES[nextSeq % TASK_STATUSES.length],
        priority: (nextSeq % 5) + 1,
        points: (nextSeq % 8) + 1,
        dueAt: 1700000000000 + nextSeq * 3600_000,
        payload: makeTaskPayload(nextSeq),
      });
      liveIds.push(newId);
      nextSeq++;
    } else {
      const idx = Math.floor(rng() * liveIds.length);
      const id = liveIds[idx];
      await t.mutation(fnRefs.tasks.deleteTask, { id });
      liveIds[idx] = liveIds[liveIds.length - 1];
      liveIds.pop();
    }
    opsExecuted++;
  }

  const finalTasks = await t.query(fnRefs.tasks.listByProject, { projectId });
  let finalPointsSum = 0;
  for (const doc of finalTasks) finalPointsSum += doc.points;

  const tEnd = now();
  const ret = {
    totalMs: tEnd - t0,
    seedMs: tSeed - t0,
    opsMs: tEnd - tSeed,
    checksum: {
      opsExecuted,
      finalCount: finalTasks.length,
      readRows,
      prioritySum,
      finalPointsSum,
    },
  };
  if (keepAlive) {
    ret._keep = t;
  } else if (typeof t.dispose === "function") {
    t.dispose();
  }
  return ret;
}

export async function runB5(createConvexTest, now, { keepAlive = false } = {}) {
  const rng = mulberry32(505);
  const t0 = now();
  const t = createConvexTest({
    schema: saasSchema,
    modules: benchModules,
    transactionLimits: true,
  });

  const baseTs = 1700000000000;
  const spanMs = 30 * 24 * 3600 * 1000;

  const orgIds = await t.run(async (ctx) => {
    const ids = [];
    for (let i = 0; i < 5; i++) {
      ids.push(
        await ctx.db.insert("organizations", {
          slug: `tenant-${i}`,
          name: `Tenant ${i}`,
          plan: "enterprise",
          seatLimit: 1000,
          createdAt: baseTs,
        }),
      );
    }
    return ids;
  });

  for (let batch = 0; batch < 5; batch++) {
    await t.run(async (ctx) => {
      for (let i = 0; i < 2000; i++) {
        const idx = batch * 2000 + i;
        await ctx.db.insert("auditEvents", {
          orgId: orgIds[idx % orgIds.length],
          actorId: `actor-${idx % 40}`,
          eventType: EVENT_TYPES[idx % EVENT_TYPES.length],
          severity: EVENT_SEVERITIES[idx % EVENT_SEVERITIES.length],
          ts: baseTs + Math.floor(rng() * spanMs),
          resourceId: `res-${idx}`,
          metadata: {
            region: REGIONS[idx % REGIONS.length],
            ipHash: `ip_${idx % 250}`,
            latencyMs: 5 + (idx % 250),
          },
        });
      }
    });
  }

  const tSeed = now();

  let rangeHits = 0;
  let rangeLatencySum = 0;
  for (let i = 0; i < 100; i++) {
    const orgId = orgIds[i % orgIds.length];
    const windowMs = (1 + (i % 4)) * 12 * 3600 * 1000;
    const startTs = baseTs + Math.floor(rng() * (spanMs - windowMs));
    const endTs = startTs + windowMs;
    const rows = await t.query(fnRefs.events.rangeQuery, { orgId, startTs, endTs });
    rangeHits += rows.length;
    for (let j = 0; j < rows.length; j++) {
      rangeLatencySum += rows[j].metadata.latencyMs;
    }
  }

  let descRows = 0;
  let descLatencySum = 0;
  for (let i = 0; i < 50; i++) {
    const orgId = orgIds[i % orgIds.length];
    const cutoffTs = baseTs + Math.floor(((i + 1) / 51) * spanMs);
    const rows = await t.query(fnRefs.events.recentBefore, {
      orgId,
      cutoffTs,
      limit: 10,
    });
    descRows += rows.length;
    let prevTs = Infinity;
    for (let j = 0; j < rows.length; j++) {
      if (rows[j].ts > prevTs) throw new Error("B5 reverse take order violation");
      prevTs = rows[j].ts;
      descLatencySum += rows[j].metadata.latencyMs;
    }
  }

  let cursor = null;
  let reversePages = 0;
  let reversePaginatedRows = 0;
  let reverseLatencySum = 0;
  let prevPageTs = Infinity;
  for (let p = 0; p < 20; p++) {
    const res = await t.query(fnRefs.events.paginateReverse, {
      orgId: orgIds[0],
      numItems: 25,
      cursor,
    });
    reversePages++;
    for (let j = 0; j < res.page.length; j++) {
      const row = res.page[j];
      if (row.ts > prevPageTs) throw new Error("B5 reverse paginate order violation");
      prevPageTs = row.ts;
      reversePaginatedRows++;
      reverseLatencySum += row.metadata.latencyMs;
    }
    if (res.isDone) break;
    cursor = res.continueCursor;
  }

  const tEnd = now();
  const ret = {
    totalMs: tEnd - t0,
    seedMs: tSeed - t0,
    queryMs: tEnd - tSeed,
    checksum: {
      rangeHits,
      rangeLatencySum,
      descRows,
      descLatencySum,
      reversePages,
      reversePaginatedRows,
      reverseLatencySum,
    },
  };
  if (keepAlive) {
    ret._keep = t;
  } else if (typeof t.dispose === "function") {
    t.dispose();
  }
  return ret;
}
