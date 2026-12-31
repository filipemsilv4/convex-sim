import {
  convexToJson,
  jsonToConvex,
  type JSONValue,
  type Value,
} from "convex/values";
import {
  RawMap,
  RawMath,
  RawSet,
  hasEnumerableObjectProtoKeys,
  isArrayBuffer,
  rawDefineProperty,
  rawGetPrototypeOf,
  rawHasOwn,
  rawIsArray,
  rawKeys,
  rawObjectIs,
  rawObjectProto,
} from "./intrinsics.js";
import type { DocEntry, NormalizeMode, StoredDocument } from "./types.js";

export { isArrayBuffer };

const MIN_INT64 = -9223372036854775808n;
const MAX_COMMIT_TS = 9223372036854775807n;

export const KEY_MIN_SENTINEL: unique symbol = Symbol("convex-sim.keyMin");
export const KEY_MAX_SENTINEL: unique symbol = Symbol("convex-sim.keyMax");

export type IndexKeyElement =
  | Value
  | undefined
  | typeof KEY_MIN_SENTINEL
  | typeof KEY_MAX_SENTINEL;

export const commitTsPlaceholderSingleton: unknown = (() => {
  try {
    return jsonToConvex({ $commitTs: null } as unknown as JSONValue);
  } catch {
    return undefined;
  }
})();

export function isCommitTsPlaceholder(value: unknown): boolean {
  if (value === undefined || value === null || typeof value !== "object") {
    return false;
  }
  if (
    commitTsPlaceholderSingleton !== undefined &&
    value === commitTsPlaceholderSingleton
  ) {
    return true;
  }
  const proto = rawGetPrototypeOf(value) as {
    constructor?: { name?: string };
  } | null;
  return proto?.constructor?.name === "CommitTsPlaceholder";
}

export function isSimpleObject(
  value: unknown,
): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const prototype = rawGetPrototypeOf(value) as {
    constructor?: { name?: string };
  } | null;
  return (
    prototype === rawObjectProto ||
    prototype === null ||
    prototype?.constructor?.name === "Object"
  );
}

const nanBuf = new ArrayBuffer(8);
const nanView = new DataView(nanBuf);

function compareUTF8Slow(a: string, b: string): number {
  const aLen = a.length;
  const bLen = b.length;
  const minLen = aLen < bLen ? aLen : bLen;
  for (let i = 0; i < minLen; ) {
    const aCp = a.codePointAt(i)!;
    const bCp = b.codePointAt(i)!;
    if (aCp !== bCp) {
      return aCp - bCp;
    }
    i += aCp > 0xffff ? 2 : 1;
  }
  return aLen - bLen;
}

export function compareStrings(a: string, b: string): number {
  if (a === b) return 0;
  const aLen = a.length;
  const bLen = b.length;
  const minLen = aLen < bLen ? aLen : bLen;
  for (let i = 0; i < minLen; i++) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(i);
    if (ca !== cb) {
      if (ca < 0xd800 && cb < 0xd800) {
        return ca < cb ? -1 : 1;
      }
      const cmp = compareUTF8Slow(a, b);
      return cmp < 0 ? -1 : cmp > 0 ? 1 : 0;
    }
  }
  return aLen < bLen ? -1 : 1;
}

function compareNumbersWithNaN(v1: number, v2: number): number {
  nanView.setFloat64(0, v1, true);
  const v1Bits = nanView.getBigInt64(0, true);
  nanView.setFloat64(0, v2, true);
  const v2Bits = nanView.getBigInt64(0, true);
  const v1Sign = (v1Bits & -9223372036854775808n) !== 0n;
  const v2Sign = (v2Bits & -9223372036854775808n) !== 0n;
  const v1NaN = Number.isNaN(v1);
  const v2NaN = Number.isNaN(v2);
  if (v1NaN !== v2NaN) {
    if (v1NaN) {
      return v1Sign ? -1 : 1;
    }
    return v2Sign ? 1 : -1;
  }
  if (v1Sign !== v2Sign) {
    return v1Sign ? -1 : 1;
  }
  return v1Bits < v2Bits ? -1 : v1Bits === v2Bits ? 0 : 1;
}

function compareNumbers(a: number, b: number): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  if (a === b) {
    if (a === 0) {
      const aNeg = rawObjectIs(a, -0);
      const bNeg = rawObjectIs(b, -0);
      return aNeg === bNeg ? 0 : aNeg ? -1 : 1;
    }
    return 0;
  }
  return compareNumbersWithNaN(a, b);
}

function valueTypeTag(v: unknown): number {
  if (v === undefined) return 0;
  if (v === null) return 1;
  const t = typeof v;
  if (t === "bigint") return 2;
  if (t === "number") return 3;
  if (t === "boolean") return 4;
  if (t === "string") return 5;
  if (isCommitTsPlaceholder(v)) return 2;
  if (isArrayBuffer(v)) return 6;
  if (rawIsArray(v)) return 7;
  return 9;
}

export function compareValues(
  a: IndexKeyElement,
  b: IndexKeyElement,
): number {
  if (a === b) {
    if (typeof a === "number" && a === 0) {
      const aNeg = rawObjectIs(a, -0);
      const bNeg = rawObjectIs(b, -0);
      return aNeg === bNeg ? 0 : aNeg ? -1 : 1;
    }
    return 0;
  }

  if (a === KEY_MIN_SENTINEL || b === KEY_MAX_SENTINEL) return -1;
  if (a === KEY_MAX_SENTINEL || b === KEY_MIN_SENTINEL) return 1;

  if (typeof a === "string" && typeof b === "string") {
    return compareStrings(a, b);
  }
  if (typeof a === "number" && typeof b === "number") {
    return compareNumbers(a, b);
  }
  if (typeof a === "bigint" && typeof b === "bigint") {
    return a < b ? -1 : 1;
  }
  if (typeof a === "boolean" && typeof b === "boolean") {
    return a ? 1 : -1;
  }

  const tagA = valueTypeTag(a);
  const tagB = valueTypeTag(b);
  if (tagA !== tagB) {
    return tagA < tagB ? -1 : 1;
  }

  switch (tagA) {
    case 2: {
      const biA = typeof a === "bigint" ? a : MAX_COMMIT_TS;
      const biB = typeof b === "bigint" ? b : MAX_COMMIT_TS;
      return biA < biB ? -1 : biA > biB ? 1 : 0;
    }
    case 6: {
      const bytesA = new Uint8Array(a as ArrayBuffer);
      const bytesB = new Uint8Array(b as ArrayBuffer);
      const len = bytesA.length < bytesB.length ? bytesA.length : bytesB.length;
      for (let i = 0; i < len; i++) {
        const diff = bytesA[i]! - bytesB[i]!;
        if (diff !== 0) {
          return diff < 0 ? -1 : 1;
        }
      }
      return bytesA.length < bytesB.length
        ? -1
        : bytesA.length > bytesB.length
          ? 1
          : 0;
    }
    case 7: {
      const arrA = a as readonly Value[];
      const arrB = b as readonly Value[];
      const len = arrA.length < arrB.length ? arrA.length : arrB.length;
      for (let i = 0; i < len; i++) {
        const cmp = compareValues(arrA[i], arrB[i]);
        if (cmp !== 0) {
          return cmp;
        }
      }
      return arrA.length < arrB.length ? -1 : arrA.length > arrB.length ? 1 : 0;
    }
    default: {
      const objA = a as Record<string, Value>;
      const objB = b as Record<string, Value>;
      const keysA = rawKeys(objA);
      sortKeys(keysA);
      const keysB = rawKeys(objB);
      sortKeys(keysB);
      const len = keysA.length < keysB.length ? keysA.length : keysB.length;
      for (let i = 0; i < len; i++) {
        const kA = keysA[i]!;
        const kB = keysB[i]!;
        const keyCmp = compareStrings(kA, kB);
        if (keyCmp !== 0) {
          return keyCmp;
        }
        const valCmp = compareValues(objA[kA], objB[kB]);
        if (valCmp !== 0) {
          return valCmp;
        }
      }
      return keysA.length < keysB.length
        ? -1
        : keysA.length > keysB.length
          ? 1
          : 0;
    }
  }
}

export function compareKeyTuples(
  a: readonly IndexKeyElement[],
  b: readonly IndexKeyElement[],
): number {
  const len = a.length < b.length ? a.length : b.length;
  for (let i = 0; i < len; i++) {
    const va = a[i];
    const vb = b[i];
    if (va === vb) {
      if (typeof va === "number" && va === 0) {
        const aNeg = rawObjectIs(va, -0);
        const bNeg = rawObjectIs(vb, -0);
        if (aNeg !== bNeg) {
          return aNeg ? -1 : 1;
        }
      }
      continue;
    }
    if (
      typeof va === "number" &&
      typeof vb === "number" &&
      va === va &&
      vb === vb
    ) {
      return va < vb ? -1 : 1;
    }
    if (typeof va === "string" && typeof vb === "string") {
      const cmp = compareStrings(va, vb);
      if (cmp !== 0) {
        return cmp;
      }
      continue;
    }
    const cmp = compareValues(va, vb);
    if (cmp !== 0) {
      return cmp;
    }
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}

const MAX_IDENTIFIER_LEN = 1024;
const MAX_VALUE_FOR_ERROR_LEN = 16384;
const MAX_VALIDATED_KEYS = 4096;

const validatedKeySet = new RawSet<string>();

function isValidObjectFieldNameFast(k: string): boolean {
  if (validatedKeySet.has(k)) {
    return true;
  }
  const len = k.length;
  if (len > MAX_IDENTIFIER_LEN) {
    return false;
  }
  if (len > 0 && k.charCodeAt(0) === 36) {
    return false;
  }
  for (let i = 0; i < len; i++) {
    const charCode = k.charCodeAt(i);
    if (charCode < 32 || charCode >= 127) {
      return false;
    }
  }
  if (validatedKeySet.size < MAX_VALIDATED_KEYS) {
    validatedKeySet.add(k);
  }
  return true;
}

function validateObjectFieldName(k: string): void {
  if (isValidObjectFieldNameFast(k)) {
    return;
  }
  const len = k.length;
  if (len > MAX_IDENTIFIER_LEN) {
    throw new Error(
      `Field name ${k} exceeds maximum field name length ${MAX_IDENTIFIER_LEN}.`,
    );
  }
  if (len > 0 && k.charCodeAt(0) === 36) {
    throw new Error(`Field name ${k} starts with a '$', which is reserved.`);
  }
  for (let i = 0; i < len; i++) {
    const charCode = k.charCodeAt(i);
    if (charCode < 32 || charCode >= 127) {
      throw new Error(
        `Field name ${k} has invalid character '${k[i]}': Field names can only contain non-control ASCII characters`,
      );
    }
  }
}

export function setOwnProp(
  obj: Record<string, unknown>,
  key: string,
  val: unknown,
): void {
  if (key === "__proto__") {
    rawDefineProperty(obj, "__proto__", {
      value: val,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    obj[key] = val;
  }
}

export function sortKeys(keys: string[]): void {
  const len = keys.length;
  if (len <= 1) {
    return;
  }
  let sorted = true;
  for (let i = 1; i < len; i++) {
    if (keys[i - 1]! > keys[i]!) {
      sorted = false;
      break;
    }
  }
  if (sorted) {
    return;
  }
  if (len <= 16) {
    for (let i = 1; i < len; i++) {
      const cur = keys[i]!;
      let j = i - 1;
      while (j >= 0 && keys[j]! > cur) {
        keys[j + 1] = keys[j]!;
        j--;
      }
      keys[j + 1] = cur;
    }
  } else {
    keys.sort();
  }
}

const parseJson = JSON.parse;
const stringifyJson = JSON.stringify;

const MAX_SHAPE_NODES = 2048;
const MAX_SHAPE_KEYS = 128;

export const OVERFLOW_CLONE_SLOT = 63;

export function packSizeAndSlot(size: number, slot: number): number {
  return size <= 0x1ffffff ? (size << 6) | slot : size * 64 + slot;
}

export function unpackEntrySize(sizeAndSlot: number): number {
  return sizeAndSlot <= 0x7fffffff
    ? sizeAndSlot >>> 6
    : RawMath.floor(sizeAndSlot / 64);
}

export function unpackEntrySlot(sizeAndSlot: number): number {
  return sizeAndSlot & 63;
}

export function cloneDocObjectSharded(
  src: StoredDocument,
  slot: number,
): Record<string, unknown> {
  switch (slot) {
    case 0: return { ...src };
    case 1: return { ...src };
    case 2: return { ...src };
    case 3: return { ...src };
    case 4: return { ...src };
    case 5: return { ...src };
    case 6: return { ...src };
    case 7: return { ...src };
    case 8: return { ...src };
    case 9: return { ...src };
    case 10: return { ...src };
    case 11: return { ...src };
    case 12: return { ...src };
    case 13: return { ...src };
    case 14: return { ...src };
    case 15: return { ...src };
    case 16: return { ...src };
    case 17: return { ...src };
    case 18: return { ...src };
    case 19: return { ...src };
    case 20: return { ...src };
    case 21: return { ...src };
    case 22: return { ...src };
    case 23: return { ...src };
    case 24: return { ...src };
    case 25: return { ...src };
    case 26: return { ...src };
    case 27: return { ...src };
    case 28: return { ...src };
    case 29: return { ...src };
    case 30: return { ...src };
    case 31: return { ...src };
    case 32: return { ...src };
    case 33: return { ...src };
    case 34: return { ...src };
    case 35: return { ...src };
    case 36: return { ...src };
    case 37: return { ...src };
    case 38: return { ...src };
    case 39: return { ...src };
    case 40: return { ...src };
    case 41: return { ...src };
    case 42: return { ...src };
    case 43: return { ...src };
    case 44: return { ...src };
    case 45: return { ...src };
    case 46: return { ...src };
    case 47: return { ...src };
    case 48: return { ...src };
    case 49: return { ...src };
    case 50: return { ...src };
    case 51: return { ...src };
    case 52: return { ...src };
    case 53: return { ...src };
    case 54: return { ...src };
    case 55: return { ...src };
    case 56: return { ...src };
    case 57: return { ...src };
    case 58: return { ...src };
    case 59: return { ...src };
    case 60: return { ...src };
    case 61: return { ...src };
    case 62: return { ...src };
    default: return { ...src };
  }
}

function cloneTemplateSharded(
  src: Record<string, unknown>,
  slot: number,
): Record<string, unknown> {
  switch (slot) {
    case 0: return { ...src };
    case 1: return { ...src };
    case 2: return { ...src };
    case 3: return { ...src };
    case 4: return { ...src };
    case 5: return { ...src };
    case 6: return { ...src };
    case 7: return { ...src };
    case 8: return { ...src };
    case 9: return { ...src };
    case 10: return { ...src };
    case 11: return { ...src };
    case 12: return { ...src };
    case 13: return { ...src };
    case 14: return { ...src };
    case 15: return { ...src };
    case 16: return { ...src };
    case 17: return { ...src };
    case 18: return { ...src };
    case 19: return { ...src };
    case 20: return { ...src };
    case 21: return { ...src };
    case 22: return { ...src };
    case 23: return { ...src };
    case 24: return { ...src };
    case 25: return { ...src };
    case 26: return { ...src };
    case 27: return { ...src };
    case 28: return { ...src };
    case 29: return { ...src };
    case 30: return { ...src };
    case 31: return { ...src };
    case 32: return { ...src };
    case 33: return { ...src };
    case 34: return { ...src };
    case 35: return { ...src };
    case 36: return { ...src };
    case 37: return { ...src };
    case 38: return { ...src };
    case 39: return { ...src };
    case 40: return { ...src };
    case 41: return { ...src };
    case 42: return { ...src };
    case 43: return { ...src };
    case 44: return { ...src };
    case 45: return { ...src };
    case 46: return { ...src };
    case 47: return { ...src };
    case 48: return { ...src };
    case 49: return { ...src };
    case 50: return { ...src };
    case 51: return { ...src };
    case 52: return { ...src };
    case 53: return { ...src };
    case 54: return { ...src };
    case 55: return { ...src };
    case 56: return { ...src };
    case 57: return { ...src };
    case 58: return { ...src };
    case 59: return { ...src };
    case 60: return { ...src };
    case 61: return { ...src };
    case 62: return { ...src };
    default: return { ...src };
  }
}

export function cloneBuildDocTemplateSharded(
  src: StoredDocument,
  slot: number,
): Record<string, unknown> {
  switch (slot) {
    case 0: return { ...src };
    case 1: return { ...src };
    case 2: return { ...src };
    case 3: return { ...src };
    case 4: return { ...src };
    case 5: return { ...src };
    case 6: return { ...src };
    case 7: return { ...src };
    case 8: return { ...src };
    case 9: return { ...src };
    case 10: return { ...src };
    case 11: return { ...src };
    case 12: return { ...src };
    case 13: return { ...src };
    case 14: return { ...src };
    case 15: return { ...src };
    case 16: return { ...src };
    case 17: return { ...src };
    case 18: return { ...src };
    case 19: return { ...src };
    case 20: return { ...src };
    case 21: return { ...src };
    case 22: return { ...src };
    case 23: return { ...src };
    case 24: return { ...src };
    case 25: return { ...src };
    case 26: return { ...src };
    case 27: return { ...src };
    case 28: return { ...src };
    case 29: return { ...src };
    case 30: return { ...src };
    case 31: return { ...src };
    case 32: return { ...src };
    case 33: return { ...src };
    case 34: return { ...src };
    case 35: return { ...src };
    case 36: return { ...src };
    case 37: return { ...src };
    case 38: return { ...src };
    case 39: return { ...src };
    case 40: return { ...src };
    case 41: return { ...src };
    case 42: return { ...src };
    case 43: return { ...src };
    case 44: return { ...src };
    case 45: return { ...src };
    case 46: return { ...src };
    case 47: return { ...src };
    case 48: return { ...src };
    case 49: return { ...src };
    case 50: return { ...src };
    case 51: return { ...src };
    case 52: return { ...src };
    case 53: return { ...src };
    case 54: return { ...src };
    case 55: return { ...src };
    case 56: return { ...src };
    case 57: return { ...src };
    case 58: return { ...src };
    case 59: return { ...src };
    case 60: return { ...src };
    case 61: return { ...src };
    case 62: return { ...src };
    default: return { ...src };
  }
}

function cloneNestedSharded(
  src: Record<string, unknown>,
  slot: number,
): Record<string, unknown> {
  switch (slot) {
    case 0: return { ...src };
    case 1: return { ...src };
    case 2: return { ...src };
    case 3: return { ...src };
    case 4: return { ...src };
    case 5: return { ...src };
    case 6: return { ...src };
    case 7: return { ...src };
    case 8: return { ...src };
    case 9: return { ...src };
    case 10: return { ...src };
    case 11: return { ...src };
    case 12: return { ...src };
    case 13: return { ...src };
    case 14: return { ...src };
    case 15: return { ...src };
    case 16: return { ...src };
    case 17: return { ...src };
    case 18: return { ...src };
    case 19: return { ...src };
    case 20: return { ...src };
    case 21: return { ...src };
    case 22: return { ...src };
    case 23: return { ...src };
    case 24: return { ...src };
    case 25: return { ...src };
    case 26: return { ...src };
    case 27: return { ...src };
    case 28: return { ...src };
    case 29: return { ...src };
    case 30: return { ...src };
    case 31: return { ...src };
    case 32: return { ...src };
    case 33: return { ...src };
    case 34: return { ...src };
    case 35: return { ...src };
    case 36: return { ...src };
    case 37: return { ...src };
    case 38: return { ...src };
    case 39: return { ...src };
    case 40: return { ...src };
    case 41: return { ...src };
    case 42: return { ...src };
    case 43: return { ...src };
    case 44: return { ...src };
    case 45: return { ...src };
    case 46: return { ...src };
    case 47: return { ...src };
    case 48: return { ...src };
    case 49: return { ...src };
    case 50: return { ...src };
    case 51: return { ...src };
    case 52: return { ...src };
    case 53: return { ...src };
    case 54: return { ...src };
    case 55: return { ...src };
    case 56: return { ...src };
    case 57: return { ...src };
    case 58: return { ...src };
    case 59: return { ...src };
    case 60: return { ...src };
    case 61: return { ...src };
    case 62: return { ...src };
    default: return { ...src };
  }
}

export interface KeyShape {
  readonly keys: readonly string[];
  readonly sortedKeys: readonly string[];
  readonly sortedTemplate: Record<string, unknown>;
  readonly keyBytes: number;
  readonly hasSystemKeys: boolean;
  readonly allKeysAfterId: boolean;
  readonly isAlreadySorted: boolean;
  readonly cloneSlot: number;
  docTemplate: StoredDocument | null;
  docCloneSlot: number;
  docKeyBytes: number;
  userKeys: readonly string[] | null;
}

interface ShapeNode {
  readonly depth: number;
  lastKey: string | null;
  lastNode: ShapeNode | null;
  next: Map<string, ShapeNode> | null;
  shape: KeyShape | null;
}

function makeShapeNode(depth: number): ShapeNode {
  return {
    depth,
    lastKey: null,
    lastNode: null,
    next: null,
    shape: null,
  };
}

const SHAPE_ROOT = makeShapeNode(0);
let shapeNodeCount = 0;
let nextKeyShapeSeq = 0;
let nextDocTemplateSeq = 0;

function isShapeTrieKey(k: string): boolean {
  const len = k.length;
  if (len === 0 || len > MAX_IDENTIFIER_LEN || k === "__proto__") {
    return false;
  }
  const c0 = k.charCodeAt(0);
  if (c0 === 36 || (c0 >= 48 && c0 <= 57)) {
    return false;
  }
  for (let i = 0; i < len; i++) {
    const c = k.charCodeAt(i);
    if (c < 32 || c >= 127) {
      return false;
    }
  }
  return true;
}

function stepShapeNode(node: ShapeNode, k: string): ShapeNode | null {
  if (node.lastKey === k) {
    return node.lastNode;
  }
  let child = node.next?.get(k);
  if (child === undefined) {
    if (
      shapeNodeCount >= MAX_SHAPE_NODES ||
      node.depth >= MAX_SHAPE_KEYS ||
      !isShapeTrieKey(k)
    ) {
      return null;
    }
    shapeNodeCount += 1;
    child = makeShapeNode(node.depth + 1);
    if (node.next === null) {
      node.next = new RawMap();
    }
    node.next.set(k, child);
  }
  node.lastKey = k;
  node.lastNode = child;
  return child;
}

function buildNullTemplate(
  sortedKeys: readonly string[],
): Record<string, unknown> {
  const len = sortedKeys.length;
  if (len === 0) {
    return {};
  }
  const parts = new Array<string>(len);
  for (let i = 0; i < len; i++) {
    parts[i] = `${stringifyJson(sortedKeys[i])}:null`;
  }
  return parseJson(`{${parts.join(",")}}`) as Record<string, unknown>;
}

function materializeKeyShape(
  node: ShapeNode,
  keysBuf: readonly string[],
  count: number,
): KeyShape | null {
  if (node.shape !== null) {
    return node.shape;
  }
  const keys = new Array<string>(count);
  let keyBytes = 0;
  let hasSystemKeys = false;
  let isAlreadySorted = true;
  for (let i = 0; i < count; i++) {
    const k = keysBuf[i]!;
    keys[i] = k;
    keyBytes += k.length + 1;
    if (k === "_id" || k === "_creationTime") {
      hasSystemKeys = true;
    }
    if (i > 0 && keys[i - 1]! > k) {
      isAlreadySorted = false;
    }
  }
  const sorted = isAlreadySorted ? keys : keys.slice();
  if (!isAlreadySorted) {
    sortKeys(sorted);
  }
  const sortedTemplate = buildNullTemplate(sorted);
  if (rawKeys(sortedTemplate).length !== count) {
    return null;
  }
  const allKeysAfterId = count === 0 || sorted[0]! > "_id";
  const shapeSeq = nextKeyShapeSeq++;
  const cloneSlot = shapeSeq >= 252 ? OVERFLOW_CLONE_SLOT : shapeSeq >> 2;
  const shape: KeyShape = {
    keys,
    sortedKeys: sorted,
    sortedTemplate,
    keyBytes,
    hasSystemKeys,
    allKeysAfterId,
    isAlreadySorted,
    cloneSlot,
    docTemplate: null,
    docCloneSlot: OVERFLOW_CLONE_SLOT,
    docKeyBytes: 0,
    userKeys: null,
  };
  node.shape = shape;
  return shape;
}

export function resolveKeyShapeFromKeys(
  keys: readonly string[],
  count = keys.length,
): KeyShape | null {
  let node: ShapeNode | null = SHAPE_ROOT;
  for (let i = 0; i < count; i++) {
    node = stepShapeNode(node, keys[i]!);
    if (node === null) {
      return null;
    }
  }
  return node.shape ?? materializeKeyShape(node, keys, count);
}

export function getDocTemplate(shape: KeyShape): StoredDocument {
  if (shape.docTemplate !== null) {
    return shape.docTemplate;
  }
  let userKeys: readonly string[];
  let docKeyBytes: number;
  if (!shape.hasSystemKeys) {
    userKeys = shape.keys;
    docKeyBytes = shape.keyBytes;
  } else {
    const filtered: string[] = [];
    let bytes = 0;
    for (let i = 0; i < shape.keys.length; i++) {
      const k = shape.keys[i]!;
      if (k !== "_id" && k !== "_creationTime") {
        filtered.push(k);
        bytes += k.length + 1;
      }
    }
    userKeys = filtered;
    docKeyBytes = bytes;
  }
  const all = userKeys.concat(["_creationTime", "_id"]);
  sortKeys(all);
  const tpl = buildNullTemplate(all) as StoredDocument;
  const docSeq = nextDocTemplateSeq++;
  shape.userKeys = userKeys;
  shape.docKeyBytes = docKeyBytes;
  shape.docCloneSlot = docSeq >= 252 ? OVERFLOW_CLONE_SLOT : docSeq >> 2;
  shape.docTemplate = tpl;
  return tpl;
}

function stringifyValueForError(value: unknown): string {
  try {
    const str = stringifyJson(value, (_key, v: unknown) => {
      if (v === undefined) return "undefined";
      if (typeof v === "function") return "[Function]";
      if (typeof v === "symbol") return String(v);
      if (typeof v === "bigint") return `${v.toString()}n`;
      if (isCommitTsPlaceholder(v)) return "[unresolved commit timestamp]";
      return v;
    });
    if (str === undefined) {
      return String(value);
    }
    if (str.length > MAX_VALUE_FOR_ERROR_LEN) {
      const rest = "[...truncated]";
      let truncateAt = MAX_VALUE_FOR_ERROR_LEN - rest.length;
      const codePoint = str.codePointAt(truncateAt - 1);
      if (codePoint !== undefined && codePoint > 0xffff) {
        truncateAt -= 1;
      }
      return str.substring(0, truncateAt) + rest;
    }
    return str;
  } catch {
    return String(value);
  }
}

function unsupportedTypeError(
  context: string,
  typeName: string,
  value: unknown,
  originalValue: unknown,
): Error {
  if (context) {
    return new Error(
      `${typeName}${stringifyValueForError(value)} is not a supported Convex type ` +
        `(present at path ${context} in original object ${stringifyValueForError(originalValue)}). ` +
        `To learn about Convex's supported types, see https://docs.convex.dev/using/types.`,
    );
  }
  return new Error(
    `${typeName}${stringifyValueForError(value)} is not a supported Convex type.`,
  );
}

function allowsPendingCommitTs(mode: NormalizeMode): boolean {
  switch (mode) {
    case "insert":
    case "replace":
    case "patch":
    case "nestedArgs":
    case "nestedReturn":
      return true;
    case "return":
    case "args":
    case "actionArgs":
    case "schedulerArgs":
    case "convexError":
      return false;
  }
}

function pendingCommitTsError(mode: NormalizeMode): Error {
  switch (mode) {
    case "return":
      return new Error(
        `Function return value invalid: cannot return an unresolved placeholder value.`,
      );
    case "schedulerArgs":
      return new Error(
        `Invalid arguments: a scheduled function cannot take an unresolved placeholder value.`,
      );
    case "convexError":
      return new Error(
        `Invalid ConvexError data: cannot contain an unresolved placeholder value.`,
      );
    default:
      return new Error(
        `Invalid arguments: an unresolved placeholder value can only be passed to a query or mutation called from a mutation.`,
      );
  }
}

const ANCESTOR_SET_THRESHOLD = 16;

class AncestorTracker {
  readonly stack: (object | undefined)[] = [];
  readonly pathSegments: (string | number)[] = [];
  length = 0;
  set: Set<object> | null = null;

  has(obj: object): boolean {
    const len = this.length;
    if (len === 0) {
      return false;
    }
    if (this.set !== null) {
      return this.set.has(obj);
    }
    const stack = this.stack;
    for (let i = 0; i < len; i++) {
      if (stack[i] === obj) {
        return true;
      }
    }
    return false;
  }

  push(obj: object): void {
    const len = this.length;
    this.stack[len] = obj;
    this.length = len + 1;
    if (this.set !== null) {
      this.set.add(obj);
    } else if (len + 1 > ANCESTOR_SET_THRESHOLD) {
      const s = new RawSet<object>();
      const stack = this.stack;
      for (let i = 0; i <= len; i++) {
        s.add(stack[i]!);
      }
      this.set = s;
    }
  }

  pop(obj: object): void {
    const nextLen = this.length - 1;
    this.length = nextLen;
    this.stack[nextLen] = undefined;
    if (this.set !== null) {
      this.set.delete(obj);
      if (nextLen === 0) {
        this.set = null;
      }
    }
  }

  formatPath(depth: number): string {
    if (depth === 0) {
      return "";
    }
    let out = "";
    const segs = this.pathSegments;
    for (let i = 0; i < depth; i++) {
      const seg = segs[i];
      if (typeof seg === "number") {
        out += `[${seg}]`;
      } else {
        out += `.${seg as string}`;
      }
    }
    return out;
  }

  clear(): void {
    const stack = this.stack;
    const len = this.length;
    for (let i = 0; i < len; i++) {
      stack[i] = undefined;
    }
    this.length = 0;
    this.set = null;
    if (this.pathSegments.length > 0) {
      this.pathSegments.length = 0;
    }
  }
}

const sharedAncestors = new AncestorTracker();
let ancestorsInUse = false;

const sharedScratchKeys: string[] = [];
const sharedScratchVals: unknown[] = [];
let scratchBusy = false;

interface NormalizeState {
  hadPending: boolean;
  size: number;
  isFlat: boolean;
  nestedKeys: string[] | null;
  allKeysAfterId: boolean;
  hadSystemKeys: boolean;
  measureStrings: boolean;
}

const sharedNormalizeState: NormalizeState = {
  hadPending: false,
  size: 0,
  isFlat: true,
  nestedKeys: null,
  allKeysAfterId: true,
  hadSystemKeys: false,
  measureStrings: true,
};
let normalizeStateInUse = false;

export const lastNormalizeMeta: {
  hadPending: boolean;
  size: number;
  isFlat: boolean;
  nestedKeys: string[] | null;
  allKeysAfterId: boolean;
  hadSystemKeys: boolean;
} = {
  hadPending: false,
  size: 0,
  isFlat: true,
  nestedKeys: null,
  allKeysAfterId: true,
  hadSystemKeys: false,
};

function publishNormalizeMeta(state: NormalizeState): void {
  lastNormalizeMeta.hadPending = state.hadPending;
  lastNormalizeMeta.size = state.size;
  lastNormalizeMeta.isFlat = state.isFlat;
  lastNormalizeMeta.nestedKeys = state.nestedKeys;
  lastNormalizeMeta.allKeysAfterId = state.allKeysAfterId;
  lastNormalizeMeta.hadSystemKeys = state.hadSystemKeys;
}

function sortKeyValPairs(
  keys: string[],
  vals: unknown[],
  len: number,
): void {
  if (len <= 1) {
    return;
  }
  let sorted = true;
  for (let i = 1; i < len; i++) {
    if (keys[i - 1]! > keys[i]!) {
      sorted = false;
      break;
    }
  }
  if (sorted) {
    return;
  }
  if (len <= 16) {
    for (let i = 1; i < len; i++) {
      const ck = keys[i]!;
      const cv = vals[i];
      let j = i - 1;
      while (j >= 0 && keys[j]! > ck) {
        keys[j + 1] = keys[j]!;
        vals[j + 1] = vals[j];
        j--;
      }
      keys[j + 1] = ck;
      vals[j + 1] = cv;
    }
    return;
  }
  const perm = new Array<number>(len);
  for (let i = 0; i < len; i++) {
    perm[i] = i;
  }
  perm.sort((a, b) => (keys[a]! < keys[b]! ? -1 : keys[a]! > keys[b]! ? 1 : 0));
  const sortedK = new Array<string>(len);
  const sortedV = new Array<unknown>(len);
  for (let i = 0; i < len; i++) {
    const idx = perm[i]!;
    sortedK[i] = keys[idx]!;
    sortedV[i] = vals[idx];
  }
  for (let i = 0; i < len; i++) {
    keys[i] = sortedK[i]!;
    vals[i] = sortedV[i];
  }
}

function normalizeInner(
  value: unknown,
  originalValue: unknown,
  mode: NormalizeMode,
  allowPending: boolean,
  depth: number,
  ancestors: AncestorTracker,
  state: NormalizeState,
): Value {
  if (value === undefined) {
    const context = ancestors.formatPath(depth);
    const contextText = context
      ? ` (present at path ${context} in original object ${stringifyValueForError(originalValue)})`
      : "";
    throw new Error(
      `undefined is not a valid Convex value${contextText}. To learn about Convex's supported types, see https://docs.convex.dev/using/types.`,
    );
  }
  if (value === null) {
    state.size += 1;
    return null;
  }
  const t = typeof value;
  if (t === "string") {
    state.size +=
      2 + (state.measureStrings ? utf8ByteLength(value as string) : 0);
    return value as Value;
  }
  if (t === "number") {
    state.size += 9;
    return value as Value;
  }
  if (t === "boolean") {
    state.size += 1;
    return value as Value;
  }
  if (t === "bigint") {
    if ((value as bigint) < MIN_INT64 || (value as bigint) > MAX_COMMIT_TS) {
      throw new Error(
        `BigInt ${value} does not fit into a 64-bit signed integer.`,
      );
    }
    state.size += 9;
    return value as Value;
  }
  if (t === "function" || t === "symbol") {
    const ctorName = (value as { constructor?: { name?: string } })?.constructor
      ?.name;
    const typeName = ctorName ? `${ctorName} ` : "";
    throw unsupportedTypeError(
      ancestors.formatPath(depth),
      typeName,
      value,
      originalValue,
    );
  }

  const proto = rawGetPrototypeOf(value) as {
    constructor?: { name?: string };
  } | null;
  if (proto !== rawObjectProto && proto !== null) {
    if (rawIsArray(value)) {
      if (ancestors.has(value)) {
        const context = ancestors.formatPath(depth);
        throw new Error(
          `Circular reference detected in Convex value${context ? ` at path ${context}` : ""}.`,
        );
      }
      const len = value.length;
      const out = new Array<Value>(len);
      let addedAncestor = false;
      let arrSize = 2;
      const shouldMeasure = state.measureStrings;
      try {
        for (let i = 0; i < len; i++) {
          const item = value[i];
          if (item === null) {
            out[i] = null;
            arrSize += 1;
            continue;
          }
          const it = typeof item;
          if (it === "string") {
            out[i] = item as Value;
            arrSize +=
              2 + (shouldMeasure ? utf8ByteLength(item as string) : 0);
            continue;
          }
          if (it === "number") {
            out[i] = item as Value;
            arrSize += 9;
            continue;
          }
          if (it === "boolean") {
            out[i] = item as Value;
            arrSize += 1;
            continue;
          }
          if (it === "bigint") {
            if (
              (item as bigint) < MIN_INT64 ||
              (item as bigint) > MAX_COMMIT_TS
            ) {
              throw new Error(
                `BigInt ${item} does not fit into a 64-bit signed integer.`,
              );
            }
            out[i] = item as Value;
            arrSize += 9;
            continue;
          }
          if (it === "object" && !addedAncestor) {
            ancestors.push(value);
            addedAncestor = true;
          }
          ancestors.pathSegments[depth] = i;
          out[i] = normalizeInner(
            item,
            originalValue,
            mode,
            allowPending,
            depth + 1,
            ancestors,
            state,
          );
        }
      } finally {
        if (addedAncestor) {
          ancestors.pop(value);
        }
      }
      state.size += arrSize;
      return out;
    }
    if (isArrayBuffer(value)) {
      state.size += 2 + value.byteLength;
      return value.slice(0);
    }
    if (isCommitTsPlaceholder(value)) {
      if (!allowPending) {
        throw pendingCommitTsError(mode);
      }
      state.hadPending = true;
      state.size += 9;
      return value as Value;
    }
    if (value instanceof RawSet || value instanceof Set) {
      throw unsupportedTypeError(
        ancestors.formatPath(depth),
        "Set",
        [...value],
        originalValue,
      );
    }
    if (value instanceof RawMap || value instanceof Map) {
      throw unsupportedTypeError(
        ancestors.formatPath(depth),
        "Map",
        [...value],
        originalValue,
      );
    }
    if (proto?.constructor?.name !== "Object") {
      const ctorName = (value as { constructor?: { name?: string } })
        .constructor?.name;
      const typeName = ctorName ? `${ctorName} ` : "";
      throw unsupportedTypeError(
        ancestors.formatPath(depth),
        typeName,
        value,
        originalValue,
      );
    }
  }

  const obj = value as Record<string, unknown>;
  if (ancestors.has(obj)) {
    const context = ancestors.formatPath(depth);
    throw new Error(
      `Circular reference detected in Convex value${context ? ` at path ${context}` : ""}.`,
    );
  }

  const preserveUndefined = depth === 0 && mode === "patch";
  const checkOwn =
    proto !== null &&
    (proto !== rawObjectProto || hasEnumerableObjectProtoKeys());

  let holdsScratch = !scratchBusy;
  const keysBuf = holdsScratch ? sharedScratchKeys : [];
  const valsBuf = holdsScratch ? sharedScratchVals : [];
  if (holdsScratch) {
    scratchBusy = true;
  }

  let count = 0;
  let node: ShapeNode | null = SHAPE_ROOT;
  let allValidFast = true;
  let hasNested = false;
  let objSize = 2;
  const shouldMeasure = state.measureStrings;

  try {
    for (const k in obj) {
      if (checkOwn && !rawHasOwn.call(obj, k)) {
        continue;
      }
      const v = obj[k];
      if (v === undefined) {
        if (!preserveUndefined) {
          continue;
        }
        keysBuf[count] = k;
        valsBuf[count] = undefined;
        count += 1;
        allValidFast = false;
        node = null;
        continue;
      }
      keysBuf[count] = k;
      valsBuf[count] = v;
      count += 1;
      if (node !== null) {
        node = node.lastKey === k ? node.lastNode : stepShapeNode(node, k);
      }
      if (allValidFast) {
        if (v === null) {
          objSize += k.length + 2;
        } else {
          const vt = typeof v;
          if (vt === "string") {
            objSize +=
              k.length +
              3 +
              (shouldMeasure ? utf8ByteLength(v as string) : 0);
          } else if (vt === "number") {
            objSize += k.length + 10;
          } else if (vt === "boolean") {
            objSize += k.length + 2;
          } else if (vt === "object") {
            objSize += k.length + 1;
            hasNested = true;
          } else if (vt === "bigint") {
            if (
              (v as bigint) < MIN_INT64 ||
              (v as bigint) > MAX_COMMIT_TS
            ) {
              allValidFast = false;
            } else {
              objSize += k.length + 10;
            }
          } else {
            allValidFast = false;
          }
        }
      }
    }

    if (count === 0) {
      state.size += 2;
      if (depth === 0) {
        state.isFlat = true;
        state.nestedKeys = null;
        state.allKeysAfterId = true;
        state.hadSystemKeys = false;
      }
      return {};
    }

    if (allValidFast && node !== null) {
      const shape = node.shape ?? materializeKeyShape(node, keysBuf, count);
      if (shape !== null) {
        const out = cloneTemplateSharded(shape.sortedTemplate, shape.cloneSlot);
        for (let i = 0; i < count; i++) {
          out[keysBuf[i]!] = valsBuf[i];
          if (holdsScratch) {
            keysBuf[i] = "";
            valsBuf[i] = undefined;
          }
        }
        if (holdsScratch) {
          if (count > 64) {
            keysBuf.length = 0;
            valsBuf.length = 0;
          }
          holdsScratch = false;
          scratchBusy = false;
        }
        if (!hasNested) {
          state.size += objSize;
          if (depth === 0) {
            state.isFlat = true;
            state.nestedKeys = null;
            state.allKeysAfterId = shape.allKeysAfterId;
            state.hadSystemKeys = shape.hasSystemKeys;
          }
          return out as Value;
        }
        ancestors.push(obj);
        let topNestedKeys: string[] | null = null;
        try {
          const sortedKeys = shape.sortedKeys;
          for (let i = 0; i < count; i++) {
            const k = sortedKeys[i]!;
            const rawVal = out[k];
            if (rawVal !== null && typeof rawVal === "object") {
              ancestors.pathSegments[depth] = k;
              const normalizedVal = normalizeInner(
                rawVal,
                originalValue,
                mode,
                allowPending,
                depth + 1,
                ancestors,
                state,
              );
              out[k] = normalizedVal;
              if (
                depth === 0 &&
                shouldMeasure &&
                !isCommitTsPlaceholder(normalizedVal)
              ) {
                if (topNestedKeys === null) {
                  topNestedKeys = [k];
                } else {
                  topNestedKeys.push(k);
                }
              }
            }
          }
        } finally {
          ancestors.pop(obj);
        }
        state.size += objSize;
        if (depth === 0) {
          state.isFlat = topNestedKeys === null;
          state.nestedKeys = topNestedKeys;
          state.allKeysAfterId = shape.allKeysAfterId;
          state.hadSystemKeys = shape.hasSystemKeys;
        }
        return out as Value;
      }
    }

    const localKeys = new Array<string>(count);
    const localVals = new Array<unknown>(count);
    for (let i = 0; i < count; i++) {
      localKeys[i] = keysBuf[i]!;
      localVals[i] = valsBuf[i];
      if (holdsScratch) {
        keysBuf[i] = "";
        valsBuf[i] = undefined;
      }
    }
    if (holdsScratch) {
      if (count > 64) {
        keysBuf.length = 0;
        valsBuf.length = 0;
      }
      holdsScratch = false;
      scratchBusy = false;
    }

    sortKeyValPairs(localKeys, localVals, count);

    let addedAncestor = false;
    const out: Record<string, Value | undefined> = {};
    let fallbackSize = 2;
    let topNestedKeys: string[] | null = null;
    let allKeysAfterId = true;
    let hadSystemKeys = false;

    try {
      for (let i = 0; i < count; i++) {
        const k = localKeys[i]!;
        const v = localVals[i];
        if (v === undefined) {
          if (preserveUndefined) {
            validateObjectFieldName(k);
            setOwnProp(out, k, undefined);
            if (depth === 0 && allKeysAfterId && k <= "_id") {
              allKeysAfterId = false;
            }
          }
          continue;
        }
        validateObjectFieldName(k);
        if (depth === 0) {
          if (allKeysAfterId && k <= "_id") {
            allKeysAfterId = false;
          }
          if (k === "_id" || k === "_creationTime") {
            hadSystemKeys = true;
          }
        }
        if (v === null) {
          setOwnProp(out, k, null);
          fallbackSize += k.length + 2;
          continue;
        }
        const vt = typeof v;
        if (vt === "string") {
          setOwnProp(out, k, v as Value);
          fallbackSize +=
            k.length + 3 + (shouldMeasure ? utf8ByteLength(v as string) : 0);
          continue;
        }
        if (vt === "number") {
          setOwnProp(out, k, v as Value);
          fallbackSize += k.length + 10;
          continue;
        }
        if (vt === "boolean") {
          setOwnProp(out, k, v as Value);
          fallbackSize += k.length + 2;
          continue;
        }
        if (vt === "bigint") {
          if ((v as bigint) < MIN_INT64 || (v as bigint) > MAX_COMMIT_TS) {
            throw new Error(
              `BigInt ${v} does not fit into a 64-bit signed integer.`,
            );
          }
          setOwnProp(out, k, v as Value);
          fallbackSize += k.length + 10;
          continue;
        }
        if (vt === "object" && !addedAncestor) {
          ancestors.push(obj);
          addedAncestor = true;
        }
        fallbackSize += k.length + 1;
        ancestors.pathSegments[depth] = k;
        const normalizedVal = normalizeInner(
          v,
          originalValue,
          mode,
          allowPending,
          depth + 1,
          ancestors,
          state,
        );
        setOwnProp(out, k, normalizedVal);
        if (
          depth === 0 &&
          shouldMeasure &&
          !isCommitTsPlaceholder(normalizedVal)
        ) {
          if (topNestedKeys === null) {
            topNestedKeys = [k];
          } else {
            topNestedKeys.push(k);
          }
        }
      }
    } finally {
      if (addedAncestor) {
        ancestors.pop(obj);
      }
    }

    state.size += fallbackSize;
    if (depth === 0) {
      state.isFlat = topNestedKeys === null;
      state.nestedKeys = topNestedKeys;
      state.allKeysAfterId = allKeysAfterId;
      state.hadSystemKeys = hadSystemKeys;
    }
    return out as Value;
  } finally {
    if (holdsScratch) {
      if (count > 64) {
        keysBuf.length = 0;
        valsBuf.length = 0;
      } else {
        for (let i = 0; i < count; i++) {
          keysBuf[i] = "";
          valsBuf[i] = undefined;
        }
      }
      scratchBusy = false;
    }
  }
}

export function normalizeAndCloneConvexValue(
  value: unknown,
  mode: NormalizeMode,
  rootAlias?: object,
): Value {
  if (
    value === undefined &&
    (mode === "return" || mode === "nestedReturn" || mode === "convexError")
  ) {
    lastNormalizeMeta.hadPending = false;
    lastNormalizeMeta.size = 1;
    lastNormalizeMeta.isFlat = true;
    lastNormalizeMeta.nestedKeys = null;
    lastNormalizeMeta.allKeysAfterId = true;
    lastNormalizeMeta.hadSystemKeys = false;
    return null;
  }
  if (value === null) {
    lastNormalizeMeta.hadPending = false;
    lastNormalizeMeta.size = 1;
    lastNormalizeMeta.isFlat = true;
    lastNormalizeMeta.nestedKeys = null;
    lastNormalizeMeta.allKeysAfterId = true;
    lastNormalizeMeta.hadSystemKeys = false;
    return null;
  }
  const shouldMeasure = mode === "insert" || mode === "replace";
  const t = typeof value;
  if (t === "string") {
    lastNormalizeMeta.hadPending = false;
    lastNormalizeMeta.size =
      2 + (shouldMeasure ? utf8ByteLength(value as string) : 0);
    lastNormalizeMeta.isFlat = true;
    lastNormalizeMeta.nestedKeys = null;
    lastNormalizeMeta.allKeysAfterId = true;
    lastNormalizeMeta.hadSystemKeys = false;
    return value as Value;
  }
  if (t === "number") {
    lastNormalizeMeta.hadPending = false;
    lastNormalizeMeta.size = 9;
    lastNormalizeMeta.isFlat = true;
    lastNormalizeMeta.nestedKeys = null;
    lastNormalizeMeta.allKeysAfterId = true;
    lastNormalizeMeta.hadSystemKeys = false;
    return value as Value;
  }
  if (t === "boolean") {
    lastNormalizeMeta.hadPending = false;
    lastNormalizeMeta.size = 1;
    lastNormalizeMeta.isFlat = true;
    lastNormalizeMeta.nestedKeys = null;
    lastNormalizeMeta.allKeysAfterId = true;
    lastNormalizeMeta.hadSystemKeys = false;
    return value as Value;
  }

  const allowPending = allowsPendingCommitTs(mode);
  const useSharedState = !normalizeStateInUse;
  const state: NormalizeState = useSharedState
    ? sharedNormalizeState
    : {
        hadPending: false,
        size: 0,
        isFlat: true,
        nestedKeys: null,
        allKeysAfterId: true,
        hadSystemKeys: false,
        measureStrings: shouldMeasure,
      };
  if (useSharedState) {
    normalizeStateInUse = true;
    state.hadPending = false;
    state.size = 0;
    state.isFlat = true;
    state.nestedKeys = null;
    state.allKeysAfterId = true;
    state.hadSystemKeys = false;
    state.measureStrings = shouldMeasure;
  }

  const useShared = !ancestorsInUse;
  const ancestors = useShared ? sharedAncestors : new AncestorTracker();
  if (useShared) {
    ancestorsInUse = true;
  }
  const hasRootAlias = rootAlias !== undefined && rootAlias !== value;
  if (hasRootAlias) {
    ancestors.push(rootAlias);
  }
  try {
    const result = normalizeInner(
      value,
      value,
      mode,
      allowPending,
      0,
      ancestors,
      state,
    );
    publishNormalizeMeta(state);
    return result;
  } finally {
    if (useShared) {
      if (ancestors.length > 0 || ancestors.pathSegments.length > 0) {
        ancestors.clear();
      }
      ancestorsInUse = false;
    } else if (hasRootAlias) {
      ancestors.pop(rootAlias);
    }
    if (useSharedState) {
      state.nestedKeys = null;
      normalizeStateInUse = false;
    }
  }
}

export function normalizeNestedFieldValue(
  value: unknown,
  parentKey: string,
  originalParent: unknown,
  parentObj: object,
  mode: NormalizeMode,
): Value {
  const allowPending = allowsPendingCommitTs(mode);
  const shouldMeasure =
    mode === "insert" || mode === "replace" || mode === "patch";
  const useSharedState = !normalizeStateInUse;
  const state: NormalizeState = useSharedState
    ? sharedNormalizeState
    : {
        hadPending: false,
        size: 0,
        isFlat: true,
        nestedKeys: null,
        allKeysAfterId: true,
        hadSystemKeys: false,
        measureStrings: shouldMeasure,
      };
  if (useSharedState) {
    normalizeStateInUse = true;
    state.hadPending = false;
    state.size = 0;
    state.isFlat = true;
    state.nestedKeys = null;
    state.allKeysAfterId = true;
    state.hadSystemKeys = false;
    state.measureStrings = shouldMeasure;
  }

  const useShared = !ancestorsInUse;
  const ancestors = useShared ? sharedAncestors : new AncestorTracker();
  if (useShared) {
    ancestorsInUse = true;
  }
  ancestors.push(parentObj);
  ancestors.pathSegments[0] = parentKey;
  try {
    const result = normalizeInner(
      value,
      originalParent,
      mode,
      allowPending,
      1,
      ancestors,
      state,
    );
    publishNormalizeMeta(state);
    return result;
  } finally {
    if (useShared) {
      if (ancestors.length > 0 || ancestors.pathSegments.length > 0) {
        ancestors.clear();
      }
      ancestorsInUse = false;
    } else {
      ancestors.pop(parentObj);
    }
    if (useSharedState) {
      state.nestedKeys = null;
      normalizeStateInUse = false;
    }
  }
}

export function normalizeValueWithFlags(
  value: unknown,
  mode: NormalizeMode,
): { value: Value; hadPending: boolean } {
  const normalized = normalizeAndCloneConvexValue(value, mode);
  return { value: normalized, hadPending: lastNormalizeMeta.hadPending };
}

function cloneNested(value: unknown, slot: number): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  const proto = rawGetPrototypeOf(value);
  if (proto === rawObjectProto && !hasEnumerableObjectProtoKeys()) {
    const out = cloneNestedSharded(value as Record<string, unknown>, slot);
    let fieldIdx = 0;
    for (const k in out) {
      const v = out[k];
      if (v !== null && typeof v === "object") {
        setOwnProp(out, k, cloneNested(v, (slot + fieldIdx + 1) & 63));
      }
      fieldIdx += 1;
    }
    return out;
  }
  return cloneConvexValue(value, slot);
}

function cloneConvexValue<T>(value: T, slot = OVERFLOW_CLONE_SLOT): T {
  if (value === null || value === undefined) {
    return value;
  }
  const t = typeof value;
  if (
    t === "boolean" ||
    t === "number" ||
    t === "string" ||
    t === "bigint"
  ) {
    return value;
  }
  if (t === "object") {
    const proto = rawGetPrototypeOf(value);
    if (proto === rawObjectProto || proto === null) {
      const src = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      const checkOwn = proto !== null && hasEnumerableObjectProtoKeys();
      let fieldIdx = 0;
      for (const k in src) {
        if (!checkOwn || rawHasOwn.call(src, k)) {
          const v = src[k];
          setOwnProp(
            out,
            k,
            v !== null && typeof v === "object"
              ? cloneNested(v, (slot + fieldIdx + 1) & 63)
              : v,
          );
          fieldIdx += 1;
        }
      }
      return out as unknown as T;
    }
    if (rawIsArray(value)) {
      const len = value.length;
      const out = new Array<unknown>(len);
      for (let i = 0; i < len; i++) {
        const v = value[i];
        out[i] = v !== null && typeof v === "object" ? cloneNested(v, slot) : v;
      }
      return out as unknown as T;
    }
    if (isArrayBuffer(value)) {
      return value.slice(0) as unknown as T;
    }
    if (isCommitTsPlaceholder(value)) {
      return value;
    }
  }
  return value;
}

export function cloneDocEntry(entry: DocEntry): StoredDocument {
  const docSlot = unpackEntrySlot(entry.sizeAndSlot);
  const copy = cloneDocObjectSharded(entry.doc, docSlot);
  const nestedKeys = entry.nestedKeys;
  if (nestedKeys !== null) {
    for (let i = 0; i < nestedKeys.length; i++) {
      const k = nestedKeys[i]!;
      setOwnProp(copy, k, cloneNested(copy[k], (docSlot + i) & 63));
    }
  }
  return copy as StoredDocument;
}

const MAX_INTERNED_NESTED_KEYS = 4096;
const MAX_INTERNED_KEY_COUNT = 16;
const MAX_INTERNED_KEY_CHARS = 256;
const internedNestedKeysMap = new RawMap<string, readonly string[]>();

export function internNestedKeys(
  keys: readonly string[] | null,
): readonly string[] | null {
  if (keys === null || keys.length === 0) {
    return null;
  }
  const len = keys.length;
  if (len > MAX_INTERNED_KEY_COUNT) {
    return keys.slice();
  }
  let totalChars = 0;
  for (let i = 0; i < len; i++) {
    totalChars += keys[i]!.length;
    if (totalChars > MAX_INTERNED_KEY_CHARS) {
      return keys.slice();
    }
  }
  const cacheKey = len === 1 ? keys[0]! : stringifyJson(keys);
  const existing = internedNestedKeysMap.get(cacheKey);
  if (existing !== undefined && existing.length === len) {
    let match = true;
    for (let i = 0; i < len; i++) {
      if (existing[i] !== keys[i]) {
        match = false;
        break;
      }
    }
    if (match) {
      return existing;
    }
  }
  const copy = keys.slice();
  if (internedNestedKeysMap.size < MAX_INTERNED_NESTED_KEYS) {
    internedNestedKeysMap.set(cacheKey, copy);
  }
  return copy;
}

export function buildDocEntry(
  doc: StoredDocument,
  knownSize?: number,
  knownSlot = OVERFLOW_CLONE_SLOT,
): DocEntry {
  let nestedKeys: string[] | null = null;
  const checkOwn = hasEnumerableObjectProtoKeys();
  for (const k in doc) {
    if (checkOwn && !rawHasOwn.call(doc, k)) continue;
    const v = doc[k];
    if (v !== null && typeof v === "object" && !isCommitTsPlaceholder(v)) {
      if (nestedKeys === null) {
        nestedKeys = [k];
      } else {
        nestedKeys.push(k);
      }
    }
  }
  const size = knownSize !== undefined ? knownSize : computeConvexValueSize(doc);
  return {
    doc,
    sizeAndSlot: packSizeAndSlot(size, knownSlot),
    nestedKeys: internNestedKeys(nestedKeys),
  };
}

export function substituteCommitTsEntry(
  entry: DocEntry,
  commitTs: bigint,
): DocEntry {
  const nextDoc = substituteCommitTs(entry.doc, commitTs) as StoredDocument;
  if (nextDoc === entry.doc) {
    return entry;
  }
  return {
    doc: nextDoc,
    sizeAndSlot: entry.sizeAndSlot,
    nestedKeys: entry.nestedKeys,
  };
}

const initialGlobalBuffer = (
  globalThis as { Buffer?: { byteLength?: unknown } }
).Buffer;

const nativeBufferByteLength:
  | ((str: string, encoding: string) => number)
  | null =
  initialGlobalBuffer !== undefined &&
  typeof initialGlobalBuffer.byteLength === "function"
    ? (initialGlobalBuffer.byteLength.bind(initialGlobalBuffer) as (
        str: string,
        encoding: string,
      ) => number)
    : null;

export function utf8ByteLength(str: string): number {
  const len = str.length;
  if (
    len > 48 &&
    nativeBufferByteLength !== null &&
    (globalThis as { Buffer?: unknown }).Buffer === initialGlobalBuffer
  ) {
    return nativeBufferByteLength(str, "utf8");
  }
  let bytes = len;
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0x80) {
      if (code < 0x800) {
        bytes += 1;
      } else if (code >= 0xd800 && code <= 0xdbff) {
        if (i + 1 < len) {
          const next = str.charCodeAt(i + 1);
          if (next >= 0xdc00 && next <= 0xdfff) {
            bytes += 2;
            i++;
            continue;
          }
        }
        bytes += 2;
      } else {
        bytes += 2;
      }
    }
  }
  return bytes;
}

export function computeConvexValueSize(value: unknown): number {
  if (value === undefined) {
    return 0;
  }
  if (value === null) {
    return 1;
  }
  const t = typeof value;
  if (t === "string") {
    return 2 + utf8ByteLength(value as string);
  }
  if (t === "number") {
    return 9;
  }
  if (t === "boolean") {
    return 1;
  }
  if (t === "bigint") {
    return 9;
  }
  if (t === "object") {
    if (rawIsArray(value)) {
      let size = 2;
      for (let i = 0; i < value.length; i++) {
        size += computeConvexValueSize(value[i]);
      }
      return size;
    }
    if (isArrayBuffer(value)) {
      return 2 + value.byteLength;
    }
    if (isCommitTsPlaceholder(value)) {
      return 9;
    }
    const proto = rawGetPrototypeOf(value);
    if (
      proto === rawObjectProto ||
      proto === null ||
      (proto as { constructor?: { name?: string } })?.constructor?.name ===
        "Object"
    ) {
      const obj = value as Record<string, unknown>;
      let size = 2;
      const checkOwn =
        proto !== null &&
        (proto !== rawObjectProto || hasEnumerableObjectProtoKeys());
      for (const key in obj) {
        if (!checkOwn || rawHasOwn.call(obj, key)) {
          const val = obj[key];
          if (val !== undefined) {
            size += utf8ByteLength(key) + 1 + computeConvexValueSize(val);
          }
        }
      }
      return size;
    }
  }
  throw new Error(`Unsupported value type: ${typeof value}`);
}

export function hasPendingValues(value: unknown): boolean {
  if (value === null || value === undefined || typeof value !== "object") {
    return false;
  }
  if (isCommitTsPlaceholder(value)) {
    return true;
  }
  if (rawIsArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (hasPendingValues(value[i])) {
        return true;
      }
    }
    return false;
  }
  if (isSimpleObject(value)) {
    const keys = rawKeys(value);
    for (let i = 0; i < keys.length; i++) {
      if (hasPendingValues(value[keys[i]!])) {
        return true;
      }
    }
  }
  return false;
}

export function substituteCommitTs(value: unknown, commitTs: bigint): unknown {
  if (!hasPendingValues(value)) {
    return value;
  }
  if (isCommitTsPlaceholder(value)) {
    return commitTs;
  }
  if (rawIsArray(value)) {
    return value.map((v) => substituteCommitTs(v, commitTs));
  }
  if (isSimpleObject(value)) {
    const keys = rawKeys(value);
    const out: Record<string, unknown> = {};
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      setOwnProp(out, k, substituteCommitTs(value[k], commitTs));
    }
    return out;
  }
  return value;
}

export function resolvePendingValues(value: unknown): unknown {
  return substituteCommitTs(value, MAX_COMMIT_TS);
}

const fieldPathCache = new RawMap<string, readonly string[]>();

export function evaluateFieldPath(
  fieldPath: string,
  doc: Record<string, unknown>,
): Value | undefined {
  let result: unknown;
  if (!fieldPath.includes(".")) {
    result = rawHasOwn.call(doc, fieldPath) ? doc[fieldPath] : undefined;
  } else {
    let parts = fieldPathCache.get(fieldPath);
    if (parts === undefined) {
      parts = fieldPath.split(".");
      if (fieldPathCache.size < 4096) {
        fieldPathCache.set(fieldPath, parts);
      }
    }
    let current: unknown = doc;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (
        current !== undefined &&
        current !== null &&
        isSimpleObject(current) &&
        rawHasOwn.call(current, part)
      ) {
        current = current[part];
      } else {
        current = undefined;
        break;
      }
    }
    result = current;
  }
  if (result === undefined || result === null || typeof result !== "object") {
    return result as Value | undefined;
  }
  return resolvePendingValues(result) as Value;
}

const TYPICAL_CONVEX_ID_LENGTH = 32;
const FIRST_DOC_NUMBER = 10000;
const MAX_POOLED_IDS_PER_TABLE = 1024;
const MAX_POOLED_IDS_GLOBAL = 16384;

const pooledIdsByTable = new RawMap<string, string[]>();
const validIdToTable = new RawMap<string, string>();
let totalPooledIds = 0;

function isDigitStart(tableName: string): boolean {
  if (tableName.length === 0) {
    return false;
  }
  const c = tableName.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function buildDocumentIdString(tableName: string, docNumber: number): string {
  const padLen = RawMath.max(0, TYPICAL_CONVEX_ID_LENGTH - tableName.length);
  return docNumber.toString().padStart(padLen, "0") + tableName;
}

export function internDocumentId(tableName: string, docNumber: number): string {
  const slot = docNumber - FIRST_DOC_NUMBER;
  if (slot < 0 || slot >= MAX_POOLED_IDS_PER_TABLE) {
    return buildDocumentIdString(tableName, docNumber);
  }
  let ids = pooledIdsByTable.get(tableName);
  if (ids !== undefined) {
    if (slot < ids.length) {
      return ids[slot]!;
    }
    if (slot > ids.length || totalPooledIds >= MAX_POOLED_IDS_GLOBAL) {
      return buildDocumentIdString(tableName, docNumber);
    }
  } else {
    if (slot !== 0 || totalPooledIds >= MAX_POOLED_IDS_GLOBAL) {
      return buildDocumentIdString(tableName, docNumber);
    }
    ids = [];
    pooledIdsByTable.set(tableName, ids);
  }
  const flat = parseJson(
    stringifyJson(buildDocumentIdString(tableName, docNumber)),
  ) as string;
  ids.push(flat);
  totalPooledIds += 1;
  if (tableName.length > 0 && !isDigitStart(tableName)) {
    validIdToTable.set(flat, tableName);
  }
  return flat;
}

export function tableNameFromId(id: string): string | null {
  if (typeof id !== "string" || id.length === 0) {
    return null;
  }
  const cached = validIdToTable.get(id);
  if (cached !== undefined) {
    return cached;
  }
  let i = 0;
  while (i < id.length) {
    const c = id.charCodeAt(i);
    if (c < 48 || c > 57) {
      break;
    }
    i++;
  }
  if (i === 0 || i === id.length) {
    return null;
  }
  return id.slice(i);
}

export function isIdForTable(id: string, expectedTable: string): boolean {
  if (typeof id !== "string" || typeof expectedTable !== "string") {
    return false;
  }
  const cached = validIdToTable.get(id);
  if (cached !== undefined) {
    return cached === expectedTable;
  }
  const tableLen = expectedTable.length;
  const idLen = id.length;
  if (tableLen === 0 || idLen <= tableLen) {
    return false;
  }
  if (!id.endsWith(expectedTable)) {
    return false;
  }
  const firstTableChar = expectedTable.charCodeAt(0);
  if (firstTableChar >= 48 && firstTableChar <= 57) {
    return tableNameFromId(id) === expectedTable;
  }
  const digitEnd = idLen - tableLen;
  for (let i = 0; i < digitEnd; i++) {
    const c = id.charCodeAt(i);
    if (c < 48 || c > 57) {
      return false;
    }
  }
  return true;
}

export function decodeWireValue(value: unknown): Value | undefined {
  if (
    value === undefined ||
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string" ||
    typeof value === "bigint"
  ) {
    return value;
  }
  if (isCommitTsPlaceholder(value)) {
    return MAX_COMMIT_TS;
  }
  if (isArrayBuffer(value)) {
    return value;
  }
  if (rawIsArray(value)) {
    let changed = false;
    const out = new Array<Value>(value.length);
    for (let i = 0; i < value.length; i++) {
      const orig = value[i];
      const decoded = decodeWireValue(orig);
      if (decoded !== orig) changed = true;
      out[i] = decoded as Value;
    }
    return (changed ? out : value) as Value;
  }
  if (typeof value === "object") {
    if (!isSimpleObject(value)) {
      return value as Value;
    }
    const obj = value as Record<string, unknown>;
    const keys = rawKeys(obj);
    if (keys.length === 1) {
      const k = keys[0]!;
      if (k === "$undefined" && obj.$undefined === null) {
        return undefined;
      }
      if (k === "$commitTs" && obj.$commitTs === null) {
        return MAX_COMMIT_TS;
      }
      if (
        (k === "$integer" || k === "$float" || k === "$bytes") &&
        typeof obj[k] === "string"
      ) {
        return jsonToConvex(obj as unknown as JSONValue);
      }
    }
    let changed = false;
    const out: Record<string, Value> = {};
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      const orig = obj[k];
      const decoded = decodeWireValue(orig);
      if (decoded !== orig) changed = true;
      if (decoded !== undefined) {
        setOwnProp(out, k, decoded);
      } else {
        changed = true;
      }
    }
    return (changed ? out : value) as Value;
  }
  return value as Value;
}

export function safeStringifyConvexValue(value: unknown): string {
  try {
    return stringifyJson(convexToJson(value as Value));
  } catch {
    return stringifyValueForError(value);
  }
}

export function buildCanonicalDocument(
  fields: Record<string, Value>,
  id: StoredDocument["_id"],
  creationTime: number,
): StoredDocument {
  const keys = rawKeys(fields);
  const len = keys.length;
  sortKeys(keys);
  const out: Record<string, Value> = {};
  let placedCreationTime = false;
  let placedId = false;
  for (let i = 0; i < len; i++) {
    const k = keys[i]!;
    if (k === "_id" || k === "_creationTime") {
      continue;
    }
    if (!placedCreationTime && "_creationTime" < k) {
      out._creationTime = creationTime;
      placedCreationTime = true;
    }
    if (!placedId && "_id" < k) {
      out._id = id;
      placedId = true;
    }
    const v = fields[k];
    if (v !== undefined) {
      setOwnProp(out, k, v);
    }
  }
  if (!placedCreationTime) {
    out._creationTime = creationTime;
  }
  if (!placedId) {
    out._id = id;
  }
  return out as StoredDocument;
}
