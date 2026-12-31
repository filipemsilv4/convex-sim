import { RawMath, rawHasOwn, rawIsArray } from "./intrinsics.js";
import type {
  IndexRangeBound,
  QuerySourceSpec,
  SearchFilterExpr,
  StoredDocument,
  VectorFilterExpr,
  VectorSearchResult,
} from "./types.js";
import type { SchemaTableExport } from "./validators.js";
import {
  compareValues,
  decodeWireValue,
  evaluateFieldPath,
  resolvePendingValues,
  type IndexKeyElement,
} from "./values.js";

const MAX_SEARCH_CANDIDATE_REVISIONS = 1024;
const WHITESPACE_SPLIT_RE = /\s+/;

export function checkSearchCandidateLimit(
  source: QuerySourceSpec,
  scanned: number,
): void {
  if (source.type === "Search" && scanned >= MAX_SEARCH_CANDIDATE_REVISIONS) {
    throw new Error(
      `Search query scanned too many documents (fetched ${MAX_SEARCH_CANDIDATE_REVISIONS}). ` +
        "Consider using a smaller limit, paginating the query, or using a filter " +
        "field to limit the number of documents pulled from the search index.",
    );
  }
}

type ArithmeticOp = "add" | "sub" | "mul" | "div" | "mod";

const COMPARISON_OPS: ReadonlyArray<
  readonly [string, (cmp: number) => boolean]
> = [
  ["$eq", (c) => c === 0],
  ["$neq", (c) => c !== 0],
  ["$gt", (c) => c > 0],
  ["$gte", (c) => c >= 0],
  ["$lt", (c) => c < 0],
  ["$lte", (c) => c <= 0],
];

const ARITHMETIC_OPS: ReadonlyArray<readonly [string, ArithmeticOp]> = [
  ["$add", "add"],
  ["$sub", "sub"],
  ["$mul", "mul"],
  ["$div", "div"],
  ["$mod", "mod"],
];

function evalArithmetic(
  op: ArithmeticOp,
  left: unknown,
  right: unknown,
): number | bigint {
  if (typeof left === "bigint" && typeof right === "bigint") {
    switch (op) {
      case "add":
        return left + right;
      case "sub":
        return left - right;
      case "mul":
        return left * right;
      case "div":
        return left / right;
      case "mod":
        return left % right;
    }
  }
  const l = left as number;
  const r = right as number;
  switch (op) {
    case "add":
      return l + r;
    case "sub":
      return l - r;
    case "mul":
      return l * r;
    case "div":
      return l / r;
    case "mod":
      return l % r;
  }
}

function compileFieldGetter(path: string): (doc: StoredDocument) => unknown {
  if (!path.includes(".")) {
    return (doc) => {
      if (!rawHasOwn.call(doc, path)) {
        return undefined;
      }
      const v = doc[path];
      return v !== null && typeof v === "object" ? resolvePendingValues(v) : v;
    };
  }
  return (doc) => evaluateFieldPath(path, doc);
}

export type FilterEvaluator = (doc: StoredDocument) => unknown;

export function compileFilter(filter: Record<string, unknown>): FilterEvaluator {
  if (filter === null || typeof filter !== "object") {
    return () => filter;
  }

  for (let i = 0; i < COMPARISON_OPS.length; i++) {
    const [key, test] = COMPARISON_OPS[i]!;
    const pair = filter[key] as Record<string, unknown>[] | undefined;
    if (pair !== undefined) {
      const left = compileFilter(pair[0]!);
      const right = compileFilter(pair[1]!);
      return (doc) =>
        test(
          compareValues(
            left(doc) as IndexKeyElement,
            right(doc) as IndexKeyElement,
          ),
        );
    }
  }

  if (filter.$and !== undefined) {
    const children = (filter.$and as Record<string, unknown>[]).map(
      compileFilter,
    );
    const len = children.length;
    return (doc) => {
      for (let i = 0; i < len; i++) {
        if (!children[i]!(doc)) {
          return false;
        }
      }
      return true;
    };
  }

  if (filter.$or !== undefined) {
    const children = (filter.$or as Record<string, unknown>[]).map(
      compileFilter,
    );
    const len = children.length;
    return (doc) => {
      for (let i = 0; i < len; i++) {
        if (children[i]!(doc)) {
          return true;
        }
      }
      return false;
    };
  }

  if (filter.$not !== undefined) {
    const inner = compileFilter(filter.$not as Record<string, unknown>);
    return (doc) => !inner(doc);
  }

  if (filter.$neg !== undefined) {
    const inner = compileFilter(filter.$neg as Record<string, unknown>);
    return (doc) => {
      const val = inner(doc);
      return typeof val === "bigint" ? -val : -(val as number);
    };
  }

  for (let i = 0; i < ARITHMETIC_OPS.length; i++) {
    const [key, op] = ARITHMETIC_OPS[i]!;
    const pair = filter[key] as Record<string, unknown>[] | undefined;
    if (pair !== undefined) {
      const left = compileFilter(pair[0]!);
      const right = compileFilter(pair[1]!);
      return (doc) => evalArithmetic(op, left(doc), right(doc));
    }
  }

  if (filter.$field !== undefined) {
    return compileFieldGetter(filter.$field as string);
  }

  if (filter.$literal !== undefined) {
    const raw = filter.$literal;
    if (raw === null || typeof raw !== "object") {
      return () => raw;
    }
    let decoded: unknown;
    let ready = false;
    return () => {
      if (!ready) {
        decoded = decodeWireValue(raw);
        ready = true;
      }
      return decoded;
    };
  }

  return () => {
    throw new Error(`not implemented: ${JSON.stringify(filter)}`);
  };
}

function printIndexOperator(filter: IndexRangeBound): string {
  return `.${filter.type.toLowerCase()}(${filter.fieldPath}, ${JSON.stringify(filter.value)})`;
}

export function validateIndexRangeExpression(
  range: readonly IndexRangeBound[],
  fields: readonly string[],
): void {
  let fieldIndex = 0;
  let state: "eq" | "gt" | "lt" | "done" = "eq";

  for (let filterIndex = 0; filterIndex < range.length; filterIndex++) {
    const filter = range[filterIndex]!;
    if (state === "done") {
      throw new Error(
        `Incorrect operator used in \`withIndex\`, cannot chain ` +
          `more operators after both \`.gt\` and \`.lt\` were already used, ` +
          `got \`${printIndexOperator(filter)}\`.`,
      );
    }

    const filterType: "eq" | "gt" | "lt" =
      filter.type === "Gt" || filter.type === "Gte"
        ? "gt"
        : filter.type === "Lt" || filter.type === "Lte"
          ? "lt"
          : "eq";

    switch (`${state}|${filterType}`) {
      case "eq|eq":
      case "eq|gt":
      case "eq|lt": {
        if (filter.fieldPath === fields[fieldIndex]) {
          fieldIndex += 1;
          state = filterType;
          continue;
        }
        throw new Error(
          `Incorrect field used in \`withIndex\`, ` +
            `expected "${fields[fieldIndex]}", got "${filter.fieldPath}"`,
        );
      }

      case "lt|gt":
      case "gt|lt": {
        if (fieldIndex > 0 && filter.fieldPath === fields[fieldIndex - 1]) {
          state = "done";
          continue;
        }
        throw new Error(
          `Incorrect field used in \`withIndex\`, ` +
            `\`.gt\` and \`.lt\` must operate on the same field, ` +
            `expected "${fields[fieldIndex - 1]}", got "${filter.fieldPath}"`,
        );
      }

      default: {
        const prev = range[filterIndex - 1]!;
        throw new Error(
          `Incorrect operator used in \`withIndex\`, ` +
            `cannot chain \`.${filter.type.toLowerCase()}()\` ` +
            `after \`.${prev.type.toLowerCase()}()\``,
        );
      }
    }
  }
}

export function validateSearchIndex(
  schemaTables: ReadonlyMap<string, SchemaTableExport> | null,
  tableName: string,
  indexName: string,
  filters: readonly SearchFilterExpr[],
): { searchField: string; filterFields: string[] } {
  if (schemaTables === null) {
    let searchField = "";
    const filterFields: string[] = [];
    for (let i = 0; i < filters.length; i++) {
      const f = filters[i]!;
      if (f.type === "Search") {
        searchField = f.fieldPath;
      } else {
        filterFields.push(f.fieldPath);
      }
    }
    return { searchField, filterFields };
  }

  const searchIndexes = schemaTables.get(tableName)?.searchIndexes;
  const searchIndex = searchIndexes?.find(
    (idx) => idx.indexDescriptor === indexName,
  );
  if (searchIndex === undefined) {
    throw new Error(
      `Cannot use search index "${indexName}" for table "${tableName}" because ` +
        `it is not declared in the schema.`,
    );
  }

  for (let i = 0; i < filters.length; i++) {
    const filter = filters[i]!;
    if (filter.type === "Search") {
      if (filter.fieldPath !== searchIndex.searchField) {
        throw new Error(
          `Invalid search field "${filter.fieldPath}" for search index "${indexName}" ` +
            `on table "${tableName}": expected "${searchIndex.searchField}".`,
        );
      }
    } else if (filter.type === "Eq") {
      if (!searchIndex.filterFields.includes(filter.fieldPath)) {
        throw new Error(
          `Invalid filter field "${filter.fieldPath}" for search index "${indexName}" ` +
            `on table "${tableName}": field is not in filterFields.`,
        );
      }
    }
  }

  return {
    searchField: searchIndex.searchField,
    filterFields: searchIndex.filterFields,
  };
}

function parseSearchTerms(query: string): string[] {
  const parts = query.split(WHITESPACE_SPLIT_RE);
  const terms: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.length > 0) {
      terms.push(part.toLowerCase());
    }
  }
  return terms;
}

export function compileSearchFilter(
  filter: SearchFilterExpr,
): (doc: StoredDocument) => boolean {
  const readField = compileFieldGetter(filter.fieldPath);
  if (filter.type === "Eq") {
    const expected = decodeWireValue(filter.value);
    return (doc) =>
      compareValues(readField(doc) as IndexKeyElement, expected) === 0;
  }
  const terms = parseSearchTerms(filter.value);
  if (terms.length === 0) {
    return () => false;
  }
  return (doc) => {
    const text = readField(doc);
    if (typeof text !== "string") {
      return false;
    }
    const words = text.split(WHITESPACE_SPLIT_RE);
    for (let w = 0; w < words.length; w++) {
      const rawWord = words[w]!;
      if (rawWord.length === 0) {
        continue;
      }
      const word = rawWord.toLowerCase();
      for (let i = 0; i < terms.length; i++) {
        if (word.startsWith(terms[i]!)) {
          return true;
        }
      }
    }
    return false;
  };
}

type VectorSearchExpressionInput =
  | VectorFilterExpr
  | ReadonlyArray<VectorFilterExpr>
  | null
  | undefined;

function evaluateVectorFilterExpr(
  doc: StoredDocument,
  expr: VectorFilterExpr,
): boolean {
  if (expr.type === "Eq") {
    const val = evaluateFieldPath(expr.fieldPath, doc);
    return compareValues(val, decodeWireValue(expr.value)) === 0;
  }
  for (let i = 0; i < expr.expressions.length; i++) {
    if (evaluateVectorFilterExpr(doc, expr.expressions[i]!)) {
      return true;
    }
  }
  return false;
}

function cosineSimilarityFloat32(
  queryVec: Float32Array,
  queryNorm: number,
  docVec: readonly unknown[],
): number {
  if (queryNorm === 0) {
    return 0;
  }
  let dot = 0;
  let docNormSq = 0;
  const len = queryVec.length;
  for (let i = 0; i < len; i++) {
    const raw = docVec[i];
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      return Number.NaN;
    }
    const b = RawMath.fround(raw);
    dot += queryVec[i]! * b;
    docNormSq += b * b;
  }
  if (docNormSq === 0) {
    return 0;
  }
  return dot / (queryNorm * RawMath.sqrt(docNormSq));
}

interface VectorHeapEntry {
  _id: VectorSearchResult["_id"];
  _score: number;
  seq: number;
}

function isWorseVectorEntry(a: VectorHeapEntry, b: VectorHeapEntry): boolean {
  return a._score < b._score || (a._score === b._score && a.seq > b.seq);
}

function siftUpVectorHeap(heap: VectorHeapEntry[], idx: number): void {
  const item = heap[idx]!;
  let pos = idx;
  while (pos > 0) {
    const parentIdx = (pos - 1) >> 1;
    const parent = heap[parentIdx]!;
    if (!isWorseVectorEntry(item, parent)) {
      break;
    }
    heap[pos] = parent;
    pos = parentIdx;
  }
  heap[pos] = item;
}

function siftDownVectorHeap(heap: VectorHeapEntry[], idx: number): void {
  const len = heap.length;
  const item = heap[idx]!;
  let pos = idx;
  while (true) {
    const left = (pos << 1) + 1;
    if (left >= len) {
      break;
    }
    let worst = left;
    const right = left + 1;
    if (right < len && isWorseVectorEntry(heap[right]!, heap[left]!)) {
      worst = right;
    }
    const worstChild = heap[worst]!;
    if (!isWorseVectorEntry(worstChild, item)) {
      break;
    }
    heap[pos] = worstChild;
    pos = worst;
  }
  heap[pos] = item;
}

export function evaluateVectorSearch(
  docs: Iterable<StoredDocument>,
  schemaTables: ReadonlyMap<string, SchemaTableExport> | null,
  tableName: string,
  indexName: string,
  vector: readonly number[],
  expressions: VectorSearchExpressionInput,
  limit: number,
): VectorSearchResult[] {
  const vectorIndexes = schemaTables?.get(tableName)?.vectorIndexes;
  const vectorIndex = vectorIndexes?.find(
    (idx) => idx.indexDescriptor === indexName,
  );
  if (vectorIndex === undefined) {
    throw new Error(
      `Cannot use vector index "${indexName}" for table "${tableName}" because ` +
        `it is not declared in the schema.`,
    );
  }

  if (!rawIsArray(vector) || vector.length === 0) {
    throw new Error("`vector` must be a non-empty Array in vectorSearch");
  }

  const queryVec = new Float32Array(vector.length);
  let queryNormSq = 0;
  for (let i = 0; i < vector.length; i++) {
    const v = vector[i];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new Error(
        `Invalid vector value at index ${i}: expected a finite number, got ${String(v)}.`,
      );
    }
    const f = RawMath.fround(v);
    queryVec[i] = f;
    queryNormSq += f * f;
  }
  const queryNorm = RawMath.sqrt(queryNormSq);

  const filterList: ReadonlyArray<VectorFilterExpr> =
    expressions === null || expressions === undefined
      ? []
      : rawIsArray(expressions)
        ? expressions
        : [expressions];

  const { vectorField } = vectorIndex;
  const rawLimit = limit ?? 10;
  const effectiveLimit =
    Number.isNaN(rawLimit) || rawLimit <= 0
      ? 0
      : rawLimit === Infinity
        ? Infinity
        : RawMath.trunc(rawLimit);
  const heap: VectorHeapEntry[] = [];
  let seq = 0;

  for (const doc of docs) {
    let matches = true;
    for (let i = 0; i < filterList.length; i++) {
      if (!evaluateVectorFilterExpr(doc, filterList[i]!)) {
        matches = false;
        break;
      }
    }
    if (!matches) {
      continue;
    }

    const rawVec = evaluateFieldPath(vectorField, doc);
    if (!rawIsArray(rawVec)) {
      continue;
    }
    if (rawVec.length !== queryVec.length) {
      if (queryVec.length === vectorIndex.dimensions) {
        continue;
      }
      throw new Error(
        `Expected a vector with dimensions ${vectorIndex.dimensions}, received ${queryVec.length}.`,
      );
    }

    const score = cosineSimilarityFloat32(queryVec, queryNorm, rawVec);
    if (Number.isNaN(score)) {
      continue;
    }
    if (effectiveLimit <= 0) {
      continue;
    }
    const candSeq = seq++;
    if (heap.length < effectiveLimit) {
      heap.push({ _id: doc._id, _score: score, seq: candSeq });
      siftUpVectorHeap(heap, heap.length - 1);
    } else {
      const root = heap[0]!;
      if (score > root._score) {
        root._id = doc._id;
        root._score = score;
        root.seq = candSeq;
        siftDownVectorHeap(heap, 0);
      }
    }
  }

  if (effectiveLimit <= 0 || heap.length === 0) {
    return [];
  }
  heap.sort((a, b) => b._score - a._score || a.seq - b.seq);
  const out = new Array<VectorSearchResult>(heap.length);
  for (let i = 0; i < heap.length; i++) {
    const item = heap[i]!;
    out[i] = { _id: item._id, _score: item._score };
  }
  return out;
}
