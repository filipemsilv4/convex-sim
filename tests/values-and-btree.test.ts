import { describe, expect, test } from "vitest";
import {
  compareValues as convexCompareValues,
  getConvexSize as convexGetConvexSize,
  type Value,
} from "convex/values";
import {
  commitTsPlaceholderSingleton,
  compareValues,
  computeConvexValueSize,
  evaluateFieldPath,
  normalizeAndCloneConvexValue,
} from "../src/engine/values.js";
import { compileValidator } from "../src/engine/validators.js";
import { PersistentBTree } from "../src/engine/btree.js";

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
});
