export const RawObject = ({} as object).constructor as ObjectConstructor;
export const RawArray = ([] as unknown[])
  .constructor as unknown as ArrayConstructor;
export const RawMap = globalThis.Map;
export const RawSet = globalThis.Set;
export const RawMath = globalThis.Math;
const RawArrayBuffer = globalThis.ArrayBuffer;

export const rawHasOwn = RawObject.prototype.hasOwnProperty;
export const rawPropertyIsEnumerable = RawObject.prototype.propertyIsEnumerable;
export const rawObjToString = RawObject.prototype.toString;
export const rawGetPrototypeOf = RawObject.getPrototypeOf;
export const rawDefineProperty = RawObject.defineProperty;
export const rawAssign = RawObject.assign;
export const rawKeys = RawObject.keys;
export const rawEntries = RawObject.entries;
export const rawValues = RawObject.values;
export const rawCreate = RawObject.create;
export const rawObjectIs = RawObject.is;
export const rawIsArray = RawArray.isArray;
export const rawObjectProto = RawObject.prototype;

export function isArrayBuffer(value: unknown): value is ArrayBuffer {
  if (value instanceof RawArrayBuffer) {
    return true;
  }
  return (
    typeof value === "object" &&
    value !== null &&
    rawObjToString.call(value) === "[object ArrayBuffer]"
  );
}

const EMPTY_OBJ: Record<string, unknown> = {};

export function hasEnumerableObjectProtoKeys(): boolean {
  for (const _k in EMPTY_OBJ) {
    return true;
  }
  return false;
}
