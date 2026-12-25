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
 * Portions (JWT/JWKS signing, function address resolution, argument
 * validation, and syscall compatibility helpers) adapted from
 * convex/convex-test (Apache-2.0).
 */

import { version } from "convex";
import {
  SearchFilter,
  getFunctionAddress,
  queryGeneric,
  type FunctionReference,
  type FunctionReference_future,
} from "convex/server";
import {
  Base64,
  convexToJson,
  jsonToConvex,
  type GenericId,
  type JSONValue,
  type Value,
} from "convex/values";
import type { PersistentDatabase } from "../engine/database.js";
import {
  rawCreate,
  rawEntries,
  rawHasOwn,
  rawIsArray,
  rawKeys,
} from "../engine/intrinsics.js";
import type {
  TransactionMetrics,
  TransactionMetricsTracker,
} from "../engine/transactionMetrics.js";
import type {
  DocumentId,
  IndexRangeBound,
  QueryOperatorSpec,
  QueryProfileEntry,
  QuerySpec,
  QueryStreamCursor,
  SearchFilterExpr,
  StoredDocument,
  VectorFilterExpr,
} from "../engine/types.js";
import {
  commitTsPlaceholderSingleton,
  isSimpleObject,
  setOwnProp,
  tableNameFromId,
} from "../engine/values.js";
import {
  ROOT_COMPONENT_PATH,
  getCurrentComponentPath,
  getCurrentFrame,
  type AuthFake,
  type ConvexGlobal,
  type DeploymentJwks,
  type DeploymentJwtKey,
  type ExecutionContext,
  type FunctionPath,
  type RequestMetadataFake,
  type TransactionLayer,
} from "./context.js";

const MAX_QUERY_OPERATORS = 256;
const DEPLOYMENT_JWT_MAX_LIFETIME_SECONDS = 60 * 60;
const DEPLOYMENT_JWT_MAX_SIZE = 8000;
const RESERVED_JWT_CLAIM_PREFIXES = ["convex", "cvx"];
const DEFAULT_CONVEX_CLOUD_URL = "https://some-deployment.convex.cloud";

const JWT_CLAIM_BY_IDENTITY_ATTRIBUTE: Record<string, string> = {
  subject: "sub",
  issuer: "iss",
  name: "name",
  givenName: "given_name",
  familyName: "family_name",
  nickname: "nickname",
  preferredUsername: "preferred_username",
  profileUrl: "profile",
  pictureUrl: "picture",
  email: "email",
  emailVerified: "email_verified",
  gender: "gender",
  birthday: "birthdate",
  timezone: "zoneinfo",
  language: "locale",
  phoneNumber: "phone_number",
  phoneNumberVerified: "phone_number_verified",
  address: "address",
  updatedAt: "updated_at",
};

let nextUploadTokenId = 0;

function validateArg(
  arg: unknown,
  idx: number,
  method: string,
  argName: string,
): void {
  if (arg === undefined) {
    throw new TypeError(
      `Must provide arg ${idx} \`${argName}\` to \`${method}\``,
    );
  }
}

function validateArgIsNonNegativeInteger(
  arg: unknown,
  idx: number,
  method: string,
  argName: string,
): void {
  if (typeof arg !== "number" || !Number.isInteger(arg) || arg < 0) {
    throw new TypeError(
      `Arg ${idx} \`${argName}\` to \`${method}\` must be a non-negative integer`,
    );
  }
}

export function parseArgs(
  args: Record<string, Value> | undefined,
): Record<string, Value> {
  if (args === undefined) {
    return {};
  }
  if (!isSimpleObject(args)) {
    throw new Error(
      `The arguments to a Convex function must be an object. Received: ${String(args)}`,
    );
  }
  return args;
}

let ConvexQueryInitializerCtor: (new (...args: never[]) => unknown) | null =
  null;
let ConvexQueryCtor: (new (...args: never[]) => unknown) | null = null;

try {
  const probe = queryGeneric({
    handler: (ctx: any) => {
      const qi = ctx.db.query("_probe");
      const q = qi.fullTableScan();
      ConvexQueryInitializerCtor = qi.constructor;
      ConvexQueryCtor = q.constructor;
      return null;
    },
  }) as unknown as { invokeQuery?: (args: string) => Promise<string> };
  if (typeof probe.invokeQuery === "function") {
    void probe.invokeQuery("[]").catch(() => {});
  }
} catch {}

export function validateNotQueryReturn(value: unknown): void {
  if (
    value instanceof FastQueryInitializer ||
    value instanceof FastQuery ||
    (ConvexQueryInitializerCtor !== null &&
      value instanceof ConvexQueryInitializerCtor) ||
    (ConvexQueryCtor !== null && value instanceof ConvexQueryCtor)
  ) {
    throw new Error(
      "Return value is a Query. Results must be retrieved with `.collect()`, `.take(n), `.unique()`, or `.first()`.",
    );
  }
}

function base64UrlEncode(value: string): string {
  return base64UrlEncodeBytes(new TextEncoder().encode(value));
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function createTestJwt(identity: Record<string, unknown>): string {
  const claims: Record<string, unknown> = rawCreate(null);
  const entries = rawEntries(identity);
  for (let i = 0; i < entries.length; i++) {
    const [attribute, value] = entries[i]!;
    if (value === undefined || attribute === "tokenIdentifier") {
      continue;
    }
    const claimName = rawHasOwn.call(JWT_CLAIM_BY_IDENTITY_ATTRIBUTE, attribute)
      ? JWT_CLAIM_BY_IDENTITY_ATTRIBUTE[attribute]!
      : attribute;
    claims[claimName] = value;
  }
  claims.iss = identity.issuer;
  claims.sub = identity.subject;
  const header = base64UrlEncode(JSON.stringify({ alg: "none", typ: "JWT" }));
  const payload = base64UrlEncode(JSON.stringify(claims));
  return `${header}.${payload}.`;
}

function validateDeploymentJwtAudience(claims: Record<string, unknown>): void {
  const isAudience = (aud: unknown) => typeof aud === "string" && aud !== "";
  if (!rawHasOwn.call(claims, "aud")) {
    throw new Error(
      "The 'aud' claim is required. Set it to the audience that verifies the token.",
    );
  }
  const aud = claims.aud;
  const valid = rawIsArray(aud)
    ? aud.length > 0 && aud.every(isAudience)
    : isAudience(aud);
  if (!valid) {
    throw new Error(
      "The 'aud' claim must be a non-empty string or a non-empty array of non-empty strings",
    );
  }
}

function deploymentJwtIssuer(componentPath: string): string {
  const origin = (
    (typeof process !== "undefined" && process.env.CONVEX_CLOUD_URL) ||
    DEFAULT_CONVEX_CLOUD_URL
  ).replace(/\/+$/, "");
  return componentPath === ROOT_COMPONENT_PATH
    ? origin
    : `${origin}/components/${componentPath}`;
}

async function generateDeploymentJwtKey(): Promise<DeploymentJwtKey> {
  const { privateKey, publicKey } = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign", "verify"],
  );
  const { x, y } = await crypto.subtle.exportKey("jwk", publicKey);
  const thumbprint = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify({ crv: "P-256", kty: "EC", x: x!, y: y! }),
    ),
  );
  const kid = base64UrlEncodeBytes(new Uint8Array(thumbprint));
  return {
    privateKey,
    kid,
    publicJwk: {
      kty: "EC",
      crv: "P-256",
      x: x!,
      y: y!,
      kid,
      alg: "ES256",
      use: "sig",
    },
  };
}

function getDeploymentJwtKey(
  convexGlobal: ConvexGlobal,
): Promise<DeploymentJwtKey> {
  convexGlobal.deploymentJwtKey ??= generateDeploymentJwtKey();
  return convexGlobal.deploymentJwtKey;
}

export async function deploymentJwks(
  convexGlobal: ConvexGlobal,
): Promise<DeploymentJwks> {
  const { publicJwk } = await getDeploymentJwtKey(convexGlobal);
  return { keys: [{ ...publicJwk }] };
}

async function signDeploymentJwt(
  args: { claims?: unknown; expiresInSeconds?: unknown } | undefined,
  convexGlobal: ConvexGlobal,
  componentPath: string,
): Promise<string> {
  const { claims: rawClaims = {}, expiresInSeconds } = args ?? {};
  if (
    typeof rawClaims !== "object" ||
    rawClaims === null ||
    rawIsArray(rawClaims)
  ) {
    throw new Error(
      "Invalid arguments for auth.signJwt: claims must be an object",
    );
  }
  if (
    typeof expiresInSeconds !== "number" ||
    !Number.isFinite(expiresInSeconds) ||
    expiresInSeconds < 1
  ) {
    throw new Error(
      "Invalid arguments for auth.signJwt: expiresInSeconds must be a number of seconds, at least 1",
    );
  }
  const claims: Record<string, unknown> = {
    ...(rawClaims as Record<string, unknown>),
  };
  for (const reserved of ["iss", "iat", "exp"]) {
    if (rawHasOwn.call(claims, reserved)) {
      throw new Error(
        `The '${reserved}' claim is set by Convex and can't be provided`,
      );
    }
  }
  const reservedPrefixClaim = rawKeys(claims).find((name) =>
    RESERVED_JWT_CLAIM_PREFIXES.some(
      (prefix) =>
        name.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase(),
    ),
  );
  if (reservedPrefixClaim !== undefined) {
    throw new Error(
      `The '${reservedPrefixClaim}' claim can't be provided: claim names ` +
        `starting with 'convex' or 'cvx' are reserved`,
    );
  }
  if (
    rawHasOwn.call(claims, "sub") &&
    (typeof claims.sub !== "string" || claims.sub === "")
  ) {
    throw new Error("The 'sub' claim must be a non-empty string");
  }
  if (!rawHasOwn.call(claims, "jti")) {
    claims.jti = base64UrlEncodeBytes(
      crypto.getRandomValues(new Uint8Array(16)),
    );
  } else if (typeof claims.jti !== "string" || claims.jti === "") {
    throw new Error("The 'jti' claim must be a non-empty string");
  }
  if (rawHasOwn.call(claims, "nbf")) {
    throw new Error(
      "The 'nbf' claim is reserved by Convex and can't be provided",
    );
  }
  validateDeploymentJwtAudience(claims);
  const expiresIn = Math.floor(expiresInSeconds);
  if (expiresIn > DEPLOYMENT_JWT_MAX_LIFETIME_SECONDS) {
    throw new Error(
      `expiresInSeconds must be between 1 second and ${DEPLOYMENT_JWT_MAX_LIFETIME_SECONDS} seconds`,
    );
  }

  const issuedAt = Math.floor(Date.now() / 1000);
  const payload = {
    ...claims,
    iss: deploymentJwtIssuer(componentPath),
    iat: issuedAt,
    exp: issuedAt + expiresIn,
  };
  const { privateKey, kid } = await getDeploymentJwtKey(convexGlobal);
  const header = { alg: "ES256", typ: "JWT", kid };
  const signingInput =
    base64UrlEncode(JSON.stringify(header)) +
    "." +
    base64UrlEncode(JSON.stringify(payload));
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    new TextEncoder().encode(signingInput),
  );
  const token = `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(signature))}`;
  if (token.length > DEPLOYMENT_JWT_MAX_SIZE) {
    throw new Error(
      `The token is ${token.length} bytes, over the ${DEPLOYMENT_JWT_MAX_SIZE} byte limit`,
    );
  }
  return token;
}

async function sha256Base64(arrayBuffer: ArrayBuffer): Promise<string> {
  const hashBuffer = await crypto.subtle.digest("SHA-256", arrayBuffer);
  const hashArray = new Uint8Array(hashBuffer);
  let binary = "";
  for (let i = 0; i < hashArray.length; i++) {
    binary += String.fromCharCode(hashArray[i]!);
  }
  return btoa(binary);
}

function createFunctionHandleString(functionPath: FunctionPath): string {
  return `function://${functionPath.componentPath};${functionPath.udfPath}`;
}

function parseFunctionHandleString(handle: string): FunctionPath {
  const afterScheme = handle.split("function://")[1];
  if (afterScheme === undefined) {
    throw new Error(`Invalid function handle: "${handle}"`);
  }
  const sepIdx = afterScheme.indexOf(";");
  if (sepIdx === -1) {
    throw new Error(`Invalid function handle: "${handle}"`);
  }
  return {
    componentPath: afterScheme.slice(0, sepIdx),
    udfPath: afterScheme.slice(sepIdx + 1),
  };
}

function getFunctionPathFromAddress(
  functionAddress:
    | { name: string; reference?: undefined; functionHandle?: undefined }
    | { reference: string; name?: undefined; functionHandle?: undefined }
    | { functionHandle: string; name?: undefined; reference?: undefined },
  currentComponentPath: string = getCurrentComponentPath(),
): FunctionPath {
  if (functionAddress.functionHandle !== undefined) {
    return parseFunctionHandleString(functionAddress.functionHandle);
  }
  if (functionAddress.name !== undefined) {
    return {
      udfPath: functionAddress.name,
      componentPath: currentComponentPath,
    };
  }
  if (functionAddress.reference !== undefined) {
    const parts = functionAddress.reference.split("/");
    const childComponentName = parts[2]!;
    const componentPath =
      currentComponentPath.length > 0
        ? `${currentComponentPath}/${childComponentName}`
        : childComponentName;
    const functionNameWithSlashes = parts.slice(3).join("/");
    const slashParts = functionNameWithSlashes.split("/");
    const functionName = slashParts.pop()!;
    const filepath = slashParts.join("/");
    return {
      udfPath: `${filepath}:${functionName}`,
      componentPath,
    };
  }
  throw new Error("Function address not supported");
}

export function getFunctionPathFromReference(
  functionReference:
    | FunctionReference<any, any, any, any>
    | FunctionReference_future<any, any>,
  currentComponentPath: string = getCurrentComponentPath(),
): FunctionPath {
  return getFunctionPathFromAddress(
    getFunctionAddress(functionReference as any) as any,
    currentComponentPath,
  );
}

class FastExpression {
  constructor(readonly expr: Record<string, unknown>) {}
  serialize(): Record<string, unknown> {
    return this.expr;
  }
}

function toFilterExpr(value: unknown): Record<string, unknown> {
  if (value instanceof FastExpression) {
    return value.expr;
  }
  if (
    typeof value === "object" &&
    value !== null &&
    "serialize" in value &&
    typeof (value as { serialize?: unknown }).serialize === "function"
  ) {
    return decodeFilterFromSyscall(
      (value as { serialize: () => Record<string, unknown> }).serialize(),
    );
  }
  return { $literal: value === undefined ? { $undefined: null } : value };
}

function binaryFilter(op: string) {
  return (l: unknown, r: unknown): FastExpression =>
    new FastExpression({ [op]: [toFilterExpr(l), toFilterExpr(r)] });
}

const fastFilterBuilder = {
  eq: binaryFilter("$eq"),
  neq: binaryFilter("$neq"),
  lt: binaryFilter("$lt"),
  lte: binaryFilter("$lte"),
  gt: binaryFilter("$gt"),
  gte: binaryFilter("$gte"),
  add: binaryFilter("$add"),
  sub: binaryFilter("$sub"),
  mul: binaryFilter("$mul"),
  div: binaryFilter("$div"),
  mod: binaryFilter("$mod"),
  neg(x: unknown): FastExpression {
    return new FastExpression({ $neg: toFilterExpr(x) });
  },
  and(...exprs: unknown[]): FastExpression {
    return new FastExpression({ $and: exprs.map(toFilterExpr) });
  },
  or(...exprs: unknown[]): FastExpression {
    return new FastExpression({ $or: exprs.map(toFilterExpr) });
  },
  not(x: unknown): FastExpression {
    return new FastExpression({ $not: toFilterExpr(x) });
  },
  field(fieldPath: string): FastExpression {
    return new FastExpression({ $field: fieldPath });
  },
};

class FastIndexRangeBuilder {
  private isConsumed = false;

  constructor(private readonly rangeExpressions: IndexRangeBound[]) {}

  static new(): FastIndexRangeBuilder {
    return new FastIndexRangeBuilder([]);
  }

  private consume(): void {
    if (this.isConsumed) {
      throw new Error(
        "IndexRangeBuilder has already been used! Chain your method calls like `q => q.eq(...).eq(...)`. See https://docs.convex.dev/using/indexes",
      );
    }
    this.isConsumed = true;
  }

  private _addBound(
    type: IndexRangeBound["type"],
    fieldName: string,
    value: Value,
  ): FastIndexRangeBuilder {
    this.consume();
    return new FastIndexRangeBuilder(
      this.rangeExpressions.concat({ type, fieldPath: fieldName, value }),
    );
  }

  eq(fieldName: string, value: Value): FastIndexRangeBuilder {
    return this._addBound("Eq", fieldName, value);
  }

  gt(fieldName: string, value: Value): FastIndexRangeBuilder {
    return this._addBound("Gt", fieldName, value);
  }

  gte(fieldName: string, value: Value): FastIndexRangeBuilder {
    return this._addBound("Gte", fieldName, value);
  }

  lt(fieldName: string, value: Value): FastIndexRangeBuilder {
    return this._addBound("Lt", fieldName, value);
  }

  lte(fieldName: string, value: Value): FastIndexRangeBuilder {
    return this._addBound("Lte", fieldName, value);
  }

  export(): IndexRangeBound[] {
    this.consume();
    return this.rangeExpressions;
  }
}

class FastSearchFilterBuilder extends SearchFilter {
  private isConsumed = false;

  constructor(private readonly filters: SearchFilterExpr[]) {
    super();
  }

  static new(): FastSearchFilterBuilder {
    return new FastSearchFilterBuilder([]);
  }

  private consume(): void {
    if (this.isConsumed) {
      throw new Error(
        "SearchFilterBuilder has already been used! Chain your method calls like `q => q.search(...).eq(...)`.",
      );
    }
    this.isConsumed = true;
  }

  search(fieldName: string, query: string): FastSearchFilterBuilder {
    validateArg(fieldName, 1, "search", "fieldName");
    validateArg(query, 2, "search", "query");
    this.consume();
    return new FastSearchFilterBuilder(
      this.filters.concat({
        type: "Search",
        fieldPath: fieldName,
        value: query,
      }),
    );
  }

  eq(fieldName: string, value: Value): FastSearchFilterBuilder {
    validateArg(fieldName, 1, "eq", "fieldName");
    if (arguments.length !== 2) {
      validateArg(value, 2, "search", "value");
    }
    this.consume();
    return new FastSearchFilterBuilder(
      this.filters.concat({
        type: "Eq",
        fieldPath: fieldName,
        value,
      }),
    );
  }

  export(): SearchFilterExpr[] {
    this.consume();
    return this.filters;
  }
}

class FastVectorFilterExpression {
  constructor(readonly expr: VectorFilterExpr) {}
}

const fastVectorFilterBuilder = {
  eq(fieldName: string, value: Value): FastVectorFilterExpression {
    if (typeof fieldName !== "string") {
      throw new Error("The first argument to `q.eq` must be a field name.");
    }
    return new FastVectorFilterExpression({
      type: "Eq",
      fieldPath: fieldName,
      value,
    });
  },
  or(...exprs: FastVectorFilterExpression[]): FastVectorFilterExpression {
    return new FastVectorFilterExpression({
      type: "Or",
      expressions: exprs.map((e) => e.expr),
    });
  },
};

function decodeSyscallValue(value: JSONValue): Value {
  if (
    typeof value === "object" &&
    value !== null &&
    !rawIsArray(value) &&
    "$undefined" in value
  ) {
    return undefined as unknown as Value;
  }
  return jsonToConvex(value);
}

const SYSCALL_LIST_OPS = [
  "$eq",
  "$neq",
  "$lt",
  "$lte",
  "$gt",
  "$gte",
  "$add",
  "$sub",
  "$mul",
  "$div",
  "$mod",
  "$and",
  "$or",
] as const;

function decodeFilterFromSyscall(
  filter: Record<string, unknown>,
): Record<string, unknown> {
  if ("$literal" in filter) {
    const decoded = decodeSyscallValue(filter.$literal as JSONValue);
    return { $literal: decoded === undefined ? { $undefined: null } : decoded };
  }
  if ("$field" in filter) {
    return { $field: filter.$field };
  }
  if ("$not" in filter) {
    return {
      $not: decodeFilterFromSyscall(filter.$not as Record<string, unknown>),
    };
  }
  if ("$neg" in filter) {
    return {
      $neg: decodeFilterFromSyscall(filter.$neg as Record<string, unknown>),
    };
  }
  for (let i = 0; i < SYSCALL_LIST_OPS.length; i++) {
    const op = SYSCALL_LIST_OPS[i]!;
    if (op in filter) {
      const children = filter[op] as Record<string, unknown>[];
      return { [op]: children.map(decodeFilterFromSyscall) };
    }
  }
  return filter;
}

function decodeQuerySpecFromSyscall(rawQuery: any): QuerySpec {
  const rawSource = rawQuery.source;
  let source: QuerySpec["source"];
  switch (rawSource.type) {
    case "FullTableScan":
      source = {
        type: "FullTableScan",
        tableName: rawSource.tableName,
        order: rawSource.order ?? null,
      };
      break;
    case "IndexRange":
      source = {
        type: "IndexRange",
        indexName: rawSource.indexName,
        range: rawSource.range.map((b: any) => ({
          type: b.type,
          fieldPath: b.fieldPath,
          value: decodeSyscallValue(b.value),
        })),
        order: rawSource.order ?? null,
      };
      break;
    case "Search":
      source = {
        type: "Search",
        indexName: rawSource.indexName,
        filters: rawSource.filters.map((f: any) =>
          f.type === "Eq"
            ? {
                type: "Eq",
                fieldPath: f.fieldPath,
                value: decodeSyscallValue(f.value),
              }
            : { type: "Search", fieldPath: f.fieldPath, value: f.value },
        ),
      };
      break;
    default:
      throw new Error(`Unknown query source type: ${String(rawSource?.type)}`);
  }

  const operators: QueryOperatorSpec[] = (rawQuery.operators ?? []).map(
    (op: any) =>
      "filter" in op
        ? { filter: decodeFilterFromSyscall(op.filter) }
        : { limit: op.limit },
  );

  return { source, operators };
}

function decodeVectorFilterFromSyscall(raw: any): VectorFilterExpr {
  if (raw.$eq !== undefined) {
    const [lhs, rhs] = raw.$eq;
    return {
      type: "Eq",
      fieldPath: lhs.$field,
      value: decodeSyscallValue(rhs.$literal),
    };
  }
  if (raw.$or !== undefined) {
    return {
      type: "Or",
      expressions: raw.$or.map(decodeVectorFilterFromSyscall),
    };
  }
  throw new Error(
    `Unsupported vector search filter expression: ${JSON.stringify(raw)}`,
  );
}

export interface FastRuntimeHooks {
  getDb(componentPath?: string): PersistentDatabase;
  getComponentInfo(componentPath: string): {
    db: PersistentDatabase;
    modules: (path: string) => Promise<any>;
  };
  ensureComponentWritable(
    db: PersistentDatabase,
    layer?: TransactionLayer,
  ): void;
  assertActiveLayer(layer?: TransactionLayer): void;
  getActiveLayerForCurrentFrame(): TransactionLayer | null;
  getMetricsTracker(): TransactionMetricsTracker | null;
  getFilesRead(): Set<string>;
  getTxTime(): number;
  getSnapshotTs(): bigint;
  getProfileOut(): QueryProfileEntry[] | undefined;
  runInComponent<T>(componentPath: string, fn: () => Promise<T>): Promise<T>;
  queryFromPath(
    functionPath: FunctionPath,
    args: any,
    transactionLimits?: Partial<TransactionMetrics>,
    fromTopLevel?: boolean,
  ): Promise<any>;
  snapshotQueryFromPath(
    functionPath: FunctionPath,
    args: any,
    transactionLimits?: Partial<TransactionMetrics>,
  ): Promise<any>;
  mutationFromPath(
    functionPath: FunctionPath,
    args: any,
    transactionLimits?: Partial<TransactionMetrics>,
    fromTopLevel?: boolean,
  ): Promise<any>;
  actionFromPath(
    functionPath: FunctionPath,
    args: any,
    fromTopLevel?: boolean,
  ): Promise<any>;
  scheduleJobInTx(
    db: PersistentDatabase,
    componentPath: string,
    functionPath: FunctionPath,
    parsedArgs: Value,
    scheduledTimeMs: number,
    name: string,
    immediate?: boolean,
    layer?: TransactionLayer,
  ): DocumentId;
  cancelJobInMutation(
    db: PersistentDatabase,
    id: DocumentId,
    layer?: TransactionLayer,
  ): void;
  cancelJobInAction(db: PersistentDatabase, id: DocumentId): void;
}

interface QueryAccess {
  readonly db: PersistentDatabase;
  readonly hooks: FastRuntimeHooks;
  readonly execCtx: ExecutionContext;
  readonly layer: TransactionLayer;
}

function throwClosedError(type: "closed" | "consumed"): never {
  throw new Error(
    type === "consumed"
      ? "This query is closed and can't emit any more values."
      : "This query has been chained with another operator and can't be reused.",
  );
}

function recordGetProfile(
  profileOut: QueryProfileEntry[] | undefined,
  db: PersistentDatabase,
  table: string | undefined,
  id: string,
  doc: StoredDocument | null,
  bytes: number,
): void {
  if (profileOut !== undefined) {
    profileOut.push({
      componentPath: db.componentPath,
      tableName: table ?? tableNameFromId(id) ?? "",
      sourceType: "Get",
      indexName: null,
      rowsScanned: doc !== null ? 1 : 0,
      rowsReturned: doc !== null ? 1 : 0,
      bytesRead: bytes,
    });
  }
}

function enforcePaginationLimit(
  pagination: { calls: number } | undefined,
): void {
  if (pagination) {
    pagination.calls += 1;
    if (pagination.calls > 1) {
      throw new Error(
        "Only a single paginated query (`.paginate()`) is allowed per " +
          "query, including nested query calls and component calls. " +
          "This is a Convex limit: https://docs.convex.dev/database/pagination",
      );
    }
  }
}

function trackExistingDocRead(
  db: PersistentDatabase,
  tracker: TransactionMetricsTracker | null,
  table: string | undefined,
  id: string,
): void {
  if (tracker === null) return;
  const size = db.getStoredDocSize(table, id);
  if (size !== null) {
    tracker.trackRead(size);
  }
}

function makeReadTrackerCallback(
  tracker: TransactionMetricsTracker | null,
): ((doc: StoredDocument, size: number) => void) | undefined {
  return tracker !== null ? (_doc, size) => tracker.trackRead(size) : undefined;
}

class FastQueryInitializer {
  constructor(
    readonly tableName: string,
    private readonly _access: QueryAccess,
  ) {}

  withIndex(
    indexName: string,
    indexRange?: (q: FastIndexRangeBuilder) => FastIndexRangeBuilder,
  ): FastQuery {
    validateArg(indexName, 1, "withIndex", "indexName");
    let rangeBuilder = FastIndexRangeBuilder.new();
    if (indexRange !== undefined) {
      rangeBuilder = indexRange(rangeBuilder);
    }
    return new FastQuery(
      {
        source: {
          type: "IndexRange",
          indexName: this.tableName + "." + indexName,
          range: rangeBuilder.export(),
          order: null,
        },
        operators: [],
      },
      this._access,
    );
  }

  withSearchIndex(
    indexName: string,
    searchFilter: (q: FastSearchFilterBuilder) => FastSearchFilterBuilder,
  ): FastQuery {
    validateArg(indexName, 1, "withSearchIndex", "indexName");
    validateArg(searchFilter, 2, "withSearchIndex", "searchFilter");
    const searchFilterBuilder = FastSearchFilterBuilder.new();
    return new FastQuery(
      {
        source: {
          type: "Search",
          indexName: this.tableName + "." + indexName,
          filters: searchFilter(searchFilterBuilder).export(),
        },
        operators: [],
      },
      this._access,
    );
  }

  fullTableScan(): FastQuery {
    return new FastQuery(
      {
        source: {
          type: "FullTableScan",
          tableName: this.tableName,
          order: null,
        },
        operators: [],
      },
      this._access,
    );
  }

  order(order: "asc" | "desc"): FastQuery {
    return this.fullTableScan().order(order);
  }

  async count(): Promise<number> {
    this._access.hooks.assertActiveLayer(this._access.layer);
    return this._access.db.count(
      {
        source: {
          type: "FullTableScan",
          tableName: this.tableName,
          order: "asc",
        },
        operators: [],
      },
      this._access.hooks.getProfileOut(),
    );
  }

  filter(predicate: (q: typeof fastFilterBuilder) => unknown): FastQuery {
    return this.fullTableScan().filter(predicate);
  }

  limit(n: number): FastQuery {
    return this.fullTableScan().limit(n);
  }

  collect(): Promise<StoredDocument[]> {
    return this.fullTableScan().collect();
  }

  take(n: number): Promise<StoredDocument[]> {
    return this.fullTableScan().take(n);
  }

  paginate(paginationOpts: any): Promise<any> {
    return this.fullTableScan().paginate(paginationOpts);
  }

  first(): Promise<StoredDocument | null> {
    return this.fullTableScan().first();
  }

  unique(): Promise<StoredDocument | null> {
    return this.fullTableScan().unique();
  }

  [Symbol.asyncIterator](): FastQuery {
    return this.fullTableScan()[Symbol.asyncIterator]();
  }
}

type FastQueryState =
  | { type: "preparing"; query: QuerySpec }
  | { type: "executing"; cursor: QueryStreamCursor }
  | { type: "closed" }
  | { type: "consumed" };

class FastQuery {
  private state: FastQueryState;

  constructor(
    query: QuerySpec,
    private readonly _access: QueryAccess,
  ) {
    this.state = { type: "preparing", query };
  }

  private takeQuery(): QuerySpec {
    if (this.state.type !== "preparing") {
      throw new Error(
        "A query can only be chained once and can't be chained after iteration begins.",
      );
    }
    const query = this.state.query;
    this.state = { type: "closed" };
    return query;
  }

  private startQuery(): QueryStreamCursor {
    if (this.state.type === "executing") {
      throw new Error("Iteration can only begin on a query once.");
    }
    if (this.state.type === "closed" || this.state.type === "consumed") {
      throwClosedError(this.state.type);
    }
    this._access.hooks.assertActiveLayer(this._access.layer);
    const query = this.state.query;
    const tracker = this._access.hooks.getMetricsTracker();
    tracker?.trackIndexRange();
    const cursor = this._access.db.openQueryStream(
      query,
      this._access.hooks.getProfileOut(),
      makeReadTrackerCallback(tracker),
    );
    this.state = { type: "executing", cursor };
    return cursor;
  }

  private closeQuery(): void {
    if (this.state.type === "executing") {
      this.state.cursor.close();
    }
    this.state = { type: "consumed" };
  }

  order(order: "asc" | "desc"): FastQuery {
    validateArg(order, 1, "order", "order");
    const query = this.takeQuery();
    if (query.source.type === "Search") {
      throw new Error(
        "Search queries must always be in relevance order. Can not set order manually.",
      );
    }
    if (query.source.order !== null) {
      throw new Error("Queries may only specify order at most once");
    }
    query.source.order = order;
    return new FastQuery(query, this._access);
  }

  filter(predicate: (q: typeof fastFilterBuilder) => unknown): FastQuery {
    validateArg(predicate, 1, "filter", "predicate");
    const query = this.takeQuery();
    if (query.operators.length >= MAX_QUERY_OPERATORS) {
      throw new Error(
        `Can't construct query with more than ${MAX_QUERY_OPERATORS} operators`,
      );
    }
    query.operators.push({
      filter: toFilterExpr(predicate(fastFilterBuilder)),
    });
    return new FastQuery(query, this._access);
  }

  limit(n: number): FastQuery {
    validateArg(n, 1, "limit", "n");
    const query = this.takeQuery();
    query.operators.push({ limit: n });
    return new FastQuery(query, this._access);
  }

  [Symbol.asyncIterator](): FastQuery {
    this.startQuery();
    return this;
  }

  async next(): Promise<{ value: StoredDocument | null; done: boolean }> {
    if (this.state.type === "closed" || this.state.type === "consumed") {
      throwClosedError(this.state.type);
    }
    this._access.hooks.assertActiveLayer(this._access.layer);
    const cursor =
      this.state.type === "preparing" ? this.startQuery() : this.state.cursor;
    const { value, done } = cursor.next();
    if (done) {
      this.closeQuery();
      return { value: null, done: true };
    }
    return { value, done: false };
  }

  return(): Promise<{ done: true; value: undefined }> {
    this.closeQuery();
    return Promise.resolve({ done: true, value: undefined });
  }

  async paginate(paginationOpts: any): Promise<any> {
    validateArg(paginationOpts, 1, "paginate", "options");
    if (
      typeof paginationOpts?.numItems !== "number" ||
      paginationOpts.numItems < 0
    ) {
      throw new Error(
        `\`options.numItems\` must be a positive number. Received \`${paginationOpts?.numItems}\`.`,
      );
    }
    this._access.hooks.assertActiveLayer(this._access.layer);
    const query = this.takeQuery();
    enforcePaginationLimit(this._access.execCtx.pagination);
    const tracker = this._access.hooks.getMetricsTracker();
    tracker?.trackIndexRange();
    return this._access.db.paginate(
      {
        query,
        cursor: paginationOpts.cursor,
        endCursor: paginationOpts.endCursor ?? null,
        pageSize: paginationOpts.numItems,
        maximumRowsRead: paginationOpts.maximumRowsRead ?? null,
        maximumBytesRead: paginationOpts.maximumBytesRead ?? null,
        onRead: makeReadTrackerCallback(tracker),
      },
      this._access.hooks.getProfileOut(),
    );
  }

  async collect(): Promise<StoredDocument[]> {
    const cursor = this.startQuery();
    const out: StoredDocument[] = [];
    try {
      while (true) {
        const { value, done } = cursor.next();
        if (done) break;
        if (value !== null) {
          out.push(value);
        }
      }
      return out;
    } finally {
      this.closeQuery();
    }
  }

  async take(n: number): Promise<StoredDocument[]> {
    validateArg(n, 1, "take", "n");
    validateArgIsNonNegativeInteger(n, 1, "take", "n");
    return this.limit(n).collect();
  }

  async first(): Promise<StoredDocument | null> {
    this._access.hooks.assertActiveLayer(this._access.layer);
    const query = this.takeQuery();
    const tracker = this._access.hooks.getMetricsTracker();
    tracker?.trackIndexRange();
    return this._access.db.first(
      query,
      this._access.hooks.getProfileOut(),
      makeReadTrackerCallback(tracker),
    );
  }

  async unique(): Promise<StoredDocument | null> {
    this._access.hooks.assertActiveLayer(this._access.layer);
    const query = this.takeQuery();
    const tracker = this._access.hooks.getMetricsTracker();
    tracker?.trackIndexRange();
    return this._access.db.unique(
      query,
      this._access.hooks.getProfileOut(),
      makeReadTrackerCallback(tracker),
    );
  }
}

function createFastDbReader(access: QueryAccess) {
  const { db, hooks, layer } = access;

  async function getDoc(
    table: string | undefined,
    id: unknown,
  ): Promise<StoredDocument | null> {
    validateArg(id, 1, "get", "id");
    if (typeof id !== "string") {
      throw new Error(
        `Invalid argument \`id\` for \`db.get\`, expected string but got '${typeof id}': ${String(id)}`,
      );
    }
    hooks.assertActiveLayer(layer);
    const tracker = hooks.getMetricsTracker();
    tracker?.trackIndexRange();
    const doc = db.get(table, id);
    const bytes = doc !== null ? db.lastReadSize : 0;
    recordGetProfile(hooks.getProfileOut(), db, table, id, doc, bytes);
    if (doc !== null) {
      tracker?.trackRead(bytes);
      return doc;
    }
    return null;
  }

  function makeTableReader(tableName: string, isSystem: boolean) {
    return {
      async get(id: unknown) {
        return getDoc(tableName, id);
      },
      query() {
        const accessingSystemTable = tableName.startsWith("_");
        if (accessingSystemTable !== isSystem) {
          throw new Error(
            `${accessingSystemTable ? "System" : "User"} tables can only be accessed from db.${isSystem ? "" : "system."}query().`,
          );
        }
        return new FastQueryInitializer(tableName, access);
      },
    };
  }

  function makeReader(isSystem: boolean) {
    return {
      get: async (arg0: unknown, arg1?: unknown) =>
        arg1 !== undefined
          ? getDoc(arg0 as string, arg1)
          : getDoc(undefined, arg0),
      query: (tableName: string) =>
        makeTableReader(tableName, isSystem).query(),
      normalizeId: (tableName: string, id: string) => {
        validateArg(tableName, 1, "normalizeId", "tableName");
        validateArg(id, 2, "normalizeId", "id");
        const accessingSystemTable = tableName.startsWith("_");
        if (accessingSystemTable !== isSystem) {
          throw new Error(
            `${accessingSystemTable ? "System" : "User"} tables can only be accessed from db.${isSystem ? "" : "system."}normalizeId().`,
          );
        }
        return db.normalizeId(tableName, id);
      },
      table: (tableName: string) => makeTableReader(tableName, isSystem),
    };
  }

  return {
    ...makeReader(false),
    system: makeReader(true),
  };
}

function createFastDbWriter(access: QueryAccess, convexGlobal: ConvexGlobal) {
  const { db, hooks, layer } = access;
  const reader = createFastDbReader(access);

  async function insertDoc(
    tableName: string,
    value: unknown,
  ): Promise<DocumentId> {
    if (typeof tableName === "string" && tableName.startsWith("_")) {
      throw new Error("System tables (prefixed with `_`) are read-only.");
    }
    validateArg(tableName, 1, "insert", "table");
    validateArg(value, 2, "insert", "value");
    hooks.assertActiveLayer(layer);
    hooks.ensureComponentWritable(db, layer);
    const id = db.insert(
      tableName,
      value as Record<string, Value>,
      hooks.getTxTime(),
      convexGlobal.sharedCounters,
    );
    hooks.getMetricsTracker()?.trackWrite(db.lastWriteSize);
    return id;
  }

  async function mutateExistingDoc(
    kind: "patch" | "replace",
    table: string | undefined,
    id: unknown,
    value: unknown,
  ): Promise<void> {
    validateArg(id, 1, kind, "id");
    validateArg(value, 2, kind, "value");
    hooks.assertActiveLayer(layer);
    trackExistingDocRead(db, hooks.getMetricsTracker(), table, id as string);
    if (typeof value !== "object" || value === null) {
      throw new Error(
        `Invalid argument \`value\` in \`db.${kind}\`, expected object but got '${typeof value}': ${String(value)}`,
      );
    }
    hooks.ensureComponentWritable(db, layer);
    if (kind === "patch") {
      db.patch(table, id as string, value as Record<string, Value | undefined>);
    } else {
      db.replace(table, id as string, value as Record<string, Value>);
    }
    hooks.getMetricsTracker()?.trackWrite(db.lastWriteSize);
  }

  async function deleteDoc(
    table: string | undefined,
    id: unknown,
  ): Promise<void> {
    validateArg(id, 1, "delete", "id");
    hooks.assertActiveLayer(layer);
    trackExistingDocRead(db, hooks.getMetricsTracker(), table, id as string);
    hooks.ensureComponentWritable(db, layer);
    db.delete(table, id as string);
    hooks.getMetricsTracker()?.trackWrite(0);
  }

  return {
    get: reader.get,
    query: reader.query,
    normalizeId: reader.normalizeId,
    system: reader.system,
    insert: insertDoc,
    patch: async (arg0: unknown, arg1: unknown, arg2?: unknown) =>
      arg2 !== undefined
        ? mutateExistingDoc("patch", arg0 as string, arg1, arg2)
        : mutateExistingDoc("patch", undefined, arg0, arg1),
    replace: async (arg0: unknown, arg1: unknown, arg2?: unknown) =>
      arg2 !== undefined
        ? mutateExistingDoc("replace", arg0 as string, arg1, arg2)
        : mutateExistingDoc("replace", undefined, arg0, arg1),
    delete: async (arg0: unknown, arg1?: unknown) =>
      arg1 !== undefined
        ? deleteDoc(arg0 as string, arg1)
        : deleteDoc(undefined, arg0),
    table: (tableName: string) => ({
      ...reader.table(tableName),
      insert: (value: unknown) => insertDoc(tableName, value),
      patch: (id: unknown, value: unknown) =>
        mutateExistingDoc("patch", tableName, id, value),
      replace: (id: unknown, value: unknown) =>
        mutateExistingDoc("replace", tableName, id, value),
      delete: (id: unknown) => deleteDoc(tableName, id),
    }),
    vars: {
      commitTs: commitTsPlaceholderSingleton,
    },
  };
}

function base64ToHex(b64: string): string {
  const bytes = Base64.toByteArray(b64);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

function readStorageDoc(
  db: PersistentDatabase,
  storageId: string,
  committedOnly: boolean,
): StoredDocument | null {
  return committedOnly
    ? db.getCommitted("_storage", storageId)
    : db.get("_storage", storageId);
}

function storageGetUrlFromDb(
  db: PersistentDatabase,
  storageId: string,
  committedOnly: boolean,
): string | null {
  const metadata = readStorageDoc(db, storageId, committedOnly);
  if (metadata === null) {
    return null;
  }
  return (
    "https://some-deployment.convex.cloud/api/storage/" +
    (metadata.sha256 as string)
  );
}

function storageGetMetadataFromDb(
  db: PersistentDatabase,
  storageId: string,
  committedOnly: boolean,
): {
  storageId: string;
  sha256: string;
  size: number;
  contentType: string | null;
} | null {
  const metadata = readStorageDoc(db, storageId, committedOnly);
  if (metadata === null) {
    return null;
  }
  return {
    storageId: metadata._id,
    sha256: base64ToHex(metadata.sha256 as string),
    size: metadata.size as number,
    contentType: (metadata.contentType as string | undefined) ?? null,
  };
}

function generateUploadUrlString(): string {
  return `https://some-deployment.convex.cloud/api/storage/upload?token=upload-${nextUploadTokenId++}`;
}

async function storeBlobInActiveTx(
  db: PersistentDatabase,
  hooks: FastRuntimeHooks,
  convexGlobal: ConvexGlobal,
  blob: Blob,
  options: { sha256?: string } | undefined,
  layer: TransactionLayer | undefined,
  trackFileMetrics: boolean,
): Promise<DocumentId> {
  if (!(blob instanceof Blob)) {
    throw new Error(
      "store() expects a Blob. If you are trying to store a Request, `await request.blob()` will give you the correct input.",
    );
  }
  if (layer !== undefined) {
    hooks.assertActiveLayer(layer);
  }
  const arrayBuffer = await blob.arrayBuffer();
  const sha256 = await sha256Base64(arrayBuffer);
  if (options?.sha256 != null && options.sha256 !== sha256) {
    throw new Error(
      `Sha256 mismatch. Expected: ${options.sha256} Actual: ${sha256}`,
    );
  }
  if (layer !== undefined) {
    hooks.assertActiveLayer(layer);
  }
  if (trackFileMetrics) {
    hooks.getMetricsTracker()?.trackFileWrite(arrayBuffer.byteLength);
  }
  const type = blob.type || undefined;
  const storedBlob = new Blob([arrayBuffer], { type });
  hooks.ensureComponentWritable(db, layer);
  const storageId = db.insert(
    "_storage",
    {
      size: arrayBuffer.byteLength,
      sha256,
      ...(type !== undefined ? { contentType: type } : {}),
    },
    hooks.getTxTime(),
    convexGlobal.sharedCounters,
  );
  db.storeFile(storageId, storedBlob);
  return storageId;
}

function deleteBlobInActiveTx(
  db: PersistentDatabase,
  hooks: FastRuntimeHooks,
  storageId: DocumentId,
  layer: TransactionLayer | undefined,
): void {
  if (layer !== undefined) {
    hooks.assertActiveLayer(layer);
  }
  const metadata = db.get("_storage", storageId);
  if (metadata !== null && db.isPendingFile(storageId)) {
    hooks.getMetricsTracker()?.untrackFileWrite(metadata.size as number);
  }
  hooks.ensureComponentWritable(db, layer);
  db.delete("_storage", storageId);
}

function getBlobInActiveTx(
  db: PersistentDatabase,
  hooks: FastRuntimeHooks,
  storageId: DocumentId,
  layer: TransactionLayer | undefined,
  trackFileMetrics: boolean,
): Blob | null {
  if (layer !== undefined) {
    hooks.assertActiveLayer(layer);
  }
  const file = db.getFile(storageId);
  if (file == null) {
    return null;
  }
  const metadata = db.get("_storage", storageId)!;
  if (trackFileMetrics) {
    const fileKey = `${db.componentPath}:${storageId}`;
    const filesRead = hooks.getFilesRead();
    if (!db.isPendingFile(storageId) && !filesRead.has(fileKey)) {
      hooks.getMetricsTracker()?.trackFileRead(metadata.size as number);
      filesRead.add(fileKey);
    }
  }
  return file.slice(
    0,
    file.size,
    (metadata.contentType as string | undefined) ?? "",
  );
}

function createFastStorageReader(
  db: PersistentDatabase,
  hooks: FastRuntimeHooks,
  layer: TransactionLayer,
) {
  return {
    getUrl: async (storageId: GenericId<"_storage">): Promise<string | null> => {
      validateArg(storageId, 1, "getUrl", "storageId");
      hooks.assertActiveLayer(layer);
      return storageGetUrlFromDb(db, storageId, false);
    },
    getMetadata: async (storageId: GenericId<"_storage">) => {
      hooks.assertActiveLayer(layer);
      return storageGetMetadataFromDb(db, storageId, false);
    },
  };
}

function createFastStorageWriter(
  db: PersistentDatabase,
  hooks: FastRuntimeHooks,
  convexGlobal: ConvexGlobal,
  layer: TransactionLayer,
  trackFileMetrics: boolean,
) {
  const reader = createFastStorageReader(db, hooks, layer);
  return {
    getUrl: reader.getUrl,
    getMetadata: reader.getMetadata,
    generateUploadUrl: async (): Promise<string> => {
      hooks.assertActiveLayer(layer);
      return generateUploadUrlString();
    },
    store: async (
      blob: Blob,
      options?: { sha256?: string },
    ): Promise<DocumentId> =>
      storeBlobInActiveTx(
        db,
        hooks,
        convexGlobal,
        blob,
        options,
        layer,
        trackFileMetrics,
      ),
    get: async (storageId: GenericId<"_storage">): Promise<Blob | null> =>
      getBlobInActiveTx(db, hooks, storageId, layer, trackFileMetrics),
    delete: async (storageId: GenericId<"_storage">): Promise<void> => {
      deleteBlobInActiveTx(db, hooks, storageId, layer);
    },
  };
}

function resolveStorageLayer(
  hooks: FastRuntimeHooks,
): TransactionLayer | null {
  const frameUdfType = getCurrentFrame()?.execCtx?.udfType;
  if (frameUdfType === "query" || frameUdfType === "mutation") {
    hooks.assertActiveLayer();
  }
  const activeLayer = hooks.getActiveLayerForCurrentFrame();
  if (activeLayer !== null) {
    hooks.assertActiveLayer(activeLayer);
  }
  return activeLayer;
}

function createFastStorageActionWriter(
  db: PersistentDatabase,
  componentPath: string,
  hooks: FastRuntimeHooks,
  convexGlobal: ConvexGlobal,
) {
  return {
    getUrl: async (storageId: GenericId<"_storage">): Promise<string | null> => {
      validateArg(storageId, 1, "getUrl", "storageId");
      const activeLayer = resolveStorageLayer(hooks);
      return storageGetUrlFromDb(db, storageId, activeLayer === null);
    },
    getMetadata: async (storageId: GenericId<"_storage">) => {
      const activeLayer = resolveStorageLayer(hooks);
      return storageGetMetadataFromDb(db, storageId, activeLayer === null);
    },
    generateUploadUrl: async (): Promise<string> => generateUploadUrlString(),
    store: async (
      blob: Blob,
      options?: { sha256?: string },
    ): Promise<DocumentId> => {
      if (!(blob instanceof Blob)) {
        throw new Error(
          "store() expects a Blob. If you are trying to store a Request, `await request.blob()` will give you the correct input.",
        );
      }
      const activeLayer = resolveStorageLayer(hooks);
      if (activeLayer !== null) {
        return await storeBlobInActiveTx(
          db,
          hooks,
          convexGlobal,
          blob,
          options,
          activeLayer,
          false,
        );
      }
      return await hooks.runInComponent(componentPath, () =>
        storeBlobInActiveTx(
          db,
          hooks,
          convexGlobal,
          blob,
          options,
          undefined,
          false,
        ),
      );
    },
    get: async (storageId: GenericId<"_storage">): Promise<Blob | null> => {
      const activeLayer = resolveStorageLayer(hooks);
      if (activeLayer !== null) {
        return db.getFile(storageId);
      }
      return db.getCommittedFile(storageId);
    },
    delete: async (storageId: GenericId<"_storage">): Promise<void> => {
      const activeLayer = resolveStorageLayer(hooks);
      if (activeLayer !== null) {
        deleteBlobInActiveTx(db, hooks, storageId, activeLayer);
        return;
      }
      await hooks.runInComponent(componentPath, async () => {
        deleteBlobInActiveTx(db, hooks, storageId, undefined);
      });
    },
  };
}

function validateRunAfterArgs(
  delayMs: unknown,
  functionReference: FunctionReference<any, any, any, any>,
  args: any,
  componentPath: string,
): {
  functionPath: FunctionPath;
  parsedArgs: Record<string, Value>;
  scheduledTimeMs: number;
  name: string;
} {
  if (typeof delayMs !== "number") {
    throw new Error("`delayMs` must be a number");
  }
  if (!isFinite(delayMs)) {
    throw new Error("`delayMs` must be a finite number");
  }
  if (delayMs < 0) {
    throw new Error("`delayMs` must be non-negative");
  }
  const parsedArgs = parseArgs(args);
  const address = getFunctionAddress(functionReference) as {
    name?: string;
    reference?: string;
    functionHandle?: string;
  };
  const functionPath = getFunctionPathFromAddress(address as any, componentPath);
  return {
    functionPath,
    parsedArgs,
    scheduledTimeMs: Date.now() + delayMs,
    name: address.name ?? functionPath.udfPath,
  };
}

function validateRunAtArgs(
  msOrDate: unknown,
  functionReference: FunctionReference<any, any, any, any>,
  args: any,
  componentPath: string,
): {
  functionPath: FunctionPath;
  parsedArgs: Record<string, Value>;
  scheduledTimeMs: number;
  name: string;
} {
  let scheduledTimeMs: number;
  if (msOrDate instanceof Date) {
    scheduledTimeMs = msOrDate.valueOf();
  } else if (typeof msOrDate === "number") {
    scheduledTimeMs = msOrDate;
  } else {
    throw new Error("The invoke time must a Date or a timestamp");
  }
  if (!Number.isFinite(scheduledTimeMs)) {
    throw new Error("The invoke time must be a valid finite timestamp or Date");
  }
  const address = getFunctionAddress(functionReference) as {
    name?: string;
    reference?: string;
    functionHandle?: string;
  };
  const parsedArgs = parseArgs(args);
  const functionPath = getFunctionPathFromAddress(address as any, componentPath);
  return {
    functionPath,
    parsedArgs,
    scheduledTimeMs,
    name: address.name ?? functionPath.udfPath,
  };
}

function createFastMutationScheduler(
  db: PersistentDatabase,
  componentPath: string,
  hooks: FastRuntimeHooks,
  layer: TransactionLayer,
) {
  return {
    runAfter: async (
      delayMs: number,
      functionReference: FunctionReference<any, any, any, any>,
      args?: any,
    ): Promise<DocumentId> => {
      const { functionPath, parsedArgs, scheduledTimeMs, name } =
        validateRunAfterArgs(delayMs, functionReference, args, componentPath);
      return hooks.scheduleJobInTx(
        db,
        componentPath,
        functionPath,
        parsedArgs,
        scheduledTimeMs,
        name,
        delayMs === 0,
        layer,
      );
    },
    runAt: async (
      msOrDate: number | Date,
      functionReference: FunctionReference<any, any, any, any>,
      args?: any,
    ): Promise<DocumentId> => {
      const { functionPath, parsedArgs, scheduledTimeMs, name } =
        validateRunAtArgs(msOrDate, functionReference, args, componentPath);
      return hooks.scheduleJobInTx(
        db,
        componentPath,
        functionPath,
        parsedArgs,
        scheduledTimeMs,
        name,
        false,
        layer,
      );
    },
    cancel: async (id: DocumentId): Promise<void> => {
      validateArg(id, 1, "cancel", "id");
      hooks.cancelJobInMutation(db, id, layer);
    },
  };
}

function createFastActionScheduler(
  db: PersistentDatabase,
  componentPath: string,
  hooks: FastRuntimeHooks,
) {
  return {
    runAfter: async (
      delayMs: number,
      functionReference: FunctionReference<any, any, any, any>,
      args?: any,
    ): Promise<DocumentId> => {
      const { functionPath, parsedArgs, scheduledTimeMs, name } =
        validateRunAfterArgs(delayMs, functionReference, args, componentPath);
      return await hooks.runInComponent(componentPath, async () =>
        hooks.scheduleJobInTx(
          db,
          componentPath,
          functionPath,
          parsedArgs,
          scheduledTimeMs,
          name,
          delayMs === 0,
        ),
      );
    },
    runAt: async (
      msOrDate: number | Date,
      functionReference: FunctionReference<any, any, any, any>,
      args?: any,
    ): Promise<DocumentId> => {
      const { functionPath, parsedArgs, scheduledTimeMs, name } =
        validateRunAtArgs(msOrDate, functionReference, args, componentPath);
      return await hooks.runInComponent(componentPath, async () =>
        hooks.scheduleJobInTx(
          db,
          componentPath,
          functionPath,
          parsedArgs,
          scheduledTimeMs,
          name,
          false,
        ),
      );
    },
    cancel: async (id: DocumentId): Promise<void> => {
      validateArg(id, 1, "cancel", "id");
      await hooks.runInComponent(componentPath, async () => {
        hooks.cancelJobInAction(db, id);
      });
    },
  };
}

function createFastMeta(
  type: "query" | "mutation" | "action",
  execCtx: ExecutionContext,
  visibility: "public" | "internal",
  hooks?: FastRuntimeHooks,
  reqMeta?: RequestMetadataFake,
) {
  const base = {
    getFunctionMetadata: async () => ({
      name: execCtx.udfPath,
      componentPath: execCtx.componentPath,
      type,
      visibility,
    }),
    getDeploymentMetadata: async () => ({
      name: "test",
      region: null,
      class: "s16",
    }),
  };
  const txMeta =
    hooks !== undefined
      ? {
          getSnapshotTs: () => hooks.getSnapshotTs(),
          getTransactionMetrics: async () => {
            const tracker = hooks.getMetricsTracker();
            if (!tracker) {
              throw new Error(
                "getTransactionMetrics() can only be called from a query or mutation. " +
                  "It is not available in actions or outside of a Convex function.",
              );
            }
            return tracker.getTransactionMetrics();
          },
        }
      : undefined;
  const reqMetaObj =
    reqMeta !== undefined
      ? { getRequestMetadata: async () => ({ ...reqMeta }) }
      : undefined;
  return { ...base, ...txMeta, ...reqMetaObj };
}

function createFastVectorSearch(db: PersistentDatabase) {
  return async (tableName: string, indexName: string, query: any) => {
    validateArg(tableName, 1, "vectorSearch", "tableName");
    validateArg(indexName, 2, "vectorSearch", "indexName");
    validateArg(query, 3, "vectorSearch", "query");
    if (
      !query.vector ||
      !rawIsArray(query.vector) ||
      query.vector.length === 0
    ) {
      throw new Error("`vector` must be a non-empty Array in vectorSearch");
    }
    const filterExpr = query.filter
      ? (query.filter(fastVectorFilterBuilder) as FastVectorFilterExpression)
          .expr
      : null;
    const limit = query.limit ?? 10;
    return db.vectorSearch(
      tableName + "." + indexName,
      query.vector,
      filterExpr,
      limit,
    );
  };
}

export function createFastQueryCtx(params: {
  db: PersistentDatabase;
  auth: AuthFake;
  execCtx: ExecutionContext;
  visibility: "public" | "internal";
  hooks: FastRuntimeHooks;
  layer: TransactionLayer;
}) {
  const { db, auth, execCtx, visibility, hooks, layer } = params;
  const access: QueryAccess = { db, hooks, execCtx, layer };
  return {
    db: createFastDbReader(access),
    auth: {
      getUserIdentity: () => auth.getUserIdentity(),
    },
    storage: createFastStorageReader(db, hooks, layer),
    meta: createFastMeta("query", execCtx, visibility, hooks),
    runQuery: async (
      reference: FunctionReference<any, any, any, any>,
      args?: any,
      options?: {
        useStaleSnapshot?: boolean;
        transactionLimits?: Partial<TransactionMetrics>;
      },
    ) => {
      if (options?.useStaleSnapshot) {
        throw new Error(
          "`useStaleSnapshot` is only supported in mutations, not queries.",
        );
      }
      hooks.assertActiveLayer(layer);
      const path = getFunctionPathFromReference(
        reference,
        execCtx.componentPath,
      );
      return await hooks.queryFromPath(
        path,
        parseArgs(args),
        options?.transactionLimits,
      );
    },
  };
}

export function createFastMutationCtx(params: {
  convexGlobal: ConvexGlobal;
  db: PersistentDatabase;
  auth: AuthFake;
  execCtx: ExecutionContext;
  reqMeta: RequestMetadataFake;
  visibility: "public" | "internal";
  hooks: FastRuntimeHooks;
  layer: TransactionLayer;
  trackFileMetrics?: boolean;
}) {
  const {
    convexGlobal,
    db,
    auth,
    execCtx,
    reqMeta,
    visibility,
    hooks,
    layer,
    trackFileMetrics = true,
  } = params;
  const access: QueryAccess = { db, hooks, execCtx, layer };
  return {
    db: createFastDbWriter(access, convexGlobal),
    auth: {
      getUserIdentity: () => auth.getUserIdentity(),
      signJwt: async (options: any) =>
        signDeploymentJwt(options ?? {}, convexGlobal, execCtx.componentPath),
    },
    storage: createFastStorageWriter(
      db,
      hooks,
      convexGlobal,
      layer,
      trackFileMetrics,
    ),
    scheduler: createFastMutationScheduler(
      db,
      execCtx.componentPath,
      hooks,
      layer,
    ),
    meta: createFastMeta("mutation", execCtx, visibility, hooks, reqMeta),
    runQuery: async (
      reference: FunctionReference<any, any, any, any>,
      args?: any,
      options?: {
        useStaleSnapshot?: boolean;
        transactionLimits?: Partial<TransactionMetrics>;
      },
    ) => {
      hooks.assertActiveLayer(layer);
      const path = getFunctionPathFromReference(
        reference,
        execCtx.componentPath,
      );
      const parsed = parseArgs(args);
      return options?.useStaleSnapshot
        ? await hooks.snapshotQueryFromPath(
            path,
            parsed,
            options?.transactionLimits,
          )
        : await hooks.queryFromPath(path, parsed, options?.transactionLimits);
    },
    runMutation: async (
      reference: FunctionReference<any, any, any, any>,
      args?: any,
      options?: { transactionLimits?: Partial<TransactionMetrics> },
    ) => {
      hooks.assertActiveLayer(layer);
      const path = getFunctionPathFromReference(
        reference,
        execCtx.componentPath,
      );
      return await hooks.mutationFromPath(
        path,
        parseArgs(args),
        options?.transactionLimits,
      );
    },
  };
}

export function createFastActionCtx(params: {
  convexGlobal: ConvexGlobal;
  db: PersistentDatabase;
  auth: AuthFake;
  execCtx: ExecutionContext;
  reqMeta: RequestMetadataFake;
  visibility: "public" | "internal";
  hooks: FastRuntimeHooks;
}) {
  const { convexGlobal, db, auth, execCtx, reqMeta, visibility, hooks } =
    params;
  return {
    auth: {
      getUserIdentity: () => auth.getUserIdentity(),
    },
    storage: createFastStorageActionWriter(
      db,
      execCtx.componentPath,
      hooks,
      convexGlobal,
    ),
    scheduler: createFastActionScheduler(db, execCtx.componentPath, hooks),
    meta: createFastMeta("action", execCtx, visibility, undefined, reqMeta),
    vectorSearch: createFastVectorSearch(db),
    runQuery: async (
      reference: FunctionReference<any, any, any, any>,
      args?: any,
    ) => {
      const path = getFunctionPathFromReference(
        reference,
        execCtx.componentPath,
      );
      return await hooks.queryFromPath(path, parseArgs(args));
    },
    runMutation: async (
      reference: FunctionReference<any, any, any, any>,
      args?: any,
    ) => {
      const path = getFunctionPathFromReference(
        reference,
        execCtx.componentPath,
      );
      return await hooks.mutationFromPath(path, parseArgs(args));
    },
    runAction: async (
      reference: FunctionReference<any, any, any, any>,
      args?: any,
    ) => {
      const path = getFunctionPathFromReference(
        reference,
        execCtx.componentPath,
      );
      return await hooks.actionFromPath(path, parseArgs(args));
    },
  };
}

const plainCodec = {
  parse: (v: unknown) => v,
  stringify: (v: unknown) => v,
};

export function createSyscallBridge(
  convexGlobal: ConvexGlobal,
  hooks: FastRuntimeHooks,
): {
  syscall: (op: string, jsonArgs: any) => any;
  asyncSyscall: (op: string, jsonArgs: any) => Promise<any>;
  jsSyscall: (op: string, args: Record<string, unknown>) => Promise<unknown>;
} {
  function syscall(op: string, jsonArgs: any): any {
    const codec = typeof jsonArgs === "string" ? globalThis.JSON : plainCodec;
    const args = codec.parse(jsonArgs);
    const db = hooks.getDb();
    switch (op) {
      case "1.0/getSnapshotTs": {
        return codec.stringify(convexToJson(hooks.getSnapshotTs()));
      }
      case "1.0/queryStream": {
        hooks.assertActiveLayer();
        const spec = decodeQuerySpecFromSyscall(args.query);
        hooks.getMetricsTracker()?.trackIndexRange();
        const queryId = db.startQuery(
          spec,
          hooks.getProfileOut(),
          (_doc, size) => hooks.getMetricsTracker()?.trackRead(size),
        );
        return codec.stringify({ queryId });
      }
      case "1.0/queryCleanup": {
        db.queryCleanup(args.queryId);
        return codec.stringify({});
      }
      case "1.0/db/normalizeId": {
        return codec.stringify({
          id: db.normalizeId(args.table, args.idString),
        });
      }
      default: {
        throw new Error(`\`convexTest\` does not support syscall: "${op}"`);
      }
    }
  }

  async function asyncSyscall(op: string, jsonArgs: any): Promise<any> {
    const codec = typeof jsonArgs === "string" ? globalThis.JSON : plainCodec;
    const args = codec.parse(jsonArgs);
    const db = hooks.getDb();
    const tracker = hooks.getMetricsTracker();

    switch (op) {
      case "1.0/get": {
        hooks.assertActiveLayer();
        const { table, id } = args;
        tracker?.trackIndexRange();
        const doc = db.get(table, id);
        const bytes = doc !== null ? db.lastReadSize : 0;
        if (doc !== null) {
          tracker?.trackRead(bytes);
        }
        recordGetProfile(hooks.getProfileOut(), db, table, id, doc, bytes);
        return codec.stringify(convexToJson(doc));
      }
      case "1.0/queryStreamNext": {
        hooks.assertActiveLayer();
        const { value, done } = db.queryNext(args.queryId);
        return codec.stringify(convexToJson({ value, done }));
      }
      case "1.0/queryPage": {
        hooks.assertActiveLayer();
        const {
          query,
          cursor,
          endCursor,
          pageSize,
          maximumRowsRead,
          maximumBytesRead,
        } = args;
        enforcePaginationLimit(getCurrentFrame()?.execCtx?.pagination);
        tracker?.trackIndexRange();
        const spec = decodeQuerySpecFromSyscall(query);
        const res = db.paginate(
          {
            query: spec,
            cursor,
            endCursor,
            pageSize,
            maximumRowsRead,
            maximumBytesRead,
            onRead: makeReadTrackerCallback(tracker),
          },
          hooks.getProfileOut(),
        );
        return codec.stringify(convexToJson(res));
      }
      case "1.0/insert": {
        hooks.assertActiveLayer();
        hooks.ensureComponentWritable(db);
        const _id = db.insert(
          args.table,
          jsonToConvex(args.value) as Record<string, Value>,
          hooks.getTxTime(),
          convexGlobal.sharedCounters,
        );
        tracker?.trackWrite(db.lastWriteSize);
        return codec.stringify({ _id });
      }
      case "1.0/shallowMerge": {
        hooks.assertActiveLayer();
        const { table, id, value } = args;
        trackExistingDocRead(db, tracker, table, id);
        const decoded: Record<string, Value | undefined> = {};
        const entries = rawEntries(value);
        for (let i = 0; i < entries.length; i++) {
          const [k, v] = entries[i]!;
          setOwnProp(decoded, k, decodeSyscallValue(v as JSONValue));
        }
        hooks.ensureComponentWritable(db);
        db.patch(table, id, decoded);
        tracker?.trackWrite(db.lastWriteSize);
        return codec.stringify({});
      }
      case "1.0/replace": {
        hooks.assertActiveLayer();
        const { table, id, value } = args;
        trackExistingDocRead(db, tracker, table, id);
        const decoded = jsonToConvex(value) as Record<string, Value>;
        hooks.ensureComponentWritable(db);
        db.replace(table, id, decoded);
        tracker?.trackWrite(db.lastWriteSize);
        return codec.stringify({});
      }
      case "1.0/remove": {
        hooks.assertActiveLayer();
        const { table, id } = args;
        trackExistingDocRead(db, tracker, table, id);
        hooks.ensureComponentWritable(db);
        db.delete(table, id);
        tracker?.trackWrite(0);
        return codec.stringify({});
      }
      case "1.0/getTransactionMetrics": {
        if (tracker) {
          return codec.stringify(convexToJson(tracker.getTransactionMetrics()));
        }
        throw new Error(
          "getTransactionMetrics() can only be called from a query or mutation. " +
            "It is not available in actions or outside of a Convex function.",
        );
      }
      case "1.0/getFunctionMetadata": {
        const execCtx = getCurrentFrame()?.execCtx;
        if (!execCtx) {
          throw new Error(
            "getFunctionMetadata() can only be called from within a Convex function.",
          );
        }
        return codec.stringify(
          convexToJson({
            name: execCtx.udfPath,
            componentPath: execCtx.componentPath,
          }),
        );
      }
      case "1.0/getRequestMetadata": {
        const frame = getCurrentFrame();
        const execCtx = frame?.execCtx;
        const reqMeta = frame?.reqMeta;
        if (execCtx === undefined || reqMeta === undefined) {
          throw new Error(
            "getRequestMetadata() can only be called from a mutation, action " +
              "or HTTP action. It is not available in queries or outside of a " +
              "Convex function.",
          );
        }
        if (execCtx.udfType === "query") {
          throw new Error(
            "getRequestMetadata() can only be called from a mutation, action " +
              "or HTTP action. It is not available in queries.",
          );
        }
        return codec.stringify(convexToJson(reqMeta));
      }
      case "1.0/getDeploymentMetadata": {
        return codec.stringify(
          convexToJson({
            name: "test",
            region: null,
            class: "s16",
          }),
        );
      }
      case "1.0/getUserIdentity": {
        const auth = getCurrentFrame()?.auth;
        const identity = auth ? await auth.getUserIdentity() : null;
        return codec.stringify(convexToJson(identity as Value));
      }
      case "1.0/actions/query": {
        const { name, reference, functionHandle, args: queryArgs } = args;
        const path = getFunctionPathFromAddress({
          name,
          reference,
          functionHandle,
        });
        return codec.stringify(
          convexToJson(await hooks.queryFromPath(path, jsonToConvex(queryArgs))),
        );
      }
      case "1.0/actions/mutation": {
        const { name, reference, functionHandle, args: mutationArgs } = args;
        const path = getFunctionPathFromAddress({
          name,
          reference,
          functionHandle,
        });
        return codec.stringify(
          convexToJson(
            await hooks.mutationFromPath(path, jsonToConvex(mutationArgs)),
          ),
        );
      }
      case "1.0/actions/action": {
        const { name, reference, functionHandle, args: actionArgs } = args;
        const path = getFunctionPathFromAddress({
          name,
          reference,
          functionHandle,
        });
        return codec.stringify(
          convexToJson(
            await hooks.actionFromPath(path, jsonToConvex(actionArgs)),
          ),
        );
      }
      case "1.0/runUdf": {
        const frameUdfType = getCurrentFrame()?.execCtx?.udfType;
        if (frameUdfType === "query" || frameUdfType === "mutation") {
          hooks.assertActiveLayer();
        }
        const {
          udfType,
          name,
          reference,
          functionHandle,
          args: udfArgsJson,
          transactionLimits,
        } = args;
        const udfArgs = jsonToConvex(udfArgsJson);
        const functionPath = getFunctionPathFromAddress({
          name,
          reference,
          functionHandle,
        });
        if (udfType === "query") {
          return codec.stringify(
            convexToJson(
              await hooks.queryFromPath(
                functionPath,
                udfArgs,
                transactionLimits,
              ),
            ),
          );
        }
        if (udfType === "snapshotQuery") {
          return codec.stringify(
            convexToJson(
              await hooks.snapshotQueryFromPath(
                functionPath,
                udfArgs,
                transactionLimits,
              ),
            ),
          );
        }
        if (udfType === "mutation") {
          return codec.stringify(
            convexToJson(
              await hooks.mutationFromPath(
                functionPath,
                udfArgs,
                transactionLimits,
              ),
            ),
          );
        }
        throw new Error(
          `\`convexTest\` does not support udf type: "${udfType}"`,
        );
      }
      case "1.0/createFunctionHandle": {
        const { name, reference, functionHandle } = args;
        const functionPath = getFunctionPathFromAddress({
          name,
          reference,
          functionHandle,
        });
        hooks.getComponentInfo(functionPath.componentPath);
        return codec.stringify(createFunctionHandleString(functionPath));
      }
      case "1.0/actions/schedule": {
        const componentPath = getCurrentComponentPath();
        return await hooks.runInComponent(componentPath, async () =>
          asyncSyscall("1.0/schedule", jsonArgs),
        );
      }
      case "1.0/schedule": {
        const {
          name,
          reference,
          functionHandle,
          args: fnArgs,
          ts: tsInSecs,
        } = args;
        const functionPath = getFunctionPathFromAddress({
          name,
          reference,
          functionHandle,
        });
        const parsedArgs = jsonToConvex(fnArgs);
        const componentPath = getCurrentComponentPath();
        const scheduledTimeMs = tsInSecs * 1000;
        const jobId = hooks.scheduleJobInTx(
          db,
          componentPath,
          functionPath,
          parsedArgs,
          scheduledTimeMs,
          name ?? functionPath.udfPath,
          scheduledTimeMs <= hooks.getTxTime(),
        );
        return codec.stringify(convexToJson(jobId));
      }
      case "1.0/actions/cancel_job": {
        const componentPath = getCurrentComponentPath();
        await hooks.runInComponent(componentPath, async () => {
          hooks.cancelJobInAction(db, args.id);
        });
        return codec.stringify({});
      }
      case "1.0/cancel_job": {
        hooks.cancelJobInMutation(db, args.id);
        return codec.stringify({});
      }
      case "1.0/actions/vectorSearch": {
        const {
          query: { indexName, limit, vector, expressions },
        } = args;
        const expr =
          expressions === null
            ? null
            : decodeVectorFilterFromSyscall(expressions);
        const results = db.vectorSearch(indexName, vector, expr, limit);
        return codec.stringify(convexToJson({ results }));
      }
      case "1.0/storageDelete": {
        const { storageId } = args;
        const activeLayer = resolveStorageLayer(hooks);
        if (activeLayer !== null) {
          deleteBlobInActiveTx(db, hooks, storageId, activeLayer);
        } else {
          await hooks.runInComponent(getCurrentComponentPath(), async () => {
            deleteBlobInActiveTx(db, hooks, storageId, undefined);
          });
        }
        return codec.stringify({});
      }
      case "1.0/storageGetUrl": {
        const { storageId } = args;
        const activeLayer = resolveStorageLayer(hooks);
        const url = storageGetUrlFromDb(db, storageId, activeLayer === null);
        return codec.stringify(convexToJson(url));
      }
      case "1.0/storageGetMetadata": {
        const { storageId } = args;
        const activeLayer = resolveStorageLayer(hooks);
        const meta = storageGetMetadataFromDb(
          db,
          storageId,
          activeLayer === null,
        );
        return codec.stringify(convexToJson(meta));
      }
      case "1.0/storageStore": {
        const { blob, contentType, sha256: expectedSha256 } = args;
        const bytes = Base64.toByteArray(blob) as Uint8Array<ArrayBuffer>;
        const file = new Blob([bytes], { type: contentType || undefined });
        const options =
          expectedSha256 != null ? { sha256: expectedSha256 } : undefined;
        const activeLayer = resolveStorageLayer(hooks);
        const storageId =
          activeLayer !== null
            ? await storeBlobInActiveTx(
                db,
                hooks,
                convexGlobal,
                file,
                options,
                activeLayer,
                true,
              )
            : await hooks.runInComponent(getCurrentComponentPath(), () =>
                storeBlobInActiveTx(
                  db,
                  hooks,
                  convexGlobal,
                  file,
                  options,
                  undefined,
                  false,
                ),
              );
        return codec.stringify(convexToJson(storageId));
      }
      case "1.0/storageGet": {
        const { storageId } = args;
        const activeLayer = resolveStorageLayer(hooks);
        const file =
          activeLayer !== null
            ? getBlobInActiveTx(db, hooks, storageId, activeLayer, true)
            : db.getCommittedFile(storageId);
        if (file == null) {
          return codec.stringify(null);
        }
        const metadata = readStorageDoc(db, storageId, activeLayer === null)!;
        return codec.stringify({
          blob: Base64.fromByteArray(new Uint8Array(await file.arrayBuffer())),
          contentType: metadata.contentType ?? null,
        });
      }
      case "1.0/storageGenerateUploadUrl": {
        return codec.stringify(convexToJson(generateUploadUrlString()));
      }
      case "1.0/count": {
        hooks.assertActiveLayer();
        const count = db.count(
          {
            source: {
              type: "FullTableScan",
              tableName: args.table,
              order: "asc",
            },
            operators: [],
          },
          hooks.getProfileOut(),
        );
        return codec.stringify(count);
      }
      case "1.0/auditLog": {
        return codec.stringify(null);
      }
      case "1.0/createServiceToken":
      case "1.0/getServiceUrl": {
        const udfType = getCurrentFrame()?.execCtx?.udfType;
        if (udfType !== "action" && udfType !== "http") {
          throw new Error(`Unknown async operation ${op}`);
        }
        const { service } = args;
        if (service !== "ai-gateway") {
          throw new Error(`Unsupported Convex service: ${String(service)}`);
        }
        if (op === "1.0/getServiceUrl") {
          return codec.stringify("https://ai-gateway.convex.test");
        }
        const iat = Math.floor(Date.now() / 1000);
        const header = base64UrlEncode(
          globalThis.JSON.stringify({ alg: "none", typ: "JWT" }),
        );
        const payload = base64UrlEncode(
          globalThis.JSON.stringify({
            iss: "convex-test",
            aud: service,
            iat,
            exp: iat + 300,
          }),
        );
        return codec.stringify(`${header}.${payload}.`);
      }
      case "1.0/signJwt": {
        const udfType = getCurrentFrame()?.execCtx?.udfType;
        if (udfType === "query") {
          throw new Error(
            "ctx.auth.signJwt() can't be called from a query. Call it from a mutation.",
          );
        }
        if (udfType !== "mutation") {
          throw new Error(`Unknown async operation ${op}`);
        }
        return codec.stringify(
          await signDeploymentJwt(args, convexGlobal, getCurrentComponentPath()),
        );
      }
      case "1.0/getDeploymentJwks": {
        return codec.stringify(await deploymentJwks(convexGlobal));
      }
      default: {
        throw new Error(
          `\`convexTest\` does not support async syscall: "${op}"`,
        );
      }
    }
  }

  async function jsSyscall(
    op: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const db = hooks.getDb();
    switch (op) {
      case "storage/storeBlob": {
        const { blob, options } = args as {
          blob: Blob;
          options?: { sha256?: string };
        };
        const activeLayer = resolveStorageLayer(hooks);
        if (activeLayer !== null) {
          return await storeBlobInActiveTx(
            db,
            hooks,
            convexGlobal,
            blob,
            options,
            activeLayer,
            false,
          );
        }
        return await hooks.runInComponent(getCurrentComponentPath(), () =>
          storeBlobInActiveTx(
            db,
            hooks,
            convexGlobal,
            blob,
            options,
            undefined,
            false,
          ),
        );
      }
      case "storage/getBlob": {
        const { storageId } = args as { storageId: GenericId<"_storage"> };
        const activeLayer = resolveStorageLayer(hooks);
        if (activeLayer !== null) {
          return db.getFile(storageId);
        }
        return db.getCommittedFile(storageId);
      }
      default: {
        throw new Error(`\`convexTest\` does not support js syscall: "${op}"`);
      }
    }
  }

  return { syscall, asyncSyscall, jsSyscall };
}

export function isSelfCancellationBlockedVersion(): boolean {
  const [major, minor] = version.split(".").map(Number);
  return (major ?? 0) > 1 || ((major ?? 0) === 1 && (minor ?? 0) >= 50);
}
