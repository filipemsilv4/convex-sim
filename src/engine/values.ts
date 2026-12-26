import {
  convexToJson,
  jsonToConvex,
  type JSONValue,
  type Value,
} from "convex/values";
import {
  hasEnumerableObjectProtoKeys,
  rawAssign,
  rawDefineProperty,
  rawGetOwnPropertySymbols,
  rawGetPrototypeOf,
  rawHasOwn,
  rawIsArray,
  rawKeys,
  rawObjToString,
  rawObjectProto,
} from "./intrinsics.js";
import type { DocEntry, NormalizeMode, StoredDocument } from "./types.js";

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

export function isArrayBuffer(value: unknown): value is ArrayBuffer {
  if (value instanceof ArrayBuffer) {
    return true;
  }
  return (
    typeof value === "object" &&
    value !== null &&
    rawObjToString.call(value) === "[object ArrayBuffer]"
  );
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
      const aNeg = Object.is(a, -0);
      const bNeg = Object.is(b, -0);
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
      const aNeg = Object.is(a, -0);
      const bNeg = Object.is(b, -0);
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
        const aNeg = Object.is(va, -0);
        const bNeg = Object.is(vb, -0);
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

const validatedKeySet = new Set<string>();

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

function stringifyValueForError(value: unknown): string {
  try {
    const str = JSON.stringify(value, (_key, v: unknown) => {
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

const RETRY_WITH_PATHS = new Error();

const sharedAncestors = new Set<object>();
let ancestorsInUse = false;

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

function normalizeInner(
  value: unknown,
  originalValue: unknown,
  mode: NormalizeMode,
  allowPending: boolean,
  depth: number,
  context: string,
  ancestors: Set<object>,
  trackPaths: boolean,
): Value {
  if (value === undefined) {
    if (!trackPaths && depth > 0) {
      throw RETRY_WITH_PATHS;
    }
    const contextText = context
      ? ` (present at path ${context} in original object ${stringifyValueForError(originalValue)})`
      : "";
    throw new Error(
      `undefined is not a valid Convex value${contextText}. To learn about Convex's supported types, see https://docs.convex.dev/using/types.`,
    );
  }
  if (value === null) {
    lastNormalizeMeta.size += 1;
    return null;
  }
  const t = typeof value;
  if (t === "string") {
    lastNormalizeMeta.size += 2 + utf8ByteLength(value as string);
    return value as Value;
  }
  if (t === "number") {
    lastNormalizeMeta.size += 9;
    return value as Value;
  }
  if (t === "boolean") {
    lastNormalizeMeta.size += 1;
    return value as Value;
  }
  if (t === "bigint") {
    if ((value as bigint) < MIN_INT64 || (value as bigint) > MAX_COMMIT_TS) {
      throw new Error(
        `BigInt ${value} does not fit into a 64-bit signed integer.`,
      );
    }
    lastNormalizeMeta.size += 9;
    return value as Value;
  }
  if (t === "function" || t === "symbol") {
    if (!trackPaths && depth > 0) {
      throw RETRY_WITH_PATHS;
    }
    const ctorName = (value as { constructor?: { name?: string } })?.constructor
      ?.name;
    const typeName = ctorName ? `${ctorName} ` : "";
    throw unsupportedTypeError(context, typeName, value, originalValue);
  }

  const proto = rawGetPrototypeOf(value) as {
    constructor?: { name?: string };
  } | null;
  if (proto !== rawObjectProto && proto !== null) {
    if (rawIsArray(value)) {
      if (ancestors.size > 0 && ancestors.has(value)) {
        if (!trackPaths && depth > 0) {
          throw RETRY_WITH_PATHS;
        }
        throw new Error(
          `Circular reference detected in Convex value${context ? ` at path ${context}` : ""}.`,
        );
      }
      const len = value.length;
      const out = new Array<Value>(len);
      let addedAncestor = false;
      let arrSize = 2;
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
          arrSize += 2 + utf8ByteLength(item as string);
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
          ancestors.add(value);
          addedAncestor = true;
        }
        out[i] = normalizeInner(
          item,
          originalValue,
          mode,
          allowPending,
          depth + 1,
          trackPaths ? `${context}[${i}]` : "",
          ancestors,
          trackPaths,
        );
      }
      if (addedAncestor) {
        ancestors.delete(value);
      }
      lastNormalizeMeta.size += arrSize;
      return out;
    }
    if (isArrayBuffer(value)) {
      lastNormalizeMeta.size += 2 + value.byteLength;
      return value.slice(0);
    }
    if (isCommitTsPlaceholder(value)) {
      if (!allowPending) {
        throw pendingCommitTsError(mode);
      }
      lastNormalizeMeta.hadPending = true;
      lastNormalizeMeta.size += 9;
      return value as Value;
    }
    if (value instanceof Set) {
      if (!trackPaths && depth > 0) {
        throw RETRY_WITH_PATHS;
      }
      throw unsupportedTypeError(context, "Set", [...value], originalValue);
    }
    if (value instanceof Map) {
      if (!trackPaths && depth > 0) {
        throw RETRY_WITH_PATHS;
      }
      throw unsupportedTypeError(context, "Map", [...value], originalValue);
    }
    if (proto?.constructor?.name !== "Object") {
      if (!trackPaths && depth > 0) {
        throw RETRY_WITH_PATHS;
      }
      const ctorName = (value as { constructor?: { name?: string } })
        .constructor?.name;
      const typeName = ctorName ? `${ctorName} ` : "";
      throw unsupportedTypeError(context, typeName, value, originalValue);
    }
  }

  const obj = value as Record<string, unknown>;
  if (ancestors.size > 0 && ancestors.has(obj)) {
    if (!trackPaths && depth > 0) {
      throw RETRY_WITH_PATHS;
    }
    throw new Error(
      `Circular reference detected in Convex value${context ? ` at path ${context}` : ""}.`,
    );
  }

  const preserveUndefined = depth === 0 && mode === "patch";

  if (
    (proto === rawObjectProto || proto === null) &&
    !hasEnumerableObjectProtoKeys() &&
    rawGetOwnPropertySymbols(obj).length === 0
  ) {
    let fastOk = true;
    let prevKey: string | null = null;
    let firstKey: string | null = null;
    let objSize = 2;
    let nestedFixups: string[] | null = null;
    let hadSystemKeys = false;

    for (const k in obj) {
      if (k === "__proto__") {
        fastOk = false;
        break;
      }
      if (prevKey !== null && prevKey > k) {
        fastOk = false;
        break;
      }
      if (!isValidObjectFieldNameFast(k)) {
        fastOk = false;
        break;
      }
      const v = obj[k];
      if (v === undefined) {
        if (!preserveUndefined) {
          fastOk = false;
          break;
        }
        prevKey = k;
        if (firstKey === null) firstKey = k;
        continue;
      }
      if (depth === 0 && (k === "_id" || k === "_creationTime")) {
        hadSystemKeys = true;
      }
      if (v === null) {
        objSize += k.length + 2;
      } else {
        const vt = typeof v;
        if (vt === "string") {
          objSize += k.length + 3 + utf8ByteLength(v as string);
        } else if (vt === "number") {
          objSize += k.length + 10;
        } else if (vt === "boolean") {
          objSize += k.length + 2;
        } else if (vt === "bigint") {
          if ((v as bigint) < MIN_INT64 || (v as bigint) > MAX_COMMIT_TS) {
            fastOk = false;
            break;
          }
          objSize += k.length + 10;
        } else if (vt === "object") {
          objSize += k.length + 1;
          if (nestedFixups === null) {
            nestedFixups = [k];
          } else {
            nestedFixups.push(k);
          }
        } else {
          fastOk = false;
          break;
        }
      }
      prevKey = k;
      if (firstKey === null) firstKey = k;
    }

    if (fastOk) {
      const out = rawAssign({}, obj) as Record<string, Value | undefined>;
      if (nestedFixups === null) {
        lastNormalizeMeta.size += objSize;
        if (depth === 0) {
          lastNormalizeMeta.isFlat = true;
          lastNormalizeMeta.nestedKeys = null;
          lastNormalizeMeta.allKeysAfterId =
            firstKey === null || firstKey > "_id";
          lastNormalizeMeta.hadSystemKeys = hadSystemKeys;
        }
        return out as Value;
      }

      ancestors.add(obj);
      let topNestedKeys: string[] | null = null;
      for (let i = 0; i < nestedFixups.length; i++) {
        const k = nestedFixups[i]!;
        const normalizedVal = normalizeInner(
          obj[k],
          originalValue,
          mode,
          allowPending,
          depth + 1,
          trackPaths ? `${context}.${k}` : "",
          ancestors,
          trackPaths,
        );
        out[k] = normalizedVal;
        if (depth === 0 && !isCommitTsPlaceholder(normalizedVal)) {
          if (topNestedKeys === null) {
            topNestedKeys = [k];
          } else {
            topNestedKeys.push(k);
          }
        }
      }
      ancestors.delete(obj);
      lastNormalizeMeta.size += objSize;
      if (depth === 0) {
        lastNormalizeMeta.isFlat = topNestedKeys === null;
        lastNormalizeMeta.nestedKeys = topNestedKeys;
        lastNormalizeMeta.allKeysAfterId =
          firstKey === null || firstKey > "_id";
        lastNormalizeMeta.hadSystemKeys = hadSystemKeys;
      }
      return out as Value;
    }
  }

  const keys = rawKeys(obj);
  const keyLen = keys.length;
  sortKeys(keys);

  let addedAncestor = false;
  const out: Record<string, Value | undefined> = {};
  let objSize = 2;
  let topNestedKeys: string[] | null = null;
  let allKeysAfterId = true;
  let hadSystemKeys = false;

  for (let i = 0; i < keyLen; i++) {
    const k = keys[i]!;
    const v = obj[k];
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
      objSize += k.length + 2;
      continue;
    }
    const vt = typeof v;
    if (vt === "string") {
      setOwnProp(out, k, v as Value);
      objSize += k.length + 3 + utf8ByteLength(v as string);
      continue;
    }
    if (vt === "number") {
      setOwnProp(out, k, v as Value);
      objSize += k.length + 10;
      continue;
    }
    if (vt === "boolean") {
      setOwnProp(out, k, v as Value);
      objSize += k.length + 2;
      continue;
    }
    if (vt === "bigint") {
      if ((v as bigint) < MIN_INT64 || (v as bigint) > MAX_COMMIT_TS) {
        throw new Error(
          `BigInt ${v} does not fit into a 64-bit signed integer.`,
        );
      }
      setOwnProp(out, k, v as Value);
      objSize += k.length + 10;
      continue;
    }
    if (vt === "object" && !addedAncestor) {
      ancestors.add(obj);
      addedAncestor = true;
    }
    objSize += k.length + 1;
    const normalizedVal = normalizeInner(
      v,
      originalValue,
      mode,
      allowPending,
      depth + 1,
      trackPaths ? `${context}.${k}` : "",
      ancestors,
      trackPaths,
    );
    setOwnProp(out, k, normalizedVal);
    if (depth === 0 && !isCommitTsPlaceholder(normalizedVal)) {
      if (topNestedKeys === null) {
        topNestedKeys = [k];
      } else {
        topNestedKeys.push(k);
      }
    }
  }
  if (addedAncestor) {
    ancestors.delete(obj);
  }
  lastNormalizeMeta.size += objSize;
  if (depth === 0) {
    lastNormalizeMeta.isFlat = topNestedKeys === null;
    lastNormalizeMeta.nestedKeys = topNestedKeys;
    lastNormalizeMeta.allKeysAfterId = allKeysAfterId;
    lastNormalizeMeta.hadSystemKeys = hadSystemKeys;
  }
  return out as Value;
}

export function normalizeAndCloneConvexValue(
  value: unknown,
  mode: NormalizeMode,
): Value {
  lastNormalizeMeta.hadPending = false;
  lastNormalizeMeta.size = 0;
  lastNormalizeMeta.isFlat = true;
  lastNormalizeMeta.nestedKeys = null;
  lastNormalizeMeta.allKeysAfterId = true;
  lastNormalizeMeta.hadSystemKeys = false;

  if (
    value === undefined &&
    (mode === "return" || mode === "nestedReturn" || mode === "convexError")
  ) {
    lastNormalizeMeta.size = 1;
    return null;
  }
  const allowPending = allowsPendingCommitTs(mode);
  const useShared = !ancestorsInUse;
  const ancestors = useShared ? sharedAncestors : new Set<object>();
  if (useShared) {
    ancestorsInUse = true;
  }
  try {
    return normalizeInner(
      value,
      value,
      mode,
      allowPending,
      0,
      "",
      ancestors,
      false,
    );
  } catch (err) {
    if (err === RETRY_WITH_PATHS) {
      if (ancestors.size > 0) {
        ancestors.clear();
      }
      normalizeInner(
        value,
        value,
        mode,
        allowPending,
        0,
        "",
        ancestors,
        true,
      );
    }
    throw err;
  } finally {
    if (useShared) {
      if (ancestors.size > 0) {
        ancestors.clear();
      }
      ancestorsInUse = false;
    }
  }
}

function cloneConvexValue<T>(value: T): T {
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
      for (const k in src) {
        if (!checkOwn || rawHasOwn.call(src, k)) {
          const v = src[k];
          setOwnProp(
            out,
            k,
            v !== null && typeof v === "object" ? cloneConvexValue(v) : v,
          );
        }
      }
      return out as unknown as T;
    }
    if (rawIsArray(value)) {
      const len = value.length;
      const out = new Array<unknown>(len);
      for (let i = 0; i < len; i++) {
        const v = value[i];
        out[i] = v !== null && typeof v === "object" ? cloneConvexValue(v) : v;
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
  if (rawHasOwn.call(entry.doc, "__proto__")) {
    return cloneConvexValue(entry.doc);
  }
  if (entry.isFlat) {
    return rawAssign({}, entry.doc) as StoredDocument;
  }
  const copy = rawAssign({}, entry.doc) as Record<string, unknown>;
  const nestedKeys = entry.nestedKeys!;
  for (let i = 0; i < nestedKeys.length; i++) {
    const k = nestedKeys[i]!;
    copy[k] = cloneConvexValue(copy[k]);
  }
  return copy as StoredDocument;
}

export function buildDocEntry(
  doc: StoredDocument,
  knownSize?: number,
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
  return {
    doc,
    size: knownSize !== undefined ? knownSize : computeConvexValueSize(doc),
    isFlat: nestedKeys === null,
    nestedKeys,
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
    size: entry.size,
    isFlat: entry.isFlat,
    nestedKeys: entry.nestedKeys,
  };
}

export function utf8ByteLength(str: string): number {
  const len = str.length;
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

const fieldPathCache = new Map<string, readonly string[]>();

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

export function tableNameFromId(id: string): string | null {
  if (typeof id !== "string" || id.length === 0) {
    return null;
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
    return JSON.stringify(convexToJson(value as Value));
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
