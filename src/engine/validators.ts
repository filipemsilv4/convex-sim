/*
 * Copyright 2024 Convex, Inc.
 * Modifications Copyright 2026 Filipe Silva
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * Portions (schema table export and validator error formatting conventions)
 * adapted from convex/convex-test (Apache-2.0).
 */

import type { GenericSchema, SchemaDefinition } from "convex/server";
import { jsonToConvex, type JSONValue } from "convex/values";
import {
  hasEnumerableObjectProtoKeys,
  rawEntries,
  rawGetPrototypeOf,
  rawHasOwn,
  rawIsArray,
  rawKeys,
  rawObjectProto,
  rawObjToString,
  rawPropertyIsEnumerable,
  rawValues,
} from "./intrinsics.js";
import type { StoredDocument } from "./types.js";
import {
  compareKeyTuples,
  compareStrings,
  compareValues,
  evaluateFieldPath,
  hasPendingValues,
  isArrayBuffer,
  isCommitTsPlaceholder,
  isIdForTable,
  isSimpleObject,
  resolvePendingValues,
  safeStringifyConvexValue,
  type IndexKeyElement,
} from "./values.js";

type ObjectFieldType = {
  fieldType: ValidatorJSON;
  optional: boolean;
};

export type ValidatorJSON =
  | { type: "null" }
  | { type: "number" }
  | { type: "bigint" }
  | { type: "commitTs" }
  | { type: "boolean" }
  | { type: "string" }
  | { type: "bytes" }
  | { type: "function" }
  | { type: "any" }
  | { type: "literal"; value: JSONValue }
  | { type: "id"; tableName: string }
  | { type: "array"; value: ValidatorJSON }
  | { type: "record"; keys: ValidatorJSON; values: ObjectFieldType }
  | { type: "object"; value: Record<string, ObjectFieldType> }
  | { type: "union"; value: ValidatorJSON[] };

type IndexDescriptor = {
  indexDescriptor: string;
  fields: string[];
};

type SearchIndexDescriptor = {
  indexDescriptor: string;
  searchField: string;
  filterFields: string[];
};

type VectorIndexDescriptor = {
  indexDescriptor: string;
  vectorField: string;
  dimensions: number;
  filterFields: string[];
};

export type SchemaTableExport = {
  indexes: IndexDescriptor[];
  searchIndexes?: SearchIndexDescriptor[];
  vectorIndexes?: VectorIndexDescriptor[];
  documentType: ValidatorJSON;
};

export type IndexKeyComparator = (
  a: readonly IndexKeyElement[],
  b: readonly IndexKeyElement[],
) => number;

export type IndexKeyExtractor = (doc: StoredDocument) => IndexKeyElement[];

export type ParsedSchema = {
  schemaValidation: boolean;
  tables: Map<string, SchemaTableExport>;
  indexFieldsByTable: Map<string, Map<string, string[]>>;
  indexComparatorsByTable: Map<string, Map<string, IndexKeyComparator>>;
  indexExtractorsByTable: Map<string, Map<string, IndexKeyExtractor>>;
  docValidators: Map<string, CompiledValidator>;
  storedDocValidators: Map<string, CompiledValidator>;
};

export const BY_ID_INDEX_FIELDS: string[] = ["_id"];
export const BY_CREATION_TIME_INDEX_FIELDS: string[] = [
  "_creationTime",
  "_id",
];

export const BY_CREATION_TIME_COMPARATOR: IndexKeyComparator = (a, b) => {
  const a0 = a[0];
  const b0 = b[0];
  if (a0 !== b0) {
    if (
      typeof a0 === "number" &&
      typeof b0 === "number" &&
      a0 === a0 &&
      b0 === b0
    ) {
      return a0 < b0 ? -1 : 1;
    }
    return compareValues(a0, b0);
  }
  if (typeof a0 === "number" && a0 === 0) {
    const aNeg = Object.is(a0, -0);
    const bNeg = Object.is(b0, -0);
    if (aNeg !== bNeg) return aNeg ? -1 : 1;
  }
  if (a.length < 2 || b.length < 2) {
    return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
  }
  const a1 = a[1];
  const b1 = b[1];
  if (a1 === b1) {
    return 0;
  }
  if (typeof a1 === "string" && typeof b1 === "string") {
    return a1 < b1 ? -1 : 1;
  }
  return compareValues(a1, b1);
};

export const BY_CREATION_TIME_EXTRACTOR: IndexKeyExtractor = (doc) => [
  doc._creationTime,
  doc._id,
];

function isPureAsciiString(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) >= 0x80) {
      return false;
    }
  }
  return true;
}

function isAsciiStringColumnValidator(validator: ValidatorJSON): boolean {
  switch (validator.type) {
    case "id":
      return isPureAsciiString(validator.tableName);
    case "null":
    case "number":
    case "bigint":
    case "commitTs":
    case "boolean":
    case "bytes":
      return true;
    case "literal":
      return (
        typeof validator.value !== "string" || isPureAsciiString(validator.value)
      );
    case "union":
      for (let i = 0; i < validator.value.length; i++) {
        if (!isAsciiStringColumnValidator(validator.value[i]!)) {
          return false;
        }
      }
      return true;
    default:
      return false;
  }
}

function isFieldAsciiGuaranteed(
  docType: ValidatorJSON,
  fieldPath: string,
  schemaValidation: boolean,
): boolean {
  if (fieldPath === "_id") {
    return true;
  }
  if (!schemaValidation || fieldPath.includes(".")) {
    return false;
  }
  if (docType.type === "object") {
    const fieldSpec = docType.value[fieldPath];
    if (fieldSpec === undefined) {
      return true;
    }
    return isAsciiStringColumnValidator(fieldSpec.fieldType);
  }
  if (docType.type === "union") {
    for (let i = 0; i < docType.value.length; i++) {
      if (!isFieldAsciiGuaranteed(docType.value[i]!, fieldPath, true)) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function compareElemAscii(a: IndexKeyElement, b: IndexKeyElement): number {
  if (a === b) {
    if (typeof a === "number" && a === 0) {
      const aNeg = Object.is(a, -0);
      const bNeg = Object.is(b, -0);
      return aNeg === bNeg ? 0 : aNeg ? -1 : 1;
    }
    return 0;
  }
  if (typeof a === "string" && typeof b === "string") {
    return a < b ? -1 : 1;
  }
  if (typeof a === "number" && typeof b === "number" && a === a && b === b) {
    return a < b ? -1 : 1;
  }
  return compareValues(a, b);
}

function compareElemGeneral(a: IndexKeyElement, b: IndexKeyElement): number {
  if (a === b) {
    if (typeof a === "number" && a === 0) {
      const aNeg = Object.is(a, -0);
      const bNeg = Object.is(b, -0);
      return aNeg === bNeg ? 0 : aNeg ? -1 : 1;
    }
    return 0;
  }
  if (typeof a === "number" && typeof b === "number" && a === a && b === b) {
    return a < b ? -1 : 1;
  }
  if (typeof a === "string" && typeof b === "string") {
    return compareStrings(a, b);
  }
  return compareValues(a, b);
}

function compareCreationTimeAndIdTail(
  a: readonly IndexKeyElement[],
  b: readonly IndexKeyElement[],
  ctIdx: number,
  idIdx: number,
): number {
  const aCt = a[ctIdx];
  const bCt = b[ctIdx];
  if (aCt !== bCt) {
    if (
      typeof aCt === "number" &&
      typeof bCt === "number" &&
      aCt === aCt &&
      bCt === bCt
    ) {
      return aCt < bCt ? -1 : 1;
    }
    return compareValues(aCt, bCt);
  }
  if (aCt === 0 && typeof aCt === "number") {
    const aNeg = Object.is(aCt, -0);
    const bNeg = Object.is(bCt, -0);
    if (aNeg !== bNeg) return aNeg ? -1 : 1;
  }
  if (a.length <= idIdx || b.length <= idIdx) {
    return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
  }
  const aId = a[idIdx];
  const bId = b[idIdx];
  if (aId === bId) return 0;
  if (typeof aId === "string" && typeof bId === "string") {
    return aId < bId ? -1 : 1;
  }
  return compareValues(aId, bId);
}

function compileIndexComparator(
  fields: readonly string[],
  asciiFlags: readonly boolean[],
): IndexKeyComparator {
  const n = fields.length;
  if (n === 2 && fields[0] === "_creationTime" && fields[1] === "_id") {
    return BY_CREATION_TIME_COMPARATOR;
  }
  if (n === 3 && fields[1] === "_creationTime" && fields[2] === "_id") {
    const cmp0 = asciiFlags[0] ? compareElemAscii : compareElemGeneral;
    return (a, b) => {
      const c0 = cmp0(a[0], b[0]);
      if (c0 !== 0) return c0;
      if (a.length < 2 || b.length < 2) {
        return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
      }
      return compareCreationTimeAndIdTail(a, b, 1, 2);
    };
  }
  if (n === 4 && fields[2] === "_creationTime" && fields[3] === "_id") {
    const cmp0 = asciiFlags[0] ? compareElemAscii : compareElemGeneral;
    const cmp1 = asciiFlags[1] ? compareElemAscii : compareElemGeneral;
    return (a, b) => {
      const c0 = cmp0(a[0], b[0]);
      if (c0 !== 0) return c0;
      if (a.length < 2 || b.length < 2) {
        return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
      }
      const c1 = cmp1(a[1], b[1]);
      if (c1 !== 0) return c1;
      if (a.length < 3 || b.length < 3) {
        return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
      }
      return compareCreationTimeAndIdTail(a, b, 2, 3);
    };
  }

  let anyAscii = false;
  for (let i = 0; i < asciiFlags.length; i++) {
    if (asciiFlags[i]) {
      anyAscii = true;
      break;
    }
  }
  if (!anyAscii) {
    return compareKeyTuples;
  }
  const flags = asciiFlags.slice();
  return (a, b) => {
    const len = a.length < b.length ? a.length : b.length;
    for (let i = 0; i < len; i++) {
      const cmp = flags[i]
        ? compareElemAscii(a[i], b[i])
        : compareElemGeneral(a[i], b[i]);
      if (cmp !== 0) {
        return cmp;
      }
    }
    return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
  };
}

function readFlatField(doc: StoredDocument, field: string): IndexKeyElement {
  if (!rawHasOwn.call(doc, field)) {
    return undefined;
  }
  const v = doc[field];
  return (
    v !== null && typeof v === "object" ? resolvePendingValues(v) : v
  ) as IndexKeyElement;
}

export function compileIndexExtractor(
  fields: readonly string[],
): IndexKeyExtractor {
  const n = fields.length;
  if (n === 2 && fields[0] === "_creationTime" && fields[1] === "_id") {
    return BY_CREATION_TIME_EXTRACTOR;
  }
  if (n === 1 && fields[0] === "_id") {
    return (doc) => [doc._id];
  }
  let allFlat = true;
  for (let i = 0; i < n; i++) {
    if (fields[i]!.includes(".")) {
      allFlat = false;
      break;
    }
  }
  if (allFlat) {
    if (n === 3 && fields[1] === "_creationTime" && fields[2] === "_id") {
      const f0 = fields[0]!;
      return (doc) => [readFlatField(doc, f0), doc._creationTime, doc._id];
    }
    if (n === 4 && fields[2] === "_creationTime" && fields[3] === "_id") {
      const f0 = fields[0]!;
      const f1 = fields[1]!;
      return (doc) => [
        readFlatField(doc, f0),
        readFlatField(doc, f1),
        doc._creationTime,
        doc._id,
      ];
    }
    if (n === 2) {
      const f0 = fields[0]!;
      const f1 = fields[1]!;
      return (doc) => [readFlatField(doc, f0), readFlatField(doc, f1)];
    }
    const flatFields = fields.slice();
    return (doc) => {
      const out = new Array<IndexKeyElement>(n);
      for (let i = 0; i < n; i++) {
        out[i] = readFlatField(doc, flatFields[i]!);
      }
      return out;
    };
  }
  const pathFields = fields.slice();
  return (doc) => {
    const out = new Array<IndexKeyElement>(n);
    for (let i = 0; i < n; i++) {
      out[i] = evaluateFieldPath(pathFields[i]!, doc);
    }
    return out;
  };
}

export type CompiledValidator = (value: unknown) => string | null;

export const MAX_DOCUMENT_SIZE = 1 << 20;

const IDENTIFIER_RE = /(^_(id|creationTime)$)|^[a-zA-Z][a-zA-Z0-9_]*$/;

function isValidIdentifier(name: string): boolean {
  return IDENTIFIER_RE.test(name);
}

function validateFieldNames(validator: ValidatorJSON): void {
  if (validator.type === "object") {
    const keys = rawKeys(validator.value);
    for (let i = 0; i < keys.length; i++) {
      const fieldName = keys[i]!;
      if (!isValidIdentifier(fieldName)) {
        throw new Error(
          `Field names must be valid identifiers, got "${fieldName}"`,
        );
      }
    }
  } else if (validator.type === "union") {
    for (let i = 0; i < validator.value.length; i++) {
      validateFieldNames(validator.value[i]!);
    }
  }
}

function isStringSubtype(validator: ValidatorJSON): boolean {
  switch (validator.type) {
    case "string":
    case "id":
      return true;
    case "literal":
      return typeof validator.value === "string";
    case "union":
      return validator.value.every(isStringSubtype);
    default:
      return false;
  }
}

function hasStringLiteral(validator: ValidatorJSON): boolean {
  if (validator.type === "literal") {
    return typeof validator.value === "string";
  }
  if (validator.type === "union") {
    return validator.value.some(hasStringLiteral);
  }
  return false;
}

function validateRecordDefinition(
  validator: Extract<ValidatorJSON, { type: "record" }>,
): void {
  if (!isStringSubtype(validator.keys)) {
    throw new Error(
      `Records can only have string keys. Your validator contains a record with key typed as \`${validator.keys.type}\`, which is not a subtype of \`v.string()\``,
    );
  }
  if (hasStringLiteral(validator.keys)) {
    throw new Error("Records cannot have string literal keys");
  }
}

export function validateValidatorDefinition(validator: ValidatorJSON): void {
  switch (validator.type) {
    case "array":
      validateValidatorDefinition(validator.value);
      return;
    case "union":
      for (let i = 0; i < validator.value.length; i++) {
        validateValidatorDefinition(validator.value[i]!);
      }
      return;
    case "object": {
      const fields = rawValues(validator.value);
      for (let i = 0; i < fields.length; i++) {
        validateValidatorDefinition(fields[i]!.fieldType);
      }
      return;
    }
    case "record":
      validateRecordDefinition(validator);
      validateValidatorDefinition(validator.keys);
      validateValidatorDefinition(validator.values.fieldType);
      return;
    default:
      return;
  }
}

function validateSchemaTables(
  tablesMap: ReadonlyMap<string, SchemaTableExport>,
): void {
  tablesMap.forEach((table, tableName) => {
    if (!isValidIdentifier(tableName)) {
      throw new Error(
        `Table names must be valid identifiers, got "${tableName}"`,
      );
    }

    validateFieldNames(table.documentType);
    validateValidatorDefinition(table.documentType);

    for (let i = 0; i < table.indexes.length; i++) {
      const indexDescriptor = table.indexes[i]!.indexDescriptor;
      if (!isValidIdentifier(indexDescriptor)) {
        throw new Error(
          `Index names must be valid identifiers, got "${indexDescriptor}"`,
        );
      }
    }
  });
}

function formatLiteral(value: unknown): string {
  if (Object.is(value, -0)) {
    return "-0";
  }
  if (typeof value === "symbol") {
    return value.toString();
  }
  if (typeof value === "object" && value !== null) {
    return rawObjToString.call(value);
  }
  return String(value);
}

const compiledValidatorCache = new WeakMap<object, CompiledValidator>();
const compiledStoredValidatorCache = new WeakMap<object, CompiledValidator>();

const validateNull: CompiledValidator = (value) =>
  value !== null
    ? `Validator error: Expected \`null\`, got \`${String(value)}\``
    : null;

const validateNumber: CompiledValidator = (value) =>
  typeof value !== "number"
    ? `Validator error: Expected \`number\`, got \`${String(value)}\``
    : null;

const validateBigint: CompiledValidator = (value) =>
  typeof value !== "bigint"
    ? `Validator error: Expected \`bigint\`, got \`${String(value)}\``
    : null;

const validateCommitTs: CompiledValidator = (value) =>
  typeof value !== "bigint" && !isCommitTsPlaceholder(value)
    ? `Validator error: Expected \`v.commitTs()\`, got \`${String(value)}\``
    : null;

const validateBoolean: CompiledValidator = (value) =>
  typeof value !== "boolean"
    ? `Validator error: Expected \`boolean\`, got \`${String(value)}\``
    : null;

const validateString: CompiledValidator = (value) =>
  typeof value !== "string"
    ? `Validator error: Expected \`string\`, got \`${String(value)}\``
    : null;

const validateBytes: CompiledValidator = (value) =>
  !isArrayBuffer(value)
    ? `Validator error: Expected \`ArrayBuffer\`, got \`${String(value)}\``
    : null;

const validateFunction: CompiledValidator = (value) =>
  typeof value !== "string" || !value.startsWith("function://")
    ? `Validator error: Expected \`v.function()\`, got \`${String(value)}\``
    : null;

const validateAny: CompiledValidator = () => null;

function compileObjectValidator(
  validatorJson: Extract<ValidatorJSON, { type: "object" }>,
  allowSystemFields: boolean,
): CompiledValidator {
  const fieldSpecs: Array<{
    key: string;
    optional: boolean;
    validate: CompiledValidator;
  }> = [];
  const allowedKeys = new Set<string>();
  const entries = rawEntries(validatorJson.value);
  for (let i = 0; i < entries.length; i++) {
    const [k, spec] = entries[i]!;
    allowedKeys.add(k);
    fieldSpecs.push({
      key: k,
      optional: spec.optional,
      validate: compileValidator(spec.fieldType, false),
    });
  }
  const checkSystemId = allowSystemFields && !allowedKeys.has("_id");
  const checkSystemCreationTime =
    allowSystemFields && !allowedKeys.has("_creationTime");
  if (allowSystemFields) {
    allowedKeys.add("_id");
    allowedKeys.add("_creationTime");
  }
  const specLen = fieldSpecs.length;
  return (value) => {
    if (typeof value !== "object") {
      return `Validator error: Expected \`object\`, got \`${String(value)}\``;
    }
    if (!isSimpleObject(value)) {
      return `Validator error: Expected a plain old JavaScript \`object\`, got \`${String(value)}\``;
    }
    let matchedOwnKeys = 0;
    for (let i = 0; i < specLen; i++) {
      const spec = fieldSpecs[i]!;
      const k = spec.key;
      const fieldVal = rawHasOwn.call(value, k) ? value[k] : undefined;
      if (fieldVal === undefined) {
        if (!spec.optional) {
          return `Validator error: Missing required field \`${k}\` in object`;
        }
        if (rawPropertyIsEnumerable.call(value, k)) {
          matchedOwnKeys += 1;
        }
      } else {
        if (rawPropertyIsEnumerable.call(value, k)) {
          matchedOwnKeys += 1;
        }
        const err = spec.validate(fieldVal);
        if (err !== null) {
          return err;
        }
      }
    }
    if (checkSystemId && rawPropertyIsEnumerable.call(value, "_id")) {
      matchedOwnKeys += 1;
    }
    if (
      checkSystemCreationTime &&
      rawPropertyIsEnumerable.call(value, "_creationTime")
    ) {
      matchedOwnKeys += 1;
    }
    const proto = rawGetPrototypeOf(value);
    if (
      (proto === rawObjectProto || proto === null) &&
      !hasEnumerableObjectProtoKeys()
    ) {
      let totalKeys = 0;
      for (const _k in value) {
        totalKeys += 1;
      }
      if (totalKeys === matchedOwnKeys) {
        return null;
      }
    }
    const keys = rawKeys(value);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (!allowedKeys.has(k)) {
        return `Validator error: Unexpected field \`${k}\` in object`;
      }
    }
    return null;
  };
}

function compileUnionValidator(
  validatorJson: Extract<ValidatorJSON, { type: "union" }>,
  allowSystemFields: boolean,
): CompiledValidator {
  const rawBranches = validatorJson.value;
  const expectedTypes = rawBranches.map((b) => b.type).join(", ");

  if (rawBranches.length >= 2) {
    let allLiterals = true;
    for (let i = 0; i < rawBranches.length; i++) {
      if (rawBranches[i]!.type !== "literal") {
        allLiterals = false;
        break;
      }
    }
    if (allLiterals) {
      const literalSet = new Set<unknown>();
      let hasPosZero = false;
      let hasNegZero = false;
      for (let i = 0; i < rawBranches.length; i++) {
        const lit = jsonToConvex(
          (rawBranches[i]! as Extract<ValidatorJSON, { type: "literal" }>)
            .value,
        );
        if (typeof lit === "number" && lit === 0) {
          if (Object.is(lit, -0)) {
            hasNegZero = true;
          } else {
            hasPosZero = true;
          }
        } else {
          literalSet.add(lit);
        }
      }
      if (!hasPosZero && !hasNegZero) {
        return (value) =>
          literalSet.has(value)
            ? null
            : `Validator error: Expected one of ${expectedTypes}, got \`${safeStringifyConvexValue(value)}\``;
      }
      return (value) => {
        if (typeof value === "number" && value === 0) {
          if (Object.is(value, -0) ? hasNegZero : hasPosZero) {
            return null;
          }
        } else if (literalSet.has(value)) {
          return null;
        }
        return `Validator error: Expected one of ${expectedTypes}, got \`${safeStringifyConvexValue(value)}\``;
      };
    }

    const objectBranches: Array<Extract<ValidatorJSON, { type: "object" }>> =
      [];
    let hasNullBranch = false;
    const otherBranches: ValidatorJSON[] = [];
    for (let i = 0; i < rawBranches.length; i++) {
      const b = rawBranches[i]!;
      if (b.type === "object") {
        objectBranches.push(b);
      } else if (b.type === "null") {
        hasNullBranch = true;
      } else {
        otherBranches.push(b);
      }
    }

    if (objectBranches.length >= 2) {
      const firstObj = objectBranches[0]!;
      const candidateKeys = rawKeys(firstObj.value);
      let discKey: string | null = null;
      for (let ci = 0; ci < candidateKeys.length; ci++) {
        const key = candidateKeys[ci]!;
        const firstField = firstObj.value[key]!;
        if (firstField.optional || firstField.fieldType.type !== "literal") {
          continue;
        }
        let validDisc = true;
        const seen = new Set<unknown>();
        let seenPosZero = false;
        let seenNegZero = false;
        for (let bi = 0; bi < objectBranches.length; bi++) {
          const field = objectBranches[bi]!.value[key];
          if (
            field === undefined ||
            field.optional ||
            field.fieldType.type !== "literal"
          ) {
            validDisc = false;
            break;
          }
          const lit = jsonToConvex(field.fieldType.value);
          if (typeof lit === "number" && lit === 0) {
            if (Object.is(lit, -0)) {
              if (seenNegZero) {
                validDisc = false;
                break;
              }
              seenNegZero = true;
            } else {
              if (seenPosZero) {
                validDisc = false;
                break;
              }
              seenPosZero = true;
            }
          } else {
            if (seen.has(lit)) {
              validDisc = false;
              break;
            }
            seen.add(lit);
          }
        }
        if (validDisc) {
          discKey = key;
          break;
        }
      }

      if (discKey !== null) {
        const key = discKey;
        const branchMap = new Map<unknown, CompiledValidator>();
        let posZeroBranch: CompiledValidator | undefined;
        let negZeroBranch: CompiledValidator | undefined;
        let hasZeroDisc = false;

        for (let bi = 0; bi < objectBranches.length; bi++) {
          const objBranch = objectBranches[bi]!;
          const lit = jsonToConvex(
            (
              objBranch.value[key]!.fieldType as Extract<
                ValidatorJSON,
                { type: "literal" }
              >
            ).value,
          );
          const compiledObj = compileValidator(objBranch, allowSystemFields);
          if (typeof lit === "number" && lit === 0) {
            hasZeroDisc = true;
            if (Object.is(lit, -0)) {
              negZeroBranch = compiledObj;
            } else {
              posZeroBranch = compiledObj;
            }
          } else {
            branchMap.set(lit, compiledObj);
          }
        }

        const compiledOther = otherBranches.map((b) =>
          compileValidator(b, allowSystemFields),
        );

        return (value) => {
          if (value === null) {
            if (hasNullBranch) return null;
          } else if (typeof value === "object" && isSimpleObject(value)) {
            const discVal = rawHasOwn.call(value, key) ? value[key] : undefined;
            if (discVal !== undefined) {
              let branch: CompiledValidator | undefined;
              if (hasZeroDisc && typeof discVal === "number" && discVal === 0) {
                branch = Object.is(discVal, -0)
                  ? negZeroBranch
                  : posZeroBranch;
              } else {
                branch = branchMap.get(discVal);
              }
              if (branch !== undefined && branch(value) === null) {
                return null;
              }
            }
          }
          for (let i = 0; i < compiledOther.length; i++) {
            if (compiledOther[i]!(value) === null) {
              return null;
            }
          }
          return `Validator error: Expected one of ${expectedTypes}, got \`${safeStringifyConvexValue(value)}\``;
        };
      }
    }
  }

  const branches = rawBranches.map((branch) =>
    compileValidator(branch, allowSystemFields),
  );
  return (value) => {
    for (let i = 0; i < branches.length; i++) {
      if (branches[i]!(value) === null) {
        return null;
      }
    }
    return `Validator error: Expected one of ${expectedTypes}, got \`${safeStringifyConvexValue(value)}\``;
  };
}

export function compileValidator(
  validatorJson: ValidatorJSON,
  allowSystemFields = false,
): CompiledValidator {
  const cache = allowSystemFields
    ? compiledStoredValidatorCache
    : compiledValidatorCache;
  const cached = cache.get(validatorJson);
  if (cached !== undefined) {
    return cached;
  }

  let compiled: CompiledValidator;
  switch (validatorJson.type) {
    case "null":
      compiled = validateNull;
      break;
    case "number":
      compiled = validateNumber;
      break;
    case "bigint":
      compiled = validateBigint;
      break;
    case "commitTs":
      compiled = validateCommitTs;
      break;
    case "boolean":
      compiled = validateBoolean;
      break;
    case "string":
      compiled = validateString;
      break;
    case "bytes":
      compiled = validateBytes;
      break;
    case "function":
      compiled = validateFunction;
      break;
    case "any":
      compiled = validateAny;
      break;
    case "literal": {
      const expected = jsonToConvex(validatorJson.value);
      const expectedFormatted = formatLiteral(expected);
      compiled = (value) => {
        if (!Object.is(value, expected)) {
          return `Validator error: Expected \`${expectedFormatted}\`, got \`${formatLiteral(value)}\``;
        }
        return null;
      };
      break;
    }
    case "id": {
      const expectedTable = validatorJson.tableName;
      compiled = (value) => {
        if (typeof value !== "string") {
          return `Validator error: Expected \`string\`, got \`${String(value)}\``;
        }
        if (!isIdForTable(value, expectedTable)) {
          return `Validator error: Expected ID for table "${expectedTable}", got \`${value}\``;
        }
        return null;
      };
      break;
    }
    case "array": {
      const itemValidator = compileValidator(validatorJson.value, false);
      compiled = (value) => {
        if (!rawIsArray(value)) {
          return `Validator error: Expected \`Array\`, got \`${String(value)}\``;
        }
        for (let i = 0; i < value.length; i++) {
          const err = itemValidator(value[i]);
          if (err !== null) {
            return err;
          }
        }
        return null;
      };
      break;
    }
    case "record": {
      const keyValidator = compileValidator(validatorJson.keys, false);
      const valueValidator = compileValidator(
        validatorJson.values.fieldType,
        false,
      );
      compiled = (value) => {
        if (!isSimpleObject(value)) {
          return `Validator error: Expected a plain old JavaScript \`object\`, got \`${String(value)}\``;
        }
        const keys = rawKeys(value);
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i]!;
          const entry = value[key];
          if (entry === undefined) {
            continue;
          }
          const keyErr = keyValidator(key);
          if (keyErr !== null) {
            return keyErr;
          }
          const valErr = valueValidator(entry);
          if (valErr !== null) {
            return valErr;
          }
        }
        return null;
      };
      break;
    }
    case "union": {
      compiled = compileUnionValidator(validatorJson, allowSystemFields);
      break;
    }
    case "object": {
      compiled = compileObjectValidator(validatorJson, allowSystemFields);
      break;
    }
    default: {
      const _exhaustive: never = validatorJson;
      compiled = () =>
        `Validator error: Unknown validator type ${JSON.stringify(_exhaustive)}`;
    }
  }

  cache.set(validatorJson, compiled);
  return compiled;
}

const parsedSchemaCache = new WeakMap<object, ParsedSchema>();

export function exportSchemaTables(
  schema: SchemaDefinition<GenericSchema, boolean> | null,
): ParsedSchema | null {
  if (schema === null) {
    return null;
  }
  const cached = parsedSchemaCache.get(schema);
  if (cached !== undefined) {
    return cached;
  }

  const rawSchema = schema as unknown as {
    schemaValidation?: boolean;
    tables: Record<string, { export: () => SchemaTableExport }>;
  };
  const tables = new Map<string, SchemaTableExport>();
  const rawTableEntries = rawEntries(rawSchema.tables);
  for (let i = 0; i < rawTableEntries.length; i++) {
    const [name, tableSchema] = rawTableEntries[i]!;
    tables.set(name, tableSchema.export());
  }

  validateSchemaTables(tables);

  const schemaValidation = rawSchema.schemaValidation !== false;
  const indexFieldsByTable = new Map<string, Map<string, string[]>>();
  const indexComparatorsByTable = new Map<
    string,
    Map<string, IndexKeyComparator>
  >();
  const indexExtractorsByTable = new Map<
    string,
    Map<string, IndexKeyExtractor>
  >();
  const docValidators = new Map<string, CompiledValidator>();
  const storedDocValidators = new Map<string, CompiledValidator>();

  for (const [tableName, tableExport] of tables) {
    const idxMap = new Map<string, string[]>();
    const cmpMap = new Map<string, IndexKeyComparator>();
    const extMap = new Map<string, IndexKeyExtractor>();

    idxMap.set("by_id", BY_ID_INDEX_FIELDS);
    cmpMap.set("by_id", compileIndexComparator(BY_ID_INDEX_FIELDS, [true]));
    extMap.set("by_id", compileIndexExtractor(BY_ID_INDEX_FIELDS));

    idxMap.set("by_creation_time", BY_CREATION_TIME_INDEX_FIELDS);
    cmpMap.set("by_creation_time", BY_CREATION_TIME_COMPARATOR);
    extMap.set("by_creation_time", BY_CREATION_TIME_EXTRACTOR);

    for (let i = 0; i < tableExport.indexes.length; i++) {
      const idx = tableExport.indexes[i]!;
      const fullFields = idx.fields.concat(["_creationTime", "_id"]);
      idxMap.set(idx.indexDescriptor, fullFields);
      const asciiFlags = fullFields.map((f) =>
        isFieldAsciiGuaranteed(tableExport.documentType, f, schemaValidation),
      );
      cmpMap.set(
        idx.indexDescriptor,
        compileIndexComparator(fullFields, asciiFlags),
      );
      extMap.set(idx.indexDescriptor, compileIndexExtractor(fullFields));
    }
    indexFieldsByTable.set(tableName, idxMap);
    indexComparatorsByTable.set(tableName, cmpMap);
    indexExtractorsByTable.set(tableName, extMap);
    docValidators.set(
      tableName,
      compileValidator(tableExport.documentType, false),
    );
    storedDocValidators.set(
      tableName,
      compileValidator(tableExport.documentType, true),
    );
  }

  const parsed: ParsedSchema = {
    schemaValidation,
    tables,
    indexFieldsByTable,
    indexComparatorsByTable,
    indexExtractorsByTable,
    docValidators,
    storedDocValidators,
  };
  parsedSchemaCache.set(schema, parsed);
  return parsed;
}

export function validateDocument(
  schema: ParsedSchema | null,
  tableName: string,
  doc: Record<string, unknown>,
  skipPendingResolve = false,
  allowSystemFields = false,
): void {
  if (schema === null || !schema.schemaValidation) {
    return;
  }
  const compiled = (
    allowSystemFields ? schema.storedDocValidators : schema.docValidators
  ).get(tableName);
  if (compiled === undefined) {
    return;
  }
  const err = compiled(skipPendingResolve ? doc : resolvePendingValues(doc));
  if (err !== null) {
    throw new Error(err);
  }
}

export function validateFunctionArgs(
  validatorJson: ValidatorJSON,
  args: unknown,
  udfPath: string,
  allowPendingValues: boolean,
): void {
  if (!allowPendingValues && hasPendingValues(args)) {
    throw new Error(
      `Invalid arguments for "${udfPath}": an unresolved ` +
        `placeholder value can only be passed to a query or mutation ` +
        `called from a mutation`,
    );
  }
  const compiled = compileValidator(validatorJson, false);
  const err = compiled(resolvePendingValues(args));
  if (err !== null) {
    throw new Error(err);
  }
}

export function validateFunctionReturn(
  validatorJson: ValidatorJSON | null,
  value: unknown,
  udfType: "query" | "mutation" | "action",
  udfPath: string,
): void {
  if (validatorJson === null) {
    return;
  }
  const compiled = compileValidator(validatorJson, false);
  const err = compiled(resolvePendingValues(value));
  if (err !== null) {
    const cause = new Error(err);
    throw new Error(
      `Return value validation failed for ${udfType} "${udfPath}":\n${err}`,
      { cause },
    );
  }
}
