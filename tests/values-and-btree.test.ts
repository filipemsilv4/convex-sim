import { describe, expect, test } from "vitest";
import {
  anyApi,
  defineSchema,
  defineTable,
  mutationGeneric,
  queryGeneric,
} from "convex/server";
import {
  ConvexError,
  compareValues as convexCompareValues,
  getConvexSize as convexGetConvexSize,
  v,
  type Value,
} from "convex/values";
import {
  commitTsPlaceholderSingleton,
  compareKeyTuples,
  compareValues,
  computeConvexValueSize,
  evaluateFieldPath,
  internNestedKeys,
  lastNormalizeMeta,
  normalizeAndCloneConvexValue,
  packSizeAndSlot,
  unpackEntrySize,
  unpackEntrySlot,
  utf8ByteLength,
} from "../src/engine/values.js";
import {
  compileValidator,
  exportSchemaTables,
  getCompiledIndexMeta,
} from "../src/engine/validators.js";
import { PersistentBTree, StringBTree } from "../src/engine/btree.js";
import { PersistentDatabase } from "../src/engine/database.js";
import { convexTest } from "../src/index.js";

describe("fast value size calculation exact parity with convex/values", () => {
  test("computeConvexValueSize matches convex/values getConvexSize across all Convex types", () => {
    const bufEmpty = new ArrayBuffer(0);
    const bufSmall = new Uint8Array([1, 2, 3, 4, 5]).buffer;
    const bufLarge = new Uint8Array(4096).buffer;

    const samples: Value[] = [
      null,
      true,
      false,
      0,
      -0,
      1,
      -1,
      3.141592653589793,
      Number.MAX_SAFE_INTEGER,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.NaN,
      0n,
      1n,
      -1n,
      9223372036854775807n,
      -9223372036854775808n,
      commitTsPlaceholderSingleton as Value,
      "",
      "a",
      "hello world",
      "ascii ".repeat(200),
      "caf\u00e9",
      "\u0080\u07ff",
      "\u0800\u4e2d\u6587\ud7ff\ue000\uffff",
      "\u{10000}\u{1F600}\u{1F680}\u{10FFFF}",
      "mix \u00e9 \u4e2d \u{1F600} ".repeat(150),
      bufEmpty,
      bufSmall,
      bufLarge,
      [],
      [null, true, false, 42, 99n, "str", bufSmall],
      [[1, [2, [3, "deep \u{1F680}"]]]],
      {},
      { a: 1, b: "two", c: null, d: false, e: 123n },
      {
        nested: {
          arr: [{ x: "\u4e2d\u6587", y: bufSmall }, { z: "\u{1F600}" }],
          empty: {},
          flag: true,
        },
        ts: commitTsPlaceholderSingleton as Value,
      },
    ];

    for (const val of samples) {
      expect(computeConvexValueSize(val)).toBe(convexGetConvexSize(val));
    }
  });
});

describe("fast UTF-8 compareValues string ordering parity with convex/values", () => {
  test("preserves exact UTF-8 order across ASCII, low BMP, high BMP (U+E000..U+FFFF), and astral (U+10000..U+10FFFF)", () => {
    const strings = [
      "",
      "\u0000",
      "A",
      "Z",
      "a",
      "aa",
      "ab",
      "b",
      "z",
      "\u007f",
      "\u0080",
      "caf\u00e9",
      "cafe",
      "\u07ff",
      "\u0800",
      "\u4e2d",
      "\ud7ff",
      "\ue000",
      "\ufffd",
      "\uffff",
      "\u{10000}",
      "\u{10000}a",
      "\u{10001}",
      "\u{1F600}",
      "\u{1F680}",
      "\u{10FFFF}",
      "prefix-\ud7ff",
      "prefix-\ue000",
      "prefix-\u{10000}",
      "prefix-\u{1F600}",
    ];

    for (const a of strings) {
      for (const b of strings) {
        const expected = Math.sign(convexCompareValues(a, b));
        const actual = Math.sign(compareValues(a, b));
        expect(actual).toBe(expected);
      }
    }
  });

  test("normalizeAndCloneConvexValue still detects direct and nested circular references", () => {
    const selfRef: Record<string, unknown> = { a: 1 };
    selfRef.self = selfRef;
    expect(() => normalizeAndCloneConvexValue(selfRef, "insert")).toThrow(
      /Circular reference/i,
    );

    const nestedA: Record<string, unknown> = { x: 1 };
    const nestedB: Record<string, unknown> = { a: nestedA };
    nestedA.b = nestedB;
    expect(() => normalizeAndCloneConvexValue(nestedA, "insert")).toThrow(
      /Circular reference/i,
    );

    const arrCycle: unknown[] = [1, "a"];
    arrCycle.push(arrCycle);
    expect(() => normalizeAndCloneConvexValue(arrCycle, "insert")).toThrow(
      /Circular reference/i,
    );
  });

  test("evaluateFieldPath ignores inherited Object.prototype properties on missing top-level and nested paths", () => {
    const doc = { a: { b: 1 } } as Record<string, Value>;
    expect(evaluateFieldPath("toString", doc)).toBeUndefined();
    expect(evaluateFieldPath("constructor", doc)).toBeUndefined();
    expect(evaluateFieldPath("valueOf", doc)).toBeUndefined();
    expect(evaluateFieldPath("a.toString", doc)).toBeUndefined();
    expect(evaluateFieldPath("a.constructor", doc)).toBeUndefined();
    expect(evaluateFieldPath("a.valueOf", doc)).toBeUndefined();
    expect(evaluateFieldPath("a.b", doc)).toBe(1);

    const ownDoc = {
      toString: "own-to-string",
      nested: { constructor: "own-ctor" },
    } as unknown as Record<string, Value>;
    expect(evaluateFieldPath("toString", ownDoc)).toBe("own-to-string");
    expect(evaluateFieldPath("nested.constructor", ownDoc)).toBe("own-ctor");
  });

  test("literal validator formats Symbol and null-prototype objects without throwing TypeError", () => {
    const validate = compileValidator({ type: "literal", value: "expected" });
    const symResult = validate(Symbol("x") as unknown as Value);
    expect(symResult).toBe(
      "Validator error: Expected `expected`, got `Symbol(x)`",
    );

    const nullProto = Object.create(null);
    const nullProtoResult = validate(nullProto as Value);
    expect(nullProtoResult).toBe(
      "Validator error: Expected `expected`, got `[object Object]`",
    );
  });
});

describe("PersistentBTree zero-generator cursor, seekFirst, and seekFirstTwo parity", () => {
  test("seekFirst, seekFirstTwo, and range match sorted array reference across splits, deletions, stale separators, and bounds", () => {
    const cmp = (a: number, b: number) => a - b;
    let tree = new PersistentBTree<number, string>(cmp);
    const refMap = new Map<number, string>();

    for (let i = 0; i < 400; i++) {
      tree = tree.set(i * 2, `v-${i * 2}`);
      refMap.set(i * 2, `v-${i * 2}`);
    }
    for (let i = 50; i < 200; i++) {
      tree = tree.delete(i * 2);
      refMap.delete(i * 2);
    }

    const sortedRef: Array<[number, string]> = Array.from(refMap.entries()).sort(
      (a, b) => a[0] - b[0],
    );

    const bounds: Array<{ key: number; inclusive: boolean } | null> = [
      null,
      { key: -10, inclusive: true },
      { key: 0, inclusive: true },
      { key: 0, inclusive: false },
      { key: 98, inclusive: false },
      { key: 100, inclusive: true },
      { key: 250, inclusive: true },
      { key: 400, inclusive: true },
      { key: 400, inclusive: false },
      { key: 798, inclusive: true },
      { key: 798, inclusive: false },
      { key: 900, inclusive: true },
    ];

    for (const lower of bounds) {
      for (const upper of bounds) {
        const filtered = sortedRef.filter(([k]) => {
          if (lower !== null) {
            if (lower.inclusive ? k < lower.key : k <= lower.key) return false;
          }
          if (upper !== null) {
            if (upper.inclusive ? k > upper.key : k >= upper.key) return false;
          }
          return true;
        });

        for (const order of ["asc", "desc"] as const) {
          const expected =
            order === "asc" ? filtered : [...filtered].reverse();
          const all = [...tree.range(lower, upper, order)];
          const first = tree.seekFirst(lower, upper, order);
          const firstTwo = tree.seekFirstTwo(lower, upper, order);

          expect(all).toEqual(expected);
          if (expected.length === 0) {
            expect(first).toBeNull();
            expect(firstTwo).toBeNull();
          } else if (expected.length === 1) {
            expect(first).toEqual(expected[0]);
            expect(firstTwo).toEqual({ first: expected[0], second: null });
          } else {
            expect(first).toEqual(expected[0]);
            expect(firstTwo).toEqual({
              first: expected[0],
              second: expected[1],
            });
          }

          const cursor = tree.range(lower, upper, order);
          const docs: string[] = [];
          for (let doc = cursor.nextDoc(); doc !== null; doc = cursor.nextDoc()) {
            docs.push(doc);
          }
          expect(docs).toEqual(expected.map(([, v]) => v));
        }
      }
    }
  });

  test("seekFirstTwo finds the second key across consecutive 1-key leaves in PersistentBTree, StringBTree, and db.query().unique() for both asc and desc", async () => {
    const cmp = (a: number, b: number) => a - b;
    let numTree = new PersistentBTree<number, string>(cmp);
    for (let i = 0; i < 32; i++) {
      numTree = numTree.set(i, `a-${i}`);
    }
    numTree = numTree.set(103, "b-3");
    for (let i = 0; i < 17; i++) {
      numTree = numTree.set(200 + i, `z-${i}`);
    }
    numTree = numTree.set(102, "b-2");
    numTree = numTree.set(101, "b-1");
    numTree = numTree.delete(103);

    const numAsc = numTree.seekFirstTwo(
      { key: 100, inclusive: true },
      { key: 150, inclusive: true },
      "asc",
    );
    expect(numAsc).toEqual({
      first: [101, "b-1"],
      second: [102, "b-2"],
    });

    const numDesc = numTree.seekFirstTwo(
      { key: 100, inclusive: true },
      { key: 150, inclusive: true },
      "desc",
    );
    expect(numDesc).toEqual({
      first: [102, "b-2"],
      second: [101, "b-1"],
    });

    let strTree = new StringBTree<string>();
    for (let i = 0; i < 32; i++) {
      const k = `a-${String(i).padStart(2, "0")}`;
      strTree = strTree.set(k, k);
    }
    strTree = strTree.set("b-03", "b-03");
    for (let i = 0; i < 17; i++) {
      const k = `z-${String(i).padStart(2, "0")}`;
      strTree = strTree.set(k, k);
    }
    strTree = strTree.set("b-02", "b-02");
    strTree = strTree.set("b-01", "b-01");
    strTree = strTree.delete("b-03");

    const strAsc = strTree.seekFirstTwo(
      { key: "b-00", inclusive: true },
      { key: "b-99", inclusive: true },
      "asc",
    );
    expect(strAsc).toEqual({
      first: ["b-01", "b-01"],
      second: ["b-02", "b-02"],
    });

    const strDesc = strTree.seekFirstTwo(
      { key: "b-00", inclusive: true },
      { key: "b-99", inclusive: true },
      "desc",
    );
    expect(strDesc).toEqual({
      first: ["b-02", "b-02"],
      second: ["b-01", "b-01"],
    });

    const schema = defineSchema({
      items: defineTable({
        group: v.string(),
        seq: v.number(),
      }).index("by_group_seq", ["group", "seq"]),
    });
    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
    });
    try {
      await t.query(async (ctx) => {
        await ctx.db
          .query("items")
          .withIndex("by_group_seq", (q) => q.eq("group", "seed"))
          .collect();
      });

      await t.mutation(async (ctx) => {
        for (let i = 0; i < 32; i++) {
          await ctx.db.insert("items", { group: "a", seq: i });
        }
      });

      const b3Id = await t.mutation(async (ctx) => {
        const id = await ctx.db.insert("items", { group: "b", seq: 3 });
        for (let i = 0; i < 17; i++) {
          await ctx.db.insert("items", { group: "z", seq: i });
        }
        return id;
      });

      await t.mutation(async (ctx) => {
        await ctx.db.insert("items", { group: "b", seq: 2 });
      });
      await t.mutation(async (ctx) => {
        await ctx.db.insert("items", { group: "b", seq: 1 });
      });
      await t.mutation(async (ctx) => {
        await ctx.db.delete(b3Id);
      });

      await expect(
        t.query(async (ctx) => {
          return await ctx.db
            .query("items")
            .withIndex("by_group_seq", (q) => q.eq("group", "b"))
            .order("asc")
            .unique();
        }),
      ).rejects.toThrow(/unique\(\) query returned more than one result/i);

      await expect(
        t.query(async (ctx) => {
          return await ctx.db
            .query("items")
            .withIndex("by_group_seq", (q) => q.eq("group", "b"))
            .order("desc")
            .unique();
        }),
      ).rejects.toThrow(/unique\(\) query returned more than one result/i);
    } finally {
      t.dispose();
    }
  });
});

describe("NaN _creationTime comparator tie-breaking", () => {
  test("NaN _creationTime falls through to _id tie-breaking in single-field, two-field, and by_creation_time comparators", () => {
    const schema = defineSchema({
      items: defineTable({
        cat: v.string(),
        sub: v.string(),
      })
        .index("by_cat", ["cat"])
        .index("by_cat_sub", ["cat", "sub"]),
    });
    const parsed = exportSchemaTables(schema);
    const byCat = getCompiledIndexMeta(parsed, "items", "by_cat")!;
    const byCatSub = getCompiledIndexMeta(parsed, "items", "by_cat_sub")!;

    expect(byCat.comparator(["a", Number.NaN, "10000items"], ["a", Number.NaN, "10001items"])).toBeLessThan(0);
    expect(byCat.comparator(["a", Number.NaN, "10001items"], ["a", Number.NaN, "10000items"])).toBeGreaterThan(0);
    expect(byCat.comparator(["a", Number.NaN, "10000items"], ["a", Number.NaN, "10000items"])).toBe(0);

    expect(
      byCatSub.comparator(
        ["a", "b", Number.NaN, "10000items"],
        ["a", "b", Number.NaN, "10001items"],
      ),
    ).toBeLessThan(0);
    expect(
      byCatSub.comparator(
        ["a", "b", Number.NaN, "10001items"],
        ["a", "b", Number.NaN, "10000items"],
      ),
    ).toBeGreaterThan(0);

    expect(
      compareKeyTuples([Number.NaN, "10000items"], [Number.NaN, "10001items"]),
    ).toBeLessThan(0);

    const db = new PersistentDatabase(schema);
    db.startTransaction();
    const id1 = db.insert("items", { cat: "x", sub: "y" }, Number.NaN);
    const id2 = db.insert("items", { cat: "x", sub: "y" }, Number.NaN);
    db.commit(1n);

    db.startTransaction();
    const viaByCat = db.collect({
      source: {
        type: "IndexRange",
        indexName: "items.by_cat",
        range: [],
        order: "asc",
      },
      operators: [],
    });
    const viaByCatSub = db.collect({
      source: {
        type: "IndexRange",
        indexName: "items.by_cat_sub",
        range: [],
        order: "asc",
      },
      operators: [],
    });
    const viaCreation = db.collect({
      source: {
        type: "IndexRange",
        indexName: "items.by_creation_time",
        range: [],
        order: "asc",
      },
      operators: [],
    });
    db.commit(2n);

    expect(viaByCat.map((d) => d._id)).toEqual([id1, id2]);
    expect(viaByCatSub.map((d) => d._id)).toEqual([id1, id2]);
    expect(viaCreation.map((d) => d._id)).toEqual([id1, id2]);
  });
});

describe("single-read getter invariant, canonical sorted keys, circular getters, and __proto__ safety", () => {
  test("non-idempotent getters are invoked strictly once across insert, replace, patch, args, return, nestedReturn, and convexError", async () => {
    const schema = defineSchema({
      items: defineTable({
        a: v.string(),
        b: v.number(),
        nested: v.optional(v.object({ x: v.string() })),
      }),
    });

    const db = new PersistentDatabase(schema);
    db.startTransaction();

    const idWarm1 = db.insert("items", { a: "seed", b: 1 }, 1000);

    let insertWarmReads = 0;
    const warmDoc = {
      get a() {
        insertWarmReads += 1;
        return insertWarmReads === 1 ? "warm-first" : "warm-second";
      },
      b: 2,
    };
    const idWarm2 = db.insert("items", warmDoc as any, 1001);
    expect(insertWarmReads).toBe(1);
    expect(db.get("items", idWarm2)?.a).toBe("warm-first");

    let insertColdAReads = 0;
    let insertColdNestedReads = 0;
    const coldDoc = {
      b: 3,
      nested: {
        get x() {
          insertColdNestedReads += 1;
          return insertColdNestedReads === 1 ? "nested-first" : "nested-second";
        },
      },
      get a() {
        insertColdAReads += 1;
        return insertColdAReads === 1 ? "cold-first" : "cold-second";
      },
    };
    const idCold = db.insert("items", coldDoc as any, 1002);
    expect(insertColdAReads).toBe(1);
    expect(insertColdNestedReads).toBe(1);
    expect(db.get("items", idCold)).toMatchObject({
      a: "cold-first",
      b: 3,
      nested: { x: "nested-first" },
    });

    let failReads = 0;
    const badDoc = {
      get a() {
        failReads += 1;
        return "valid-str";
      },
      b: "not-a-number",
    };
    expect(() => db.insert("items", badDoc as any, 1003)).toThrow();
    expect(failReads).toBe(1);

    const idAfterFail = db.insert("items", { a: "after-fail", b: 4 }, 1003);
    const idNumCold = Number(idCold.slice(0, idCold.indexOf("items")));
    const idNumAfterFail = Number(
      idAfterFail.slice(0, idAfterFail.indexOf("items")),
    );
    expect(idNumAfterFail).toBe(idNumCold + 1);
    expect(db.get("items", idAfterFail)?._creationTime).toBe(1003);

    let patchFastReads = 0;
    const patchFastObj = {
      get a() {
        patchFastReads += 1;
        return patchFastReads === 1 ? "patched-fast" : "patched-twice";
      },
    };
    db.patch("items", idWarm1, patchFastObj as any);
    expect(patchFastReads).toBe(1);
    expect(db.get("items", idWarm1)?.a).toBe("patched-fast");

    let patchFallbackReads = 0;
    const patchFallbackObj = {
      get a() {
        patchFallbackReads += 1;
        return "patched-fallback";
      },
      nested: {
        get x() {
          patchFallbackReads += 1;
          return "nested-patch";
        },
      },
    };
    db.patch("items", idWarm1, patchFallbackObj as any);
    expect(patchFallbackReads).toBe(2);
    expect(db.get("items", idWarm1)?.nested).toEqual({ x: "nested-patch" });

    let patchFailReads = 0;
    const patchFailObj = {
      get a() {
        patchFailReads += 1;
        return "ok";
      },
      b: "wrong-type",
    };
    expect(() => db.patch("items", idWarm1, patchFailObj as any)).toThrow();
    expect(patchFailReads).toBe(1);

    let replaceReads = 0;
    const replaceObj = {
      get a() {
        replaceReads += 1;
        return replaceReads === 1 ? "replaced-once" : "replaced-twice";
      },
      b: 99,
      nested: {
        get x() {
          replaceReads += 1;
          return "replaced-nested";
        },
      },
    };
    db.replace("items", idWarm1, replaceObj as any);
    expect(replaceReads).toBe(2);
    expect(db.get("items", idWarm1)).toMatchObject({
      a: "replaced-once",
      b: 99,
      nested: { x: "replaced-nested" },
    });

    let replaceFailReads = 0;
    const replaceFailObj = {
      get a() {
        replaceFailReads += 1;
        return "ok";
      },
      b: "bad",
    };
    expect(() => db.replace("items", idWarm1, replaceFailObj as any)).toThrow();
    expect(replaceFailReads).toBe(1);
    db.commit(1n);

    const api = anyApi as any;
    let returnReads = 0;
    let nestedReturnReads = 0;
    let convexErrorReads = 0;

    const mod = {
      echoArgs: queryGeneric({
        args: { z: v.string(), a: v.number() },
        handler: async (_ctx, args) => ({
          keys: Object.keys(args),
          z: args.z,
          a: args.a,
        }),
      }),
      returnWithGetter: queryGeneric({
        args: {},
        handler: async () => ({
          get z() {
            returnReads += 1;
            return returnReads === 1 ? "ret-once" : "ret-twice";
          },
          a: 1,
        }),
      }),
      innerReturnWithGetter: queryGeneric({
        args: {},
        handler: async () => ({
          get z() {
            nestedReturnReads += 1;
            return nestedReturnReads === 1 ? "nested-once" : "nested-twice";
          },
          a: 2,
        }),
      }),
      outerCallNested: queryGeneric({
        args: {},
        handler: async (ctx) => {
          const inner = await ctx.runQuery(api.m.innerReturnWithGetter, {});
          return { keys: Object.keys(inner), inner };
        },
      }),
      throwConvexError: queryGeneric({
        args: {},
        handler: async () => {
          const err = new ConvexError("init");
          (err as any).data = {
            get z() {
              convexErrorReads += 1;
              return convexErrorReads === 1 ? "err-once" : "err-twice";
            },
            a: 3,
          };
          throw err;
        },
      }),
    };

    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/m.js": async () => mod,
    });
    try {
      let argReads = 0;
      const argInput = {
        get z() {
          argReads += 1;
          return argReads === 1 ? "arg-once" : "arg-twice";
        },
        a: 42,
      };
      const argRes = await t.query(api.m.echoArgs, argInput as any);
      expect(argReads).toBe(1);
      expect(argRes).toEqual({ keys: ["a", "z"], z: "arg-once", a: 42 });

      const retRes = await t.query(api.m.returnWithGetter, {});
      expect(returnReads).toBe(1);
      expect(Object.keys(retRes)).toEqual(["a", "z"]);
      expect(retRes).toEqual({ a: 1, z: "ret-once" });

      const nestedRes = await t.query(api.m.outerCallNested, {});
      expect(nestedReturnReads).toBe(1);
      expect(nestedRes.keys).toEqual(["a", "z"]);
      expect(nestedRes.inner).toEqual({ a: 2, z: "nested-once" });

      let caught: unknown;
      try {
        await t.query(api.m.throwConvexError, {});
      } catch (e) {
        caught = e;
      }
      expect(convexErrorReads).toBe(1);
      expect(caught).toBeInstanceOf(ConvexError);
      expect(Object.keys((caught as ConvexError<any>).data)).toEqual([
        "a",
        "z",
      ]);
      expect((caught as ConvexError<any>).data).toEqual({ a: 3, z: "err-once" });
    } finally {
      t.dispose();
    }
  });

  test("canonical sorted key order and key-order error precedence hold across args, return, nestedReturn, and convexError", () => {
    for (const mode of [
      "args",
      "return",
      "nestedReturn",
      "convexError",
    ] as const) {
      const normalized = normalizeAndCloneConvexValue(
        { z: 1, a: 2, m: { d: 4, b: 3 } },
        mode,
      ) as Record<string, any>;
      expect(Object.keys(normalized)).toEqual(["a", "m", "z"]);
      expect(Object.keys(normalized.m)).toEqual(["b", "d"]);

      expect(() =>
        normalizeAndCloneConvexValue(
          { z: Symbol("z-err"), a: [undefined] },
          mode,
        ),
      ).toThrow(/present at path \.a\[0\]/);
    }
  });

  test("circular object with getter throws Circular reference with strictly 1 read and no RangeError loop", () => {
    let reads = 0;
    const a: Record<string, unknown> = {};
    Object.defineProperty(a, "self", {
      enumerable: true,
      get() {
        reads += 1;
        return a;
      },
    });
    expect(() => normalizeAndCloneConvexValue(a, "insert")).toThrow(
      /Circular reference/i,
    );
    expect(reads).toBe(1);

    let nestedReads = 0;
    const inner: Record<string, unknown> = {};
    Object.defineProperty(inner, "self", {
      enumerable: true,
      get() {
        nestedReads += 1;
        return inner;
      },
    });
    const outer = { child: inner };
    expect(() => normalizeAndCloneConvexValue(outer, "args")).toThrow(
      /Circular reference.*child\.self/i,
    );
    expect(nestedReads).toBe(1);
  });

  test("__proto__ own property is handled safely without prototype pollution or template corruption", () => {
    const withProto = Object.defineProperty({ a: 1 }, "__proto__", {
      value: { polluted: true },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const normalized = normalizeAndCloneConvexValue(
      withProto,
      "insert",
    ) as Record<string, unknown>;
    expect(Object.getPrototypeOf(normalized)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(normalized, "__proto__")).toBe(
      true,
    );
    expect((normalized as any).polluted).toBeUndefined();
    expect(
      Object.getOwnPropertyDescriptor(normalized, "__proto__")?.value,
    ).toEqual({ polluted: true });

    const clean = normalizeAndCloneConvexValue({ a: 2 }, "insert") as Record<
      string,
      unknown
    >;
    expect(Object.getPrototypeOf(clean)).toBe(Object.prototype);
    expect((clean as any).polluted).toBeUndefined();

    const db = new PersistentDatabase(null);
    db.startTransaction();
    const id = db.insert("things", withProto as any, 1000);
    const stored = db.get("things", id)!;
    expect(Object.getPrototypeOf(stored)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(stored, "__proto__")).toBe(
      true,
    );
    expect((stored as any).polluted).toBeUndefined();

    const patchWithProto = Object.defineProperty({ a: 10 }, "__proto__", {
      value: { updated: 1 },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    db.patch("things", id, patchWithProto as any);
    const afterPatch = db.get("things", id)!;
    expect(afterPatch.a).toBe(10);
    expect(
      Object.getOwnPropertyDescriptor(afterPatch, "__proto__")?.value,
    ).toEqual({ updated: 1 });
    db.commit(1n);
  });

  test("re-entrant getter calling t.mutation during db.insert preserves commitTs resolution and bytesWritten with and without schema", async () => {
    const api = anyApi as any;
    const mod = {
      noop: mutationGeneric({
        args: { tag: v.string(), count: v.number() },
        handler: async (_ctx, args) => args.tag,
      }),
    };

    const runScenario = async (withSchema: boolean) => {
      const schema = withSchema
        ? defineSchema({
            events: defineTable({
              meta: v.object({ ts: v.int64(), label: v.string() }),
              extra: v.object({ info: v.string() }),
            }),
          })
        : undefined;

      const t = convexTest(schema as any, {
        "./convex/_generated/api.js": async () => ({}),
        "./convex/m.js": async () => mod,
      });

      let pendingReEntrant: Promise<unknown> | null = null;
      try {
        const baseline = await t.mutation(async (ctx) => {
          const id = await ctx.db.insert("events", {
            meta: { ts: (ctx.db as any).vars.commitTs, label: "base" },
            extra: { info: "payload-text" },
          });
          const metrics = await (ctx as any).meta.getTransactionMetrics();
          return { id, bytesWritten: metrics.bytesWritten.used };
        });

        const reEntrant = await t.mutation(async (ctx) => {
          const doc = {
            meta: { ts: (ctx.db as any).vars.commitTs, label: "base" },
            extra: {
              get info() {
                pendingReEntrant = t.mutation(api.m.noop, {
                  tag: "inner-call",
                  count: 123,
                });
                return "payload-text";
              },
            },
          };
          const id = await ctx.db.insert("events", doc as any);
          const metrics = await (ctx as any).meta.getTransactionMetrics();
          return { id, bytesWritten: metrics.bytesWritten.used };
        });

        expect(pendingReEntrant).not.toBeNull();
        await pendingReEntrant;

        const storedBase = await t.query((ctx) => ctx.db.get(baseline.id));
        const storedReEntrant = await t.query((ctx) => ctx.db.get(reEntrant.id));

        expect(typeof storedBase?.meta.ts).toBe("bigint");
        expect(typeof storedReEntrant?.meta.ts).toBe("bigint");
        expect(storedReEntrant?.extra).toEqual({ info: "payload-text" });
        expect(reEntrant.bytesWritten).toBe(baseline.bytesWritten);
      } finally {
        t.dispose();
      }
    };

    await runScenario(true);
    await runScenario(false);
  });

  test("nested-object getters are invoked strictly once across insert, replace, and patch error and fallback paths", async () => {
    const schema = defineSchema({
      items: defineTable({
        nested: v.object({ x: v.number() }),
        extra: v.optional(v.number()),
        sibling: v.optional(v.object({ ts: v.int64() })),
      }),
    });

    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
    });

    try {
      const seedId = await t.mutation(async (ctx) => {
        return await ctx.db.insert("items", { nested: { x: 0 } });
      });

      let insertThrowColdReads = 0;
      await expect(
        t.mutation(async (ctx) => {
          await ctx.db.insert("items", {
            nested: {
              get x(): number {
                insertThrowColdReads += 1;
                throw new Error("boom");
              },
            },
            extra: 1,
          });
        }),
      ).rejects.toThrow("boom");
      expect(insertThrowColdReads).toBe(1);

      let insertThrowWarmReads = 0;
      await expect(
        t.mutation(async (ctx) => {
          await ctx.db.insert("items", {
            nested: {
              get x(): number {
                insertThrowWarmReads += 1;
                throw new Error("boom");
              },
            },
          });
        }),
      ).rejects.toThrow("boom");
      expect(insertThrowWarmReads).toBe(1);

      let replaceThrowReads = 0;
      await expect(
        t.mutation(async (ctx) => {
          await ctx.db.replace(seedId, {
            nested: {
              get x(): number {
                replaceThrowReads += 1;
                throw new Error("boom");
              },
            },
          });
        }),
      ).rejects.toThrow("boom");
      expect(replaceThrowReads).toBe(1);

      let patchThrowReads = 0;
      await expect(
        t.mutation(async (ctx) => {
          await ctx.db.patch(seedId, {
            nested: {
              get x(): number {
                patchThrowReads += 1;
                throw new Error("boom");
              },
            },
          });
        }),
      ).rejects.toThrow("boom");
      expect(patchThrowReads).toBe(1);

      let insertSchemaColdReads = 0;
      await expect(
        t.mutation(async (ctx) => {
          await ctx.db.insert("items", {
            nested: {
              get x(): any {
                insertSchemaColdReads += 1;
                return "not-a-number";
              },
            },
            extra: 2,
          });
        }),
      ).rejects.toThrow(/Validator error/i);
      expect(insertSchemaColdReads).toBe(1);

      let insertSchemaWarmReads = 0;
      await expect(
        t.mutation(async (ctx) => {
          await ctx.db.insert("items", {
            nested: {
              get x(): any {
                insertSchemaWarmReads += 1;
                return "not-a-number";
              },
            },
          });
        }),
      ).rejects.toThrow(/Validator error/i);
      expect(insertSchemaWarmReads).toBe(1);

      let replaceSchemaReads = 0;
      await expect(
        t.mutation(async (ctx) => {
          await ctx.db.replace(seedId, {
            nested: {
              get x(): any {
                replaceSchemaReads += 1;
                return "not-a-number";
              },
            },
          });
        }),
      ).rejects.toThrow(/Validator error/i);
      expect(replaceSchemaReads).toBe(1);

      let patchSchemaReads = 0;
      await expect(
        t.mutation(async (ctx) => {
          await ctx.db.patch(seedId, {
            nested: {
              get x(): any {
                patchSchemaReads += 1;
                return "not-a-number";
              },
            },
          });
        }),
      ).rejects.toThrow(/Validator error/i);
      expect(patchSchemaReads).toBe(1);

      let patchNewFieldReads = 0;
      await t.mutation(async (ctx) => {
        await ctx.db.patch(seedId, {
          nested: {
            get x() {
              patchNewFieldReads += 1;
              return patchNewFieldReads;
            },
          },
          extra: 99,
        });
      });
      expect(patchNewFieldReads).toBe(1);
      const afterPatchNewField = await t.query((ctx) => ctx.db.get(seedId));
      expect(afterPatchNewField?.nested).toEqual({ x: 1 });
      expect(afterPatchNewField?.extra).toBe(99);

      let patchDeleteFieldReads = 0;
      await t.mutation(async (ctx) => {
        await ctx.db.patch(seedId, {
          nested: {
            get x() {
              patchDeleteFieldReads += 1;
              return patchDeleteFieldReads;
            },
          },
          extra: undefined,
        });
      });
      expect(patchDeleteFieldReads).toBe(1);
      const afterPatchDelete = await t.query((ctx) => ctx.db.get(seedId));
      expect(afterPatchDelete?.nested).toEqual({ x: 1 });
      expect(afterPatchDelete?.extra).toBeUndefined();

      let insertCommitTsColdReads = 0;
      const insertedColdId = await t.mutation(async (ctx) => {
        return await ctx.db.insert("items", {
          nested: {
            get x() {
              insertCommitTsColdReads += 1;
              return insertCommitTsColdReads;
            },
          },
          sibling: { ts: (ctx.db as any).vars.commitTs },
        });
      });
      expect(insertCommitTsColdReads).toBe(1);
      const insertedColdDoc = await t.query((ctx) => ctx.db.get(insertedColdId));
      expect(insertedColdDoc?.nested).toEqual({ x: 1 });
      expect(typeof insertedColdDoc?.sibling?.ts).toBe("bigint");

      let insertCommitTsWarmReads = 0;
      const insertedWarmId = await t.mutation(async (ctx) => {
        return await ctx.db.insert("items", {
          nested: {
            get x() {
              insertCommitTsWarmReads += 1;
              return insertCommitTsWarmReads;
            },
          },
          sibling: { ts: (ctx.db as any).vars.commitTs },
        });
      });
      expect(insertCommitTsWarmReads).toBe(1);
      const insertedWarmDoc = await t.query((ctx) => ctx.db.get(insertedWarmId));
      expect(insertedWarmDoc?.nested).toEqual({ x: 1 });
      expect(typeof insertedWarmDoc?.sibling?.ts).toBe("bigint");

      let replaceCommitTsReads = 0;
      await t.mutation(async (ctx) => {
        await ctx.db.replace(seedId, {
          nested: {
            get x() {
              replaceCommitTsReads += 1;
              return replaceCommitTsReads;
            },
          },
          sibling: { ts: (ctx.db as any).vars.commitTs },
        });
      });
      expect(replaceCommitTsReads).toBe(1);
      const replacedDoc = await t.query((ctx) => ctx.db.get(seedId));
      expect(replacedDoc?.nested).toEqual({ x: 1 });
      expect(typeof replacedDoc?.sibling?.ts).toBe("bigint");

      let patchCommitTsReads = 0;
      await t.mutation(async (ctx) => {
        await ctx.db.patch(seedId, {
          nested: {
            get x() {
              patchCommitTsReads += 1;
              return patchCommitTsReads;
            },
          },
          sibling: { ts: (ctx.db as any).vars.commitTs },
        });
      });
      expect(patchCommitTsReads).toBe(1);
      const patchedCommitDoc = await t.query((ctx) => ctx.db.get(seedId));
      expect(patchedCommitDoc?.nested).toEqual({ x: 1 });
      expect(typeof patchedCommitDoc?.sibling?.ts).toBe("bigint");

      await expect(
        t.mutation(async (ctx) => {
          await ctx.db.insert("items", {
            nested: { x: Symbol("bad") as any },
          });
        }),
      ).rejects.toThrow(/present at path \.nested\.x in original object/);

      const idBeforeThrow = await t.mutation(async (ctx) => {
        return await ctx.db.insert("items", { nested: { x: 10 } });
      });
      await expect(
        t.mutation(async (ctx) => {
          await ctx.db.insert("items", {
            nested: {
              get x(): number {
                throw new Error("nested-fail-no-id");
              },
            },
          });
        }),
      ).rejects.toThrow("nested-fail-no-id");
      const idAfterThrow = await t.mutation(async (ctx) => {
        return await ctx.db.insert("items", { nested: { x: 11 } });
      });
      const numBefore = Number(
        idBeforeThrow.slice(0, idBeforeThrow.indexOf("items")),
      );
      const numAfter = Number(
        idAfterThrow.slice(0, idAfterThrow.indexOf("items")),
      );
      expect(numAfter).toBe(numBefore + 1);
    } finally {
      t.dispose();
    }
  });
});

describe("surrogate-exact utf8ByteLength with and without globalThis.Buffer", () => {
  test("long strings (>48 chars) with lone surrogates, reversed pairs, astral emoji, and 2/3-byte UTF-8 match with Buffer present and Buffer undefined", async () => {
    const samples = [
      "a".repeat(50) + "\ud800" + "b".repeat(10),
      "a".repeat(50) + "\udc00" + "b".repeat(10),
      "a".repeat(50) + "\udc00\ud800" + "b".repeat(10),
      "a".repeat(55) + "\ud800",
      "a".repeat(55) + "\udc00",
      "a".repeat(50) + "\ud83d\ude00\ud83d\ude80\u{10FFFF}" + "b".repeat(10),
      "a".repeat(50) + "\u00e9\u07ff".repeat(10),
      "a".repeat(50) + "\u0800\u4e2d\uffff".repeat(10),
      "\ud800\ud800\udc00\udc00\ud83d\ude00\u00e9\u4e2d".repeat(12),
    ];

    const encoder = new TextEncoder();
    const expectedLengths = samples.map((s) => encoder.encode(s).byteLength);

    for (let i = 0; i < samples.length; i++) {
      expect(utf8ByteLength(samples[i]!)).toBe(expectedLengths[i]);
    }

    const g = globalThis as { Buffer?: unknown };
    const hadBuffer = Object.prototype.hasOwnProperty.call(g, "Buffer");
    const origBufferDesc = Object.getOwnPropertyDescriptor(g, "Buffer");
    try {
      Object.defineProperty(g, "Buffer", {
        value: undefined,
        writable: true,
        configurable: true,
      });
      for (let i = 0; i < samples.length; i++) {
        expect(utf8ByteLength(samples[i]!)).toBe(expectedLengths[i]);
      }
    } finally {
      if (hadBuffer && origBufferDesc !== undefined) {
        Object.defineProperty(g, "Buffer", origBufferDesc);
      } else {
        delete g.Buffer;
      }
    }
  });
});

describe("write pipeline edge cases, getters, errors, and retention bounds", () => {
  test("circular writes on captured fallback report .self path and read getters once", async () => {
    const t = convexTest(undefined, {
      "./convex/_generated/api.js": async () => ({}),
    });
    try {
      await t.run(async (ctx) => {
        let insertHits = 0;
        const o: any = { n: 3n };
        o.self = o;
        Object.defineProperty(o, "x", {
          enumerable: true,
          get() {
            insertHits += 1;
            return 1;
          },
        });
        await expect(ctx.db.insert("u", o)).rejects.toThrow(
          /Circular reference detected in Convex value at path \.self\./,
        );
        expect(insertHits).toBe(1);

        const id = await ctx.db.insert("u", { a: 1 });

        let patchHits = 0;
        const p: any = { n: 1 };
        p.self = p;
        Object.defineProperty(p, "x", {
          enumerable: true,
          get() {
            patchHits += 1;
            return 2;
          },
        });
        await expect(ctx.db.patch(id, p)).rejects.toThrow(
          /Circular reference detected in Convex value at path \.self\./,
        );
        expect(patchHits).toBe(1);

        const pNested: any = { b: {} };
        pNested.b.up = pNested;
        await expect(ctx.db.patch(id, pNested)).rejects.toThrow(
          /Circular reference detected in Convex value at path \.b\.up\./,
        );

        const pArr: any = {};
        pArr.self = [pArr];
        await expect(ctx.db.patch(id, pArr)).rejects.toThrow(
          /Circular reference detected in Convex value at path \.self\[0\]\./,
        );

        let replaceHits = 0;
        const r: any = { n: 3n };
        r.self = r;
        Object.defineProperty(r, "x", {
          enumerable: true,
          get() {
            replaceHits += 1;
            return 3;
          },
        });
        await expect(ctx.db.replace(id, r)).rejects.toThrow(
          /Circular reference detected in Convex value at path \.self\./,
        );
        expect(replaceHits).toBe(1);
      });
    } finally {
      t.dispose();
    }
  });

  test("insert and replace unsupported-value errors preserve unnormalized sibling in original object", async () => {
    const t = convexTest(undefined, {
      "./convex/_generated/api.js": async () => ({}),
    });
    try {
      await t.run(async (ctx) => {
        await expect(
          ctx.db.insert("u", { a: { z: 1, b: undefined }, c: /x/ } as any),
        ).rejects.toThrow(
          /original object \{"a":\{"z":1,"b":"undefined"\},"c":\{\}\}/,
        );

        await expect(
          ctx.db.insert("u", { a: { z: 1, b: 2 }, c: /x/ } as any),
        ).rejects.toThrow(/original object \{"a":\{"z":1,"b":2\},"c":\{\}\}/);

        const id = await ctx.db.insert("u", { ok: true });
        await expect(
          ctx.db.replace(id, { a: { z: 1, b: undefined }, c: /x/ } as any),
        ).rejects.toThrow(
          /original object \{"a":\{"z":1,"b":"undefined"\},"c":\{\}\}/,
        );
      });
    } finally {
      t.dispose();
    }
  });

  test("getter mutating or deleting target document during patch or replace is respected", async () => {
    const schema = defineSchema({
      u: defineTable({
        a: v.number(),
        b: v.optional(v.number()),
        nested: v.optional(v.object({ v: v.number() })),
      }).index("by_b", ["b"]),
    });
    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
    });
    try {
      await t.run(async (ctx) => {
        const id1 = await ctx.db.insert("u", { a: 1, b: 2 });
        await ctx.db.patch(id1, {
          get a() {
            void ctx.db.patch(id1, { b: 99 });
            return 3;
          },
        });
        const d1 = await ctx.db.get(id1);
        expect(d1?.a).toBe(3);
        expect(d1?.b).toBe(99);

        const id2 = await ctx.db.insert("u", { a: 1, b: 2 });
        await ctx.db.patch(id2, {
          get a() {
            void ctx.db.patch(id2, { b: undefined });
            return 4;
          },
        });
        const d2 = await ctx.db.get(id2);
        expect(d2?.a).toBe(4);
        expect(d2?.b).toBeUndefined();

        const id3 = await ctx.db.insert("u", { a: 1, b: 2 });
        await expect(
          ctx.db.patch(id3, {
            get a() {
              void ctx.db.delete(id3);
              return 5;
            },
          }),
        ).rejects.toThrow(/Patch on non-existent document/);
        expect(await ctx.db.get(id3)).toBeNull();

        const id4 = await ctx.db.insert("u", { a: 1, b: 2 });
        await ctx.db.patch(id4, {
          nested: {
            get v() {
              void ctx.db.patch(id4, { b: 77 });
              return 10;
            },
          },
        });
        const d4 = await ctx.db.get(id4);
        expect(d4?.nested).toEqual({ v: 10 });
        expect(d4?.b).toBe(77);

        const id5 = await ctx.db.insert("u", { a: 1, b: 2 });
        await expect(
          ctx.db.replace(id5, {
            get a() {
              void ctx.db.delete(id5);
              return 6;
            },
          }),
        ).rejects.toThrow(/Replace on non-existent document/);
        expect(await ctx.db.get(id5)).toBeNull();

        const id6 = await ctx.db.insert("u", { a: 1, b: 2 });
        await ctx.db.replace(id6, {
          get a() {
            void ctx.db.patch(id6, { b: 88 });
            return 7;
          },
          b: 12,
        });
        const byB88 = await ctx.db
          .query("u")
          .withIndex("by_b", (q) => q.eq("b", 88))
          .collect();
        const byB12 = await ctx.db
          .query("u")
          .withIndex("by_b", (q) => q.eq("b", 12))
          .collect();
        expect(byB88).toEqual([]);
        expect(byB12.map((r) => r.a)).toEqual([7]);
      });
    } finally {
      t.dispose();
    }
  });

  test("scheduler runAfter/runAt read arg getters once and arg getter throws are never swallowed", async () => {
    const mod = {
      echo: mutationGeneric({
        args: { x: v.number() },
        handler: async (_ctx, args) => args,
      }),
      callNested: mutationGeneric({
        args: {},
        handler: async (ctx) => {
          let hits = 0;
          const bad = {
            get x() {
              if (++hits === 1) {
                throw new Error("nested first read fails");
              }
              return hits;
            },
          };
          await (ctx as any).runMutation((anyApi as any).f.echo, bad);
        },
      }),
    };
    const t = convexTest(undefined, {
      "./convex/_generated/api.js": async () => ({}),
      "./convex/f.js": async () => mod,
    });
    try {
      const scheduledArgs = await t.run(async (ctx) => {
        let h1 = 0;
        const id1 = await ctx.scheduler.runAfter(1e6, (anyApi as any).f.echo, {
          get x() {
            return ++h1;
          },
        });
        let h2 = 0;
        const id2 = await ctx.scheduler.runAt(
          Date.now() + 1e6,
          (anyApi as any).f.echo,
          {
            get x() {
              return ++h2;
            },
          },
        );
        const doc1 = await ctx.db.system.get(id1);
        const doc2 = await ctx.db.system.get(id2);
        return { h1, h2, args1: doc1?.args, args2: doc2?.args };
      });
      expect(scheduledArgs.h1).toBe(1);
      expect(scheduledArgs.h2).toBe(1);
      expect(scheduledArgs.args1).toEqual([{ x: 1 }]);
      expect(scheduledArgs.args2).toEqual([{ x: 1 }]);

      let topHits = 0;
      const topArgs = {
        get x() {
          if (++topHits === 1) {
            throw new Error("first read fails");
          }
          return topHits;
        },
      };
      await expect(
        t.mutation((anyApi as any).f.echo, topArgs),
      ).rejects.toThrow("first read fails");
      expect(topHits).toBe(1);

      await expect(
        t.mutation((anyApi as any).f.callNested, {}),
      ).rejects.toThrow("nested first read fails");

      let actionSchedHits = 0;
      await expect(
        t.action(async (ctx) => {
          await ctx.scheduler.runAfter(1e6, (anyApi as any).f.echo, {
            get x() {
              if (++actionSchedHits === 1) {
                throw new Error("action scheduler getter fails");
              }
              return actionSchedHits;
            },
          });
        }),
      ).rejects.toThrow("action scheduler getter fails");
      expect(actionSchedHits).toBe(1);
    } finally {
      t.dispose();
    }
  });

  test("internNestedKeys caps key count/chars and sharedScratchKeys stays clean after wide objects", async () => {
    const shortA = internNestedKeys(["a", "b"]);
    const shortB = internNestedKeys(["a", "b"]);
    expect(shortA).toBe(shortB);

    const manyKeys = Array.from({ length: 17 }, (_, i) => `k${i}`);
    const manyA = internNestedKeys(manyKeys);
    const manyB = internNestedKeys(manyKeys);
    expect(manyA).not.toBe(manyB);
    expect(manyA).toEqual(manyKeys);

    const longKeys = ["x".repeat(257)];
    const longA = internNestedKeys(longKeys);
    const longB = internNestedKeys(longKeys);
    expect(longA).not.toBe(longB);
    expect(longA).toEqual(longKeys);

    const wide: Record<string, number> = {};
    for (let i = 0; i < 200; i++) {
      wide[`wide_${i}`] = i;
    }
    const normalizedWide = normalizeAndCloneConvexValue(wide, "args") as Record<
      string,
      number
    >;
    expect(Object.keys(normalizedWide)).toHaveLength(200);
    expect(normalizedWide.wide_0).toBe(0);
    expect(normalizedWide.wide_199).toBe(199);

    const throwingWide: Record<string, unknown> = {};
    for (let i = 0; i < 100; i++) {
      throwingWide[`k_${i}`] = i;
    }
    Object.defineProperty(throwingWide, "boom", {
      enumerable: true,
      get() {
        throw new Error("wide getter boom");
      },
    });
    expect(() => normalizeAndCloneConvexValue(throwingWide, "args")).toThrow(
      "wide getter boom",
    );
    expect(normalizeAndCloneConvexValue({ ok: 1 }, "args")).toEqual({ ok: 1 });

    const t = convexTest(undefined, {
      "./convex/_generated/api.js": async () => ({}),
    });
    try {
      await t.run(async (ctx) => {
        const oversize: Record<string, unknown> = {
          nestedOversizeKey: { a: 1 },
          payload: "z".repeat(1024 * 1024 + 16),
        };
        await expect(ctx.db.insert("big", oversize)).rejects.toThrow(
          /Value is too large/,
        );
      });
    } finally {
      t.dispose();
    }

    const strictSchema = defineSchema({
      strict: defineTable({ mustExist: v.string() }),
    });
    const tStrict = convexTest(strictSchema, {
      "./convex/_generated/api.js": async () => ({}),
    });
    try {
      await tStrict.run(async (ctx) => {
        const validId = await ctx.db.insert("strict", { mustExist: "ok" });
        const badNested: Record<string, unknown> = {
          nestedA: { x: 1 },
          nestedB: { y: 2 },
        };
        await expect(
          ctx.db.insert("strict", badNested as any),
        ).rejects.toThrow();
        expect(lastNormalizeMeta.nestedKeys).toBeNull();

        await expect(
          ctx.db.replace(validId, badNested as any),
        ).rejects.toThrow();
        expect(lastNormalizeMeta.nestedKeys).toBeNull();
      });
    } finally {
      tStrict.dispose();
    }
  });

  test("packSizeAndSlot round-trips across 1 MiB, 16 MiB Smi boundary, 32 MiB, and oversized system docs", () => {
    const sizes = [
      0,
      1,
      1024,
      (1 << 20) + 123,
      (16 << 20) - 1,
      16 << 20,
      0x1ffffff,
      0x2000000,
      (64 << 20) + 777,
      100_000_000_000,
    ];
    for (const size of sizes) {
      for (const slot of [0, 1, 15, 31, 62, 63]) {
        const packed = packSizeAndSlot(size, slot);
        expect(unpackEntrySize(packed)).toBe(size);
        expect(unpackEntrySlot(packed)).toBe(slot);
      }
    }

    const db = new PersistentDatabase(null, "");
    db.startTransaction(false);
    const over1MiB = "a".repeat((1 << 20) + 1024);
    const id1 = db.insert("_sys_large", { payload: over1MiB }, 1000);
    const over16MiB = "b".repeat((16 << 20) + 1024);
    const id16 = db.insert("_sys_large", { payload: over16MiB }, 1001);
    db.commit(1000n);

    const doc1 = db.get("_sys_large", id1)!;
    const doc16 = db.get("_sys_large", id16)!;
    expect(db.getStoredDocSize("_sys_large", id1)).toBe(
      computeConvexValueSize(doc1),
    );
    expect(db.getStoredDocSize("_sys_large", id16)).toBe(
      computeConvexValueSize(doc16),
    );
    expect((doc1.payload as string).length).toBe((1 << 20) + 1024);
    expect((doc16.payload as string).length).toBe((16 << 20) + 1024);
  });

  test("throwing Symbol getter on returned object is never invoked", async () => {
    const schema = defineSchema({
      items: defineTable({ name: v.string(), count: v.number() }),
    });
    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
    });
    try {
      const id = await t.run((ctx) =>
        ctx.db.insert("items", { name: "alpha", count: 1 }),
      );
      let symCalls = 0;
      const sym = Symbol("boom");

      const returnedDbDoc = await t.query(async (ctx) => {
        const doc = (await ctx.db.get(id)) as Record<PropertyKey, unknown>;
        Object.defineProperty(doc, sym, {
          enumerable: true,
          get() {
            symCalls += 1;
            throw new Error("symbol getter must not run");
          },
        });
        return doc;
      });
      expect(symCalls).toBe(0);
      expect(returnedDbDoc.name).toBe("alpha");
      expect(returnedDbDoc.count).toBe(1);

      const returnedPlain = await t.query(async () => {
        const obj: Record<PropertyKey, unknown> = { a: 1, b: "ok" };
        Object.defineProperty(obj, sym, {
          enumerable: true,
          get() {
            symCalls += 1;
            throw new Error("symbol getter must not run");
          },
        });
        return obj;
      });
      expect(symCalls).toBe(0);
      expect(returnedPlain).toEqual({ a: 1, b: "ok" });
    } finally {
      t.dispose();
    }
  });

  test("prefix-bucketed index build preserves exact UTF-8 surrogate vs PUA order and 2-field edge cases", async () => {
    const longTable = "table_name_longer_than_twenty_seven_chars";
    const schema = defineSchema({
      unicodeRows: defineTable({
        tag: v.string(),
        rank: v.any(),
        seq: v.number(),
      })
        .index("by_tag", ["tag"])
        .index("by_tag_rank", ["tag", "rank"]),
      [longTable]: defineTable({
        tag: v.string(),
        seq: v.number(),
      }).index("by_tag", ["tag"]),
    });
    const t = convexTest(schema, {
      "./convex/_generated/api.js": async () => ({}),
    });
    try {
      await t.run(async (ctx) => {
        for (let i = 0; i < 40; i++) {
          const tag = i % 2 === 0 ? "😀" : "\uE000";
          const rank = i % 5 === 0 ? 10 : i % 5 === 1 ? -5 : 10 - (i % 5);
          await ctx.db.insert("unicodeRows", { tag, rank, seq: i });
        }
        for (let i = 0; i < 40; i++) {
          await ctx.db.insert(longTable, {
            tag: i % 2 === 0 ? "😀" : "\uE000",
            seq: i,
          });
        }
      });

      const byTag = await t.query((ctx) =>
        ctx.db.query("unicodeRows").withIndex("by_tag").collect(),
      );
      expect(byTag).toHaveLength(40);
      expect(byTag.slice(0, 20).every((r) => r.tag === "\uE000")).toBe(true);
      expect(byTag.slice(20).every((r) => r.tag === "😀")).toBe(true);
      for (let i = 1; i < 20; i++) {
        expect(byTag[i - 1]!.seq).toBeLessThan(byTag[i]!.seq);
      }
      for (let i = 21; i < 40; i++) {
        expect(byTag[i - 1]!.seq).toBeLessThan(byTag[i]!.seq);
      }

      const puaLookup = await t.query((ctx) =>
        ctx.db
          .query("unicodeRows")
          .withIndex("by_tag", (q) => q.eq("tag", "\uE000"))
          .collect(),
      );
      expect(puaLookup).toHaveLength(20);
      const emojiLookup = await t.query((ctx) =>
        ctx.db
          .query("unicodeRows")
          .withIndex("by_tag", (q) => q.eq("tag", "😀"))
          .collect(),
      );
      expect(emojiLookup).toHaveLength(20);

      const byTagRank = await t.query((ctx) =>
        ctx.db.query("unicodeRows").withIndex("by_tag_rank").collect(),
      );
      expect(byTagRank).toHaveLength(40);
      for (let i = 1; i < byTagRank.length; i++) {
        const prev = byTagRank[i - 1]!;
        const cur = byTagRank[i]!;
        const cmp = compareKeyTuples(
          [prev.tag, prev.rank, prev._creationTime, prev._id],
          [cur.tag, cur.rank, cur._creationTime, cur._id],
        );
        expect(cmp).toBeLessThan(0);
      }

      await t.run(async (ctx) => {
        await ctx.db.insert("unicodeRows", { tag: "\uE000", rank: -0, seq: 100 });
        await ctx.db.insert("unicodeRows", { tag: "\uE000", rank: 0, seq: 101 });
        await ctx.db.insert("unicodeRows", { tag: "\uE000", rank: Number.NaN, seq: 102 });
        await ctx.db.insert("unicodeRows", { tag: "😀", rank: "str", seq: 103 });
      });

      const snap = t.snapshot();
      const fork = snap.fork();
      try {
        const mixed = await fork.query((ctx) =>
          ctx.db.query("unicodeRows").withIndex("by_tag_rank").collect(),
        );
        expect(mixed).toHaveLength(44);
        for (let i = 1; i < mixed.length; i++) {
          const prev = mixed[i - 1]!;
          const cur = mixed[i]!;
          const cmp = compareKeyTuples(
            [prev.tag, prev.rank, prev._creationTime, prev._id],
            [cur.tag, cur.rank, cur._creationTime, cur._id],
          );
          expect(cmp).toBeLessThan(0);
        }
      } finally {
        fork.dispose();
      }

      const longRows = await t.query((ctx) =>
        ctx.db.query(longTable).withIndex("by_tag").collect(),
      );
      expect(longRows).toHaveLength(40);
      expect(longRows.slice(0, 20).every((r) => r.tag === "\uE000")).toBe(true);
      expect(longRows.slice(20).every((r) => r.tag === "😀")).toBe(true);
    } finally {
      t.dispose();
    }
  });
});
