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
import { convexToJson, jsonToConvex, type JSONValue, type Value } from "convex/values";
import {
  RawMap,
  RawSet,
  hasEnumerableObjectProtoKeys,
  isArrayBuffer,
  rawEntries,
  rawGetPrototypeOf,
  rawHasOwn,
  rawIsArray,
  rawKeys,
  rawObjToString,
  rawObjectIs,
  rawObjectProto,
  rawPropertyIsEnumerable,
  rawValues,
} from "./intrinsics.js";
import type { StoredDocument } from "./types.js";
import {
  compareKeyTuples,
  compareStrings,
  compareValues,
  evaluateFieldPath,
  getDocTemplate,
  hasPendingValues,
  isCommitTsPlaceholder,
  isIdForTable,
  isSimpleObject,
  resolvePendingValues,
  safeStringifyConvexValue,
  type IndexKeyElement,
  type KeyShape,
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

type LiveValidatorAST = {
  readonly isConvexValidator?: boolean;
  readonly kind?: string;
  readonly isOptional?: "optional" | "required";
  readonly fields?: Record<string, LiveValidatorAST>;
  readonly members?: readonly LiveValidatorAST[];
  readonly element?: LiveValidatorAST;
  readonly key?: LiveValidatorAST;
  readonly value?: unknown;
  readonly tableName?: string;
};

type RawTableSchema = {
  readonly validator?: LiveValidatorAST;
  readonly indexes?: readonly IndexDescriptor[];
  readonly searchIndexes?: readonly SearchIndexDescriptor[];
  readonly vectorIndexes?: readonly VectorIndexDescriptor[];
  export: () => SchemaTableExport;
};

type RawSchemaDefinition = {
  readonly schemaValidation?: boolean;
  readonly tables: Record<string, RawTableSchema>;
};

export type IndexKeyComparator = (
  a: readonly IndexKeyElement[],
  b: readonly IndexKeyElement[],
) => number;

export type IndexKeyExtractor = (doc: StoredDocument) => IndexKeyElement[];

export interface CompiledIndexMeta {
  readonly name: string;
  readonly fields: string[];
  readonly comparator: IndexKeyComparator;
  readonly extractor: IndexKeyExtractor;
}

export type FieldCheck = "string" | "number" | "boolean" | CompiledValidator;

export interface WritePlan {
  readonly mode: "none" | "fields" | "full";
  readonly docType: ValidatorJSON | null;
  readonly checksByShape: Map<KeyShape, readonly FieldCheck[] | null> | null;
  readonly fullCheck: CompiledValidator | null;
  lastShape: KeyShape | null;
  lastChecks: readonly FieldCheck[] | null;
}

export interface CompiledTableMeta {
  readonly tableName: string;
  readonly rawTable: RawTableSchema;
  readonly schemaValidation: boolean;
  readonly hasLiveAst: boolean;
  tableExport: SchemaTableExport | null;
  docValidator: CompiledValidator | null;
  storedDocValidator: CompiledValidator | null;
  writePlan: WritePlan | null;
  indexes: Map<string, CompiledIndexMeta> | null;
  invalidIndexNames: Set<string> | null;
  knownIndexCount: number;
  knownSearchIndexCount: number;
  knownVectorIndexCount: number;
}

export type ParsedSchema = {
  readonly schemaValidation: boolean;
  readonly capturedTables: ReadonlyMap<string, RawTableSchema>;
  readonly tableNames: readonly string[];
  readonly rawTableRefs: readonly RawTableSchema[];
  readonly indexCounts: readonly number[];
  readonly searchIndexCounts: readonly number[];
  readonly vectorIndexCounts: readonly number[];
  readonly compiledTables: Map<string, CompiledTableMeta>;
  readonly tables: ReadonlyMap<string, SchemaTableExport>;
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
    const c = compareValues(a0, b0);
    if (c !== 0) {
      return c;
    }
  }
  if (typeof a0 === "number" && a0 === 0) {
    const aNeg = rawObjectIs(a0, -0);
    const bNeg = rawObjectIs(b0, -0);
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

function isLiveAsciiStringColumnValidator(validator: LiveValidatorAST): boolean {
  switch (validator.kind) {
    case "id":
      return (
        typeof validator.tableName === "string" &&
        isPureAsciiString(validator.tableName)
      );
    case "null":
    case "float64":
    case "int64":
    case "commitTs":
    case "boolean":
    case "bytes":
      return true;
    case "literal":
      return (
        typeof validator.value !== "string" ||
        isPureAsciiString(validator.value)
      );
    case "union": {
      const members = validator.members;
      if (members === undefined) return false;
      for (let i = 0; i < members.length; i++) {
        if (!isLiveAsciiStringColumnValidator(members[i]!)) {
          return false;
        }
      }
      return true;
    }
    default:
      return false;
  }
}

function isLiveFieldAsciiGuaranteed(
  validator: LiveValidatorAST,
  fieldPath: string,
  schemaValidation: boolean,
): boolean {
  if (fieldPath === "_id") {
    return true;
  }
  if (!schemaValidation || fieldPath.includes(".")) {
    return false;
  }
  if (validator.kind === "object" && validator.fields !== undefined) {
    const fieldSpec = rawHasOwn.call(validator.fields, fieldPath)
      ? validator.fields[fieldPath]
      : undefined;
    if (fieldSpec === undefined) {
      return true;
    }
    return isLiveAsciiStringColumnValidator(fieldSpec);
  }
  if (validator.kind === "union" && validator.members !== undefined) {
    const members = validator.members;
    for (let i = 0; i < members.length; i++) {
      if (!isLiveFieldAsciiGuaranteed(members[i]!, fieldPath, true)) {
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
      const aNeg = rawObjectIs(a, -0);
      const bNeg = rawObjectIs(b, -0);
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
      const aNeg = rawObjectIs(a, -0);
      const bNeg = rawObjectIs(b, -0);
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
    const c = compareValues(aCt, bCt);
    if (c !== 0) {
      return c;
    }
  }
  if (aCt === 0 && typeof aCt === "number") {
    const aNeg = rawObjectIs(aCt, -0);
    const bNeg = rawObjectIs(bCt, -0);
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

export const BY_ID_INDEX_META: CompiledIndexMeta = {
  name: "by_id",
  fields: BY_ID_INDEX_FIELDS,
  comparator: compileIndexComparator(BY_ID_INDEX_FIELDS, [true]),
  extractor: compileIndexExtractor(BY_ID_INDEX_FIELDS),
};

export const BY_CREATION_TIME_INDEX_META: CompiledIndexMeta = {
  name: "by_creation_time",
  fields: BY_CREATION_TIME_INDEX_FIELDS,
  comparator: BY_CREATION_TIME_COMPARATOR,
  extractor: BY_CREATION_TIME_EXTRACTOR,
};

export type CompiledValidator = (
  value: unknown,
  isNormalized?: boolean,
) => string | null;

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

function liveValidatorTypeName(validator: LiveValidatorAST): string {
  switch (validator.kind) {
    case "float64":
      return "number";
    case "int64":
      return "bigint";
    default:
      return validator.kind ?? "unknown";
  }
}

function validateLiveFieldNames(validator: LiveValidatorAST): void {
  if (validator.kind === "object" && validator.fields !== undefined) {
    const keys = rawKeys(validator.fields);
    for (let i = 0; i < keys.length; i++) {
      const fieldName = keys[i]!;
      if (!isValidIdentifier(fieldName)) {
        throw new Error(
          `Field names must be valid identifiers, got "${fieldName}"`,
        );
      }
    }
  } else if (validator.kind === "union" && validator.members !== undefined) {
    const members = validator.members;
    for (let i = 0; i < members.length; i++) {
      validateLiveFieldNames(members[i]!);
    }
  }
}

function isLiveStringSubtype(validator: LiveValidatorAST): boolean {
  switch (validator.kind) {
    case "string":
    case "id":
      return true;
    case "literal":
      return typeof validator.value === "string";
    case "union":
      return (
        validator.members !== undefined &&
        validator.members.every(isLiveStringSubtype)
      );
    default:
      return false;
  }
}

function hasLiveStringLiteral(validator: LiveValidatorAST): boolean {
  if (validator.kind === "literal") {
    return typeof validator.value === "string";
  }
  if (validator.kind === "union" && validator.members !== undefined) {
    return validator.members.some(hasLiveStringLiteral);
  }
  return false;
}

function validateLiveRecordDefinition(validator: LiveValidatorAST): void {
  const keyValidator = validator.key!;
  if (!isLiveStringSubtype(keyValidator)) {
    throw new Error(
      `Records can only have string keys. Your validator contains a record with key typed as \`${liveValidatorTypeName(keyValidator)}\`, which is not a subtype of \`v.string()\``,
    );
  }
  if (hasLiveStringLiteral(keyValidator)) {
    throw new Error("Records cannot have string literal keys");
  }
}

const KNOWN_LIVE_VALIDATOR_KINDS = new RawSet<string>([
  "null",
  "float64",
  "int64",
  "commitTs",
  "boolean",
  "string",
  "bytes",
  "function",
  "any",
  "literal",
  "id",
  "array",
  "record",
  "object",
  "union",
]);

function validateLiveValidatorTree(validator: unknown): validator is LiveValidatorAST {
  if (
    validator === null ||
    typeof validator !== "object" ||
    !(validator as LiveValidatorAST).isConvexValidator
  ) {
    return false;
  }
  const v = validator as LiveValidatorAST;
  if (v.kind === undefined || !KNOWN_LIVE_VALIDATOR_KINDS.has(v.kind)) {
    return false;
  }
  switch (v.kind) {
    case "literal": {
      const lit = v.value;
      if (typeof lit === "bigint") {
        convexToJson(lit as Value);
        return true;
      }
      return (
        typeof lit === "string" ||
        typeof lit === "number" ||
        typeof lit === "boolean"
      );
    }
    case "array":
      return validateLiveValidatorTree(v.element);
    case "union": {
      if (!rawIsArray(v.members)) {
        return false;
      }
      for (let i = 0; i < v.members.length; i++) {
        if (!validateLiveValidatorTree(v.members[i])) {
          return false;
        }
      }
      return true;
    }
    case "object": {
      if (v.fields === undefined || v.fields === null || typeof v.fields !== "object") {
        return false;
      }
      const fields = rawValues(v.fields);
      for (let i = 0; i < fields.length; i++) {
        if (!validateLiveValidatorTree(fields[i])) {
          return false;
        }
      }
      return true;
    }
    case "record":
      return (
        validateLiveValidatorTree(v.key) &&
        validateLiveValidatorTree(v.value)
      );
    default:
      return true;
  }
}

function validateLiveValidatorDefinition(validator: LiveValidatorAST): void {
  switch (validator.kind) {
    case "array":
      if (validator.element !== undefined) {
        validateLiveValidatorDefinition(validator.element);
      }
      return;
    case "union":
      if (validator.members !== undefined) {
        for (let i = 0; i < validator.members.length; i++) {
          validateLiveValidatorDefinition(validator.members[i]!);
        }
      }
      return;
    case "object":
      if (validator.fields !== undefined) {
        const fields = rawValues(validator.fields);
        for (let i = 0; i < fields.length; i++) {
          validateLiveValidatorDefinition(fields[i]!);
        }
      }
      return;
    case "record":
      validateLiveRecordDefinition(validator);
      if (validator.key !== undefined) {
        validateLiveValidatorDefinition(validator.key);
      }
      if (validator.value !== undefined) {
        validateLiveValidatorDefinition(validator.value as LiveValidatorAST);
      }
      return;
    default:
      return;
  }
}

function formatLiteral(value: unknown): string {
  if (rawObjectIs(value, -0)) {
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
  skipKey: string | null = null,
): CompiledValidator {
  const fieldSpecs: Array<{
    key: string;
    optional: boolean;
    validate: CompiledValidator;
  }> = [];
  const allowedKeys = new RawSet<string>();
  const entries = rawEntries(validatorJson.value);
  let allSafeKeys = true;
  for (let i = 0; i < entries.length; i++) {
    const [k, spec] = entries[i]!;
    allowedKeys.add(k);
    if (k in (rawObjectProto as object)) {
      allSafeKeys = false;
    }
    if (k === skipKey) {
      continue;
    }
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
  return (value, isNormalized) => {
    if (typeof value !== "object") {
      return `Validator error: Expected \`object\`, got \`${String(value)}\``;
    }
    if (
      isNormalized === true &&
      allSafeKeys &&
      value !== null &&
      !hasEnumerableObjectProtoKeys()
    ) {
      const proto = rawGetPrototypeOf(value);
      if (proto === rawObjectProto || proto === null) {
        const obj = value as Record<string, unknown>;
        let matchedOwnKeys = skipKey !== null ? 1 : 0;
        for (let i = 0; i < specLen; i++) {
          const spec = fieldSpecs[i]!;
          const fieldVal = obj[spec.key];
          if (fieldVal === undefined) {
            if (!spec.optional) {
              return `Validator error: Missing required field \`${spec.key}\` in object`;
            }
          } else {
            matchedOwnKeys += 1;
            const err = spec.validate(fieldVal, true);
            if (err !== null) {
              return err;
            }
          }
        }
        if (checkSystemId && obj._id !== undefined) {
          matchedOwnKeys += 1;
        }
        if (checkSystemCreationTime && obj._creationTime !== undefined) {
          matchedOwnKeys += 1;
        }
        let totalKeys = 0;
        for (const _k in obj) {
          totalKeys += 1;
        }
        if (totalKeys === matchedOwnKeys) {
          return null;
        }
        const keys = rawKeys(obj);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i]!;
          if (!allowedKeys.has(k)) {
            return `Validator error: Unexpected field \`${k}\` in object`;
          }
        }
        return null;
      }
    }
    if (!isSimpleObject(value)) {
      return `Validator error: Expected a plain old JavaScript \`object\`, got \`${String(value)}\``;
    }
    let matchedOwnKeys =
      skipKey !== null && rawPropertyIsEnumerable.call(value, skipKey) ? 1 : 0;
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
        const err = spec.validate(fieldVal, false);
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
      const literalSet = new RawSet<unknown>();
      let hasPosZero = false;
      let hasNegZero = false;
      for (let i = 0; i < rawBranches.length; i++) {
        const lit = jsonToConvex(
          (rawBranches[i]! as Extract<ValidatorJSON, { type: "literal" }>)
            .value,
        );
        if (typeof lit === "number" && lit === 0) {
          if (rawObjectIs(lit, -0)) {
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
          if (rawObjectIs(value, -0) ? hasNegZero : hasPosZero) {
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
        const seen = new RawSet<unknown>();
        let seenPosZero = false;
        let seenNegZero = false;
        for (let bi = 0; bi < objectBranches.length; bi++) {
          const branchFields = objectBranches[bi]!.value;
          if (!rawHasOwn.call(branchFields, key)) {
            validDisc = false;
            break;
          }
          const field = branchFields[key]!;
          if (field.optional || field.fieldType.type !== "literal") {
            validDisc = false;
            break;
          }
          const lit = jsonToConvex(field.fieldType.value);
          if (typeof lit === "number" && lit === 0) {
            if (rawObjectIs(lit, -0)) {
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
        const safeDiscKey = !(key in (rawObjectProto as object));
        const branchMap = new RawMap<unknown, CompiledValidator>();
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
          const compiledObj = compileObjectValidator(
            objBranch,
            allowSystemFields,
            key,
          );
          if (typeof lit === "number" && lit === 0) {
            hasZeroDisc = true;
            if (rawObjectIs(lit, -0)) {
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

        return (value, isNormalized) => {
          if (value === null) {
            if (hasNullBranch) return null;
          } else if (
            typeof value === "object" &&
            (isNormalized === true || isSimpleObject(value))
          ) {
            const discVal =
              isNormalized === true &&
              safeDiscKey &&
              !hasEnumerableObjectProtoKeys()
                ? (value as Record<string, unknown>)[key]
                : rawHasOwn.call(value, key)
                  ? (value as Record<string, unknown>)[key]
                  : undefined;
            if (discVal !== undefined) {
              let branch: CompiledValidator | undefined;
              if (hasZeroDisc && typeof discVal === "number" && discVal === 0) {
                branch = rawObjectIs(discVal, -0)
                  ? negZeroBranch
                  : posZeroBranch;
              } else {
                branch = branchMap.get(discVal);
              }
              if (branch !== undefined && branch(value, isNormalized) === null) {
                return null;
              }
            }
          }
          for (let i = 0; i < compiledOther.length; i++) {
            if (compiledOther[i]!(value, isNormalized) === null) {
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
  return (value, isNormalized) => {
    for (let i = 0; i < branches.length; i++) {
      if (branches[i]!(value, isNormalized) === null) {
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
        if (!rawObjectIs(value, expected)) {
          return `Validator error: Expected \`${expectedFormatted}\`, got \`${formatLiteral(value)}\``;
        }
        return null;
      };
      break;
    }
    case "id": {
      const expectedTable = validatorJson.tableName;
      let lastId0: string | null = null;
      let lastId1: string | null = null;
      compiled = (value) => {
        if (typeof value !== "string") {
          return `Validator error: Expected \`string\`, got \`${String(value)}\``;
        }
        if (value === lastId0 || value === lastId1) {
          return null;
        }
        if (!isIdForTable(value, expectedTable)) {
          return `Validator error: Expected ID for table "${expectedTable}", got \`${value}\``;
        }
        lastId1 = lastId0;
        lastId0 = value;
        return null;
      };
      break;
    }
    case "array": {
      const itemValidator = compileValidator(validatorJson.value, false);
      compiled = (value, isNormalized) => {
        if (!rawIsArray(value)) {
          return `Validator error: Expected \`Array\`, got \`${String(value)}\``;
        }
        for (let i = 0; i < value.length; i++) {
          const err = itemValidator(value[i], isNormalized);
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
      compiled = (value, isNormalized) => {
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
          const keyErr = keyValidator(key, isNormalized);
          if (keyErr !== null) {
            return keyErr;
          }
          const valErr = valueValidator(entry, isNormalized);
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

const MAX_CHECKS_PER_TABLE = 64;

export const UNVALIDATED_WRITE_PLAN: WritePlan = {
  mode: "none",
  docType: null,
  checksByShape: null,
  fullCheck: null,
  lastShape: null,
  lastChecks: null,
};

function createWritePlan(docType: ValidatorJSON | null): WritePlan {
  if (docType === null || docType.type === "any") {
    return {
      mode: "none",
      docType: null,
      checksByShape: null,
      fullCheck: null,
      lastShape: null,
      lastChecks: null,
    };
  }
  if (docType.type === "object") {
    return {
      mode: "fields",
      docType,
      checksByShape: new RawMap(),
      fullCheck: null,
      lastShape: null,
      lastChecks: null,
    };
  }
  return {
    mode: "full",
    docType,
    checksByShape: null,
    fullCheck: compileValidator(docType, true),
    lastShape: null,
    lastChecks: null,
  };
}

function compileFieldCheck(t: ValidatorJSON): FieldCheck {
  return t.type === "string" || t.type === "number" || t.type === "boolean"
    ? t.type
    : compileValidator(t, false);
}

export function checksForShape(
  plan: WritePlan,
  shape: KeyShape,
): readonly FieldCheck[] | null {
  if (plan.mode !== "fields" || plan.checksByShape === null) {
    return null;
  }
  const cached = plan.checksByShape.get(shape);
  if (cached !== undefined) {
    return cached;
  }
  getDocTemplate(shape);
  const userKeys = shape.userKeys!;
  const fields = (
    plan.docType as Extract<ValidatorJSON, { type: "object" }>
  ).value;
  let checks: FieldCheck[] | null = null;
  if (!rawHasOwn.call(fields, "_id") && !rawHasOwn.call(fields, "_creationTime")) {
    checks = new Array<FieldCheck>(userKeys.length);
    for (let i = 0; i < userKeys.length; i++) {
      const k = userKeys[i]!;
      if (!rawHasOwn.call(fields, k)) {
        checks = null;
        break;
      }
      checks[i] = compileFieldCheck(fields[k]!.fieldType);
    }
    if (checks !== null) {
      const schemaFieldKeys = rawKeys(fields);
      for (let i = 0; i < schemaFieldKeys.length; i++) {
        const k = schemaFieldKeys[i]!;
        if (!fields[k]!.optional && !userKeys.includes(k)) {
          checks = null;
          break;
        }
      }
    }
  }
  if (plan.checksByShape.size < MAX_CHECKS_PER_TABLE) {
    plan.checksByShape.set(shape, checks);
  }
  return checks;
}

function getTableExport(meta: CompiledTableMeta): SchemaTableExport {
  const rawTable = meta.rawTable;
  if (meta.hasLiveAst) {
    const idxLen = rawTable.indexes?.length ?? -1;
    const searchLen = rawTable.searchIndexes?.length ?? -1;
    const vecLen = rawTable.vectorIndexes?.length ?? -1;
    if (
      idxLen !== meta.knownIndexCount ||
      searchLen !== meta.knownSearchIndexCount ||
      vecLen !== meta.knownVectorIndexCount
    ) {
      meta.tableExport = null;
      meta.knownSearchIndexCount = searchLen;
      meta.knownVectorIndexCount = vecLen;
    }
  }
  if (meta.tableExport === null) {
    meta.tableExport = rawTable.export();
  }
  return meta.tableExport;
}

function buildCompiledIndex(
  meta: CompiledTableMeta,
  idx: IndexDescriptor,
): CompiledIndexMeta {
  const fullFields = idx.fields.concat(["_creationTime", "_id"]);
  let asciiFlags: boolean[];
  if (meta.hasLiveAst && meta.rawTable.validator !== undefined) {
    const liveVal = meta.rawTable.validator;
    asciiFlags = fullFields.map((f) =>
      isLiveFieldAsciiGuaranteed(liveVal, f, meta.schemaValidation),
    );
  } else {
    const docType = getTableExport(meta).documentType;
    asciiFlags = fullFields.map((f) =>
      isFieldAsciiGuaranteed(docType, f, meta.schemaValidation),
    );
  }
  return {
    name: idx.indexDescriptor,
    fields: fullFields,
    comparator: compileIndexComparator(fullFields, asciiFlags),
    extractor: compileIndexExtractor(fullFields),
  };
}

function createCompiledTableMeta(
  tableName: string,
  rawTable: RawTableSchema,
  schemaValidation: boolean,
  preExported: SchemaTableExport | null,
): CompiledTableMeta {
  const hasLiveAst =
    rawTable.validator !== undefined && rawIsArray(rawTable.indexes);
  return {
    tableName,
    rawTable,
    schemaValidation,
    hasLiveAst,
    tableExport: preExported,
    docValidator: null,
    storedDocValidator: null,
    writePlan: null,
    indexes: null,
    invalidIndexNames: null,
    knownIndexCount: hasLiveAst ? rawTable.indexes!.length : -1,
    knownSearchIndexCount: rawTable.searchIndexes?.length ?? -1,
    knownVectorIndexCount: rawTable.vectorIndexes?.length ?? -1,
  };
}

export function getCompiledTableMeta(
  schema: ParsedSchema | null,
  tableName: string,
): CompiledTableMeta | null {
  if (schema === null) {
    return null;
  }
  let meta = schema.compiledTables.get(tableName);
  if (meta !== undefined) {
    return meta;
  }
  const rawTable = schema.capturedTables.get(tableName);
  if (rawTable === undefined) {
    return null;
  }
  meta = createCompiledTableMeta(
    tableName,
    rawTable,
    schema.schemaValidation,
    null,
  );
  schema.compiledTables.set(tableName, meta);
  return meta;
}

function syncTableIndexes(meta: CompiledTableMeta): Map<string, CompiledIndexMeta> {
  if (meta.hasLiveAst) {
    const rawIndexes = meta.rawTable.indexes!;
    if (meta.indexes === null) {
      const idxMap = new RawMap<string, CompiledIndexMeta>();
      let invalidNames: Set<string> | null = null;
      for (let i = 0; i < rawIndexes.length; i++) {
        const idx = rawIndexes[i]!;
        const name = idx.indexDescriptor;
        if (!isValidIdentifier(name)) {
          if (invalidNames === null) invalidNames = new RawSet();
          invalidNames.add(name);
          continue;
        }
        if (!idxMap.has(name)) {
          idxMap.set(name, buildCompiledIndex(meta, idx));
        }
      }
      meta.indexes = idxMap;
      meta.invalidIndexNames = invalidNames;
      meta.knownIndexCount = rawIndexes.length;
      return idxMap;
    }
    if (rawIndexes.length !== meta.knownIndexCount) {
      meta.tableExport = null;
      if (rawIndexes.length > meta.knownIndexCount && meta.knownIndexCount >= 0) {
        for (let i = meta.knownIndexCount; i < rawIndexes.length; i++) {
          const idx = rawIndexes[i]!;
          const name = idx.indexDescriptor;
          if (!isValidIdentifier(name)) {
            if (meta.invalidIndexNames === null) {
              meta.invalidIndexNames = new RawSet();
            }
            meta.invalidIndexNames.add(name);
            continue;
          }
          if (!meta.indexes.has(name)) {
            meta.indexes.set(name, buildCompiledIndex(meta, idx));
          }
        }
      } else {
        const idxMap = new RawMap<string, CompiledIndexMeta>();
        let invalidNames: Set<string> | null = null;
        for (let i = 0; i < rawIndexes.length; i++) {
          const idx = rawIndexes[i]!;
          const name = idx.indexDescriptor;
          if (!isValidIdentifier(name)) {
            if (invalidNames === null) invalidNames = new RawSet();
            invalidNames.add(name);
            continue;
          }
          if (!idxMap.has(name)) {
            idxMap.set(name, buildCompiledIndex(meta, idx));
          }
        }
        meta.indexes = idxMap;
        meta.invalidIndexNames = invalidNames;
      }
      meta.knownIndexCount = rawIndexes.length;
    }
    return meta.indexes;
  }
  if (meta.indexes === null) {
    const exported = getTableExport(meta);
    const idxMap = new RawMap<string, CompiledIndexMeta>();
    for (let i = 0; i < exported.indexes.length; i++) {
      const idx = exported.indexes[i]!;
      if (!idxMap.has(idx.indexDescriptor)) {
        idxMap.set(idx.indexDescriptor, buildCompiledIndex(meta, idx));
      }
    }
    meta.indexes = idxMap;
  }
  return meta.indexes;
}

export function getCompiledIndexMeta(
  schema: ParsedSchema | null,
  tableName: string,
  indexName: string,
): CompiledIndexMeta | null {
  if (indexName === "by_id") {
    return BY_ID_INDEX_META;
  }
  if (indexName === "by_creation_time") {
    return BY_CREATION_TIME_INDEX_META;
  }
  const meta = getCompiledTableMeta(schema, tableName);
  if (meta === null) {
    return null;
  }
  const idxMap = syncTableIndexes(meta);
  if (meta.invalidIndexNames !== null && meta.invalidIndexNames.has(indexName)) {
    throw new Error(
      `Index names must be valid identifiers, got "${indexName}"`,
    );
  }
  return idxMap.get(indexName) ?? null;
}

export function allSchemaIndexesMaterialized(
  schema: ParsedSchema | null,
  tableName: string,
  materialized: ReadonlyMap<CompiledIndexMeta, unknown> | null,
): boolean {
  const meta = getCompiledTableMeta(schema, tableName);
  if (meta === null) {
    return true;
  }
  const rawCount = meta.hasLiveAst
    ? meta.rawTable.indexes!.length
    : getTableExport(meta).indexes.length;
  if (rawCount === 0) {
    return true;
  }
  if (materialized === null) {
    return false;
  }
  const idxMap = syncTableIndexes(meta);
  if (idxMap.size === 0) {
    return true;
  }
  if (materialized.size < idxMap.size) {
    return false;
  }
  for (const idxMeta of idxMap.values()) {
    if (!materialized.has(idxMeta)) {
      return false;
    }
  }
  return true;
}

export function getWritePlan(
  schema: ParsedSchema | null,
  tableName: string,
): WritePlan {
  if (schema === null) {
    return UNVALIDATED_WRITE_PLAN;
  }
  const meta = getCompiledTableMeta(schema, tableName);
  if (meta === null) {
    return UNVALIDATED_WRITE_PLAN;
  }
  if (meta.writePlan === null) {
    meta.writePlan = createWritePlan(
      schema.schemaValidation ? getTableExport(meta).documentType : null,
    );
  }
  return meta.writePlan;
}

function createLazyTablesView(
  parsed: {
    schemaValidation: boolean;
    capturedTables: ReadonlyMap<string, RawTableSchema>;
    tableNames: readonly string[];
    compiledTables: Map<string, CompiledTableMeta>;
  },
): ReadonlyMap<string, SchemaTableExport> {
  const getExport = (name: string): SchemaTableExport | undefined => {
    let meta = parsed.compiledTables.get(name);
    if (meta === undefined) {
      const rawTable = parsed.capturedTables.get(name);
      if (rawTable === undefined) {
        return undefined;
      }
      meta = createCompiledTableMeta(
        name,
        rawTable,
        parsed.schemaValidation,
        null,
      );
      parsed.compiledTables.set(name, meta);
    }
    return getTableExport(meta);
  };

  return {
    get size(): number {
      return parsed.tableNames.length;
    },
    has(name: string): boolean {
      return parsed.capturedTables.has(name);
    },
    get(name: string): SchemaTableExport | undefined {
      return getExport(name);
    },
    forEach(
      cb: (
        value: SchemaTableExport,
        key: string,
        map: ReadonlyMap<string, SchemaTableExport>,
      ) => void,
      thisArg?: unknown,
    ): void {
      const names = parsed.tableNames;
      for (let i = 0; i < names.length; i++) {
        const name = names[i]!;
        cb.call(thisArg, getExport(name)!, name, this);
      }
    },
    *keys(): MapIterator<string> {
      const names = parsed.tableNames;
      for (let i = 0; i < names.length; i++) {
        yield names[i]!;
      }
    },
    *values(): MapIterator<SchemaTableExport> {
      const names = parsed.tableNames;
      for (let i = 0; i < names.length; i++) {
        yield getExport(names[i]!)!;
      }
    },
    *entries(): MapIterator<[string, SchemaTableExport]> {
      const names = parsed.tableNames;
      for (let i = 0; i < names.length; i++) {
        const name = names[i]!;
        yield [name, getExport(name)!];
      }
    },
    [Symbol.iterator](): MapIterator<[string, SchemaTableExport]> {
      return this.entries();
    },
  };
}

function isParsedSchemaFresh(
  cached: ParsedSchema,
  rawSchema: RawSchemaDefinition,
): boolean {
  if (cached.schemaValidation !== (rawSchema.schemaValidation !== false)) {
    return false;
  }
  const rawTables = rawSchema.tables;
  const names = cached.tableNames;
  const refs = cached.rawTableRefs;
  const idxCounts = cached.indexCounts;
  const searchCounts = cached.searchIndexCounts;
  const vecCounts = cached.vectorIndexCounts;
  let count = 0;
  for (const name in rawTables) {
    if (!rawHasOwn.call(rawTables, name)) {
      continue;
    }
    if (count >= names.length || names[count] !== name) {
      return false;
    }
    const rawTable = rawTables[name]!;
    if (rawTable !== refs[count]) {
      return false;
    }
    if ((rawTable.indexes?.length ?? -1) !== idxCounts[count]) {
      return false;
    }
    if ((rawTable.searchIndexes?.length ?? -1) !== searchCounts[count]) {
      return false;
    }
    if ((rawTable.vectorIndexes?.length ?? -1) !== vecCounts[count]) {
      return false;
    }
    count += 1;
  }
  return count === names.length;
}

const parsedSchemaCache = new WeakMap<object, ParsedSchema>();

export function exportSchemaTables(
  schema: SchemaDefinition<GenericSchema, boolean> | null,
): ParsedSchema | null {
  if (schema === null) {
    return null;
  }
  const rawSchema = schema as unknown as RawSchemaDefinition;
  const cached = parsedSchemaCache.get(schema);
  if (cached !== undefined && isParsedSchemaFresh(cached, rawSchema)) {
    return cached;
  }

  const schemaValidation = rawSchema.schemaValidation !== false;
  const rawTableEntries = rawEntries(rawSchema.tables);
  const tableCount = rawTableEntries.length;
  const capturedTables = new RawMap<string, RawTableSchema>();
  const tableNames = new Array<string>(tableCount);
  const rawTableRefs = new Array<RawTableSchema>(tableCount);
  const indexCounts = new Array<number>(tableCount);
  const searchIndexCounts = new Array<number>(tableCount);
  const vectorIndexCounts = new Array<number>(tableCount);
  const compiledTables = new RawMap<string, CompiledTableMeta>();

  for (let i = 0; i < tableCount; i++) {
    const [tableName, tableSchema] = rawTableEntries[i]!;
    capturedTables.set(tableName, tableSchema);
    tableNames[i] = tableName;
    rawTableRefs[i] = tableSchema;
    indexCounts[i] = tableSchema.indexes?.length ?? -1;
    searchIndexCounts[i] = tableSchema.searchIndexes?.length ?? -1;
    vectorIndexCounts[i] = tableSchema.vectorIndexes?.length ?? -1;

    if (!isValidIdentifier(tableName)) {
      throw new Error(
        `Table names must be valid identifiers, got "${tableName}"`,
      );
    }

    if (
      tableSchema.validator !== undefined &&
      rawIsArray(tableSchema.indexes) &&
      validateLiveValidatorTree(tableSchema.validator)
    ) {
      validateLiveFieldNames(tableSchema.validator);
      validateLiveValidatorDefinition(tableSchema.validator);
      for (let j = 0; j < tableSchema.indexes.length; j++) {
        const indexDescriptor = tableSchema.indexes[j]!.indexDescriptor;
        if (!isValidIdentifier(indexDescriptor)) {
          throw new Error(
            `Index names must be valid identifiers, got "${indexDescriptor}"`,
          );
        }
      }
    } else {
      const exported = tableSchema.export();
      validateFieldNames(exported.documentType);
      validateValidatorDefinition(exported.documentType);
      for (let j = 0; j < exported.indexes.length; j++) {
        const indexDescriptor = exported.indexes[j]!.indexDescriptor;
        if (!isValidIdentifier(indexDescriptor)) {
          throw new Error(
            `Index names must be valid identifiers, got "${indexDescriptor}"`,
          );
        }
      }
      compiledTables.set(
        tableName,
        createCompiledTableMeta(
          tableName,
          tableSchema,
          schemaValidation,
          exported,
        ),
      );
    }
  }

  const parsed: ParsedSchema = {
    schemaValidation,
    capturedTables,
    tableNames,
    rawTableRefs,
    indexCounts,
    searchIndexCounts,
    vectorIndexCounts,
    compiledTables,
    tables: null as unknown as ReadonlyMap<string, SchemaTableExport>,
  };
  (parsed as { tables: ReadonlyMap<string, SchemaTableExport> }).tables =
    createLazyTablesView(parsed);
  parsedSchemaCache.set(schema, parsed);
  return parsed;
}

export function validateDocument(
  schema: ParsedSchema | null,
  tableName: string,
  doc: Record<string, unknown>,
  skipPendingResolve = false,
  allowSystemFields = false,
  isNormalized = false,
): void {
  if (schema === null || !schema.schemaValidation) {
    return;
  }
  const meta = getCompiledTableMeta(schema, tableName);
  if (meta === null) {
    return;
  }
  let compiled: CompiledValidator;
  if (allowSystemFields) {
    if (meta.storedDocValidator === null) {
      meta.storedDocValidator = compileValidator(
        getTableExport(meta).documentType,
        true,
      );
    }
    compiled = meta.storedDocValidator;
  } else {
    if (meta.docValidator === null) {
      meta.docValidator = compileValidator(
        getTableExport(meta).documentType,
        false,
      );
    }
    compiled = meta.docValidator;
  }
  const target = skipPendingResolve ? doc : resolvePendingValues(doc);
  const err = compiled(target, isNormalized);
  if (err !== null) {
    throw new Error(err);
  }
}

export function validateFunctionArgs(
  validatorJson: ValidatorJSON,
  args: unknown,
  udfPath: string,
  allowPendingValues: boolean,
  knownNoPending = false,
  isNormalized = false,
): void {
  if (!knownNoPending && !allowPendingValues && hasPendingValues(args)) {
    throw new Error(
      `Invalid arguments for "${udfPath}": an unresolved ` +
        `placeholder value can only be passed to a query or mutation ` +
        `called from a mutation`,
    );
  }
  const compiled = compileValidator(validatorJson, false);
  const resolved = knownNoPending ? args : resolvePendingValues(args);
  const err = compiled(resolved, isNormalized);
  if (err !== null) {
    throw new Error(err);
  }
}

export function validateFunctionReturn(
  validatorJson: ValidatorJSON | null,
  value: unknown,
  udfType: "query" | "mutation" | "action",
  udfPath: string,
  knownNoPending = false,
  isNormalized = false,
): void {
  if (validatorJson === null) {
    return;
  }
  const compiled = compileValidator(validatorJson, false);
  const resolved = knownNoPending ? value : resolvePendingValues(value);
  const err = compiled(resolved, isNormalized);
  if (err !== null) {
    const cause = new Error(err);
    throw new Error(
      `Return value validation failed for ${udfType} "${udfPath}":\n${err}`,
      { cause },
    );
  }
}
