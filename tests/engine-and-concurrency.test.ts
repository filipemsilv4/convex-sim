import { afterEach, describe, expect, test, vi } from "vitest";
import {
  anyApi,
  defineSchema,
  defineTable,
  httpActionGeneric,
  httpRouter,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  mutationGeneric,
  queryGeneric,
} from "convex/server";
import {
  getDocumentSize as convexGetDocumentSize,
  v,
  type Value,
} from "convex/values";
import { convexTest } from "../src/index.js";
import { PersistentBTree, StringBTree } from "../src/engine/btree.js";
import { PersistentDatabase } from "../src/engine/database.js";
import {
  commitTsPlaceholderSingleton,
  computeConvexValueSize,
  isIdForTable,
  lastNormalizeMeta,
  normalizeAndCloneConvexValue,
} from "../src/engine/values.js";
import { compileValidator, type ValidatorJSON } from "../src/engine/validators.js";
import { installGlobalProxies, NestedLock } from "../src/harness/context.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("FIFO handoff mutex (Issue #158)", () => {
  test("1,000 concurrent Promise.all mutations commit in strict FIFO order", async () => {
    const schema = defineSchema({
      log: defineTable({ seq: v.number() }),
    });
    const modules = {
      "./convex/_generated/api.js": async () => ({}),
    };
    const t = convexTest(schema, modules);
    try {
      const count = 1000;
      const promises: Promise<number>[] = new Array(count);
      for (let i = 0; i < count; i++) {
        const seq = i;
        promises[i] = t.mutation(async (ctx) => {
          await ctx.db.insert("log", { seq });
          return seq;
        });
      }
      const results = await Promise.all(promises);
      expect(results).toEqual(Array.from({ length: count }, (_, i) => i));

      const docs = await t.query(async (ctx) => ctx.db.query("log").collect());
      expect(docs.map((d) => d.seq)).toEqual(
        Array.from({ length: count }, (_, i) => i),
      );
    } finally {
      t.dispose();
    }
  });

  test("NestedLock enforces strict FIFO ordering without barging", async () => {
    const lock = new NestedLock({}, undefined);
    const order: number[] = [];

    expect(lock.acquire()).toBeUndefined();
    order.push(0);

    const waiters: Promise<void>[] = [];
    for (let i = 1; i <= 50; i++) {
      const id = i;
      waiters.push(
        (async () => {
          await lock.acquire();
          order.push(id);
          lock.release();
        })(),
      );
    }

    lock.release();
    const bargeAttempt = lock.acquire();
    expect(bargeAttempt).toBeInstanceOf(Promise);
    waiters.push(
      (async () => {
        await bargeAttempt;
        order.push(51);
        lock.release();
      })(),
    );

    await Promise.all(waiters);
    expect(order).toEqual(Array.from({ length: 52 }, (_, i) => i));
  });
});

describe("Draining [Symbol.asyncDispose]() (Issue #280 / PR #281)", () => {
  test("awaits an in-flight scheduled function and persists its write before disposing", async () => {
    const schema = defineSchema({
      done: defineTable({ label: v.string() }),
    });
    let releaseJob!: () => void;
    let jobStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      jobStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseJob = resolve;
    });
    let persistedLabels: string[] = [];

    const jobsMod = {
      slowAction: internalActionGeneric({
        args: { label: v.string() },
        handler: async (ctx, { label }) => {
          jobStarted();
          await gate;
          await ctx.runMutation("jobs:recordDone" as any, { label });
          persistedLabels = await ctx.runQuery("jobs:listDone" as any, {});
        },
      }),
      recordDone: internalMutationGeneric({
        args: { label: v.string() },
        handler: async (ctx, { label }) => {
          await ctx.db.insert("done", { label });
        },
      }),
      listDone: internalQueryGeneric({
        args: {},
        handler: async (ctx) => {
          const rows = await ctx.db.query("done").collect();
          return rows.map((d) => d.label);
        },
      }),
    };
    const modules = {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/jobs.js": async () => jobsMod,
    };

    const t = convexTest(schema, modules);
    await t.mutation(async (ctx) => {
      await ctx.scheduler.runAfter(0, "jobs:slowAction" as any, {
        label: "finished",
      });
    });

    await startedPromise;
    let disposedResolved = false;
    const disposePromise = t[Symbol.asyncDispose]().then(() => {
      disposedResolved = true;
    });

    await Promise.resolve();
    expect(disposedResolved).toBe(false);

    releaseJob();
    await disposePromise;
    expect(disposedResolved).toBe(true);
    expect(persistedLabels).toEqual(["finished"]);

    await expect(
      t.query(async (ctx) => ctx.db.query("done").collect()),
    ).rejects.toThrow(/disposed/i);
  });

  test("does not hang under fake timers when an in-flight job waits on a fake timer", async () => {
    const realNow = Date.now.bind(Date);
    vi.useFakeTimers();
    const schema = defineSchema({});
    let jobStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      jobStarted = resolve;
    });

    const jobsMod = {
      stuckAction: internalActionGeneric({
        args: {},
        handler: async () => {
          jobStarted();
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 60_000);
          });
        },
      }),
    };
    const modules = {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/jobs.js": async () => jobsMod,
    };

    const t = convexTest(schema, modules);
    await t.mutation(async (ctx) => {
      await ctx.scheduler.runAfter(0, "jobs:stuckAction" as any, {});
    });

    vi.advanceTimersByTime(0);
    await startedPromise;

    const startWall = realNow();
    await t[Symbol.asyncDispose]();
    const elapsedWall = realNow() - startWall;

    expect(elapsedWall).toBeGreaterThanOrEqual(450);
    expect(elapsedWall).toBeLessThan(3000);
  });
});

describe("Byte-for-byte fused normalize & incremental patch size parity", () => {
  test("normalizeAndCloneConvexValue fused size matches computeConvexValueSize across all Convex types", () => {
    const buf = new Uint8Array([10, 20, 30, 40, 50]).buffer;
    const inputs: Array<{ val: Value; expectFlat: boolean; expectNested: string[] | null }> = [
      { val: {}, expectFlat: true, expectNested: null },
      {
        val: { a: 1, b: "hello", c: true, d: null, e: 42n },
        expectFlat: true,
        expectNested: null,
      },
      {
        val: { z: "unsorted", a: "caf\u00e9 \u4e2d\u6587 \u{1F680}", m: -0 },
        expectFlat: true,
        expectNested: null,
      },
      {
        val: { a: 1, b: undefined as unknown as Value, c: "stripped" },
        expectFlat: true,
        expectNested: null,
      },
      {
        val: { ts: commitTsPlaceholderSingleton as Value, x: 5 },
        expectFlat: true,
        expectNested: null,
      },
      {
        val: { raw: buf, count: 1 },
        expectFlat: false,
        expectNested: ["raw"],
      },
      {
        val: {
          a: [1, "two", { deep: "\u{1F600}", bytes: buf }],
          b: { nested: true, ts: commitTsPlaceholderSingleton as Value },
          c: "flat",
        },
        expectFlat: false,
        expectNested: ["a", "b"],
      },
    ];

    for (const { val, expectFlat, expectNested } of inputs) {
      const normalized = normalizeAndCloneConvexValue(val, "insert");
      expect(lastNormalizeMeta.size).toBe(computeConvexValueSize(normalized));
      expect(lastNormalizeMeta.isFlat).toBe(expectFlat);
      expect(lastNormalizeMeta.nestedKeys).toEqual(expectNested);
    }
  });

  test("insert, incremental patch (add/overwrite/delete/noop), replace, and commitTs maintain exact byte parity", () => {
    const db = new PersistentDatabase(null, "");
    const buf1 = new Uint8Array([1, 2, 3, 4]).buffer;
    const buf2 = new Uint8Array(64).fill(7).buffer;

    db.startTransaction(false);
    const id = db.insert(
      "items",
      {
        alpha: "caf\u00e9",
        bigNested: {
          arr: [1, 2, "\u{1F680}", buf1],
          keepMe: "untouched \u4e2d\u6587",
        },
        count: 10,
        ts: commitTsPlaceholderSingleton as Value,
        Zeta: "upper-key-before-underscore",
      },
      1700000000000,
    );

    const assertSizeMatches = () => {
      const storedSize = db.getStoredDocSize("items", id)!;
      const doc = db.get("items", id)!;
      expect(db.lastReadSize).toBe(storedSize);
      expect(storedSize).toBe(computeConvexValueSize(doc));
      expect(storedSize).toBe(convexGetDocumentSize(doc as any));
    };

    expect(db.lastWriteSize).toBe(db.getStoredDocSize("items", id));
    assertSizeMatches();

    db.patch("items", id, {
      count: 99999n,
      alpha: undefined,
      nonexistent: undefined,
      addedEmoji: "\u{1F600}\u{1F680}",
      addedBytes: buf2,
    });
    expect(db.lastWriteSize).toBe(db.getStoredDocSize("items", id));
    assertSizeMatches();

    db.patch("items", id, {
      bigNested: undefined,
      addedBytes: undefined,
    });
    expect(db.lastWriteSize).toBe(db.getStoredDocSize("items", id));
    assertSizeMatches();

    db.commit(1700000000000_000_000n);
    assertSizeMatches();

    db.startTransaction(false);
    const existing = db.get("items", id)!;
    db.replace("items", id, {
      _id: existing._id,
      _creationTime: existing._creationTime,
      A_first: "before-underscore",
      z_last: { nested: [buf1, "ok"] },
    });
    expect(db.lastWriteSize).toBe(db.getStoredDocSize("items", id));
    assertSizeMatches();
    db.commit(1700000000001_000_000n);
    assertSizeMatches();
  });

  test("transaction metrics bytesRead and bytesWritten match convex/values getDocumentSize", async () => {
    const schema = defineSchema({
      docs: defineTable({
        title: v.string(),
        meta: v.optional(v.object({ tags: v.array(v.string()) })),
      }),
    });
    const t = convexTest(schema, { "./convex/_generated/api.js": async () => ({}) });
    try {
      const { docAfterInsert, insertWritten, docAfterPatch, patchRead, patchWritten } =
        await t.mutation(async (ctx) => {
          const id = await ctx.db.insert("docs", {
            title: "hello \u{1F680}",
            meta: { tags: ["a", "caf\u00e9"] },
          });
          const m1 = await ctx.meta.getTransactionMetrics();
          const docAfterInsert = (await ctx.db.get(id))!;
          const m2 = await ctx.meta.getTransactionMetrics();
          await ctx.db.patch(id, { title: "updated", meta: undefined });
          const m3 = await ctx.meta.getTransactionMetrics();
          const docAfterPatch = (await ctx.db.get(id))!;
          return {
            docAfterInsert,
            insertWritten: m1.bytesWritten.used,
            docAfterPatch,
            patchRead: m3.bytesRead.used - m2.bytesRead.used,
            patchWritten: m3.bytesWritten.used - m2.bytesWritten.used,
          };
        });

      expect(insertWritten).toBe(convexGetDocumentSize(docAfterInsert as any));
      expect(patchRead).toBe(convexGetDocumentSize(docAfterInsert as any));
      expect(patchWritten).toBe(convexGetDocumentSize(docAfterPatch as any));
    } finally {
      t.dispose();
    }
  });
});

describe("StringBTree & PersistentBTree.fromSortedEntries() edge cases", () => {
  const sizes = [0, 1, 31, 32, 33, 500, 5000];

  test.each(sizes)("StringBTree.fromSortedEntries(%i) preserves full B+Tree semantics across forks, deletes, and re-inserts", (n) => {
    const keys = Array.from({ length: n }, (_, i) =>
      String(i).padStart(6, "0") + "docs",
    );
    const values = keys.map((k, i) => `val-${i}-${k}`);

    const tree = StringBTree.fromSortedEntries(keys, values);
    expect(tree.size).toBe(n);

    for (let i = 0; i < Math.min(n, 200); i++) {
      const idx = Math.floor((i * n) / Math.min(n, 200));
      expect(tree.get(keys[idx]!)).toBe(values[idx]);
    }
    expect(tree.get("nonexistent")).toBeUndefined();

    const ascEntries = [...tree.range(null, null, "asc")];
    expect(ascEntries.length).toBe(n);
    for (let i = 0; i < n; i++) {
      expect(ascEntries[i]![0]).toBe(keys[i]);
      expect(ascEntries[i]![1]).toBe(values[i]);
    }

    const descEntries = [...tree.range(null, null, "desc")];
    expect(descEntries.length).toBe(n);
    if (n > 0) {
      expect(descEntries[0]![0]).toBe(keys[n - 1]);
      expect(descEntries[n - 1]![0]).toBe(keys[0]);
      expect(tree.seekFirst(null, null, "asc")).toEqual([keys[0], values[0]]);
      expect(tree.seekFirst(null, null, "desc")).toEqual([
        keys[n - 1],
        values[n - 1],
      ]);
      const pair = tree.seekFirstTwo(null, null, "asc");
      expect(pair?.first).toEqual([keys[0], values[0]]);
      expect(pair?.second).toEqual(n >= 2 ? [keys[1], values[1]] : null);
    } else {
      expect(tree.seekFirst(null, null, "asc")).toBeNull();
      expect(tree.seekFirstTwo(null, null, "asc")).toBeNull();
    }

    const snap = tree.clone();
    let mutated = tree;

    let deleted = 0;
    for (let i = 0; i < n; i += 2) {
      mutated = mutated.delete(keys[i]!);
      deleted += 1;
    }
    expect(mutated.size).toBe(n - deleted);
    expect(snap.size).toBe(n);

    for (let i = 0; i < n; i += 2) {
      mutated = mutated.set(keys[i]!, `reinserted-${i}`);
    }
    mutated = mutated.set("999999docs", "tail");
    mutated = mutated.set("000000aaaa", "head");
    expect(mutated.size).toBe(n + 2);
    expect(mutated.get("999999docs")).toBe("tail");
    expect(mutated.get("000000aaaa")).toBe("head");
    expect(snap.size).toBe(n);
    expect(snap.get("999999docs")).toBeUndefined();
    if (n > 0) {
      expect(snap.get(keys[0]!)).toBe(values[0]);
      expect(mutated.get(keys[0]!)).toBe("reinserted-0");
    }

    if (n >= 10) {
      const lo = { key: keys[2]!, inclusive: true };
      const hi = { key: keys[n - 3]!, inclusive: false };
      expect(snap.countRange(lo, hi)).toBe(n - 5);
    }
  });

  test.each(sizes)("PersistentBTree.fromSortedEntries(%i) preserves full B+Tree semantics across forks, deletes, and re-inserts", (n) => {
    const cmp = (a: number, b: number) => a - b;
    const keys = Array.from({ length: n }, (_, i) => i * 2);
    const values = keys.map((k) => `n-${k}`);

    const tree = PersistentBTree.fromSortedEntries(cmp, keys, values);
    expect(tree.size).toBe(n);

    const snap = tree.clone();
    let mutated = tree;
    for (let i = 0; i < n; i += 3) {
      mutated = mutated.delete(keys[i]!);
    }
    const expectedAfterDel = n - Math.ceil(n / 3);
    expect(mutated.size).toBe(expectedAfterDel);
    expect(snap.size).toBe(n);

    for (let i = 0; i < Math.min(n, 100); i++) {
      mutated = mutated.set(i * 2 + 1, `odd-${i * 2 + 1}`);
    }
    expect(mutated.size).toBe(expectedAfterDel + Math.min(n, 100));
    expect(snap.size).toBe(n);

    const allMut = [...mutated.range(null, null, "asc")];
    expect(allMut.length).toBe(mutated.size);
    for (let i = 1; i < allMut.length; i++) {
      expect(allMut[i - 1]![0]).toBeLessThan(allMut[i]![0]);
    }
  });
});

describe("O(1) literal & discriminated union validators + Object.prototype pollution safety", () => {
  test("all-literal union validates in O(1), distinguishes -0/+0, and emits exact errors", () => {
    const literalUnion: ValidatorJSON = {
      type: "union",
      value: [
        { type: "literal", value: "pending" },
        { type: "literal", value: "active" },
        { type: "literal", value: "done" },
        { type: "literal", value: 0 },
      ],
    };
    const validate = compileValidator(literalUnion);
    expect(validate("pending")).toBeNull();
    expect(validate("active")).toBeNull();
    expect(validate("done")).toBeNull();
    expect(validate(0)).toBeNull();
    expect(validate(-0)).toMatch(
      /^Validator error: Expected one of literal, literal, literal, literal, got/,
    );
    expect(validate("unknown")).toBe(
      'Validator error: Expected one of literal, literal, literal, literal, got `"unknown"`',
    );
  });

  test("discriminated object union (and mixed v.null() union) validates and preserves exact error messages", () => {
    const discUnion: ValidatorJSON = {
      type: "union",
      value: [
        { type: "null" },
        {
          type: "object",
          value: {
            kind: { fieldType: { type: "literal", value: "a" }, optional: false },
            x: { fieldType: { type: "number" }, optional: false },
          },
        },
        {
          type: "object",
          value: {
            kind: { fieldType: { type: "literal", value: "b" }, optional: false },
            y: { fieldType: { type: "string" }, optional: true },
          },
        },
      ],
    };
    const validate = compileValidator(discUnion);
    expect(validate(null)).toBeNull();
    expect(validate({ kind: "a", x: 42 })).toBeNull();
    expect(validate({ kind: "b" })).toBeNull();
    expect(validate({ kind: "b", y: undefined })).toBeNull();
    expect(validate({ kind: "b", y: "ok" })).toBeNull();

    expect(validate({ kind: "a", x: "wrong" })).toMatch(
      /^Validator error: Expected one of null, object, object, got/,
    );
    expect(validate({ kind: "c" })).toMatch(
      /^Validator error: Expected one of null, object, object, got/,
    );
    expect(validate({ kind: "b", extra: 1 })).toMatch(
      /^Validator error: Expected one of null, object, object, got/,
    );
  });

  test("object validator remains safe under Object.prototype pollution", () => {
    const objValidator: ValidatorJSON = {
      type: "object",
      value: {
        a: { fieldType: { type: "string" }, optional: false },
        opt: { fieldType: { type: "number" }, optional: true },
      },
    };
    const validate = compileValidator(objValidator);

    (Object.prototype as any).__convexSimPolluted = "boom";
    try {
      expect(validate({ a: "ok" })).toBeNull();
      expect(validate({ a: "ok", opt: 1 })).toBeNull();
      expect(validate({ a: "ok", unexpected: true })).toBe(
        "Validator error: Unexpected field `unexpected` in object",
      );
    } finally {
      delete (Object.prototype as any).__convexSimPolluted;
    }
  });

  test("isIdForTable returns exact boolean expectations across valid and adversarial inputs", () => {
    const cases: Array<[string, string, boolean]> = [
      ["00000000000000000000000000010000users", "users", true],
      ["00000000000000000000000000010000users", "posts", false],
      ["10000_storage", "_storage", true],
      ["users", "users", false],
      ["12345", "", false],
      ["12345", "12345", false],
      ["abc123users", "users", false],
      ["12345my_users", "users", false],
      ["", "users", false],
      ["0a", "a", true],
    ];
    for (const [id, table, expected] of cases) {
      expect(isIdForTable(id, table)).toBe(expected);
    }
  });
});

describe("Coexisting global isolation state & registerComponent guard", () => {
  test("shared globalIsolation Symbol prevents double-wrapping on repeated installGlobalProxies()", () => {
    const sym = Symbol.for("convex-sim.globalIsolation.v1");
    installGlobalProxies();
    expect((globalThis as Record<symbol, unknown>)[sym]).toBeDefined();

    const descBefore = Object.getOwnPropertyDescriptor(globalThis, "fetch");
    installGlobalProxies();
    const descAfter = Object.getOwnPropertyDescriptor(globalThis, "fetch");

    expect(descBefore?.get).toBeDefined();
    expect(descAfter?.get).toBe(descBefore?.get);
    expect(descAfter?.set).toBe(descBefore?.set);
  });

  test("registerComponent throws if called while a transaction is active (upstream #270)", async () => {
    const schema = defineSchema({});
    const t = convexTest(schema, { "./convex/_generated/api.js": async () => ({}) });
    try {
      await expect(
        t.mutation(async () => {
          t.registerComponent("child", defineSchema({}), {
            "./convex/_generated/api.js": async () => ({}),
          });
        }),
      ).rejects.toThrow(/while a transaction is in progress/i);

      expect(() =>
        t.registerComponent("child", defineSchema({}), {
          "./convex/_generated/api.js": async () => ({}),
        }),
      ).not.toThrow();
    } finally {
      t.dispose();
    }
  });

  test("registerComponent handles prototype-named paths ('constructor', '__proto__') safely across restore()", async () => {
    const compSchema = defineSchema({
      notes: defineTable({ text: v.string() }),
    });
    const compMods = {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/ops.js": async () => ({
        add: internalMutationGeneric({
          args: { text: v.string() },
          handler: async (ctx, { text }) => {
            await ctx.db.insert("notes", { text });
            return (await ctx.db.query("notes").collect()).map((d) => d.text);
          },
        }),
      }),
    };

    const t = convexTest(defineSchema({}), {
      "./convex/_generated/api.js": async () => ({}),
    });
    try {
      const snapBefore = t.snapshot();
      const ctorComp = t.registerComponent("constructor", compSchema, compMods) as any;
      const protoComp = t.registerComponent("__proto__", compSchema, compMods) as any;

      const ctorRows = await t.run(async (ctx) => {
        return await ctx.runMutation(ctorComp.ops.add, { text: "ctor-ok" });
      });
      const protoRows = await t.run(async (ctx) => {
        return await ctx.runMutation(protoComp.ops.add, { text: "proto-ok" });
      });
      expect(ctorRows).toEqual(["ctor-ok"]);
      expect(protoRows).toEqual(["proto-ok"]);

      t.restore(snapBefore);

      await expect(
        t.run(async (ctx) => {
          return await ctx.runMutation(protoComp.ops.add, { text: "should-fail" });
        }),
      ).rejects.toThrow(/Component "__proto__" is not registered/);
    } finally {
      t.dispose();
    }
  });
});

describe("Release hardening regressions: patch merge, NestedLock deadlock, schema validation, values, and normalizeId", () => {
  test("db.patch() preserves and updates/deletes numeric-index keys ('2', '10') and pre-digit keys ('!a') with exact byte parity", () => {
    const db = new PersistentDatabase(null, "");
    db.startTransaction(false);
    const id = db.insert(
      "records",
      {
        "!a": "pre-digit",
        "0": "zero",
        "2": "two",
        "10": "ten",
        alpha: "after-underscore",
      },
      1700000000000,
    );

    const assertExact = (expected: Record<string, Value>) => {
      const doc = db.get("records", id)!;
      const storedSize = db.getStoredDocSize("records", id)!;
      const { _id, _creationTime, ...rest } = doc;
      expect(rest).toEqual(expected);
      expect(storedSize).toBe(computeConvexValueSize(doc));
      expect(storedSize).toBe(convexGetDocumentSize(doc as any));
      expect(db.lastReadSize).toBe(storedSize);
    };

    assertExact({
      "!a": "pre-digit",
      "0": "zero",
      "2": "two",
      "10": "ten",
      alpha: "after-underscore",
    });

    db.patch("records", id, {
      "2": "TWO-UPDATED",
      "10": undefined,
      "!a": "PRE-DIGIT-UPDATED",
      "1": "one",
      "!0": "bang-zero",
    });
    expect(db.lastWriteSize).toBe(db.getStoredDocSize("records", id));
    assertExact({
      "!0": "bang-zero",
      "!a": "PRE-DIGIT-UPDATED",
      "0": "zero",
      "1": "one",
      "2": "TWO-UPDATED",
      alpha: "after-underscore",
    });

    db.patch("records", id, {
      "!a": undefined,
      "0": undefined,
      "100": "hundred",
    });
    expect(db.lastWriteSize).toBe(db.getStoredDocSize("records", id));
    assertExact({
      "!0": "bang-zero",
      "1": "one",
      "2": "TWO-UPDATED",
      "100": "hundred",
      alpha: "after-underscore",
    });

    db.commit(1700000000001_000_000n);
    assertExact({
      "!0": "bang-zero",
      "1": "one",
      "2": "TWO-UPDATED",
      "100": "hundred",
      alpha: "after-underscore",
    });
  });

  test("queued NestedLock child outliving a failed parent does not deadlock TransactionManager", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });

    let child1Started!: () => void;
    const child1StartedPromise = new Promise<void>((resolve) => {
      child1Started = resolve;
    });
    let failChild1!: (err: Error) => void;
    const child1Gate = new Promise<void>((_resolve, reject) => {
      failChild1 = reject;
    });

    const nestedMod = {
      childFail: internalMutationGeneric({
        args: {},
        handler: async () => {
          child1Started();
          await child1Gate;
        },
      }),
      childQueued: internalMutationGeneric({
        args: { label: v.string() },
        handler: async (ctx, { label }) => {
          return await ctx.db.insert("items", { label });
        },
      }),
      parentWithConcurrentChildren: internalMutationGeneric({
        args: {},
        handler: async (ctx) => {
          await Promise.all([
            ctx.runMutation("nested:childFail" as any, {}),
            ctx.runMutation("nested:childQueued" as any, { label: "orphan" }),
          ]);
        },
      }),
      topLevelSecond: internalMutationGeneric({
        args: { label: v.string() },
        handler: async (ctx, { label }) => {
          return await ctx.db.insert("items", { label });
        },
      }),
    };

    const modules = {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/nested.js": async () => nestedMod,
    };

    const t = convexTest(schema, modules);
    try {
      const p1 = t.mutation("nested:parentWithConcurrentChildren" as any, {});
      p1.catch(() => {});

      await child1StartedPromise;

      const m2 = t.mutation("nested:topLevelSecond" as any, { label: "m2-ok" });

      failChild1(new Error("child1-boom"));

      await expect(p1).rejects.toThrow("child1-boom");

      const m2Id = await m2;
      expect(typeof m2Id).toBe("string");

      const docs = await t.run(async (ctx) => {
        await ctx.db.insert("items", { label: "after-recovery" });
        return await ctx.db.query("items").collect();
      });
      expect(docs.map((d) => d.label)).toEqual(["m2-ok", "after-recovery"]);
    } finally {
      t.dispose();
    }
  });

  test("table schema declaring _creationTime rejects unexpected extra fields on db.patch()", async () => {
    const schema = defineSchema({
      audited: defineTable({
        title: v.string(),
        _creationTime: v.number(),
      }),
    });
    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
    });
    try {
      const id = await t.run(async (ctx) => {
        return await ctx.db.insert("audited", {
          title: "hello",
          _creationTime: 1,
        } as any);
      });

      await expect(
        t.run(async (ctx) => {
          await ctx.db.patch("audited", id, {
            extraIllegalField: "should-fail",
          } as any);
        }),
      ).rejects.toThrow(/Unexpected field `extraIllegalField`/);
    } finally {
      t.dispose();
    }
  });

  test("compileObjectValidator ignores inherited Object.prototype keys for required v.any() fields", () => {
    const validator: ValidatorJSON = {
      type: "object",
      value: {
        constructor: { fieldType: { type: "any" as const }, optional: false },
        toString: { fieldType: { type: "any" as const }, optional: false },
      },
    };
    const validate = compileValidator(validator);
    expect(validate({})).toBe(
      "Validator error: Missing required field `constructor` in object",
    );
    expect(validate({ constructor: "own" })).toBe(
      "Validator error: Missing required field `toString` in object",
    );
    expect(validate({ constructor: "own", toString: "own" })).toBeNull();
  });

  test("normalizeInner strips enumerable Symbol keys on fast and general paths and safely handles own __proto__", () => {
    const sym = Symbol("extra");

    const fastInput: Record<string | symbol, unknown> = { a: 1, b: "two" };
    fastInput[sym] = "leak";
    const fastNorm = normalizeAndCloneConvexValue(fastInput, "insert") as Record<
      string | symbol,
      unknown
    >;
    expect(Object.getOwnPropertySymbols(fastNorm)).toEqual([]);
    expect(fastNorm).toEqual({ a: 1, b: "two" });
    expect(lastNormalizeMeta.size).toBe(computeConvexValueSize(fastNorm));

    const generalInput: Record<string | symbol, unknown> = { z: 1, a: 2 };
    generalInput[sym] = "leak";
    const generalNorm = normalizeAndCloneConvexValue(
      generalInput,
      "insert",
    ) as Record<string | symbol, unknown>;
    expect(Object.getOwnPropertySymbols(generalNorm)).toEqual([]);
    expect(generalNorm).toEqual({ a: 2, z: 1 });
    expect(lastNormalizeMeta.size).toBe(computeConvexValueSize(generalNorm));

    const nestedProto = Object.defineProperty({}, "__proto__", {
      value: { polluted: 1 },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const normNested = normalizeAndCloneConvexValue(
      { payload: nestedProto },
      "insert",
    ) as Record<string, any>;
    expect(Object.getPrototypeOf(normNested.payload)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(normNested.payload, "__proto__")).toBe(true);
    expect(normNested.payload["__proto__"]).toEqual({ polluted: 1 });
    expect(({} as any).polluted).toBeUndefined();
    expect(lastNormalizeMeta.size).toBe(computeConvexValueSize(normNested));

    const db = new PersistentDatabase(null, "");
    db.startTransaction(false);
    const topProto = Object.defineProperty({ z: "ok" }, "__proto__", {
      value: { polluted: 2 },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const id = db.insert("protoTest", topProto as Record<string, Value>, 1700000000000);
    const doc = db.get("protoTest", id)!;
    expect(Object.getPrototypeOf(doc)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(doc, "__proto__")).toBe(true);
    expect((doc as any)["__proto__"]).toEqual({ polluted: 2 });
    expect(db.getStoredDocSize("protoTest", id)).toBe(computeConvexValueSize(doc));
    expect(db.getStoredDocSize("protoTest", id)).toBe(convexGetDocumentSize(doc as any));

    const patchProto = Object.defineProperty({}, "__proto__", {
      value: { polluted: 3 },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    db.patch("protoTest", id, patchProto as Record<string, Value>);
    const patchedDoc = db.get("protoTest", id)!;
    expect(Object.getPrototypeOf(patchedDoc)).toBe(Object.prototype);
    expect((patchedDoc as any)["__proto__"]).toEqual({ polluted: 3 });
    expect(db.getStoredDocSize("protoTest", id)).toBe(computeConvexValueSize(patchedDoc));
    expect(db.getStoredDocSize("protoTest", id)).toBe(convexGetDocumentSize(patchedDoc as any));
  });

  test("ctx.db.normalizeId returns null for non-string IDs and db.insert rejects non-plain objects", async () => {
    const t = convexTest(undefined, {
      "./convex/_generated/api.js": async () => ({}),
    });
    try {
      const normalized = await t.run(async (ctx) => {
        expect(() => ctx.db.normalizeId("items", undefined as any)).toThrow(
          /Must provide arg 2/,
        );
        return {
          nullId: ctx.db.normalizeId("items", null as any),
          numId: ctx.db.normalizeId("items", 123 as any),
          undefHelper: isIdForTable(undefined as any, "items"),
          nullTable: isIdForTable("10000items", null as any),
        };
      });
      expect(normalized).toEqual({
        nullId: null,
        numId: null,
        undefHelper: false,
        nullTable: false,
      });

      await expect(
        t.run(async (ctx) => {
          await ctx.db.insert("items", [1, 2, 3] as any);
        }),
      ).rejects.toThrow(/expected object/i);
    } finally {
      t.dispose();
    }
  });

  test("parent failing while useStaleSnapshot nested query is suspended in Promise.all does not deadlock M2", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });

    let staleQueryStarted!: () => void;
    const staleQueryStartedPromise = new Promise<void>((resolve) => {
      staleQueryStarted = resolve;
    });
    let releaseStaleQuery!: () => void;
    const staleQueryGate = new Promise<void>((resolve) => {
      releaseStaleQuery = resolve;
    });
    let failSibling!: (err: Error) => void;
    const siblingGate = new Promise<void>((_resolve, reject) => {
      failSibling = reject;
    });

    const nestedMod = {
      suspendedStaleQuery: internalQueryGeneric({
        args: {},
        handler: async (ctx) => {
          const initial = await ctx.db.query("items").collect();
          staleQueryStarted();
          await staleQueryGate;
          return initial.length;
        },
      }),
      parentWithStaleQuery: internalMutationGeneric({
        args: {},
        handler: async (ctx) => {
          await ctx.db.insert("items", { label: "p1-uncommitted" });
          await Promise.all([
            ctx.runQuery(
              "nested:suspendedStaleQuery" as any,
              {},
              { useStaleSnapshot: true },
            ),
            siblingGate,
          ]);
        },
      }),
      m2Insert: internalMutationGeneric({
        args: { label: v.string() },
        handler: async (ctx, { label }) => {
          return await ctx.db.insert("items", { label });
        },
      }),
    };

    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/nested.js": async () => nestedMod,
    });
    try {
      const p1 = t.mutation("nested:parentWithStaleQuery" as any, {});
      p1.catch(() => {});

      await staleQueryStartedPromise;

      const m2 = t.mutation("nested:m2Insert" as any, { label: "m2-ok" });

      failSibling(new Error("parent-boom"));
      await expect(p1).rejects.toThrow("parent-boom");

      const m2Id = await m2;
      expect(typeof m2Id).toBe("string");

      releaseStaleQuery();
      await Promise.resolve();
      await Promise.resolve();

      const docs = await t.query(async (ctx) => ctx.db.query("items").collect());
      expect(docs.map((d) => d.label)).toEqual(["m2-ok"]);
    } finally {
      releaseStaleQuery();
      t.dispose();
    }
  });

  test("orphaned nested mutation outliving a committed parent does not leak writes or break B+Tree commits / snapshot().fork()", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });

    let orphanWrote!: () => void;
    const orphanWrotePromise = new Promise<void>((resolve) => {
      orphanWrote = resolve;
    });
    let releaseOrphan!: () => void;
    const orphanGate = new Promise<void>((resolve) => {
      releaseOrphan = resolve;
    });

    let orphanPromise!: Promise<unknown>;

    const nestedMod = {
      orphanChild: internalMutationGeneric({
        args: {},
        handler: async (ctx) => {
          await ctx.db.insert("items", { label: "orphan-uncommitted" });
          orphanWrote();
          await orphanGate;
          return "orphan-done";
        },
      }),
      parentCommitsEarly: internalMutationGeneric({
        args: {},
        handler: async (ctx) => {
          await ctx.db.insert("items", { label: "p1-committed" });
          orphanPromise = ctx.runMutation("nested:orphanChild" as any, {});
          orphanPromise.catch(() => {});
          await orphanWrotePromise;
          return "p1-ok";
        },
      }),
      m2Insert: internalMutationGeneric({
        args: { label: v.string() },
        handler: async (ctx, { label }) => {
          return await ctx.db.insert("items", { label });
        },
      }),
    };

    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/nested.js": async () => nestedMod,
    });
    try {
      expect(await t.mutation("nested:parentCommitsEarly" as any, {})).toBe(
        "p1-ok",
      );

      await t.mutation("nested:m2Insert" as any, { label: "m2-committed" });

      const snap = t.snapshot();
      const fork = snap.fork();
      try {
        const mainDocs = await t.query(async (ctx) =>
          ctx.db.query("items").collect(),
        );
        const forkDocs = await fork.query(async (ctx) =>
          ctx.db.query("items").collect(),
        );
        expect(mainDocs.map((d) => d.label)).toEqual([
          "p1-committed",
          "m2-committed",
        ]);
        expect(forkDocs.map((d) => d.label)).toEqual([
          "p1-committed",
          "m2-committed",
        ]);
      } finally {
        fork.dispose();
      }

      releaseOrphan();
      await expect(orphanPromise).rejects.toThrow(/no longer active/i);

      const finalDocs = await t.query(async (ctx) =>
        ctx.db.query("items").collect(),
      );
      expect(finalDocs.map((d) => d.label)).toEqual([
        "p1-committed",
        "m2-committed",
      ]);
    } finally {
      releaseOrphan();
      t.dispose();
    }
  });

  test("orphaned inline child in Promise.all cannot read M2 uncommitted writes or inflate M2 metrics", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });

    let orphanWake!: () => void;
    const orphanGate = new Promise<void>((resolve) => {
      orphanWake = resolve;
    });
    let m2Ready!: () => void;
    const m2ReadyPromise = new Promise<void>((resolve) => {
      m2Ready = resolve;
    });
    let m2Resume!: () => void;
    const m2Gate = new Promise<void>((resolve) => {
      m2Resume = resolve;
    });

    const noopMod = {
      noop: internalMutationGeneric({
        args: {},
        handler: async () => null,
      }),
    };

    const t = convexTest({
      schema,
      modules: {
        "./convex/_generated/api.js": async () => ({}),
        "./convex/jobs.js": async () => noopMod,
      },
      transactionLimits: true,
    });
    try {
      const baseId = await t.mutation(async (ctx) => {
        return await ctx.db.insert("items", { label: "base" });
      });

      let m2UncommittedId: any = null;
      const orphanErrors: Record<string, string> = {};
      let orphanFinished!: () => void;
      const orphanFinishedPromise = new Promise<void>((resolve) => {
        orphanFinished = resolve;
      });

      const p1 = t.mutation(async (ctx) => {
        await Promise.all([
          Promise.reject(new Error("p1-fail")),
          (async () => {
            await orphanGate;
            const attempts: Array<[string, () => Promise<unknown>]> = [
              ["get", () => ctx.db.get(m2UncommittedId)],
              ["query", () => ctx.db.query("items").collect()],
              ["patch", () => ctx.db.patch(baseId, { label: "corrupted" })],
              ["replace", () => ctx.db.replace(baseId, { label: "corrupted" })],
              ["delete", () => ctx.db.delete(baseId)],
              [
                "schedule",
                () => ctx.scheduler.runAfter(0, "jobs:noop" as any, {}),
              ],
            ];
            for (const [name, fn] of attempts) {
              try {
                await fn();
                orphanErrors[name] = "UNEXPECTED_SUCCESS";
              } catch (err) {
                orphanErrors[name] =
                  err instanceof Error ? err.message : String(err);
              }
            }
            orphanFinished();
          })(),
        ]);
      });

      await expect(p1).rejects.toThrow("p1-fail");

      const m2 = t.mutation(async (ctx) => {
        m2UncommittedId = await ctx.db.insert("items", {
          label: "m2-uncommitted-secret",
        });
        m2Ready();
        await m2Gate;
        const metrics = await ctx.meta.getTransactionMetrics();
        return {
          documentsRead: metrics.documentsRead.used,
          databaseQueries: metrics.databaseQueries.used,
          functionsScheduled: metrics.functionsScheduled.used,
          documentsWritten: metrics.documentsWritten.used,
        };
      });

      await m2ReadyPromise;
      orphanWake();
      await orphanFinishedPromise;
      m2Resume();

      const m2Metrics = await m2;

      for (const op of ["get", "query", "patch", "replace", "delete", "schedule"]) {
        expect(orphanErrors[op]).toMatch(/no longer active/i);
      }

      expect(m2Metrics).toEqual({
        documentsRead: 0,
        databaseQueries: 0,
        functionsScheduled: 0,
        documentsWritten: 1,
      });

      const docs = await t.query(async (ctx) => ctx.db.query("items").collect());
      expect(docs.map((d) => d.label)).toEqual([
        "base",
        "m2-uncommitted-secret",
      ]);
      const jobs = await t.query(async (ctx) =>
        ctx.db.system.query("_scheduled_functions").collect(),
      );
      expect(jobs).toEqual([]);
    } finally {
      orphanWake();
      m2Resume();
      t.dispose();
    }
  });
});

describe("TransactionLayer ownership, isolation, storage, reentrancy, auth, and HTTP regressions", () => {
  test("caught nested mutation failing or committing with suspended useStaleSnapshot query preserves parent writes cleanly", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });

    let staleStarted!: () => void;
    let releaseStale!: () => void;
    let currentStarted!: Promise<void>;
    let currentGate!: Promise<void>;
    let stalePromise!: Promise<unknown>;

    const resetStaleGates = () => {
      currentStarted = new Promise<void>((r) => {
        staleStarted = r;
      });
      currentGate = new Promise<void>((r) => {
        releaseStale = r;
      });
    };

    const mod = {
      staleReader: internalQueryGeneric({
        args: {},
        handler: async (ctx) => {
          const rows = await ctx.db.query("items").collect();
          staleStarted();
          await currentGate;
          return rows.length;
        },
      }),
      childFailsWithStale: internalMutationGeneric({
        args: {},
        handler: async (ctx) => {
          await ctx.db.insert("items", { label: "child-must-rollback" });
          stalePromise = ctx.runQuery(
            "mod:staleReader" as any,
            {},
            { useStaleSnapshot: true },
          );
          stalePromise.catch(() => {});
          await currentStarted;
          throw new Error("child-failed");
        },
      }),
      childCommitsWithStale: internalMutationGeneric({
        args: {},
        handler: async (ctx) => {
          await ctx.db.insert("items", { label: "child-committed" });
          stalePromise = ctx.runQuery(
            "mod:staleReader" as any,
            {},
            { useStaleSnapshot: true },
          );
          stalePromise.catch(() => {});
          await currentStarted;
          return "ok";
        },
      }),
    };

    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/mod.js": async () => mod,
    });
    try {
      resetStaleGates();
      await t.mutation(async (ctx) => {
        await ctx.db.insert("items", { label: "parent-1" });
        await expect(
          ctx.runMutation("mod:childFailsWithStale" as any, {}),
        ).rejects.toThrow("child-failed");
        await ctx.db.insert("items", { label: "parent-after-catch" });
      });
      releaseStale();
      await stalePromise.catch(() => {});

      expect(
        (await t.query((ctx) => ctx.db.query("items").collect())).map(
          (d) => d.label,
        ),
      ).toEqual(["parent-1", "parent-after-catch"]);

      resetStaleGates();
      await t.mutation(async (ctx) => {
        await ctx.db.insert("items", { label: "parent-2" });
        expect(
          await ctx.runMutation("mod:childCommitsWithStale" as any, {}),
        ).toBe("ok");
      });
      releaseStale();
      await stalePromise.catch(() => {});

      expect(
        (await t.query((ctx) => ctx.db.query("items").collect())).map(
          (d) => d.label,
        ),
      ).toEqual([
        "parent-1",
        "parent-after-catch",
        "parent-2",
        "child-committed",
      ]);
    } finally {
      releaseStale?.();
      t.dispose();
    }
  });

  test("nested mutation failing or committing with orphaned grandchild rolls back grandchild and fences zombie grandchild", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });

    let gcWrote!: () => void;
    let releaseGc!: () => void;
    let gcGate!: Promise<void>;
    let gcPromise!: Promise<unknown>;
    let gcAfterResumeError: string | null = null;

    const resetGc = () => {
      gcAfterResumeError = null;
      const wrote = new Promise<void>((r) => {
        gcWrote = r;
      });
      gcGate = new Promise<void>((r) => {
        releaseGc = r;
      });
      return wrote;
    };

    const mod = {
      grandchild: internalMutationGeneric({
        args: { label: v.string() },
        handler: async (ctx, { label }) => {
          await ctx.db.insert("items", { label });
          gcWrote();
          await gcGate;
          try {
            await ctx.db.insert("items", { label: `${label}-zombie` });
          } catch (err) {
            gcAfterResumeError =
              err instanceof Error ? err.message : String(err);
          }
        },
      }),
      childThrowsWithOrphan: internalMutationGeneric({
        args: {},
        handler: async (ctx) => {
          await ctx.db.insert("items", { label: "child-fail-write" });
          gcPromise = ctx.runMutation("mod:grandchild" as any, {
            label: "gc-from-failed-child",
          });
          gcPromise.catch(() => {});
          await new Promise<void>((r) => {
            const orig = gcWrote;
            gcWrote = () => {
              orig();
              r();
            };
          });
          throw new Error("child-boom");
        },
      }),
      childCommitsWithOrphan: internalMutationGeneric({
        args: {},
        handler: async (ctx) => {
          await ctx.db.insert("items", { label: "child-commit-write" });
          gcPromise = ctx.runMutation("mod:grandchild" as any, {
            label: "gc-from-committed-child",
          });
          gcPromise.catch(() => {});
          await new Promise<void>((r) => {
            const orig = gcWrote;
            gcWrote = () => {
              orig();
              r();
            };
          });
          return "child-ok";
        },
      }),
    };

    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/mod.js": async () => mod,
    });
    try {
      resetGc();
      await t.mutation(async (ctx) => {
        await ctx.db.insert("items", { label: "outer-1" });
        await expect(
          ctx.runMutation("mod:childThrowsWithOrphan" as any, {}),
        ).rejects.toThrow("child-boom");

        releaseGc();
        await gcPromise.catch(() => {});
        expect(gcAfterResumeError).toMatch(/no longer active/i);
        await ctx.db.insert("items", { label: "outer-1-survived" });
      });

      expect(
        (await t.query((ctx) => ctx.db.query("items").collect())).map(
          (d) => d.label,
        ),
      ).toEqual(["outer-1", "outer-1-survived"]);

      resetGc();
      await t.mutation(async (ctx) => {
        await ctx.db.insert("items", { label: "outer-2" });
        expect(
          await ctx.runMutation("mod:childCommitsWithOrphan" as any, {}),
        ).toBe("child-ok");

        releaseGc();
        await gcPromise.catch(() => {});
        expect(gcAfterResumeError).toMatch(/no longer active/i);
      });

      expect(
        (await t.query((ctx) => ctx.db.query("items").collect())).map(
          (d) => d.label,
        ),
      ).toEqual([
        "outer-1",
        "outer-1-survived",
        "outer-2",
        "child-commit-write",
      ]);
    } finally {
      releaseGc?.();
      t.dispose();
    }
  });

  test("concurrent parent write queues behind suspended child and commits cleanly when child rolls back", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });

    let childSuspended!: () => void;
    const childSuspendedPromise = new Promise<void>((resolve) => {
      childSuspended = resolve;
    });
    let releaseChild!: () => void;
    const childGate = new Promise<void>((resolve) => {
      releaseChild = resolve;
    });

    const mod = {
      suspendedChild: internalMutationGeneric({
        args: {},
        handler: async (ctx) => {
          await ctx.db.insert("items", { label: "child-uncommitted" });
          childSuspended();
          await childGate;
          throw new Error("child-rolled-back");
        },
      }),
    };

    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/mod.js": async () => mod,
    });
    try {
      await t.mutation(async (ctx) => {
        const childP = ctx.runMutation("mod:suspendedChild" as any, {});
        await childSuspendedPromise;

        const parentInsertP = ctx.db.insert("items", {
          label: "parent-concurrent",
        });

        releaseChild();
        await expect(childP).rejects.toThrow("child-rolled-back");
        const insertedId = await parentInsertP;
        expect(typeof insertedId).toBe("string");

        await ctx.db.insert("items", { label: "parent-after-child" });
      });

      const rows = await t.query((ctx) => ctx.db.query("items").collect());
      expect(rows.map((d) => d.label)).toEqual([
        "parent-concurrent",
        "parent-after-child",
      ]);
    } finally {
      releaseChild();
      t.dispose();
    }
  });

  test("zombie grandchild calling t.mutation while outer M0 is live cannot hijack M0's lock", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });

    let gcReady!: () => void;
    const gcReadyPromise = new Promise<void>((r) => {
      gcReady = r;
    });
    let releaseGc!: () => void;
    const gcGate = new Promise<void>((r) => {
      releaseGc = r;
    });
    let gcPromise!: Promise<unknown>;
    let gcErr: string | null = null;

    const mod = {
      grandchild: internalMutationGeneric({
        args: {},
        handler: async (ctx) => {
          await ctx.db.insert("items", { label: "gc-uncommitted" });
          gcReady();
          await gcGate;
          try {
            await t.mutation(async (innerCtx) => {
              await innerCtx.db.insert("items", { label: "hijacked-m0" });
            });
          } catch (err) {
            gcErr = err instanceof Error ? err.message : String(err);
          }
        },
      }),
      childCommitsWithOrphan: internalMutationGeneric({
        args: {},
        handler: async (ctx) => {
          await ctx.db.insert("items", { label: "child-ok" });
          gcPromise = ctx.runMutation("mod:grandchild" as any, {});
          gcPromise.catch(() => {});
          await gcReadyPromise;
          return "child-done";
        },
      }),
    };

    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/mod.js": async () => mod,
    });
    try {
      await t.mutation(async (ctx) => {
        await ctx.db.insert("items", { label: "m0-before" });
        expect(
          await ctx.runMutation("mod:childCommitsWithOrphan" as any, {}),
        ).toBe("child-done");

        releaseGc();
        await gcPromise.catch(() => {});
        expect(gcErr).toMatch(/no longer active/i);

        await ctx.db.insert("items", { label: "m0-after" });
      });

      const rows = await t.query((ctx) => ctx.db.query("items").collect());
      expect(rows.map((d) => d.label)).toEqual([
        "m0-before",
        "child-ok",
        "m0-after",
      ]);
    } finally {
      releaseGc();
      t.dispose();
    }
  });

  test("wrapped globalThis.Convex blocks zombie 1.0/runUdf and storage syscalls after outer commit", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });

    let zombieStarted!: () => void;
    const zombieStartedPromise = new Promise<void>((r) => {
      zombieStarted = r;
    });
    let releaseZombie!: () => void;
    const zombieGate = new Promise<void>((r) => {
      releaseZombie = r;
    });
    let zombiePromise!: Promise<unknown>;
    const errors: Record<string, string> = {};

    const mod = {
      writeItem: internalMutationGeneric({
        args: { label: v.string() },
        handler: async (ctx, { label }) => {
          await ctx.db.insert("items", { label });
        },
      }),
      zombieChild: internalMutationGeneric({
        args: { storageId: v.id("_storage") },
        handler: async (ctx, { storageId }) => {
          zombieStarted();
          await zombieGate;
          const attempts: Array<[string, () => Promise<unknown>]> = [
            [
              "runUdf",
              () =>
                ctx.runMutation("mod:writeItem" as any, {
                  label: "zombie-escaped",
                }),
            ],
            ["storageDelete", () => ctx.storage.delete(storageId)],
            ["storageGetUrl", () => ctx.storage.getUrl(storageId)],
            ["storageGetMetadata", () => ctx.storage.getMetadata(storageId)],
          ];
          for (const [name, fn] of attempts) {
            try {
              await fn();
              errors[name] = "UNEXPECTED_SUCCESS";
            } catch (err) {
              errors[name] = err instanceof Error ? err.message : String(err);
            }
          }
        },
      }),
      outerCommitsEarly: internalMutationGeneric({
        args: { storageId: v.id("_storage") },
        handler: async (ctx, { storageId }) => {
          await ctx.db.insert("items", { label: "outer-committed" });
          zombiePromise = ctx.runMutation("mod:zombieChild" as any, {
            storageId,
          });
          zombiePromise.catch(() => {});
          await zombieStartedPromise;
          return "outer-ok";
        },
      }),
    };

    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/mod.js": async () => mod,
    });
    const g = globalThis as unknown as { Convex: Record<string, any> };
    const originalConvex = g.Convex;
    const seenOps: string[] = [];
    try {
      const storageId = await t.run(async (ctx) =>
        ctx.storage.store(new Blob(["keep-me"], { type: "text/plain" })),
      );

      g.Convex = {
        syscall: (op: string, args: string) => originalConvex.syscall(op, args),
        asyncSyscall: (op: string, args: string) => {
          seenOps.push(op);
          return originalConvex.asyncSyscall(op, args);
        },
        jsSyscall: (op: string, args: Record<string, unknown>) =>
          originalConvex.jsSyscall(op, args),
      };

      expect(
        await t.mutation("mod:outerCommitsEarly" as any, { storageId }),
      ).toBe("outer-ok");

      releaseZombie();
      await zombiePromise.catch(() => {});

      expect(seenOps).toContain("1.0/runUdf");
      for (const op of [
        "runUdf",
        "storageDelete",
        "storageGetUrl",
        "storageGetMetadata",
      ]) {
        expect(errors[op]).toMatch(/no longer active/i);
      }

      const rows = await t.query((ctx) => ctx.db.query("items").collect());
      expect(rows.map((d) => d.label)).toEqual(["outer-committed"]);
      const blobText = await t.run(async (ctx) => {
        const blob = await ctx.storage.get(storageId);
        return blob ? await blob.text() : null;
      });
      expect(blobText).toBe("keep-me");
    } finally {
      releaseZombie();
      g.Convex = originalConvex;
      t.dispose();
    }
  });

  test("reentrant t.mutation inside useStaleSnapshot query is rejected and M0 rollback stays consistent", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });

    let reentrantErr: string | null = null;
    const mod = {
      staleReader: internalQueryGeneric({
        args: {},
        handler: async (ctx) => {
          const rows = await ctx.db.query("items").collect();
          try {
            await t.mutation(async (innerCtx) => {
              await innerCtx.db.insert("items", { label: "bad-reentrant" });
            });
          } catch (err) {
            reentrantErr = err instanceof Error ? err.message : String(err);
          }
          return rows.length;
        },
      }),
    };

    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/mod.js": async () => mod,
    });
    try {
      await expect(
        t.mutation(async (ctx) => {
          await ctx.db.insert("items", { label: "m0-rolled-back" });
          const count = await ctx.runQuery(
            "mod:staleReader" as any,
            {},
            { useStaleSnapshot: true },
          );
          expect(count).toBe(0);
          throw new Error("m0-abort");
        }),
      ).rejects.toThrow("m0-abort");

      expect(reentrantErr).toMatch(/stale snapshot query/i);

      expect(
        await t.query((ctx) => ctx.db.query("items").collect()),
      ).toEqual([]);

      await t.mutation(async (ctx) => {
        await ctx.db.insert("items", { label: "after-clean-rollback" });
      });
      const rows = await t.query((ctx) => ctx.db.query("items").collect());
      expect(rows.map((d) => d.label)).toEqual(["after-clean-rollback"]);
    } finally {
      t.dispose();
    }
  });

  test("standalone action storage.get cannot observe another suspended mutation's uncommitted blob, and escaped storage throws after tx ends", async () => {
    const schema = defineSchema({});
    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
    });
    try {
      let storedReady!: () => void;
      const storedReadyPromise = new Promise<void>((resolve) => {
        storedReady = resolve;
      });
      let releaseMut!: () => void;
      const mutGate = new Promise<void>((resolve) => {
        releaseMut = resolve;
      });
      let pendingStorageId: any = null;

      const mutP = t.run(async (ctx) => {
        pendingStorageId = await ctx.storage.store(
          new Blob(["secret-uncommitted"], { type: "text/plain" }),
        );
        storedReady();
        await mutGate;
        throw new Error("rollback-blob");
      });
      mutP.catch(() => {});

      await storedReadyPromise;

      const actionBlobPromise = t.action(async (ctx) => {
        return await ctx.storage.get(pendingStorageId);
      });

      releaseMut();
      await expect(mutP).rejects.toThrow("rollback-blob");
      expect(await actionBlobPromise).toBeNull();

      const committedId = await t.run(async (ctx) =>
        ctx.storage.store(new Blob(["committed"], { type: "text/plain" })),
      );

      let escapedQueryStorage: any;
      await t.query(async (ctx) => {
        escapedQueryStorage = ctx.storage;
      });
      await expect(escapedQueryStorage.getUrl(committedId)).rejects.toThrow(
        /no longer active/i,
      );
      await expect(
        escapedQueryStorage.getMetadata(committedId),
      ).rejects.toThrow(/no longer active/i);

      let escapedMutStorage: any;
      await t.mutation(async (ctx) => {
        escapedMutStorage = ctx.storage;
      });
      await expect(escapedMutStorage.delete(committedId)).rejects.toThrow(
        /no longer active/i,
      );

      let escapedRunStorage: any;
      await t.run(async (ctx) => {
        escapedRunStorage = ctx.storage;
      });
      await expect(
        escapedRunStorage.store(new Blob(["escaped"], { type: "text/plain" })),
      ).rejects.toThrow(/no longer active/i);
      await expect(escapedRunStorage.get(committedId)).rejects.toThrow(
        /no longer active/i,
      );
    } finally {
      t.dispose();
    }
  });

  test("reentrant t.run -> t.fetch and t.run -> t.action -> ctx.scheduler complete without deadlocking", async () => {
    const schema = defineSchema({
      logs: defineTable({ msg: v.string() }),
    });
    const http = httpRouter();
    http.route({
      path: "/ping",
      method: "GET",
      handler: httpActionGeneric(async (ctx) => {
        await ctx.runMutation("jobs:writeLog" as any, { msg: "from-http" });
        return new Response("pong", { status: 200 });
      }),
    });

    const jobsMod = {
      writeLog: internalMutationGeneric({
        args: { msg: v.string() },
        handler: async (ctx, { msg }) => {
          await ctx.db.insert("logs", { msg });
        },
      }),
      scheduleViaAction: internalActionGeneric({
        args: { msg: v.string() },
        handler: async (ctx, { msg }) => {
          await ctx.scheduler.runAfter(0, "jobs:writeLog" as any, { msg });
          return "scheduled";
        },
      }),
    };

    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/http.js": async () => ({ default: http }),
      "./convex/jobs.js": async () => jobsMod,
    });
    try {
      const outcome = await t.run(async () => {
        const res = await t.fetch("/ping", { method: "get" });
        const text = await res.text();
        const sched = await t.action("jobs:scheduleViaAction" as any, {
          msg: "from-reentrant-action",
        });
        return { status: res.status, text, sched };
      });

      expect(outcome).toEqual({
        status: 200,
        text: "pong",
        sched: "scheduled",
      });

      await t.drainScheduled();
      const logs = await t.query((ctx) => ctx.db.query("logs").collect());
      expect(logs.map((l) => l.msg)).toEqual([
        "from-http",
        "from-reentrant-action",
      ]);
    } finally {
      t.dispose();
    }
  });

  test("AuthFake.getUserIdentity() returns defensive clones so mutating identity does not leak across requests", async () => {
    const t = convexTest(defineSchema({}), {
      "./convex/_generated/api.js": async () => ({}),
    });
    try {
      const asAlice = t.withIdentity({ subject: "alice", name: "Alice" });
      await asAlice.query(async (ctx) => {
        const id = (await ctx.auth.getUserIdentity()) as Record<string, unknown>;
        id.subject = "mallory";
        id.name = "Mallory";
      });

      const second = await asAlice.query(async (ctx) =>
        ctx.auth.getUserIdentity(),
      );
      expect(second?.subject).toBe("alice");
      expect(second?.name).toBe("Alice");
    } finally {
      t.dispose();
    }
  });

  test("t.fetch() normalizes lowercase HTTP methods before router lookup", async () => {
    const http = httpRouter();
    http.route({
      path: "/lower",
      method: "GET",
      handler: httpActionGeneric(async (_ctx, req) => {
        return new Response(req.method, { status: 200 });
      }),
    });
    const t = convexTest(defineSchema({}), {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/http.js": async () => ({ default: http }),
    });
    try {
      const res = await t.fetch("/lower", { method: "get" });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("GET");
    } finally {
      t.dispose();
    }
  });

  test("PersistentDatabase.isPendingFile returns false and drops Blob after same-tx _storage deletion", () => {
    const db = new PersistentDatabase(null, "");
    db.startTransaction(false);
    const id = db.insert(
      "_storage",
      {
        sha256: "abc123",
        size: 9,
        contentType: "text/plain",
      },
      1700000000000,
    );
    db.storeFile(id, new Blob(["ephemeral"], { type: "text/plain" }));
    expect(db.isPendingFile(id)).toBe(true);
    expect(db.getFile(id)).not.toBeNull();

    db.delete("_storage", id);
    expect(db.isPendingFile(id)).toBe(false);
    expect(db.getFile(id)).toBeNull();

    db.commit(1700000000000_000_000n);
    expect(db.isPendingFile(id)).toBe(false);
    expect(db.getFile(id)).toBeNull();
  });

  test("delayed multi-step Promise.all inside parent query, mutation, and t.run interleaves ctx.runQuery with sequential ctx.db.get and ctx.db.query", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });

    const mod = {
      childRead: internalQueryGeneric({
        args: {},
        handler: async (ctx) => {
          await Promise.resolve();
          const rows = await ctx.db.query("items").collect();
          return rows.map((d) => d.label);
        },
      }),
      parentQuery: internalQueryGeneric({
        args: { id: v.id("items") },
        handler: async (ctx, { id }) => {
          const [childLabels, parentStep] = await Promise.all([
            ctx.runQuery("mod:childRead" as any, {}),
            (async () => {
              const first = await ctx.db.get(id);
              const all = await ctx.db.query("items").collect();
              return {
                firstLabel: first?.label ?? null,
                count: all.length,
              };
            })(),
          ]);
          return { childLabels, parentStep };
        },
      }),
      parentMutation: internalMutationGeneric({
        args: { id: v.id("items") },
        handler: async (ctx, { id }) => {
          const [childLabels, parentStep] = await Promise.all([
            ctx.runQuery("mod:childRead" as any, {}),
            (async () => {
              const first = await ctx.db.get(id);
              const all = await ctx.db.query("items").collect();
              return {
                firstLabel: first?.label ?? null,
                count: all.length,
              };
            })(),
          ]);
          return { childLabels, parentStep };
        },
      }),
    };

    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/mod.js": async () => mod,
    });
    try {
      const id = await t.run(async (ctx) => {
        const firstId = await ctx.db.insert("items", { label: "a" });
        await ctx.db.insert("items", { label: "b" });
        return firstId;
      });

      const qRes = await t.query("mod:parentQuery" as any, { id });
      expect(qRes).toEqual({
        childLabels: ["a", "b"],
        parentStep: { firstLabel: "a", count: 2 },
      });

      const mRes = await t.mutation("mod:parentMutation" as any, { id });
      expect(mRes).toEqual({
        childLabels: ["a", "b"],
        parentStep: { firstLabel: "a", count: 2 },
      });

      const runRes = await t.run(async (ctx) => {
        const [childLabels, parentStep] = await Promise.all([
          ctx.runQuery("mod:childRead" as any, {}),
          (async () => {
            const first = await ctx.db.get(id);
            const all = await ctx.db.query("items").collect();
            return {
              firstLabel: first?.label ?? null,
              count: all.length,
            };
          })(),
        ]);
        return { childLabels, parentStep };
      });
      expect(runRes).toEqual({
        childLabels: ["a", "b"],
        parentStep: { firstLabel: "a", count: 2 },
      });
    } finally {
      t.dispose();
    }
  });

  test("delayed Promise.all mixing ctx.runMutation and ctx.db.insert handles both child commit and caught child rollback", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });

    const mod = {
      childInsertOk: internalMutationGeneric({
        args: { label: v.string() },
        handler: async (ctx, { label }) => {
          await Promise.resolve();
          await ctx.db.insert("items", { label });
          return label;
        },
      }),
      childInsertFail: internalMutationGeneric({
        args: { label: v.string() },
        handler: async (ctx, { label }) => {
          await ctx.db.insert("items", { label });
          await Promise.resolve();
          throw new Error("child-boom");
        },
      }),
    };

    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/mod.js": async () => mod,
    });
    try {
      await t.mutation(async (ctx) => {
        await Promise.all([
          ctx.runMutation("mod:childInsertOk" as any, { label: "child-ok" }),
          (async () => {
            await Promise.resolve();
            await ctx.db.insert("items", { label: "parent-ok" });
          })(),
        ]);
      });

      expect(
        (await t.query((ctx) => ctx.db.query("items").collect())).map(
          (d) => d.label,
        ),
      ).toEqual(["child-ok", "parent-ok"]);

      await t.mutation(async (ctx) => {
        const [childOutcome, parentId] = await Promise.all([
          ctx
            .runMutation("mod:childInsertFail" as any, {
              label: "child-must-rollback",
            })
            .catch((err: unknown) =>
              err instanceof Error ? err.message : String(err),
            ),
          (async () => {
            await Promise.resolve();
            return await ctx.db.insert("items", { label: "parent-survived" });
          })(),
        ]);
        expect(childOutcome).toBe("child-boom");
        expect(typeof parentId).toBe("string");
      });

      expect(
        (await t.query((ctx) => ctx.db.query("items").collect())).map(
          (d) => d.label,
        ),
      ).toEqual(["child-ok", "parent-ok", "parent-survived"]);
    } finally {
      t.dispose();
    }
  });

  test("sibling ctx.runQuery and ctx.runMutation calls in Promise.all including delayed sibling start cleanly", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });

    const mod = {
      readCount: internalQueryGeneric({
        args: {},
        handler: async (ctx) => {
          await Promise.resolve();
          return (await ctx.db.query("items").collect()).length;
        },
      }),
      addLabel: internalMutationGeneric({
        args: { label: v.string() },
        handler: async (ctx, { label }) => {
          await Promise.resolve();
          await ctx.db.insert("items", { label });
          return label;
        },
      }),
    };

    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/mod.js": async () => mod,
    });
    try {
      const mutRes = await t.mutation(async (ctx) => {
        return await Promise.all([
          ctx.runMutation("mod:addLabel" as any, { label: "first" }),
          (async () => {
            await Promise.resolve();
            return await ctx.runMutation("mod:addLabel" as any, {
              label: "second-delayed",
            });
          })(),
          (async () => {
            await Promise.resolve();
            return await ctx.runQuery("mod:readCount" as any, {});
          })(),
        ]);
      });

      expect(mutRes).toEqual(["first", "second-delayed", 2]);

      const queryRes = await t.query(async (ctx) => {
        return await Promise.all([
          ctx.runQuery("mod:readCount" as any, {}),
          (async () => {
            await Promise.resolve();
            return await ctx.runQuery("mod:readCount" as any, {});
          })(),
        ]);
      });
      expect(queryRes).toEqual([2, 2]);
    } finally {
      t.dispose();
    }
  });

  test("child capturing parent ctx via closure throws immediately instead of deadlocking", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });

    let capturedParentCtx: any = null;
    const mod = {
      childUsesParentCtx: internalMutationGeneric({
        args: {},
        handler: async () => {
          await expect(
            capturedParentCtx.db.insert("items", { label: "from-child" }),
          ).rejects.toThrow(
            "Cannot use parent transaction while a nested transaction is active.",
          );
          await expect(
            capturedParentCtx.db.query("items").collect(),
          ).rejects.toThrow(
            "Cannot use parent transaction while a nested transaction is active.",
          );
          return "guarded";
        },
      }),
    };

    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/mod.js": async () => mod,
    });
    try {
      const result = await t.mutation(async (ctx) => {
        capturedParentCtx = ctx;
        return await ctx.runMutation("mod:childUsesParentCtx" as any, {});
      });
      expect(result).toBe("guarded");
      expect(await t.query((ctx) => ctx.db.query("items").collect())).toEqual(
        [],
      );
    } finally {
      capturedParentCtx = null;
      t.dispose();
    }
  });

  test("late mutation of args or value objects after queuing db.insert, db.patch, scheduler.runAfter, and runMutation does not affect queued operations", async () => {
    const schema = defineSchema({
      items: defineTable({
        label: v.string(),
        opt: v.optional(v.string()),
        meta: v.optional(v.object({ tag: v.string() })),
      }),
    });

    let childSuspended!: () => void;
    const childSuspendedPromise = new Promise<void>((resolve) => {
      childSuspended = resolve;
    });
    let releaseChild!: () => void;
    const childGate = new Promise<void>((resolve) => {
      releaseChild = resolve;
    });

    const mod = {
      blocker: internalMutationGeneric({
        args: {},
        handler: async () => {
          childSuspended();
          await childGate;
        },
      }),
      recordItem: internalMutationGeneric({
        args: { label: v.string(), meta: v.object({ tag: v.string() }) },
        handler: async (ctx, { label, meta }) => {
          await ctx.db.insert("items", { label, meta });
        },
      }),
    };

    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/mod.js": async () => mod,
    });
    try {
      const patchTargetId = await t.run(async (ctx) =>
        ctx.db.insert("items", {
          label: "orig",
          opt: "delete-me",
          meta: { tag: "before" },
        }),
      );

      await t.mutation(async (ctx) => {
        const blockerP = ctx.runMutation("mod:blocker" as any, {});
        await childSuspendedPromise;

        const insertVal = { label: "queued-insert", meta: { tag: "v1" } };
        const insertP = ctx.db.insert("items", insertVal);
        insertVal.label = "mutated-insert";
        insertVal.meta.tag = "mutated-v1";

        const patchVal: {
          label: string;
          opt: string | undefined;
          meta: { tag: string };
        } = {
          label: "queued-patch",
          opt: undefined,
          meta: { tag: "patched" },
        };
        const patchP = ctx.db.patch(patchTargetId, patchVal);
        patchVal.label = "mutated-patch";
        patchVal.opt = "should-stay-deleted";
        patchVal.meta.tag = "mutated-patched";

        const schedArgs = { label: "queued-sched", meta: { tag: "s1" } };
        const schedP = ctx.scheduler.runAfter(
          0,
          "mod:recordItem" as any,
          schedArgs,
        );
        schedArgs.label = "mutated-sched";
        schedArgs.meta.tag = "mutated-s1";

        const runMutArgs = { label: "queued-runMut", meta: { tag: "m1" } };
        const runMutP = ctx.runMutation("mod:recordItem" as any, runMutArgs);
        runMutArgs.label = "mutated-runMut";
        runMutArgs.meta.tag = "mutated-m1";

        releaseChild();
        await Promise.all([blockerP, insertP, patchP, schedP, runMutP]);
      });

      await t.drainScheduled();

      const docs = await t.query((ctx) => ctx.db.query("items").collect());
      const patched = docs.find((d) => d._id === patchTargetId)!;
      expect(patched.label).toBe("queued-patch");
      expect("opt" in patched).toBe(false);
      expect(patched.meta).toEqual({ tag: "patched" });

      const byLabel = new Map(docs.map((d) => [d.label, d.meta]));
      expect(byLabel.get("queued-insert")).toEqual({ tag: "v1" });
      expect(byLabel.get("queued-runMut")).toEqual({ tag: "m1" });
      expect(byLabel.get("queued-sched")).toEqual({ tag: "s1" });
      expect(byLabel.has("mutated-insert")).toBe(false);
      expect(byLabel.has("mutated-runMut")).toBe(false);
      expect(byLabel.has("mutated-sched")).toBe(false);
    } finally {
      releaseChild();
      t.dispose();
    }
  });

  test("wrapped globalThis.Convex syscall bridge supports concurrent Promise.all with runQuery and multi-step db.query/insert", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });

    const mod = {
      childRead: internalQueryGeneric({
        args: {},
        handler: async (ctx) => {
          await Promise.resolve();
          return (await ctx.db.query("items").collect()).map((d) => d.label);
        },
      }),
      parentCombined: internalMutationGeneric({
        args: {},
        handler: async (ctx) => {
          const [childRows, parentRes] = await Promise.all([
            ctx.runQuery("mod:childRead" as any, {}),
            (async () => {
              const before = await ctx.db.query("items").collect();
              await ctx.db.insert("items", { label: "from-parent" });
              const after = await ctx.db.query("items").collect();
              return {
                beforeCount: before.length,
                afterLabels: after.map((d) => d.label),
              };
            })(),
          ]);
          return { childRows, parentRes };
        },
      }),
    };

    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/mod.js": async () => mod,
    });
    const g = globalThis as unknown as { Convex: Record<string, any> };
    const originalConvex = g.Convex;
    const seenOps: string[] = [];
    try {
      await t.run(async (ctx) => {
        await ctx.db.insert("items", { label: "seed" });
      });

      g.Convex = {
        syscall: (op: string, args: string) => {
          seenOps.push(op);
          return originalConvex.syscall(op, args);
        },
        asyncSyscall: (op: string, args: string) => {
          seenOps.push(op);
          return originalConvex.asyncSyscall(op, args);
        },
        jsSyscall: (op: string, args: Record<string, unknown>) =>
          originalConvex.jsSyscall(op, args),
      };

      const res = await t.mutation("mod:parentCombined" as any, {});
      expect(res).toEqual({
        childRows: ["seed"],
        parentRes: {
          beforeCount: 1,
          afterLabels: ["seed", "from-parent"],
        },
      });
      expect(seenOps).toContain("1.0/runUdf");
      expect(seenOps).toContain("1.0/queryStream");
      expect(seenOps).toContain("1.0/queryStreamNext");
      expect(seenOps).toContain("1.0/insert");
    } finally {
      g.Convex = originalConvex;
      t.dispose();
    }
  });

  test("inactive descendant frame calling captured ancestor ctx while sibling holds parent lock rejects immediately without deadlocking", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });

    let releaseSibling!: () => void;
    let siblingStarted!: () => void;
    let triggerDescendant!: () => void;
    const siblingStartedPromise = new Promise<void>((resolve) => {
      siblingStarted = resolve;
    });
    const siblingGate = new Promise<void>((resolve) => {
      releaseSibling = resolve;
    });
    const triggerDescendantPromise = new Promise<void>((resolve) => {
      triggerDescendant = resolve;
    });

    let parentCtx: any = null;
    let descendantPromise!: Promise<unknown>;

    const mod = {
      firstChild: internalMutationGeneric({
        args: {},
        handler: async () => {
          descendantPromise = (async () => {
            await triggerDescendantPromise;
            await parentCtx.db.insert("items", { label: "from-dead-child" });
          })();
        },
      }),
      blockingSibling: internalMutationGeneric({
        args: {},
        handler: async () => {
          siblingStarted();
          await siblingGate;
        },
      }),
    };

    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/mod.js": async () => mod,
    });
    try {
      await t.mutation(async (ctx) => {
        parentCtx = ctx;
        await ctx.runMutation("mod:firstChild" as any, {});
        const siblingP = ctx.runMutation("mod:blockingSibling" as any, {});
        await siblingStartedPromise;
        triggerDescendant();
        await expect(descendantPromise).rejects.toThrow(
          /Cannot use parent transaction while a nested transaction is active/i,
        );
        releaseSibling();
        await siblingP;
      });
    } finally {
      triggerDescendant?.();
      releaseSibling?.();
      t.dispose();
    }
  });

  test("failed deferred syscall cursor startup deletes queryId and cross-tx cursors are cleared on transaction end", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });
    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
    });
    try {
      await t.run(async (ctx) => {
        await ctx.db.insert("items", { label: "row-1" });
      });

      const leakedId = await t.query(async () => {
        const Convex = (globalThis as any).Convex;
        const { queryId: badId } = JSON.parse(
          Convex.syscall(
            "1.0/queryStream",
            JSON.stringify({
              query: {
                source: {
                  type: "IndexRange",
                  indexName: "items.missing_idx",
                  range: [],
                  order: "asc",
                },
                operators: [],
              },
            }),
          ),
        );
        await expect(
          Convex.asyncSyscall(
            "1.0/queryStreamNext",
            JSON.stringify({ queryId: badId }),
          ),
        ).rejects.toThrow(/index/i);
        await expect(
          Convex.asyncSyscall(
            "1.0/queryStreamNext",
            JSON.stringify({ queryId: badId }),
          ),
        ).rejects.toThrow(/Bad queryId/i);

        const { queryId } = JSON.parse(
          Convex.syscall(
            "1.0/queryStream",
            JSON.stringify({
              query: {
                source: {
                  type: "FullTableScan",
                  tableName: "items",
                  order: "asc",
                },
                operators: [],
              },
            }),
          ),
        );
        return queryId as number;
      });

      await t.query(async () => {
        const Convex = (globalThis as any).Convex;
        await expect(
          Convex.asyncSyscall(
            "1.0/queryStreamNext",
            JSON.stringify({ queryId: leakedId }),
          ),
        ).rejects.toThrow(/Bad queryId/i);
      });
    } finally {
      t.dispose();
    }
  });

  test("FastQuery.collect() transitions cleanly to closed state when startQuery() throws on missing index", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });
    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
    });
    try {
      await t.query(async (ctx) => {
        const q = ctx.db.query("items").withIndex("does_not_exist" as any);
        await expect(q.collect()).rejects.toThrow(/index/i);
        await expect(q.collect()).rejects.toThrow(/query is closed/i);
      });
    } finally {
      t.dispose();
    }
  });

  test("eager capture of args, transactionLimits, action scheduler args, and storage sha256 options before any await", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string(), nested: v.object({ tag: v.string() }) }),
    });
    let releaseModuleLoad!: () => void;
    const modGate = new Promise<void>((resolve) => {
      releaseModuleLoad = resolve;
    });

    const slowMod = {
      echoQuery: internalQueryGeneric({
        args: { label: v.string(), nested: v.object({ tag: v.string() }) },
        handler: async (_ctx, args) => args,
      }),
      writeItem: internalMutationGeneric({
        args: { label: v.string(), nested: v.object({ tag: v.string() }) },
        handler: async (ctx, args) => {
          await ctx.db.insert("items", args);
          return args;
        },
      }),
      echoAction: internalActionGeneric({
        args: { label: v.string(), nested: v.object({ tag: v.string() }) },
        handler: async (_ctx, args) => args,
      }),
      scheduleAndMutate: internalActionGeneric({
        args: {},
        handler: async (ctx) => {
          const schedArgs = { label: "act-sched", nested: { tag: "orig" } };
          const p = ctx.scheduler.runAfter(
            0,
            "slow:writeItem" as any,
            schedArgs,
          );
          schedArgs.label = "mutated";
          schedArgs.nested.tag = "mutated";
          await p;
        },
      }),
    };

    const t = convexTest({
      schema,
      transactionLimits: true,
      modules: {
        "./convex/_generated/api.js": async () => ({}),
        "./convex/slow.js": async () => {
          await modGate;
          return slowMod;
        },
      },
    });
    try {
      const qArgs = { label: "q-orig", nested: { tag: "q1" } };
      const qP = t.query("slow:echoQuery" as any, qArgs);
      qArgs.label = "q-mutated";
      qArgs.nested.tag = "q2";

      const mArgs = { label: "m-orig", nested: { tag: "m1" } };
      const mP = t.mutation("slow:writeItem" as any, mArgs);
      mArgs.label = "m-mutated";
      mArgs.nested.tag = "m2";

      const aArgs = { label: "a-orig", nested: { tag: "a1" } };
      const aP = t.action("slow:echoAction" as any, aArgs);
      aArgs.label = "a-mutated";
      aArgs.nested.tag = "a2";

      releaseModuleLoad();
      expect(await qP).toEqual({ label: "q-orig", nested: { tag: "q1" } });
      expect(await mP).toEqual({ label: "m-orig", nested: { tag: "m1" } });
      expect(await aP).toEqual({ label: "a-orig", nested: { tag: "a1" } });

      await t.action("slow:scheduleAndMutate" as any, {});
      await t.drainScheduled();

      const items = await t.query((ctx) => ctx.db.query("items").collect());
      expect(items.map((d) => ({ label: d.label, tag: d.nested.tag }))).toEqual([
        { label: "m-orig", tag: "m1" },
        { label: "act-sched", tag: "orig" },
      ]);

      await expect(
        t.mutation(async (ctx) => {
          const limits = { documentsWritten: 0 };
          const p = ctx.runMutation(
            "slow:writeItem" as any,
            { label: "lim", nested: { tag: "t" } },
            { transactionLimits: limits },
          );
          limits.documentsWritten = 1000;
          return await p;
        }),
      ).rejects.toThrow(/written|limit/i);

      await expect(
        t.run(async (ctx) => {
          const opts: { sha256?: string } = { sha256: "wrong-hash-value" };
          const storeP = ctx.storage.store(new Blob(["payload"]), opts);
          delete opts.sha256;
          return await storeP;
        }),
      ).rejects.toThrow(/Sha256 mismatch/i);
    } finally {
      releaseModuleLoad();
      t.dispose();
    }
  });

  test("t.mutation() and t.run() inside a read-only t.query() reject with a clear error", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });
    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
    });
    try {
      await t.query(async () => {
        await expect(
          t.mutation(async (ctx) => {
            await ctx.db.insert("items", { label: "should-fail" });
          }),
        ).rejects.toThrow(/read-only query transaction/i);

        await expect(
          t.run(async (ctx) => {
            await ctx.db.insert("items", { label: "should-fail-run" });
          }),
        ).rejects.toThrow(/read-only query transaction/i);
      });

      expect(
        await t.query((ctx) => ctx.db.query("items").collect()),
      ).toEqual([]);
    } finally {
      t.dispose();
    }
  });
});

describe("global proxy robustness, late index mutation, race args isolation, dynamic module swap, and outliving work", () => {
  test("deleting and reassigning globalThis.fetch and globalThis.setTimeout works cleanly inside and outside tests", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });
    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
    });

    const g = globalThis as Record<string, unknown>;
    const origFetchDesc = Object.getOwnPropertyDescriptor(g, "fetch");
    const origSetTimeoutDesc = Object.getOwnPropertyDescriptor(g, "setTimeout");
    const origFetch = globalThis.fetch;
    const origSetTimeout = globalThis.setTimeout;

    try {
      await t.query(async () => "warm-proxies");

      const canDeleteFetch = origFetchDesc?.configurable !== false;
      const canDeleteSetTimeout = origSetTimeoutDesc?.configurable !== false;

      if (canDeleteFetch) {
        delete g.fetch;
        expect("fetch" in g).toBe(false);
        const customFetch = (async () =>
          new Response("reassigned-fetch")) as unknown as typeof fetch;
        g.fetch = customFetch;
        expect(globalThis.fetch).toBe(customFetch);

        const actionBody = await t.action(async () => {
          const res = await fetch("https://example.invalid");
          return await res.text();
        });
        expect(actionBody).toBe("reassigned-fetch");

        await expect(
          t.query(async () => {
            await fetch("https://example.invalid");
          }),
        ).rejects.toThrow(/fetch.*not supported/i);
      }

      if (canDeleteSetTimeout) {
        delete g.setTimeout;
        expect("setTimeout" in g).toBe(false);
        let customCalled = false;
        const customSetTimeout = ((
          fn: (...args: unknown[]) => void,
          delay?: number,
          ...rest: unknown[]
        ) => {
          customCalled = true;
          return origSetTimeout(fn, delay, ...rest);
        }) as unknown as typeof setTimeout;
        g.setTimeout = customSetTimeout;
        expect(globalThis.setTimeout).toBe(customSetTimeout);

        await t.action(async () => {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
          });
        });
        expect(customCalled).toBe(true);

        await expect(
          t.query(async () => {
            setTimeout(() => {}, 0);
          }),
        ).rejects.toThrow(/setTimeout.*not supported/i);
      }
    } finally {
      if (origFetchDesc !== undefined && origFetchDesc.configurable) {
        Object.defineProperty(g, "fetch", origFetchDesc);
      } else {
        g.fetch = origFetch;
      }
      if (origSetTimeoutDesc !== undefined && origSetTimeoutDesc.configurable) {
        Object.defineProperty(g, "setTimeout", origSetTimeoutDesc);
      } else {
        g.setTimeout = origSetTimeout;
      }
      installGlobalProxies();
      t.dispose();
    }
  });

  test("vi.stubGlobal and vi.unstubAllGlobals restore earlier proxy and base reader cleanly", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });
    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
    });
    const baselineFetch = globalThis.fetch;

    try {
      await t.query(async () => "init-proxies");

      const stubbedFetch = vi.fn(async () => new Response("from-stub"));
      vi.stubGlobal("fetch", stubbedFetch);

      const resText = await t.action(async () => {
        const res = await fetch("https://stub.invalid");
        return await res.text();
      });
      expect(resText).toBe("from-stub");
      expect(stubbedFetch).toHaveBeenCalledTimes(1);

      await expect(
        t.query(async () => {
          await fetch("https://stub.invalid");
        }),
      ).rejects.toThrow(/fetch.*not supported/i);

      vi.unstubAllGlobals();
      expect(globalThis.fetch).toBe(baselineFetch);

      await expect(
        t.query(async () => {
          await fetch("https://stub.invalid");
        }),
      ).rejects.toThrow(/fetch.*not supported/i);
    } finally {
      vi.unstubAllGlobals();
      t.dispose();
    }
  });

  test("writes to patchable globals inside t.profile (runWithProfileSession) remain visible to parent frame and stay isolated outside", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });
    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
    });
    const originalAtob = globalThis.atob;
    const customAtob = (input: string) => `custom:${input}`;

    try {
      const observed = await t.action(async () => {
        await t.profile(async () => {
          globalThis.atob = customAtob;
        });
        return globalThis.atob("abc");
      });
      expect(observed).toBe("custom:abc");
      expect(globalThis.atob).toBe(originalAtob);
    } finally {
      globalThis.atob = originalAtob;
      t.dispose();
    }
  });

  test("late .index() mutation on a schema table is visible to both existing and new convexTest instances", async () => {
    const table = defineTable({
      name: v.string(),
      group: v.string(),
    });
    const dynSchema = defineSchema({ items: table });

    const t1 = convexTest(dynSchema, {
      "./convex/_generated/api.js": async () => ({}),
    });
    let t2: ReturnType<typeof convexTest> | null = null;

    try {
      await t1.run(async (ctx) => {
        await ctx.db.insert("items", { name: "a1", group: "alpha" });
        await ctx.db.insert("items", { name: "b1", group: "beta" });
      });

      table.index("by_group", ["group"]);

      const t1Alpha = await t1.run(async (ctx) => {
        await ctx.db.insert("items", { name: "a2", group: "alpha" });
        return await ctx.db
          .query("items")
          .withIndex("by_group" as any, (q: any) => q.eq("group", "alpha"))
          .collect();
      });
      expect(t1Alpha.map((r) => r.name)).toEqual(["a1", "a2"]);

      t2 = convexTest(dynSchema, {
        "./convex/_generated/api.js": async () => ({}),
      });
      await t2.run(async (ctx) => {
        await ctx.db.insert("items", { name: "g1", group: "gamma" });
        await ctx.db.insert("items", { name: "d1", group: "delta" });
      });
      const t2Gamma = await t2.query(async (ctx) => {
        return await ctx.db
          .query("items")
          .withIndex("by_group" as any, (q: any) => q.eq("group", "gamma"))
          .collect();
      });
      expect(t2Gamma.map((r) => r.name)).toEqual(["g1"]);
    } finally {
      t1.dispose();
      t2?.dispose();
    }
  });

  test("t.race() snapshots args eagerly so synchronous caller mutation cannot alter captured args", async () => {
    const schema = defineSchema({
      logs: defineTable({
        count: v.number(),
        tag: v.string(),
      }),
    });
    const mod = {
      record: mutationGeneric({
        args: {
          count: v.number(),
          nested: v.object({ tag: v.string() }),
        },
        handler: async (ctx, { count, nested }) => {
          return await ctx.db.insert("logs", { count, tag: nested.tag });
        },
      }),
    };
    const api = anyApi as any;
    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/logs.js": async () => mod,
    });
    try {
      const argA = { count: 1, nested: { tag: "first" } };
      const argB = { count: 2, nested: { tag: "second" } };

      const racePromise = t.race([
        [api.logs.record, argA],
        [api.logs.record, argB],
      ]);

      argA.count = 999;
      argA.nested.tag = "corrupted-a";
      argB.count = 888;
      argB.nested.tag = "corrupted-b";

      const report = await racePromise;
      expect(report.conflicts).toEqual([]);

      const rows = await t.query((ctx) => ctx.db.query("logs").collect());
      expect(rows.map((r) => ({ count: r.count, tag: r.tag }))).toEqual([
        { count: 1, tag: "first" },
        { count: 2, tag: "second" },
      ]);
    } finally {
      t.dispose();
    }
  });

  test("swapping a dynamic module thunk with identical key set executes updated handler on next convexTest()", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });
    const modules: Record<string, () => Promise<any>> = {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/dyn.js": async () => ({
        version: queryGeneric({ args: {}, handler: async () => "v1" }),
      }),
    };

    const t1 = convexTest(schema, modules);
    try {
      expect(await t1.query((anyApi as any).dyn.version, {})).toBe("v1");
    } finally {
      t1.dispose();
    }

    modules["./convex/dyn.js"] = async () => ({
      version: queryGeneric({ args: {}, handler: async () => "v2" }),
    });

    const t2 = convexTest(schema, modules);
    try {
      expect(await t2.query((anyApi as any).dyn.version, {})).toBe("v2");
    } finally {
      t2.dispose();
    }
  });

  test("background promise outliving a completed transaction fails cleanly without corrupting another world", async () => {
    const schema = defineSchema({
      items: defineTable({ label: v.string() }),
    });
    const t1 = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
    });
    const t2 = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
    });

    let releaseBg!: () => void;
    const bgGate = new Promise<void>((resolve) => {
      releaseBg = resolve;
    });
    let bgTask!: Promise<unknown>;

    try {
      await t1.run(async (ctx) => {
        await ctx.db.insert("items", { label: "t1-initial" });
        bgTask = (async () => {
          await bgGate;
          await ctx.db.insert("items", { label: "t1-late-write" });
        })();
      });

      const t2Result = await t2.run(async (ctx) => {
        releaseBg();
        await expect(bgTask).rejects.toThrow();
        await ctx.db.insert("items", { label: "t2-clean" });
        return await ctx.db.query("items").collect();
      });

      expect(t2Result.map((r) => r.label)).toEqual(["t2-clean"]);
      const t1Rows = await t1.query((ctx) => ctx.db.query("items").collect());
      expect(t1Rows.map((r) => r.label)).toEqual(["t1-initial"]);
    } finally {
      releaseBg?.();
      t1.dispose();
      t2.dispose();
    }
  });

  test("limit(NaN) and limit(-1) match cursor path across collect, first, unique, and t.race OCC", async () => {
    const schema = defineSchema({
      items: defineTable({ k: v.number() }),
    });
    const modules = { "./convex/_generated/api.js": async () => ({}) };
    const t = convexTest(schema, modules);
    try {
      let id0!: any;
      await t.run(async (ctx) => {
        id0 = await ctx.db.insert("items", { k: 1 });
        await ctx.db.insert("items", { k: 2 });
      });

      const directNanCollect = await t.query((ctx) =>
        (ctx.db.query("items") as any).limit(Number.NaN).collect(),
      );
      expect(directNanCollect).toEqual([]);

      const directNegCollect = await t.query((ctx) =>
        (ctx.db.query("items") as any).limit(-1).collect(),
      );
      expect(directNegCollect).toEqual([]);

      const directNegFirst = await t.query((ctx) =>
        (ctx.db.query("items") as any).limit(-1).first(),
      );
      expect(directNegFirst).toBeNull();

      const directNanFirst = await t.query((ctx) =>
        (ctx.db.query("items") as any).limit(Number.NaN).first(),
      );
      expect(directNanFirst).toBeNull();

      const directNegUnique = await t.query((ctx) =>
        (ctx.db.query("items") as any).limit(-1).unique(),
      );
      expect(directNegUnique).toBeNull();

      const directNanUnique = await t.query((ctx) =>
        (ctx.db.query("items") as any).limit(Number.NaN).unique(),
      );
      expect(directNanUnique).toBeNull();

      const snap = t.snapshot();
      const f1 = snap.fork();
      const f2 = snap.fork();
      const f3 = snap.fork();
      try {
        const rNanCollect = await f1.race([
          (ctx) => ctx.db.patch(id0, { k: 99 }),
          (ctx) => (ctx.db.query("items") as any).limit(Number.NaN).collect(),
        ]);
        expect(rNanCollect.results[1]!.status).toBe("committed");

        const rNegFirst = await f2.race([
          (ctx) => ctx.db.patch(id0, { k: 99 }),
          (ctx) => (ctx.db.query("items") as any).limit(-1).first(),
        ]);
        expect(rNegFirst.results[1]!.status).toBe("committed");

        const rNanUnique = await f3.race([
          (ctx) => ctx.db.patch(id0, { k: 99 }),
          (ctx) => (ctx.db.query("items") as any).limit(Number.NaN).unique(),
        ]);
        expect(rNanUnique.results[1]!.status).toBe("committed");
      } finally {
        f1.dispose();
        f2.dispose();
        f3.dispose();
      }
    } finally {
      t.dispose();
    }
  });

  test("fast-seek first() and unique() record profileOut counts after onRead limit checks", async () => {
    const schema = defineSchema({
      items: defineTable({ k: v.number() }),
    });
    const modules = { "./convex/_generated/api.js": async () => ({}) };
    const tLim1 = convexTest({
      schema,
      modules,
      transactionLimits: { documentsRead: 1 },
    });
    const tLim0 = convexTest({
      schema,
      modules,
      transactionLimits: { documentsRead: 0 },
    });
    try {
      await tLim1.run(async (ctx) => {
        await ctx.db.insert("items", { k: 1 });
        await ctx.db.insert("items", { k: 2 });
      });
      await tLim0.run(async (ctx) => {
        await ctx.db.insert("items", { k: 1 });
      });

      const profDirectUnique = await tLim1.profile(() =>
        tLim1.query(async (ctx) => {
          try {
            await ctx.db.query("items").unique();
          } catch {}
        }),
      );
      const profCursorUnique = await tLim1.profile(() =>
        tLim1.query(async (ctx) => {
          try {
            await ctx.db
              .query("items")
              .filter((q) => q.eq(1, 1))
              .unique();
          } catch {}
        }),
      );
      expect(profDirectUnique.queries[0]!.rowsScanned).toBe(1);
      expect(profDirectUnique.queries[0]!.rowsReturned).toBe(1);
      expect(profDirectUnique.queries[0]!.rowsScanned).toBe(
        profCursorUnique.queries[0]!.rowsScanned,
      );
      expect(profDirectUnique.queries[0]!.rowsReturned).toBe(
        profCursorUnique.queries[0]!.rowsReturned,
      );

      const profDirectFirst = await tLim0.profile(() =>
        tLim0.query(async (ctx) => {
          try {
            await ctx.db.query("items").first();
          } catch {}
        }),
      );
      expect(profDirectFirst.queries[0]!.rowsScanned).toBe(0);
      expect(profDirectFirst.queries[0]!.rowsReturned).toBe(0);
      expect(profDirectFirst.queries[0]!.bytesRead).toBe(0);
    } finally {
      tLim1.dispose();
      tLim0.dispose();
    }
  });

  test("chained limit/take and limit().filter() preserve sequential operator semantics", async () => {
    const schema = defineSchema({
      items: defineTable({ name: v.string(), n: v.number() }),
    });
    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
    });
    try {
      await t.run(async (ctx) => {
        for (let i = 1; i <= 5; i++) {
          await ctx.db.insert("items", {
            name: i % 2 === 0 ? "even" : "odd",
            n: i,
          });
        }
      });

      await t.query(async (ctx) => {
        const q = () => ctx.db.query("items") as any;
        expect((await q().limit(5).take(2)).map((d: any) => d.n)).toEqual([
          1, 2,
        ]);
        expect((await q().limit(2).take(5)).map((d: any) => d.n)).toEqual([
          1, 2,
        ]);
        expect(await q().limit(5).take(0)).toEqual([]);
        expect(await q().limit(1).limit(0).first()).toBeNull();
        expect(await q().limit(1).limit(0).unique()).toBeNull();
        expect((await q().limit(2).limit(1).unique())?.n).toBe(1);
        expect(
          (
            await q()
              .limit(2)
              .filter((f: any) => f.eq(f.field("name"), "even"))
              .collect()
          ).map((d: any) => d.n),
        ).toEqual([2]);
        expect(
          (
            await q()
              .limit(2)
              .filter((f: any) => f.eq(f.field("name"), "even"))
              .unique()
          )?.n,
        ).toBe(2);
        expect(
          await q()
            .limit(1)
            .filter((f: any) => f.eq(f.field("name"), "even"))
            .first(),
        ).toBeNull();
        expect(
          (
            await q()
              .limit(5)
              .filter((f: any) => f.eq(f.field("name"), "even"))
              .take(1)
          ).map((d: any) => d.n),
        ).toEqual([2]);
        expect(
          await q()
            .limit(2)
            .filter((f: any) => f.eq(f.field("name"), "even"))
            .limit(0)
            .collect(),
        ).toEqual([]);
      });
    } finally {
      t.dispose();
    }
  });

  test("cross-world ALS frames stay isolated for auth, requestMetadata, pagination, components, and storage", async () => {
    const schema = defineSchema({
      items: defineTable({ name: v.string(), n: v.number() }),
    });
    const compSchema = defineSchema({
      entries: defineTable({ k: v.string() }),
    });
    const makeModules = () => ({
      "./convex/_generated/api.js": async () => ({}),
      "./convex/mod.js": async () => ({
        whoAmI: queryGeneric({
          args: {},
          handler: async (ctx) =>
            (await ctx.auth.getUserIdentity())?.subject ?? null,
        }),
        getReqMeta: mutationGeneric({
          args: {},
          handler: async (ctx) => (ctx as any).meta.getRequestMetadata(),
        }),
        paginateItems: queryGeneric({
          args: {},
          handler: async (ctx) =>
            ctx.db.query("items").paginate({ cursor: null, numItems: 2 }),
        }),
      }),
    });

    const t1 = convexTest(schema, makeModules());
    const t2 = convexTest(schema, makeModules());
    t2.registerComponent("compA", compSchema, {
      "./comp/_generated/api.js": async () => ({}),
    });
    try {
      await t1.run((ctx) => ctx.db.insert("items", { name: "a", n: 1 }));
      await t2.run((ctx) => ctx.db.insert("items", { name: "b", n: 2 }));
      const blobId = await t1.run((ctx) =>
        ctx.storage.store(new Blob(["hello"])),
      );

      const authRes = await t1
        .withIdentity({ subject: "alice" })
        .action((ctx1) =>
          t2
            .withIdentity({ subject: "bob" })
            .action(() => ctx1.runQuery((anyApi as any).mod.whoAmI, {})),
        );
      expect(authRes).toBe("alice");

      const metaRes = await t1
        .withRequestMetadata({ ip: "1.1.1.1" })
        .action((ctx1) =>
          t2
            .withRequestMetadata({ ip: "2.2.2.2" })
            .action(() => ctx1.runMutation((anyApi as any).mod.getReqMeta, {})),
        );
      expect(metaRes.ip).toBe("1.1.1.1");

      const pageRes = await t1.query((ctx1) =>
        t2.query(async (ctx2) => {
          await ctx2.db.query("items").paginate({ cursor: null, numItems: 2 });
          return await (ctx1 as any).runQuery(
            (anyApi as any).mod.paginateItems,
            {},
          );
        }),
      );
      expect(pageRes.page).toHaveLength(1);

      const compAuthRes = await t1
        .withIdentity({ subject: "alice" })
        .action((ctx1) =>
          t2.runInComponent("compA", () =>
            ctx1.runQuery((anyApi as any).mod.whoAmI, {}),
          ),
        );
      expect(compAuthRes).toBe("alice");

      const compMod = {
        "./convex/_generated/api.js": async () => ({}),
        "./convex/comp.js": async () => ({
          whoami: queryGeneric({
            args: {},
            handler: async (ctx) =>
              (await ctx.auth.getUserIdentity())?.subject ?? null,
          }),
        }),
      };
      const t1Comp = t1.registerComponent("comp1", defineSchema({}), compMod);
      expect(
        await t1
          .withIdentity({ subject: "alice" })
          .action((ctx1) => ctx1.runQuery((t1Comp as any).comp.whoami, {})),
      ).toBeNull();
      expect(
        await t1
          .withIdentity({ subject: "alice" })
          .action((ctx1) =>
            t2
              .withIdentity({ subject: "bob" })
              .query(() => ctx1.runQuery((t1Comp as any).comp.whoami, {})),
          ),
      ).toBeNull();

      const blobText = await t1.action((ctx1) =>
        t2.mutation(async () => {
          const blob = await ctx1.storage.get(blobId);
          return await blob?.text();
        }),
      );
      expect(blobText).toBe("hello");
    } finally {
      t1.dispose();
      t2.dispose();
    }
  });

  test("t.profile() continuation outliving outer UDF overrideOwner does not throw or read stale overrides", async () => {
    const schema = defineSchema({
      items: defineTable({ name: v.string() }),
    });
    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
    });
    const originalFetch = globalThis.fetch;
    const baseFetch = (async () => new Response("base-fetch")) as typeof fetch;
    try {
      globalThis.fetch = baseFetch;

      let releaseSet!: () => void;
      const setGate = new Promise<void>((resolve) => {
        releaseSet = resolve;
      });
      let bgSet!: Promise<unknown>;
      await t.action(async () => {
        bgSet = t.profile(async () => {
          await setGate;
          globalThis.fetch = baseFetch;
          return "ok";
        });
      });
      releaseSet();
      const setResult = (await bgSet) as { result: string };
      expect(setResult.result).toBe("ok");

      let releaseRead!: () => void;
      const readGate = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      let bgRead!: Promise<{ result: string }>;
      await t.action(async () => {
        globalThis.fetch = (async () =>
          new Response("dead-action-fetch")) as typeof fetch;
        bgRead = t.profile(async () => {
          await readGate;
          const res = await globalThis.fetch("https://example.com");
          return await res.text();
        });
      });

      let observed!: string;
      await t.mutation(async () => {
        releaseRead();
        observed = (await bgRead).result;
      });
      expect(observed).toBe("base-fetch");
    } finally {
      globalThis.fetch = originalFetch;
      t.dispose();
    }
  });

  test("vectorSearch isolates uncommitted writes across concurrent, nested, and detached actions", async () => {
    const schema = defineSchema({
      embeddings: defineTable({
        label: v.string(),
        vec: v.array(v.float64()),
      }).vectorIndex("by_vec", {
        vectorField: "vec",
        dimensions: 2,
        filterFields: ["label"],
      }),
    });
    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
    });
    try {
      const committedId = await t.run((ctx) =>
        ctx.db.insert("embeddings", { label: "committed", vec: [1, 0] }),
      );

      let markInserted!: () => void;
      const inserted = new Promise<void>((resolve) => {
        markInserted = resolve;
      });
      let releaseMut!: () => void;
      const mutGate = new Promise<void>((resolve) => {
        releaseMut = resolve;
      });

      const failingMut = t.mutation(async (ctx) => {
        await ctx.db.insert("embeddings", { label: "dirty", vec: [1, 0] });
        markInserted();
        await mutGate;
        throw new Error("rollback dirty write");
      });

      await inserted;
      const concurrentResults = await t.action((ctx) =>
        ctx.vectorSearch("embeddings", "by_vec", {
          vector: [1, 0],
          limit: 10,
        }),
      );
      expect(concurrentResults.map((r) => r._id)).toEqual([committedId]);

      releaseMut();
      await expect(failingMut).rejects.toThrow("rollback dirty write");

      let releaseDetached!: () => void;
      const detachedGate = new Promise<void>((resolve) => {
        releaseDetached = resolve;
      });
      let detachedActionPromise!: Promise<Array<{ _id: string; _score: number }>>;
      let nestedSeenIds: string[] = [];

      await expect(
        t.run(async (ctx) => {
          const ownId = await ctx.db.insert("embeddings", {
            label: "nested-own",
            vec: [1, 0],
          });
          const nestedRes = await t.action((actionCtx) =>
            actionCtx.vectorSearch("embeddings", "by_vec", {
              vector: [1, 0],
              limit: 10,
            }),
          );
          nestedSeenIds = nestedRes.map((r) => r._id);
          expect(nestedSeenIds).toContain(ownId);
          expect(nestedSeenIds).toContain(committedId);

          detachedActionPromise = t.action(async (actionCtx) => {
            await detachedGate;
            return await actionCtx.vectorSearch("embeddings", "by_vec", {
              vector: [1, 0],
              limit: 10,
            });
          });
          throw new Error("abort outer t.run");
        }),
      ).rejects.toThrow("abort outer t.run");

      releaseDetached();
      const detachedResults = await detachedActionPromise;
      expect(detachedResults.map((r) => r._id)).toEqual([committedId]);

      const tieIds = await t.run(async (ctx) => {
        const a = await ctx.db.insert("embeddings", { label: "tie", vec: [0, 1] });
        const b = await ctx.db.insert("embeddings", { label: "tie", vec: [0, 1] });
        const c = await ctx.db.insert("embeddings", { label: "tie", vec: [0, 1] });
        return [a, b, c];
      });
      const tieTop2 = await t.action((ctx) =>
        ctx.vectorSearch("embeddings", "by_vec", {
          vector: [0, 1],
          limit: 2,
          filter: (q) => q.eq("label", "tie"),
        }),
      );
      expect(tieTop2.map((r) => r._id)).toEqual([tieIds[0], tieIds[1]]);
    } finally {
      t.dispose();
    }
  });

  test("out-of-range write overlay bypass preserves results and OCC conflicts", async () => {
    const schema = defineSchema({
      records: defineTable({
        org: v.string(),
        val: v.number(),
      }).index("by_org", ["org"]),
    });
    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
    });
    try {
      const seeded = await t.run(async (ctx) => {
        const orgA: string[] = [];
        const orgB: string[] = [];
        for (let i = 0; i < 6; i++) {
          orgA.push(await ctx.db.insert("records", { org: "A", val: i }));
        }
        for (let i = 0; i < 4; i++) {
          orgB.push(await ctx.db.insert("records", { org: "B", val: i }));
        }
        return { orgA, orgB };
      });

      const unrelatedRes = await t.run(async (ctx) => {
        await ctx.db.insert("records", { org: "C", val: 99 });
        await ctx.db.patch(seeded.orgB[0] as any, { org: "D", val: 50 });
        await ctx.db.delete(seeded.orgB[1] as any);

        const col = await ctx.db
          .query("records")
          .withIndex("by_org", (q) => q.eq("org", "A"))
          .collect();
        const taken = await ctx.db
          .query("records")
          .withIndex("by_org", (q) => q.eq("org", "A"))
          .take(4);
        const page = await ctx.db
          .query("records")
          .withIndex("by_org", (q) => q.eq("org", "A"))
          .paginate({ cursor: null, numItems: 3 });
        return {
          colVals: col.map((d) => d.val),
          takenVals: taken.map((d) => d.val),
          pageVals: page.page.map((d) => d.val),
        };
      });
      expect(unrelatedRes.colVals).toEqual([0, 1, 2, 3, 4, 5]);
      expect(unrelatedRes.takenVals).toEqual([0, 1, 2, 3]);
      expect(unrelatedRes.pageVals).toEqual([0, 1, 2]);

      const inRangeRes = await t.run(async (ctx) => {
        await ctx.db.delete(seeded.orgA[0] as any);
        await ctx.db.patch(seeded.orgA[1] as any, { org: "Z" });
        await ctx.db.patch(seeded.orgB[2] as any, { org: "A", val: 77 });

        const col = await ctx.db
          .query("records")
          .withIndex("by_org", (q) => q.eq("org", "A"))
          .collect();
        const taken = await ctx.db
          .query("records")
          .withIndex("by_org", (q) => q.eq("org", "A"))
          .take(4);
        const page = await ctx.db
          .query("records")
          .withIndex("by_org", (q) => q.eq("org", "A"))
          .paginate({ cursor: null, numItems: 10 });
        return {
          colVals: col.map((d) => d.val),
          takenVals: taken.map((d) => d.val),
          pageVals: page.page.map((d) => d.val),
        };
      });
      expect(inRangeRes.colVals).toEqual([2, 3, 4, 5, 77]);
      expect(inRangeRes.takenVals).toEqual([2, 3, 4, 5]);
      expect(inRangeRes.pageVals).toEqual([2, 3, 4, 5, 77]);

      const raceResult = await t.race([
        async (ctx) => {
          await ctx.db.insert("records", { org: "A", val: 100 });
          return "writer";
        },
        async (ctx) => {
          await ctx.db.insert("records", { org: "X", val: 1 });
          const rows = await ctx.db
            .query("records")
            .withIndex("by_org", (q) => q.eq("org", "A"))
            .collect();
          return rows.length;
        },
      ]);
      expect(raceResult.committed).toHaveLength(1);
      expect(raceResult.conflicts).toHaveLength(1);
      expect(raceResult.conflicts[0]!.index).toBe(1);
    } finally {
      t.dispose();
    }
  });

  test("vectorSearch handles NaN, non-positive, fractional, and Infinity limits while preserving dimension checks", async () => {
    const vecSchema = defineSchema({
      vecs: defineTable({
        embedding: v.array(v.number()),
        tag: v.string(),
      }).vectorIndex("by_emb", {
        vectorField: "embedding",
        dimensions: 3,
      }),
    });
    const t = convexTest(vecSchema, {
      "./convex/_generated/api.js": async () => ({}),
    });
    try {
      await t.run(async (ctx) => {
        await ctx.db.insert("vecs", { embedding: [1, 0, 0], tag: "a" });
        await ctx.db.insert("vecs", { embedding: [0.9, 0.1, 0], tag: "b" });
        await ctx.db.insert("vecs", { embedding: [0.8, 0.2, 0], tag: "c" });
        await ctx.db.insert("vecs", { embedding: [0.7, 0.3, 0], tag: "d" });
      });

      const nanRes = await t.action((ctx) =>
        ctx.vectorSearch("vecs", "by_emb", {
          vector: [1, 0, 0],
          limit: Number.NaN,
        }),
      );
      expect(nanRes).toEqual([]);

      const zeroRes = await t.action((ctx) =>
        ctx.vectorSearch("vecs", "by_emb", { vector: [1, 0, 0], limit: 0 }),
      );
      expect(zeroRes).toEqual([]);

      const negRes = await t.action((ctx) =>
        ctx.vectorSearch("vecs", "by_emb", { vector: [1, 0, 0], limit: -3 }),
      );
      expect(negRes).toEqual([]);

      const subOneRes = await t.action((ctx) =>
        ctx.vectorSearch("vecs", "by_emb", { vector: [1, 0, 0], limit: 0.5 }),
      );
      expect(subOneRes).toEqual([]);

      const fracRes = await t.action((ctx) =>
        ctx.vectorSearch("vecs", "by_emb", { vector: [1, 0, 0], limit: 2.5 }),
      );
      expect(fracRes).toHaveLength(2);

      const infRes = await t.action((ctx) =>
        ctx.vectorSearch("vecs", "by_emb", {
          vector: [1, 0, 0],
          limit: Number.POSITIVE_INFINITY,
        }),
      );
      expect(infRes).toHaveLength(4);

      await expect(
        t.action((ctx) =>
          ctx.vectorSearch("vecs", "by_emb", {
            vector: [1, 0],
            limit: Number.NaN,
          }),
        ),
      ).rejects.toThrow("Expected a vector with dimensions 3, received 2.");
    } finally {
      t.dispose();
    }
  });
});
