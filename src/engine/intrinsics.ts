const RawObject = ({} as object).constructor as ObjectConstructor;
const RawArray = ([] as unknown[]).constructor as unknown as ArrayConstructor;

export const rawHasOwn = RawObject.prototype.hasOwnProperty;
export const rawPropertyIsEnumerable = RawObject.prototype.propertyIsEnumerable;
export const rawObjToString = RawObject.prototype.toString;
export const rawGetPrototypeOf = RawObject.getPrototypeOf;
export const rawGetOwnPropertySymbols = RawObject.getOwnPropertySymbols;
export const rawDefineProperty = RawObject.defineProperty;
export const rawAssign = RawObject.assign;
export const rawKeys = RawObject.keys;
export const rawEntries = RawObject.entries;
export const rawValues = RawObject.values;
export const rawCreate = RawObject.create;
export const rawIsArray = RawArray.isArray;
export const rawObjectProto = RawObject.prototype;

const EMPTY_OBJ: Record<string, unknown> = {};

export function hasEnumerableObjectProtoKeys(): boolean {
  for (const _k in EMPTY_OBJ) {
    return true;
  }
  return false;
}
