import type { GenericSchema, SchemaDefinition } from "convex/server";
import {
  convexToJson,
  jsonToConvex,
  type JSONValue,
  type Value,
} from "convex/values";
import {
  PersistentBTree,
  StringBTree,
  type BTreeBound,
  type BTreeRangeCursor,
} from "./btree.js";
import {
  checkSearchCandidateLimit,
  compileFilter,
  compileSearchFilter,
  evaluateVectorSearch,
  validateIndexRangeExpression,
  validateSearchIndex,
  type FilterEvaluator,
} from "./filters.js";
import {
  RawMap,
  RawSet,
  hasEnumerableObjectProtoKeys,
  rawAssign,
  rawGetPrototypeOf,
  rawHasOwn,
  rawKeys,
  rawObjectProto,
} from "./intrinsics.js";
import type {
  ComponentDbSnapshot,
  DocEntry,
  DocumentId,
  IndexRangeBound,
  KeyBound,
  OccReadInterval,
  OccWriteDelta,
  OccWriteEntry,
  PaginateArgs,
  PaginateResult,
  QueryOrder,
  QueryProfileEntry,
  QuerySpec,
  QueryStreamCursor,
  SharedCounters,
  StoredDocument,
  VectorFilterExpr,
  VectorSearchResult,
} from "./types.js";
import {
  BY_CREATION_TIME_COMPARATOR,
  BY_CREATION_TIME_EXTRACTOR,
  BY_CREATION_TIME_INDEX_FIELDS,
  BY_ID_INDEX_FIELDS,
  MAX_DOCUMENT_SIZE,
  allSchemaIndexesMaterialized,
  checksForShape,
  compileIndexExtractor,
  exportSchemaTables,
  getCompiledIndexMeta,
  getWritePlan,
  validateDocument,
  type CompiledIndexMeta,
  type FieldCheck,
  type IndexKeyComparator,
  type IndexKeyExtractor,
  type ParsedSchema,
  type WritePlan,
} from "./validators.js";
import {
  KEY_MAX_SENTINEL,
  KEY_MIN_SENTINEL,
  buildCanonicalDocument,
  buildDocEntry,
  cloneDocEntry,
  compareKeyTuples,
  computeConvexValueSize,
  decodeWireValue,
  evaluateFieldPath,
  getDocTemplate,
  hasPendingValues,
  internDocumentId,
  internNestedKeys,
  isCommitTsPlaceholder,
  isIdForTable,
  isSimpleObject,
  lastNormalizeMeta,
  normalizeAndCloneConvexValue,
  normalizeNestedFieldValue,
  resolveKeyShapeFromKeys,
  setOwnProp,
  sortKeys,
  substituteCommitTsEntry,
  tableNameFromId,
  utf8ByteLength,
  type IndexKeyElement,
  type KeyShape,
} from "./values.js";

const LAYER_INDEX_TREE_THRESHOLD = 16;

type IndexKeyTuple = IndexKeyElement[];

interface PersistentTableState {
  byId: StringBTree<DocEntry, DocumentId>;
  byCreationTime: PersistentBTree<IndexKeyTuple, DocEntry> | null;
  indexes: Map<
    CompiledIndexMeta,
    PersistentBTree<IndexKeyTuple, DocEntry>
  > | null;
  searchFilterIndexes: Map<
    string,
    PersistentBTree<IndexKeyTuple, DocEntry>
  > | null;
  shared: boolean;
  baseTable: PersistentTableState | null;
  deltaIds: Set<DocumentId> | null;
}

interface SortedOverlayEntry {
  key: IndexKeyTuple;
  entry: DocEntry;
}

interface TableOverlayBucket {
  map: Map<DocumentId, DocEntry | null>;
  readers: number;
}

interface LayerIndexEntry {
  readonly extractor: IndexKeyExtractor;
  readonly comparator: IndexKeyComparator;
  tree: PersistentBTree<IndexKeyTuple, DocEntry>;
}

interface WriteLayer {
  tableMaps: Map<string, TableOverlayBucket>;
  pendingCommitTsIds: Set<DocumentId> | null;
  files: Map<DocumentId, Blob> | null;
  oldDocs: Map<DocumentId, DocEntry | null> | null;
  layerIndexTrees: Map<string, Map<string, LayerIndexEntry>> | null;
}

export interface TxFrame {
  layer: WriteLayer | null;
  recordOcc: boolean;
}

export interface DatabaseSnapshotState {
  tables: Map<string, PersistentTableState>;
  storage: StringBTree<Blob, DocumentId>;
  nextDocIds: Map<string, number> | null;
  lastCreationTime: number;
}

interface InternalEntryStream {
  nextEntry(): [IndexKeyTuple, DocEntry] | null;
  nextDoc(): DocEntry | null;
  close(): void;
}

const EMPTY_TABLES_MAP: Map<string, PersistentTableState> = new RawMap();

const EMPTY_STORAGE_BTREE: StringBTree<Blob, DocumentId> = (() => {
  const tree = new StringBTree<Blob, DocumentId>();
  tree.freeze();
  return tree;
})();

const EMPTY_ENTRY_STREAM: InternalEntryStream = {
  nextEntry(): [IndexKeyTuple, DocEntry] | null {
    return null;
  },
  nextDoc(): DocEntry | null {
    return null;
  },
  close(): void {},
};

const BY_ID_COMPARATOR: IndexKeyComparator = (a, b) => {
  const idA = a[0] as string;
  const idB = b[0] as string;
  return idA < idB ? -1 : idA > idB ? 1 : 0;
};

class ArrayEntryStream implements InternalEntryStream {
  private _idx = 0;

  constructor(private readonly _items: readonly SortedOverlayEntry[]) {}

  nextEntry(): [IndexKeyTuple, DocEntry] | null {
    if (this._idx >= this._items.length) {
      return null;
    }
    const item = this._items[this._idx++]!;
    return [item.key, item.entry];
  }

  nextDoc(): DocEntry | null {
    if (this._idx >= this._items.length) {
      return null;
    }
    return this._items[this._idx++]!.entry;
  }

  close(): void {
    this._idx = this._items.length;
  }
}

class ByIdEntryStream implements InternalEntryStream {
  constructor(
    private readonly _inner: BTreeRangeCursor<DocumentId, DocEntry>,
  ) {}

  nextEntry(): [IndexKeyTuple, DocEntry] | null {
    const entry = this._inner.nextEntry();
    if (entry === null) {
      return null;
    }
    return [[entry[0]], entry[1]];
  }

  nextDoc(): DocEntry | null {
    return this._inner.nextDoc();
  }

  close(): void {
    this._inner.close();
  }
}

class MergedRangeStream implements InternalEntryStream {
  private _headA: [IndexKeyTuple, DocEntry] | null;
  private _headB: [IndexKeyTuple, DocEntry] | null;
  private _closed = false;

  constructor(
    private readonly _committed: InternalEntryStream,
    private readonly _overlay: InternalEntryStream,
    private readonly _overlayMap: Map<DocumentId, DocEntry | null>,
    private readonly _pinnedBucket: TableOverlayBucket | null,
    private readonly _orderMul: number,
    private readonly _comparator: IndexKeyComparator,
  ) {
    if (this._pinnedBucket !== null) {
      this._pinnedBucket.readers += 1;
    }
    this._headA = this._nextCommitted();
    this._headB = this._overlay.nextEntry();
  }

  private _nextCommitted(): [IndexKeyTuple, DocEntry] | null {
    while (true) {
      const entry = this._committed.nextEntry();
      if (entry === null) {
        return null;
      }
      if (!this._overlayMap.has(entry[1].doc._id)) {
        return entry;
      }
    }
  }

  nextEntry(): [IndexKeyTuple, DocEntry] | null {
    if (this._closed) {
      return null;
    }
    const a = this._headA;
    const b = this._headB;
    if (a !== null && b !== null) {
      if (this._comparator(a[0], b[0]) * this._orderMul <= 0) {
        this._headA = this._nextCommitted();
        return a;
      }
      this._headB = this._overlay.nextEntry();
      return b;
    }
    if (a !== null) {
      this._headA = this._nextCommitted();
      return a;
    }
    if (b !== null) {
      this._headB = this._overlay.nextEntry();
      return b;
    }
    this.close();
    return null;
  }

  nextDoc(): DocEntry | null {
    const entry = this.nextEntry();
    return entry === null ? null : entry[1];
  }

  close(): void {
    if (this._closed) {
      return;
    }
    this._closed = true;
    this._committed.close();
    this._overlay.close();
    if (this._pinnedBucket !== null) {
      this._pinnedBucket.readers -= 1;
    }
  }
}

class SearchFilterStream implements InternalEntryStream {
  constructor(
    private readonly _base: InternalEntryStream,
    private readonly _filters: ReadonlyArray<(doc: StoredDocument) => boolean>,
  ) {}

  nextDoc(): DocEntry | null {
    const filters = this._filters;
    while (true) {
      const entry = this._base.nextDoc();
      if (entry === null) {
        return null;
      }
      const doc = entry.doc;
      let ok = true;
      for (let i = 0; i < filters.length; i++) {
        if (!filters[i]!(doc)) {
          ok = false;
          break;
        }
      }
      if (ok) {
        return entry;
      }
    }
  }

  nextEntry(): [IndexKeyTuple, DocEntry] | null {
    const entry = this.nextDoc();
    return entry === null ? null : [[entry.doc._id], entry];
  }

  close(): void {
    this._base.close();
  }
}

function createEmptyTableState(): PersistentTableState {
  return {
    byId: new StringBTree<DocEntry, DocumentId>(),
    byCreationTime: null,
    indexes: null,
    searchFilterIndexes: null,
    shared: false,
    baseTable: null,
    deltaIds: null,
  };
}

function freezeTableState(state: PersistentTableState): void {
  if (state.shared) {
    return;
  }
  state.byId.freeze();
  if (state.byCreationTime !== null) {
    state.byCreationTime.freeze();
  }
  if (state.indexes !== null) {
    for (const tree of state.indexes.values()) {
      tree.freeze();
    }
  }
  if (state.searchFilterIndexes !== null) {
    for (const tree of state.searchFilterIndexes.values()) {
      tree.freeze();
    }
  }
  state.baseTable = null;
  state.deltaIds = null;
  state.shared = true;
}

function unshareTableState(state: PersistentTableState): PersistentTableState {
  let indexes: Map<
    CompiledIndexMeta,
    PersistentBTree<IndexKeyTuple, DocEntry>
  > | null = null;
  if (state.indexes !== null && state.indexes.size > 0) {
    indexes = new RawMap();
    for (const [meta, tree] of state.indexes) {
      indexes.set(meta, tree.clone());
    }
  }
  let searchFilterIndexes: Map<
    string,
    PersistentBTree<IndexKeyTuple, DocEntry>
  > | null = null;
  if (state.searchFilterIndexes !== null && state.searchFilterIndexes.size > 0) {
    searchFilterIndexes = new RawMap();
    for (const [fieldPath, tree] of state.searchFilterIndexes) {
      searchFilterIndexes.set(fieldPath, tree.clone());
    }
  }
  const trackBase = state.byId.size >= 16;
  return {
    byId: state.byId.clone(),
    byCreationTime:
      state.byCreationTime !== null ? state.byCreationTime.clone() : null,
    indexes,
    searchFilterIndexes,
    shared: false,
    baseTable: trackBase ? state : null,
    deltaIds: trackBase ? new RawSet<DocumentId>() : null,
  };
}

function recordTableDelta(
  state: PersistentTableState,
  id: DocumentId,
): void {
  const deltaIds = state.deltaIds;
  if (deltaIds === null) {
    return;
  }
  deltaIds.add(id);
  const baseSize = state.baseTable!.byId.size;
  if (deltaIds.size > baseSize >> 2) {
    state.baseTable = null;
    state.deltaIds = null;
  }
}

function createWriteLayer(recordOcc: boolean): WriteLayer {
  return {
    tableMaps: new RawMap(),
    pendingCommitTsIds: null,
    files: null,
    oldDocs: recordOcc ? new RawMap() : null,
    layerIndexTrees: null,
  };
}

function getOrCloneOverlayBucket(
  tableMaps: Map<string, TableOverlayBucket>,
  tableName: string,
): TableOverlayBucket {
  let bucket = tableMaps.get(tableName);
  if (bucket === undefined) {
    bucket = { map: new RawMap(), readers: 0 };
    tableMaps.set(tableName, bucket);
  } else if (bucket.readers > 0) {
    bucket = { map: new RawMap(bucket.map), readers: 0 };
    tableMaps.set(tableName, bucket);
  }
  return bucket;
}

function updateLayerIndexTrees(
  tableTrees: Map<string, LayerIndexEntry>,
  prevEntry: DocEntry | null | undefined,
  newEntry: DocEntry | null,
): void {
  for (const entry of tableTrees.values()) {
    const extract = entry.extractor;
    const cmp = entry.comparator;
    if (prevEntry != null && newEntry !== null) {
      const oldKey = extract(prevEntry.doc);
      const newKey = extract(newEntry.doc);
      if (cmp(oldKey, newKey) !== 0) {
        entry.tree = entry.tree.delete(oldKey);
      }
      entry.tree = entry.tree.set(newKey, newEntry);
    } else if (prevEntry != null) {
      entry.tree = entry.tree.delete(extract(prevEntry.doc));
    } else if (newEntry !== null) {
      entry.tree = entry.tree.set(extract(newEntry.doc), newEntry);
    }
  }
}

function keyInBounds(
  key: readonly IndexKeyElement[],
  lower: BTreeBound<IndexKeyTuple> | null,
  upper: BTreeBound<IndexKeyTuple> | null,
  comparator: IndexKeyComparator,
): boolean {
  if (lower !== null) {
    const cmp = comparator(key, lower.key);
    if (cmp < 0 || (cmp === 0 && !lower.inclusive)) {
      return false;
    }
  }
  if (upper !== null) {
    const cmp = comparator(key, upper.key);
    if (cmp > 0 || (cmp === 0 && !upper.inclusive)) {
      return false;
    }
  }
  return true;
}

function maxLowerBound(
  a: BTreeBound<IndexKeyTuple> | null,
  b: BTreeBound<IndexKeyTuple> | null,
): BTreeBound<IndexKeyTuple> | null {
  if (a === null) return b;
  if (b === null) return a;
  const cmp = compareKeyTuples(a.key, b.key);
  if (cmp > 0) return a;
  if (cmp < 0) return b;
  return !a.inclusive ? a : b;
}

function minUpperBound(
  a: BTreeBound<IndexKeyTuple> | null,
  b: BTreeBound<IndexKeyTuple> | null,
): BTreeBound<IndexKeyTuple> | null {
  if (a === null) return b;
  if (b === null) return a;
  const cmp = compareKeyTuples(a.key, b.key);
  if (cmp < 0) return a;
  if (cmp > 0) return b;
  return !a.inclusive ? a : b;
}

function isEmptyRange(
  lower: BTreeBound<IndexKeyTuple> | null,
  upper: BTreeBound<IndexKeyTuple> | null,
): boolean {
  if (lower === null || upper === null) {
    return false;
  }
  const cmp = compareKeyTuples(lower.key, upper.key);
  return cmp > 0 || (cmp === 0 && (!lower.inclusive || !upper.inclusive));
}

function toStringBound(
  bound: BTreeBound<IndexKeyTuple> | null,
): BTreeBound<DocumentId> | null {
  return bound === null
    ? null
    : { key: bound.key[0] as DocumentId, inclusive: bound.inclusive };
}

function splitTableAndIndex(tableAndIndexName: string): [string, string] {
  const dotIdx = tableAndIndexName.indexOf(".");
  return dotIdx === -1
    ? [tableAndIndexName, ""]
    : [
        tableAndIndexName.slice(0, dotIdx),
        tableAndIndexName.slice(dotIdx + 1),
      ];
}

function buildIndexRangeBounds(
  range: readonly IndexRangeBound[],
  fields: readonly string[],
): {
  lower: BTreeBound<IndexKeyTuple> | null;
  upper: BTreeBound<IndexKeyTuple> | null;
} {
  if (range.length === 0) {
    return { lower: null, upper: null };
  }

  const eqPrefix: IndexKeyElement[] = [];
  let rangeLower: { value: Value | undefined; inclusive: boolean } | null =
    null;
  let rangeUpper: { value: Value | undefined; inclusive: boolean } | null =
    null;

  for (let i = 0; i < range.length; i++) {
    const bound = range[i]!;
    const decoded = decodeWireValue(bound.value);
    switch (bound.type) {
      case "Eq":
        eqPrefix.push(decoded);
        break;
      case "Gte":
        rangeLower = { value: decoded, inclusive: true };
        break;
      case "Gt":
        rangeLower = { value: decoded, inclusive: false };
        break;
      case "Lte":
        rangeUpper = { value: decoded, inclusive: true };
        break;
      case "Lt":
        rangeUpper = { value: decoded, inclusive: false };
        break;
    }
  }

  const totalFields = fields.length;
  const prefixLen = eqPrefix.length;

  let lower: BTreeBound<IndexKeyTuple> | null = null;
  let upper: BTreeBound<IndexKeyTuple> | null = null;

  if (rangeLower !== null) {
    if (prefixLen + 1 >= totalFields) {
      lower = {
        key: [...eqPrefix, rangeLower.value],
        inclusive: rangeLower.inclusive,
      };
    } else if (rangeLower.inclusive) {
      lower = {
        key: [...eqPrefix, rangeLower.value, KEY_MIN_SENTINEL],
        inclusive: true,
      };
    } else {
      lower = {
        key: [...eqPrefix, rangeLower.value, KEY_MAX_SENTINEL],
        inclusive: false,
      };
    }
  } else if (prefixLen > 0) {
    lower =
      prefixLen >= totalFields
        ? { key: [...eqPrefix], inclusive: true }
        : { key: [...eqPrefix, KEY_MIN_SENTINEL], inclusive: true };
  }

  if (rangeUpper !== null) {
    if (prefixLen + 1 >= totalFields) {
      upper = {
        key: [...eqPrefix, rangeUpper.value],
        inclusive: rangeUpper.inclusive,
      };
    } else if (rangeUpper.inclusive) {
      upper = {
        key: [...eqPrefix, rangeUpper.value, KEY_MAX_SENTINEL],
        inclusive: true,
      };
    } else {
      upper = {
        key: [...eqPrefix, rangeUpper.value, KEY_MIN_SENTINEL],
        inclusive: false,
      };
    }
  } else if (prefixLen > 0) {
    upper =
      prefixLen >= totalFields
        ? { key: [...eqPrefix], inclusive: true }
        : { key: [...eqPrefix, KEY_MAX_SENTINEL], inclusive: true };
  }

  return { lower, upper };
}

function encodeCursorFromKey(key: readonly IndexKeyElement[]): string {
  const encoded = new Array<string | null>(key.length);
  for (let i = 0; i < key.length; i++) {
    const val = key[i];
    encoded[i] =
      val === undefined
        ? null
        : JSON.stringify(convexToJson(val as Value));
  }
  return JSON.stringify(encoded);
}

function parseCursor(cursor: string | null | undefined): IndexKeyTuple | null {
  if (!cursor) {
    return null;
  }
  const parsed = JSON.parse(cursor) as Array<string | null>;
  return parsed.map((k) =>
    k === null ? undefined : jsonToConvex(JSON.parse(k) as JSONValue),
  );
}

function toKeyBound(bound: BTreeBound<IndexKeyTuple> | null): KeyBound | null {
  return bound === null
    ? null
    : { key: bound.key, inclusive: bound.inclusive };
}

const FAST_BUILD_HIT: unique symbol = Symbol("convex-sim.fastBuildHit");

const fastBuild: {
  doc: StoredDocument | null;
  size: number;
  nestedKeys: readonly string[] | null;
} = { doc: null, size: 0, nestedKeys: null };

function isNestedFieldValue(v: unknown): boolean {
  return v !== null && typeof v === "object" && !isCommitTsPlaceholder(v);
}

function checkMaxDocSize(tableName: string, size: number): void {
  if (!tableName.startsWith("_") && size > MAX_DOCUMENT_SIZE) {
    throw new Error(
      `Value is too large (${size} bytes > maximum size ${MAX_DOCUMENT_SIZE} bytes)`,
    );
  }
}

function assertMatchingSystemFields(
  value: Record<string, unknown>,
  existing: StoredDocument,
): void {
  if (value._id !== undefined && value._id !== existing._id) {
    throw new Error(
      `Provided \`_id\` field value "${String(value._id)}" ` +
        `does not match the document ID "${existing._id}"`,
    );
  }
  if (
    value._creationTime !== undefined &&
    value._creationTime !== existing._creationTime
  ) {
    throw new Error(
      `Provided \`_creationTime\` field value ${String(value._creationTime)} ` +
        `does not match the document's creation time ${existing._creationTime}`,
    );
  }
}

function buildSortedIndexTree(
  byId: StringBTree<DocEntry, DocumentId>,
  extractor: IndexKeyExtractor,
  comparator: IndexKeyComparator,
): PersistentBTree<IndexKeyTuple, DocEntry> {
  const count = byId.size;
  if (count === 0) {
    return new PersistentBTree<IndexKeyTuple, DocEntry>(comparator);
  }
  const keys = new Array<IndexKeyTuple>(count);
  const values = new Array<DocEntry>(count);
  let i = 0;
  let sorted = true;
  let prevKey: IndexKeyTuple | null = null;
  const cursor = byId.range(null, null, "asc");
  while (true) {
    const entry = cursor.nextDoc();
    if (entry === null) break;
    const key = extractor(entry.doc);
    if (sorted && prevKey !== null && comparator(prevKey, key) > 0) {
      sorted = false;
    }
    keys[i] = key;
    values[i] = entry;
    prevKey = key;
    i++;
  }
  if (!sorted) {
    const pairs = new Array<{ key: IndexKeyTuple; entry: DocEntry }>(i);
    for (let j = 0; j < i; j++) {
      pairs[j] = { key: keys[j]!, entry: values[j]! };
    }
    pairs.sort((a, b) => comparator(a.key, b.key));
    for (let j = 0; j < i; j++) {
      keys[j] = pairs[j]!.key;
      values[j] = pairs[j]!.entry;
    }
  }
  return PersistentBTree.fromSortedEntries(comparator, keys, values);
}

function applyDeltaToClonedIndex(
  baseTree: PersistentBTree<IndexKeyTuple, DocEntry>,
  baseById: StringBTree<DocEntry, DocumentId>,
  currentById: StringBTree<DocEntry, DocumentId>,
  deltaIds: ReadonlySet<DocumentId>,
  extractor: IndexKeyExtractor,
  comparator: IndexKeyComparator,
): PersistentBTree<IndexKeyTuple, DocEntry> {
  let tree = baseTree.clone();
  for (const id of deltaIds) {
    const oldEntry = baseById.get(id);
    const newEntry = currentById.get(id);
    if (oldEntry !== undefined) {
      const oldKey = extractor(oldEntry.doc);
      if (newEntry === undefined) {
        tree = tree.delete(oldKey);
      } else {
        const newKey = extractor(newEntry.doc);
        if (comparator(oldKey, newKey) !== 0) {
          tree = tree.delete(oldKey);
        }
        tree = tree.set(newKey, newEntry);
      }
    } else if (newEntry !== undefined) {
      tree = tree.set(extractor(newEntry.doc), newEntry);
    }
  }
  return tree;
}

function checkFieldValue(check: FieldCheck, v: unknown, t: string): boolean {
  if (typeof check === "string") {
    return check === t;
  }
  return check(v, true) === null;
}

function sortPairedByKey<T>(keys: string[], paired: T[] | null): void {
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
      const ck = keys[i]!;
      const cp = paired !== null ? paired[i] : undefined;
      let j = i - 1;
      while (j >= 0 && keys[j]! > ck) {
        keys[j + 1] = keys[j]!;
        if (paired !== null) {
          paired[j + 1] = paired[j]!;
        }
        j--;
      }
      keys[j + 1] = ck;
      if (paired !== null) {
        paired[j + 1] = cp as T;
      }
    }
    return;
  }
  const perm = new Array<number>(len);
  for (let i = 0; i < len; i++) {
    perm[i] = i;
  }
  perm.sort((a, b) => (keys[a]! < keys[b]! ? -1 : keys[a]! > keys[b]! ? 1 : 0));
  const sortedK = new Array<string>(len);
  const sortedP = paired !== null ? new Array<T>(len) : null;
  for (let i = 0; i < len; i++) {
    const idx = perm[i]!;
    sortedK[i] = keys[idx]!;
    if (sortedP !== null) {
      sortedP[i] = paired![idx]!;
    }
  }
  for (let i = 0; i < len; i++) {
    keys[i] = sortedK[i]!;
    if (sortedP !== null) {
      paired![i] = sortedP[i]!;
    }
  }
}

function buildDocFromCapturedAndShape(
  plan: WritePlan,
  shape: KeyShape,
  checks: readonly FieldCheck[] | null,
  captured: Record<string, unknown>,
  rawInput: object,
  allowSystemKeys: boolean,
  existing: StoredDocument | null,
  mode: "insert" | "replace",
): boolean {
  if (!allowSystemKeys && shape.hasSystemKeys) {
    return false;
  }
  const hasFieldChecks = plan.mode === "fields";
  if (hasFieldChecks && checks === null) {
    return false;
  }
  const docTemplate = getDocTemplate(shape);
  const out: Record<string, unknown> = { ...docTemplate };
  let size = 31 + shape.docKeyBytes;
  const keys = shape.keys;
  let ui = 0;
  let nestedKeys: string[] | null = null;
  let nestedChecks: FieldCheck[] | null = null;

  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    const v = captured[k];
    if (k === "_id") {
      if (!allowSystemKeys || existing === null || v !== existing._id) {
        return false;
      }
      continue;
    }
    if (k === "_creationTime") {
      if (
        !allowSystemKeys ||
        existing === null ||
        v !== existing._creationTime
      ) {
        return false;
      }
      continue;
    }
    const check = hasFieldChecks ? checks![ui]! : null;
    ui += 1;
    if (v === null) {
      size += 1;
      if (check !== null && !checkFieldValue(check, null, "object")) {
        return false;
      }
      out[k] = null;
      continue;
    }
    const t = typeof v;
    if (t === "string") {
      size += 2 + utf8ByteLength(v as string);
      if (check !== null && !checkFieldValue(check, v, "string")) {
        return false;
      }
      out[k] = v;
    } else if (t === "number") {
      size += 9;
      if (check !== null && !checkFieldValue(check, v, "number")) {
        return false;
      }
      out[k] = v;
    } else if (t === "boolean") {
      size += 1;
      if (check !== null && !checkFieldValue(check, v, "boolean")) {
        return false;
      }
      out[k] = v;
    } else if (t === "object") {
      if (nestedKeys === null) {
        nestedKeys = [k];
        if (check !== null) nestedChecks = [check];
      } else {
        nestedKeys.push(k);
        if (check !== null) nestedChecks!.push(check);
      }
      out[k] = v;
    } else {
      return false;
    }
  }

  let hadPending = false;
  if (nestedKeys !== null) {
    if (!shape.isAlreadySorted && nestedKeys.length > 1) {
      sortPairedByKey(nestedKeys, nestedChecks);
    }
    for (let i = 0; i < nestedKeys.length; i++) {
      const k = nestedKeys[i]!;
      const normalizedVal = normalizeNestedFieldValue(
        out[k],
        k,
        captured,
        rawInput,
        mode,
      );
      if (lastNormalizeMeta.hadPending) {
        hadPending = true;
      }
      size += lastNormalizeMeta.size;
      out[k] = normalizedVal;
    }
    const syncNormalizedNested = (): void => {
      for (let i = 0; i < nestedKeys!.length; i++) {
        const k = nestedKeys![i]!;
        setOwnProp(captured, k, out[k]);
      }
    };
    if (hadPending) {
      syncNormalizedNested();
      return false;
    }
    if (nestedChecks !== null) {
      for (let i = 0; i < nestedKeys.length; i++) {
        const check = nestedChecks[i]!;
        const val = out[nestedKeys[i]!];
        if (typeof check === "string" || check(val, true) !== null) {
          syncNormalizedNested();
          return false;
        }
      }
    }
    if (plan.mode === "full" && plan.fullCheck!(out, true) !== null) {
      syncNormalizedNested();
      return false;
    }
  } else if (plan.mode === "full" && plan.fullCheck!(out, true) !== null) {
    return false;
  }

  fastBuild.doc = out as StoredDocument;
  fastBuild.size = size;
  fastBuild.nestedKeys = nestedKeys;
  return true;
}

interface QueryPipelineStage {
  filterFn: ((doc: StoredDocument) => boolean) | null;
  limit: number | null;
}

interface ParsedQueryOperators {
  filterFn: ((doc: StoredDocument) => boolean) | null;
  limit: number | null;
  stages: QueryPipelineStage[] | null;
  zeroLimit: boolean;
}

function combineFilters(
  filters: readonly FilterEvaluator[],
): ((doc: StoredDocument) => boolean) | null {
  if (filters.length === 0) {
    return null;
  }
  if (filters.length === 1) {
    const f0 = filters[0]!;
    return (doc: StoredDocument) => Boolean(f0(doc));
  }
  return (doc: StoredDocument) => {
    for (let i = 0; i < filters.length; i++) {
      if (!filters[i]!(doc)) {
        return false;
      }
    }
    return true;
  };
}

function tightenLimit(current: number | null, next: number): number {
  if (!(next > 0)) {
    return 0;
  }
  if (current === null) {
    return next;
  }
  if (!(current > 0)) {
    return 0;
  }
  return next < current ? next : current;
}

function parseQueryOperators(
  operators: QuerySpec["operators"],
): ParsedQueryOperators {
  let stages: QueryPipelineStage[] | null = null;
  let allFilters: FilterEvaluator[] = [];
  let curFilters: FilterEvaluator[] = [];
  let curLimit: number | null = null;
  let zeroLimit = false;

  for (let i = 0; i < operators.length; i++) {
    const op = operators[i]!;
    if ("filter" in op) {
      const compiled = compileFilter(op.filter);
      allFilters.push(compiled);
      if (curLimit !== null) {
        if (stages === null) {
          stages = [];
        }
        stages.push({
          filterFn: combineFilters(curFilters),
          limit: curLimit,
        });
        curFilters = [compiled];
        curLimit = null;
      } else {
        curFilters.push(compiled);
      }
    } else if ("limit" in op) {
      curLimit = tightenLimit(curLimit, op.limit);
      if (curLimit === 0) {
        zeroLimit = true;
      }
    }
  }

  if (stages !== null) {
    stages.push({
      filterFn: combineFilters(curFilters),
      limit: curLimit,
    });
    return {
      filterFn: combineFilters(allFilters),
      limit: zeroLimit ? 0 : null,
      stages,
      zeroLimit,
    };
  }

  return {
    filterFn: combineFilters(curFilters),
    limit: curLimit,
    stages: null,
    zeroLimit,
  };
}

export class PersistentDatabase {
  private readonly _componentPath: string;
  private _schemaDef: SchemaDefinition<GenericSchema, boolean> | null;
  private _schema: ParsedSchema | null;

  private _tables: Map<string, PersistentTableState> = EMPTY_TABLES_MAP;
  private _tablesShared = true;
  private _storage: StringBTree<Blob, DocumentId> = EMPTY_STORAGE_BTREE;
  private _storageShared = true;
  private _nextDocIds: Map<string, number> | null = null;
  private _nextDocIdsShared = false;
  private _lastCreationTime = 0;
  private _lastReadSize = 0;
  private _lastWriteSize = 0;

  private _txStack: TxFrame[] = [];
  private _nextQueryId = 1;
  private _queryResults: Map<
    number,
    QueryStreamCursor | (() => QueryStreamCursor)
  > | null = null;
  private _occReadIntervals: OccReadInterval[] | null = null;
  private _occRecording = false;

  constructor(
    schema: SchemaDefinition<GenericSchema, boolean> | null = null,
    componentPath = "",
  ) {
    this._componentPath = componentPath;
    this._schemaDef = schema;
    this._schema = exportSchemaTables(schema);
  }

  static fromSnapshot(snapshot: ComponentDbSnapshot): PersistentDatabase {
    const db = new PersistentDatabase(snapshot.schema, snapshot.componentPath);
    const state = snapshot.state;
    db._tables = state.tables;
    db._tablesShared = true;
    db._storage = state.storage;
    db._storageShared = true;
    db._nextDocIds = state.nextDocIds;
    db._nextDocIdsShared = state.nextDocIds !== null;
    db._lastCreationTime = state.lastCreationTime;
    return db;
  }

  get componentPath(): string {
    return this._componentPath;
  }

  get hasActiveTransaction(): boolean {
    return this._txStack.length > 0;
  }

  get lastReadSize(): number {
    return this._lastReadSize;
  }

  get lastWriteSize(): number {
    return this._lastWriteSize;
  }

  private _isRecordingOcc(): boolean {
    return this._occRecording;
  }

  private _pushOccInterval(interval: OccReadInterval): void {
    if (this._occReadIntervals === null) {
      this._occReadIntervals = [interval];
    } else {
      this._occReadIntervals.push(interval);
    }
  }

  clearOccState(): void {
    this._occRecording = false;
    this._occReadIntervals = null;
  }

  startTransaction(recordOcc = false): void {
    const parent = this._txStack[this._txStack.length - 1];
    if (parent === undefined) {
      if (recordOcc) {
        this._occReadIntervals = null;
        this._occRecording = true;
      }
      this._txStack.push({
        layer: null,
        recordOcc: recordOcc || this._occRecording,
      });
    } else {
      const rec = recordOcc || parent.recordOcc || this._occRecording;
      if (rec) {
        this._occRecording = true;
      }
      this._txStack.push({
        layer: null,
        recordOcc: rec,
      });
    }
  }

  private _ensureMutableTables(): void {
    if (this._tablesShared) {
      this._tables =
        this._tables === EMPTY_TABLES_MAP
          ? new RawMap()
          : new RawMap(this._tables);
      this._tablesShared = false;
    }
  }

  private _ensureMutableStorage(): void {
    if (this._storageShared || this._storage === EMPTY_STORAGE_BTREE) {
      this._storage =
        this._storage === EMPTY_STORAGE_BTREE
          ? new StringBTree<Blob, DocumentId>()
          : this._storage.clone();
      this._storageShared = false;
    }
  }

  private _ensureMutableNextDocIds(): Map<string, number> {
    if (this._nextDocIds === null) {
      this._nextDocIds = new RawMap();
      this._nextDocIdsShared = false;
    } else if (this._nextDocIdsShared) {
      this._nextDocIds = new RawMap(this._nextDocIds);
      this._nextDocIdsShared = false;
    }
    return this._nextDocIds;
  }

  private _maybeClearBaseTracking(
    tableName: string,
    tableState: PersistentTableState,
  ): void {
    if (tableState.baseTable === null) {
      return;
    }
    if (
      tableState.byCreationTime !== null &&
      allSchemaIndexesMaterialized(this._schema, tableName, tableState.indexes)
    ) {
      tableState.baseTable = null;
      tableState.deltaIds = null;
    }
  }

  private _ensureTopLayer(idForError: string, isFile = false): WriteLayer {
    const frame = this._txStack[this._txStack.length - 1];
    if (frame === undefined) {
      throw new Error(
        isFile
          ? `File stored outside of transaction ${idForError}`
          : `Write outside of transaction ${idForError}`,
      );
    }
    if (frame.layer === null) {
      frame.layer = createWriteLayer(frame.recordOcc);
    }
    return frame.layer;
  }

  private _getWithoutTopLayer(
    tableName: string,
    id: DocumentId,
  ): DocEntry | null {
    for (let i = this._txStack.length - 2; i >= 0; i--) {
      const layer = this._txStack[i]!.layer;
      if (layer !== null) {
        const write = layer.tableMaps.get(tableName)?.map.get(id);
        if (write !== undefined) {
          return write;
        }
      }
    }
    return this._tables.get(tableName)?.byId.get(id) ?? null;
  }

  private _hasPendingInStack(tableName: string, id: DocumentId): boolean {
    for (let i = this._txStack.length - 1; i >= 0; i--) {
      const layer = this._txStack[i]!.layer;
      if (layer !== null && layer.tableMaps.get(tableName)?.map.has(id)) {
        return (
          layer.pendingCommitTsIds !== null &&
          layer.pendingCommitTsIds.has(id)
        );
      }
    }
    return false;
  }

  private _stageWrite(
    tableName: string,
    id: DocumentId,
    newEntry: DocEntry | null,
    knownHasPending?: boolean,
    knownOldEntry?: DocEntry | null,
  ): void {
    const layer = this._ensureTopLayer(id);
    if (layer.oldDocs !== null && !layer.oldDocs.has(id)) {
      const oldEntry =
        knownOldEntry !== undefined
          ? knownOldEntry
          : this._getWithoutTopLayer(tableName, id);
      layer.oldDocs.set(id, oldEntry);
    }
    if (tableName === "_storage" && newEntry === null && layer.files !== null) {
      layer.files.delete(id);
    }

    const bucket = getOrCloneOverlayBucket(layer.tableMaps, tableName);
    const prevInLayer = bucket.map.get(id);
    bucket.map.set(id, newEntry);

    const tableTrees = layer.layerIndexTrees?.get(tableName);
    if (tableTrees !== undefined) {
      updateLayerIndexTrees(tableTrees, prevInLayer, newEntry);
    }

    const hasPending =
      knownHasPending !== undefined
        ? knownHasPending
        : newEntry !== null && hasPendingValues(newEntry.doc);
    if (hasPending) {
      if (layer.pendingCommitTsIds === null) {
        layer.pendingCommitTsIds = new RawSet();
      }
      layer.pendingCommitTsIds.add(id);
    } else if (
      layer.pendingCommitTsIds !== null &&
      layer.pendingCommitTsIds.size > 0
    ) {
      layer.pendingCommitTsIds.delete(id);
    }
  }

  commit(commitTs: bigint | null): void {
    const frame = this._txStack.pop();
    if (frame === undefined) {
      throw new Error("Transaction already committed or rolled back");
    }
    if (this._txStack.length === 0) {
      this._occRecording = false;
    }
    const layer = frame.layer;
    if (layer === null) {
      return;
    }

    if (this._txStack.length > 0) {
      const parent = this._txStack[this._txStack.length - 1]!;
      if (parent.layer === null) {
        parent.layer = createWriteLayer(parent.recordOcc);
      }
      const pLayer = parent.layer;
      const trackOld = pLayer.oldDocs !== null && layer.oldDocs !== null;

      for (const [tableName, childBucket] of layer.tableMaps) {
        const pBucket = getOrCloneOverlayBucket(pLayer.tableMaps, tableName);
        const pTableTrees = pLayer.layerIndexTrees?.get(tableName);

        for (const [id, newEntry] of childBucket.map) {
          if (trackOld && !pLayer.oldDocs!.has(id)) {
            pLayer.oldDocs!.set(id, layer.oldDocs!.get(id) ?? null);
          }
          const prevInParent = pBucket.map.get(id);
          pBucket.map.set(id, newEntry);
          if (
            tableName === "_storage" &&
            newEntry === null &&
            pLayer.files !== null
          ) {
            pLayer.files.delete(id);
          }

          if (pTableTrees !== undefined) {
            updateLayerIndexTrees(pTableTrees, prevInParent, newEntry);
          }

          if (
            layer.pendingCommitTsIds !== null &&
            layer.pendingCommitTsIds.size > 0 &&
            layer.pendingCommitTsIds.has(id)
          ) {
            if (pLayer.pendingCommitTsIds === null) {
              pLayer.pendingCommitTsIds = new RawSet();
            }
            pLayer.pendingCommitTsIds.add(id);
          } else if (
            pLayer.pendingCommitTsIds !== null &&
            pLayer.pendingCommitTsIds.size > 0
          ) {
            pLayer.pendingCommitTsIds.delete(id);
          }
        }
      }

      if (layer.files !== null && layer.files.size > 0) {
        for (const [fileId, blob] of layer.files) {
          if (this._getRawEntry("_storage", fileId) === null) {
            continue;
          }
          if (pLayer.files === null) {
            pLayer.files = new RawMap();
          }
          pLayer.files.set(fileId, blob);
        }
      }

      return;
    }

    this._applyCommittedTableMaps(
      layer.tableMaps,
      layer.files,
      layer.pendingCommitTsIds,
      commitTs,
    );
  }

  private _applyCommittedTableMaps(
    tableMaps: ReadonlyMap<string, TableOverlayBucket>,
    files: ReadonlyMap<DocumentId, Blob> | null,
    pendingCommitTsIds: ReadonlySet<DocumentId> | null,
    commitTs: bigint | null,
  ): void {
    const checkPending =
      commitTs !== null &&
      pendingCommitTsIds !== null &&
      pendingCommitTsIds.size > 0;

    for (const [tableName, bucket] of tableMaps) {
      let tableState = this._tables.get(tableName);

      if (tableState === undefined && bucket.map.size > 1) {
        const ids: DocumentId[] = [];
        const entries: DocEntry[] = [];
        let sorted = true;
        let prevId: DocumentId | null = null;
        for (const [id, rawNewEntry] of bucket.map) {
          if (rawNewEntry === null) {
            continue;
          }
          const finalEntry =
            checkPending && pendingCommitTsIds!.has(id)
              ? substituteCommitTsEntry(rawNewEntry, commitTs!)
              : rawNewEntry;
          if (sorted && prevId !== null && prevId > id) {
            sorted = false;
          }
          ids.push(id);
          entries.push(finalEntry);
          prevId = id;
        }
        if (ids.length > 0) {
          if (!sorted) {
            const pairs = new Array<{ id: DocumentId; entry: DocEntry }>(
              ids.length,
            );
            for (let i = 0; i < ids.length; i++) {
              pairs[i] = { id: ids[i]!, entry: entries[i]! };
            }
            pairs.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
            for (let i = 0; i < pairs.length; i++) {
              ids[i] = pairs[i]!.id;
              entries[i] = pairs[i]!.entry;
            }
          }
          this._ensureMutableTables();
          tableState = {
            byId: StringBTree.fromSortedEntries(ids, entries),
            byCreationTime: null,
            indexes: null,
            searchFilterIndexes: null,
            shared: false,
            baseTable: null,
            deltaIds: null,
          };
          this._tables.set(tableName, tableState);
        }
        continue;
      }

      if (tableState !== undefined && tableState.shared) {
        this._ensureMutableTables();
        tableState = unshareTableState(tableState);
        this._tables.set(tableName, tableState);
        this._maybeClearBaseTracking(tableName, tableState);
      }

      for (const [id, rawNewEntry] of bucket.map) {
        const oldEntry = tableState?.byId.get(id) ?? null;
        const finalEntry =
          rawNewEntry !== null && checkPending && pendingCommitTsIds!.has(id)
            ? substituteCommitTsEntry(rawNewEntry, commitTs!)
            : rawNewEntry;

        if (finalEntry === null) {
          if (tableName === "_storage" && this._storage !== EMPTY_STORAGE_BTREE) {
            this._ensureMutableStorage();
            this._storage = this._storage.delete(id);
          }
          if (tableState !== undefined && oldEntry !== null) {
            this._removeEntryFromTableState(tableState, oldEntry);
          }
        } else {
          if (tableState === undefined) {
            this._ensureMutableTables();
            tableState = createEmptyTableState();
            this._tables.set(tableName, tableState);
          }
          this._upsertEntryInTableState(tableState, oldEntry, finalEntry);
        }
      }
    }

    if (files !== null && files.size > 0) {
      const storageTable = this._tables.get("_storage");
      for (const [fileId, blob] of files) {
        if (storageTable === undefined || !storageTable.byId.has(fileId)) {
          continue;
        }
        this._ensureMutableStorage();
        this._storage = this._storage.set(fileId, blob);
      }
    }
  }

  private _removeEntryFromTableState(
    tableState: PersistentTableState,
    oldEntry: DocEntry,
  ): void {
    const oldDoc = oldEntry.doc;
    tableState.byId = tableState.byId.delete(oldDoc._id);
    recordTableDelta(tableState, oldDoc._id);
    if (tableState.byCreationTime !== null) {
      tableState.byCreationTime = tableState.byCreationTime.delete([
        oldDoc._creationTime,
        oldDoc._id,
      ]);
    }
    if (tableState.indexes !== null && tableState.indexes.size > 0) {
      for (const [indexMeta, indexTree] of tableState.indexes) {
        tableState.indexes.set(
          indexMeta,
          indexTree.delete(indexMeta.extractor(oldDoc)),
        );
      }
    }
    if (
      tableState.searchFilterIndexes !== null &&
      tableState.searchFilterIndexes.size > 0
    ) {
      for (const [fieldPath, sfTree] of tableState.searchFilterIndexes) {
        const oldKey: IndexKeyTuple = [
          evaluateFieldPath(fieldPath, oldDoc),
          oldDoc._id,
        ];
        tableState.searchFilterIndexes.set(fieldPath, sfTree.delete(oldKey));
      }
    }
  }

  private _upsertEntryInTableState(
    tableState: PersistentTableState,
    oldEntry: DocEntry | null,
    newEntry: DocEntry,
  ): void {
    const newDoc = newEntry.doc;
    const oldDoc = oldEntry !== null ? oldEntry.doc : null;
    tableState.byId = tableState.byId.set(newDoc._id, newEntry);
    recordTableDelta(tableState, newDoc._id);

    if (tableState.byCreationTime !== null) {
      const newCreationKey: IndexKeyTuple = [newDoc._creationTime, newDoc._id];
      if (oldDoc !== null && oldDoc._creationTime !== newDoc._creationTime) {
        tableState.byCreationTime = tableState.byCreationTime.delete([
          oldDoc._creationTime,
          oldDoc._id,
        ]);
      }
      tableState.byCreationTime = tableState.byCreationTime.set(
        newCreationKey,
        newEntry,
      );
    }

    if (tableState.indexes !== null && tableState.indexes.size > 0) {
      for (const [indexMeta, existingTree] of tableState.indexes) {
        const extractor = indexMeta.extractor;
        const comparator = indexMeta.comparator;
        const newKey = extractor(newDoc);
        let tree = existingTree;
        if (oldDoc !== null) {
          const oldKey = extractor(oldDoc);
          if (comparator(oldKey, newKey) !== 0) {
            tree = tree.delete(oldKey);
          }
        }
        tableState.indexes.set(indexMeta, tree.set(newKey, newEntry));
      }
    }

    if (
      tableState.searchFilterIndexes !== null &&
      tableState.searchFilterIndexes.size > 0
    ) {
      for (const [fieldPath, existingTree] of tableState.searchFilterIndexes) {
        const newKey: IndexKeyTuple = [
          evaluateFieldPath(fieldPath, newDoc),
          newDoc._id,
        ];
        let tree = existingTree;
        if (oldDoc !== null) {
          const oldKey: IndexKeyTuple = [
            evaluateFieldPath(fieldPath, oldDoc),
            oldDoc._id,
          ];
          if (compareKeyTuples(oldKey, newKey) !== 0) {
            tree = tree.delete(oldKey);
          }
        }
        tableState.searchFilterIndexes.set(
          fieldPath,
          tree.set(newKey, newEntry),
        );
      }
    }
  }

  rollbackWrites(): void {
    if (this._txStack.length === 0) {
      throw new Error("Transaction already committed or rolled back");
    }
    this._txStack.pop();
    if (this._txStack.length === 0) {
      this._occRecording = false;
    }
  }

  extractAndRollbackTopLayer(): OccWriteDelta {
    const frame = this._txStack.pop();
    if (frame === undefined) {
      throw new Error("Transaction already committed or rolled back");
    }
    if (this._txStack.length === 0) {
      this._occRecording = false;
    }
    const layer = frame.layer;
    if (layer === null) {
      return {
        writes: new RawMap(),
        files: new RawMap(),
        pendingCommitTsIds: new RawSet(),
        writeEntries: [],
      };
    }

    const writes = new RawMap<DocumentId, StoredDocument | null>();
    const writeEntries: OccWriteEntry[] = [];
    for (const [tableName, bucket] of layer.tableMaps) {
      for (const [id, newEntry] of bucket.map) {
        const newDoc = newEntry !== null ? newEntry.doc : null;
        const oldEntry = layer.oldDocs?.get(id) ?? null;
        writes.set(id, newDoc);
        writeEntries.push({
          componentPath: this._componentPath,
          tableName,
          id,
          oldDoc: oldEntry !== null ? oldEntry.doc : null,
          newDoc,
        });
      }
    }

    return {
      writes,
      files: layer.files ?? new RawMap(),
      pendingCommitTsIds: layer.pendingCommitTsIds ?? new RawSet(),
      writeEntries,
    };
  }

  applyRebasedDelta(delta: OccWriteDelta, commitTs: bigint): void {
    const tableMaps = new RawMap<string, TableOverlayBucket>();
    for (const [id, rawDoc] of delta.writes) {
      const tableName = tableNameFromId(id)!;
      const bucket = getOrCloneOverlayBucket(tableMaps, tableName);
      bucket.map.set(id, rawDoc === null ? null : buildDocEntry(rawDoc));
    }
    this._applyCommittedTableMaps(
      tableMaps,
      delta.files,
      delta.pendingCommitTsIds,
      commitTs,
    );
  }

  stashWrites(): TxFrame[] {
    const stashed = this._txStack;
    this._txStack = [];
    return stashed;
  }

  restoreWrites(stashed: TxFrame[]): void {
    this._txStack = stashed;
    this._occRecording =
      stashed.length > 0 && stashed[stashed.length - 1]!.recordOcc;
  }

  private _validateId(
    expectedTableName: unknown,
    id: unknown,
  ): asserts id is DocumentId {
    if (typeof id !== "string") {
      throw new Error(
        `Invalid argument \`id\`, expected string but got '${typeof id}': ${String(id)}`,
      );
    }
    if (expectedTableName === undefined) {
      return;
    }
    if (typeof expectedTableName !== "string") {
      throw new Error(
        `Invalid argument \`tableName\`, expected string but got '${typeof expectedTableName}': ${String(expectedTableName)}`,
      );
    }
    if (isIdForTable(id, expectedTableName)) {
      return;
    }
    const actualTableName = tableNameFromId(id);
    if (actualTableName === null) {
      throw new Error(
        `Invalid argument \`id\`, expected ID value but got '${id}'`,
      );
    }
    throw new Error(
      `Invalid argument \`id\`, expected ID in table '${expectedTableName}' but got ID in table '${actualTableName}'`,
    );
  }

  private _getRawEntry(
    tableName: string | undefined,
    id: string,
  ): DocEntry | null {
    this._validateId(tableName, id);
    const resolvedTable = tableName ?? tableNameFromId(id);
    if (resolvedTable === null) {
      return null;
    }
    for (let i = this._txStack.length - 1; i >= 0; i--) {
      const layer = this._txStack[i]!.layer;
      if (layer !== null) {
        const write = layer.tableMaps
          .get(resolvedTable)
          ?.map.get(id as DocumentId);
        if (write !== undefined) {
          return write;
        }
      }
    }
    return this._tables.get(resolvedTable)?.byId.get(id as DocumentId) ?? null;
  }

  private _recordGetOcc(tableName: string | undefined, id: string): void {
    if (!this._isRecordingOcc()) {
      return;
    }
    const resolvedTable = tableName ?? tableNameFromId(id);
    if (resolvedTable === null) {
      return;
    }
    const bound: KeyBound = { key: [id as Value], inclusive: true };
    this._pushOccInterval({
      componentPath: this._componentPath,
      tableName: resolvedTable,
      indexName: "by_id",
      fields: ["_id"],
      lower: bound,
      upper: bound,
    });
  }

  get(tableName: string | undefined, id: string): StoredDocument | null {
    this._validateId(tableName, id);
    const entry = this._getRawEntry(tableName, id);
    this._recordGetOcc(tableName, id);
    if (entry === null) {
      this._lastReadSize = 0;
      return null;
    }
    this._lastReadSize = entry.size;
    return cloneDocEntry(entry);
  }

  getCommitted(tableName: string, id: string): StoredDocument | null {
    this._validateId(tableName, id);
    const entry =
      this._tables.get(tableName)?.byId.get(id as DocumentId) ?? null;
    return entry === null ? null : cloneDocEntry(entry);
  }

  getStoredDocSize(tableName: string | undefined, id: string): number | null {
    const entry = this._getRawEntry(tableName, id);
    return entry === null ? null : entry.size;
  }

  normalizeId(tableName: string, idString: string): DocumentId | null {
    return isIdForTable(idString, tableName) ? (idString as DocumentId) : null;
  }

  private _generateId(
    tableName: string,
    sharedCounters?: SharedCounters,
  ): DocumentId {
    const map =
      sharedCounters !== undefined
        ? sharedCounters.nextDocIds
        : this._ensureMutableNextDocIds();
    const nextNum = map.get(tableName) ?? 10000;
    map.set(tableName, nextNum + 1);
    return internDocumentId(tableName, nextNum) as DocumentId;
  }

  private _nextCreationTime(
    nowMs: number,
    sharedCounters?: SharedCounters,
  ): number {
    if (sharedCounters !== undefined) {
      const next =
        nowMs <= sharedCounters.lastCreationTime
          ? sharedCounters.lastCreationTime + 0.001
          : nowMs;
      sharedCounters.lastCreationTime = next;
      return next;
    }
    const next =
      nowMs <= this._lastCreationTime ? this._lastCreationTime + 0.001 : nowMs;
    this._lastCreationTime = next;
    return next;
  }

  private _buildNormalizedDocEntry(
    tableName: string,
    normalized: Record<string, Value>,
    id: DocumentId,
    creationTime: number,
    size: number,
    allKeysAfterId: boolean,
    hadSystemKeys: boolean,
    rawNestedKeys: string[] | null,
  ): DocEntry {
    if (allKeysAfterId) {
      const totalSize = size + 29 + utf8ByteLength(id);
      checkMaxDocSize(tableName, totalSize);
      const doc = rawAssign(
        { _creationTime: creationTime, _id: id },
        normalized,
      ) as StoredDocument;
      return {
        doc,
        size: totalSize,
        nestedKeys: internNestedKeys(rawNestedKeys),
      };
    }
    const doc = buildCanonicalDocument(normalized, id, creationTime);
    if (!hadSystemKeys) {
      const totalSize = size + 29 + utf8ByteLength(id);
      checkMaxDocSize(tableName, totalSize);
      return {
        doc,
        size: totalSize,
        nestedKeys: internNestedKeys(rawNestedKeys),
      };
    }
    const docSize = computeConvexValueSize(doc);
    checkMaxDocSize(tableName, docSize);
    return buildDocEntry(doc, docSize);
  }

  private _tryBuildDoc(
    tableName: string,
    value: Record<string, unknown>,
    allowSystemKeys: boolean,
    existing: StoredDocument | null,
  ): typeof FAST_BUILD_HIT | Record<string, unknown> | null {
    const proto = rawGetPrototypeOf(value);
    if (proto !== rawObjectProto || hasEnumerableObjectProtoKeys()) {
      return null;
    }
    const plan = getWritePlan(this._schema, tableName);
    const predShape = plan.lastShape;
    const hasFieldChecks = plan.mode === "fields";
    const predChecks = plan.lastChecks;

    if (
      predShape !== null &&
      (allowSystemKeys || !predShape.hasSystemKeys) &&
      (!hasFieldChecks || predChecks !== null)
    ) {
      const keys = predShape.keys;
      const keyLen = keys.length;
      const docTemplate = getDocTemplate(predShape);
      const out: Record<string, unknown> = { ...docTemplate };
      let size = 31 + predShape.docKeyBytes;
      let i = 0;
      let ui = 0;
      let nestedKeys: string[] | null = null;
      let nestedChecks: FieldCheck[] | null = null;
      let rawSysId: unknown = undefined;
      let hasSysId = false;
      let rawSysCt: unknown = undefined;
      let hasSysCt = false;
      let captured: Record<string, unknown> | null = null;
      let capturedKeys: string[] | null = null;
      let skippedUndefPos: number[] | null = null;
      let skippedUndefKeys: string[] | null = null;
      let shapeMismatchOnly = false;

      const buildPartialCaptured = (upto: number): Record<string, unknown> => {
        const res: Record<string, unknown> = {};
        const uPos = skippedUndefPos;
        const uKeys = skippedUndefKeys;
        const uLen = uPos !== null ? uPos.length : 0;
        let uIdx = 0;
        for (let j = 0; j < upto; j++) {
          while (uIdx < uLen && uPos![uIdx] === j) {
            setOwnProp(res, uKeys![uIdx]!, undefined);
            uIdx += 1;
          }
          const pk = keys[j]!;
          if (pk === "_id") {
            if (hasSysId) setOwnProp(res, "_id", rawSysId);
          } else if (pk === "_creationTime") {
            if (hasSysCt) setOwnProp(res, "_creationTime", rawSysCt);
          } else {
            setOwnProp(res, pk, out[pk]);
          }
        }
        while (uIdx < uLen && uPos![uIdx] === upto) {
          setOwnProp(res, uKeys![uIdx]!, undefined);
          uIdx += 1;
        }
        return res;
      };

      const startCapture = (curKey: string, curVal: unknown): void => {
        captured = buildPartialCaptured(i);
        capturedKeys = [];
        for (let j = 0; j < i; j++) {
          capturedKeys.push(keys[j]!);
        }
        setOwnProp(captured, curKey, curVal);
        if (curVal !== undefined) {
          capturedKeys.push(curKey);
        }
      };

      for (const k in value) {
        const v = value[k];
        if (captured !== null) {
          setOwnProp(captured, k, v);
          if (v !== undefined) {
            capturedKeys!.push(k);
          }
          continue;
        }
        if (v === undefined) {
          if (skippedUndefPos === null) {
            skippedUndefPos = [i];
            skippedUndefKeys = [k];
          } else {
            skippedUndefPos.push(i);
            skippedUndefKeys!.push(k);
          }
          continue;
        }
        if (i >= keyLen || keys[i] !== k) {
          shapeMismatchOnly = true;
          startCapture(k, v);
          continue;
        }
        if (k === "_id") {
          if (!allowSystemKeys || existing === null || v !== existing._id) {
            startCapture(k, v);
            continue;
          }
          rawSysId = v;
          hasSysId = true;
          i += 1;
          continue;
        }
        if (k === "_creationTime") {
          if (
            !allowSystemKeys ||
            existing === null ||
            v !== existing._creationTime
          ) {
            startCapture(k, v);
            continue;
          }
          rawSysCt = v;
          hasSysCt = true;
          i += 1;
          continue;
        }
        const check = hasFieldChecks ? predChecks![ui]! : null;
        if (v === null) {
          if (check !== null && !checkFieldValue(check, null, "object")) {
            startCapture(k, v);
            continue;
          }
          size += 1;
          out[k] = null;
        } else {
          const t = typeof v;
          if (t === "string") {
            if (check !== null && !checkFieldValue(check, v, "string")) {
              startCapture(k, v);
              continue;
            }
            size += 2 + utf8ByteLength(v as string);
            out[k] = v;
          } else if (t === "number") {
            if (check !== null && !checkFieldValue(check, v, "number")) {
              startCapture(k, v);
              continue;
            }
            size += 9;
            out[k] = v;
          } else if (t === "boolean") {
            if (check !== null && !checkFieldValue(check, v, "boolean")) {
              startCapture(k, v);
              continue;
            }
            size += 1;
            out[k] = v;
          } else if (t === "object") {
            if (nestedKeys === null) {
              nestedKeys = [k];
              if (check !== null) nestedChecks = [check];
            } else {
              nestedKeys.push(k);
              if (check !== null) nestedChecks!.push(check);
            }
            out[k] = v;
          } else {
            startCapture(k, v);
            continue;
          }
        }
        i += 1;
        ui += 1;
      }

      if (captured === null && i !== keyLen) {
        captured = buildPartialCaptured(i);
        capturedKeys = [];
        for (let j = 0; j < i; j++) {
          capturedKeys.push(keys[j]!);
        }
        shapeMismatchOnly = true;
      }

      if (captured === null) {
        const mode = allowSystemKeys ? "replace" : "insert";
        let hadPending = false;
        let nestedCheckFailed = false;
        if (nestedKeys !== null) {
          if (!predShape.isAlreadySorted && nestedKeys.length > 1) {
            sortPairedByKey(nestedKeys, nestedChecks);
          }
          for (let j = 0; j < nestedKeys.length; j++) {
            const k = nestedKeys[j]!;
            const normalizedVal = normalizeNestedFieldValue(
              out[k],
              k,
              value,
              value,
              mode,
            );
            if (lastNormalizeMeta.hadPending) {
              hadPending = true;
            }
            size += lastNormalizeMeta.size;
            out[k] = normalizedVal;
          }
          if (!hadPending && nestedChecks !== null) {
            for (let j = 0; j < nestedKeys.length; j++) {
              const check = nestedChecks[j]!;
              const val = out[nestedKeys[j]!];
              if (typeof check === "string" || check(val, true) !== null) {
                nestedCheckFailed = true;
                break;
              }
            }
          }
        }

        if (
          !hadPending &&
          !nestedCheckFailed &&
          (plan.mode !== "full" || plan.fullCheck!(out, true) === null)
        ) {
          fastBuild.doc = out as StoredDocument;
          fastBuild.size = size;
          fastBuild.nestedKeys = nestedKeys;
          return FAST_BUILD_HIT;
        }

        return buildPartialCaptured(keyLen);
      }

      if (shapeMismatchOnly) {
        const resolved = resolveKeyShapeFromKeys(capturedKeys!);
        if (resolved !== null) {
          const nextChecks = checksForShape(plan, resolved);
          plan.lastShape = resolved;
          plan.lastChecks = nextChecks;
          if (
            buildDocFromCapturedAndShape(
              plan,
              resolved,
              nextChecks,
              captured,
              value,
              allowSystemKeys,
              existing,
              allowSystemKeys ? "replace" : "insert",
            )
          ) {
            return FAST_BUILD_HIT;
          }
        }
      }
      return captured;
    }

    const captured: Record<string, unknown> = {};
    const nonUndefKeys: string[] = [];
    for (const k in value) {
      const v = value[k];
      setOwnProp(captured, k, v);
      if (v !== undefined) {
        nonUndefKeys.push(k);
      }
    }
    const resolved = resolveKeyShapeFromKeys(nonUndefKeys);
    if (resolved !== null) {
      const nextChecks = checksForShape(plan, resolved);
      plan.lastShape = resolved;
      plan.lastChecks = nextChecks;
      if (
        buildDocFromCapturedAndShape(
          plan,
          resolved,
          nextChecks,
          captured,
          value,
          allowSystemKeys,
          existing,
          allowSystemKeys ? "replace" : "insert",
        )
      ) {
        return FAST_BUILD_HIT;
      }
    }
    return captured;
  }

  private _patchFast(
    value: Record<string, unknown>,
    existingEntry: DocEntry,
  ): typeof FAST_BUILD_HIT | Record<string, unknown> | null {
    const proto = rawGetPrototypeOf(value);
    const existing = existingEntry.doc;
    const actualTable = tableNameFromId(existing._id)!;
    if (
      proto !== rawObjectProto ||
      hasEnumerableObjectProtoKeys() ||
      rawHasOwn.call(existing, "__proto__") ||
      this._hasPendingInStack(actualTable, existing._id)
    ) {
      return null;
    }

    const patched = { ...existing } as Record<string, Value>;
    let size = existingEntry.size;
    let nestedChanged = false;
    const readKeys: string[] = [];
    const readVals: unknown[] = [];
    let nestedKeys: string[] | null = null;
    let nestedVals: unknown[] | null = null;
    let captured: Record<string, unknown> | null = null;

    const startCapture = (curKey: string, curVal: unknown): void => {
      captured = {};
      for (let i = 0; i < readKeys.length; i++) {
        setOwnProp(captured, readKeys[i]!, readVals[i]);
      }
      setOwnProp(captured, curKey, curVal);
    };

    for (const k in value) {
      const rawV = value[k];
      if (captured !== null) {
        setOwnProp(captured, k, rawV);
        continue;
      }
      if (k === "_id") {
        if (rawV !== undefined && rawV !== existing._id) {
          startCapture(k, rawV);
          continue;
        }
        readKeys.push(k);
        readVals.push(rawV);
        continue;
      }
      if (k === "_creationTime") {
        if (rawV !== undefined && rawV !== existing._creationTime) {
          startCapture(k, rawV);
          continue;
        }
        readKeys.push(k);
        readVals.push(rawV);
        continue;
      }
      if (
        rawV === undefined ||
        k === "__proto__" ||
        !rawHasOwn.call(existing, k)
      ) {
        startCapture(k, rawV);
        continue;
      }
      const t = typeof rawV;
      if (t === "string") {
        const vSize = 2 + utf8ByteLength(rawV as string);
        readKeys.push(k);
        readVals.push(rawV);
        const ev = existing[k]!;
        size += vSize - computeConvexValueSize(ev);
        if (isNestedFieldValue(ev)) {
          nestedChanged = true;
        }
        patched[k] = rawV as Value;
      } else if (t === "number") {
        readKeys.push(k);
        readVals.push(rawV);
        const ev = existing[k]!;
        size += 9 - computeConvexValueSize(ev);
        if (isNestedFieldValue(ev)) {
          nestedChanged = true;
        }
        patched[k] = rawV as Value;
      } else if (t === "boolean" || rawV === null) {
        readKeys.push(k);
        readVals.push(rawV);
        const ev = existing[k]!;
        size += 1 - computeConvexValueSize(ev);
        if (isNestedFieldValue(ev)) {
          nestedChanged = true;
        }
        patched[k] = rawV as Value;
      } else if (t === "object") {
        readKeys.push(k);
        readVals.push(rawV);
        if (nestedKeys === null) {
          nestedKeys = [k];
          nestedVals = [rawV];
        } else {
          nestedKeys.push(k);
          nestedVals!.push(rawV);
        }
      } else {
        startCapture(k, rawV);
        continue;
      }
    }

    if (captured !== null) {
      return captured;
    }

    let hadPending = false;
    if (nestedKeys !== null) {
      if (nestedKeys.length > 1) {
        sortPairedByKey(nestedKeys, nestedVals);
      }
      for (let i = 0; i < nestedKeys.length; i++) {
        const k = nestedKeys[i]!;
        const normalizedVal = normalizeNestedFieldValue(
          nestedVals![i],
          k,
          value,
          value,
          "patch",
        );
        if (lastNormalizeMeta.hadPending) {
          hadPending = true;
        }
        const vSize = lastNormalizeMeta.size;
        const ev = existing[k]!;
        size += vSize - computeConvexValueSize(ev);
        if (isNestedFieldValue(ev) !== isNestedFieldValue(normalizedVal)) {
          nestedChanged = true;
        }
        patched[k] = normalizedVal;
      }
    }

    const latestEntry = this._getRawEntry(actualTable, existing._id);
    if (latestEntry === null) {
      throw new Error(
        `Patch on non-existent document with ID "${existing._id}"`,
      );
    }
    if (latestEntry !== existingEntry) {
      const normalizedCaptured: Record<string, unknown> = {};
      for (let i = 0; i < readKeys.length; i++) {
        const k = readKeys[i]!;
        setOwnProp(
          normalizedCaptured,
          k,
          k === "_id" || k === "_creationTime" ? readVals[i] : patched[k],
        );
      }
      return normalizedCaptured;
    }

    this._validateDoc(actualTable, patched, !hadPending, true, !hadPending);
    checkMaxDocSize(actualTable, size);
    const entry = nestedChanged
      ? buildDocEntry(patched as StoredDocument, size)
      : {
          doc: patched as StoredDocument,
          size,
          nestedKeys: existingEntry.nestedKeys,
        };
    this._lastWriteSize = size;
    this._stageWrite(actualTable, existing._id, entry, hadPending, existingEntry);
    return FAST_BUILD_HIT;
  }

  insert(
    tableName: string,
    value: Record<string, Value>,
    nowMs: number,
    sharedCounters?: SharedCounters,
  ): DocumentId {
    if (typeof value !== "object" || value === null || !isSimpleObject(value)) {
      throw new Error(
        `Invalid argument \`value\` in \`db.insert\`, expected object but got '${typeof value}': ${String(value)}`,
      );
    }
    const fastRes = this._tryBuildDoc(tableName, value, false, null);
    if (fastRes === FAST_BUILD_HIT) {
      const doc = fastBuild.doc!;
      const rawNestedKeys = fastBuild.nestedKeys;
      const baseSize = fastBuild.size;
      fastBuild.doc = null;
      fastBuild.nestedKeys = null;
      const _id = this._generateId(tableName, sharedCounters);
      doc._creationTime = this._nextCreationTime(nowMs, sharedCounters);
      doc._id = _id;
      const size = baseSize + utf8ByteLength(_id);
      checkMaxDocSize(tableName, size);
      const entry: DocEntry = {
        doc,
        size,
        nestedKeys: internNestedKeys(rawNestedKeys),
      };
      this._lastWriteSize = size;
      this._stageWrite(tableName, _id, entry, false, null);
      return _id;
    }

    const input = fastRes ?? value;
    const normalized = normalizeAndCloneConvexValue(
      input,
      "insert",
      fastRes !== null ? value : undefined,
    ) as Record<string, Value>;
    const hadPending = lastNormalizeMeta.hadPending;
    const normSize = lastNormalizeMeta.size;
    const allKeysAfterId = lastNormalizeMeta.allKeysAfterId;
    const hadSystemKeys = lastNormalizeMeta.hadSystemKeys;
    const rawNestedKeys = lastNormalizeMeta.nestedKeys;
    lastNormalizeMeta.nestedKeys = null;

    this._validateDoc(tableName, normalized, !hadPending, false, !hadPending);

    const _id = this._generateId(tableName, sharedCounters);
    const _creationTime = this._nextCreationTime(nowMs, sharedCounters);
    const entry = this._buildNormalizedDocEntry(
      tableName,
      normalized,
      _id,
      _creationTime,
      normSize,
      allKeysAfterId,
      hadSystemKeys,
      rawNestedKeys,
    );

    this._lastWriteSize = entry.size;
    this._stageWrite(tableName, _id, entry, hadPending, null);
    return _id;
  }

  patch(
    tableName: string | undefined,
    id: string,
    value: Record<string, Value | undefined>,
  ): void {
    this._validateId(tableName, id);
    if (typeof value !== "object" || value === null || !isSimpleObject(value)) {
      throw new Error(
        `Invalid argument \`value\` in \`db.patch\`, expected object but got '${typeof value}': ${String(value)}`,
      );
    }

    const existingEntry = this._getRawEntry(tableName, id);
    this._recordGetOcc(tableName, id);
    if (existingEntry === null) {
      throw new Error(`Patch on non-existent document with ID "${id}"`);
    }
    const existing = existingEntry.doc;

    const fastRes = this._patchFast(value, existingEntry);
    if (fastRes === FAST_BUILD_HIT) {
      return;
    }

    const input = fastRes ?? value;
    assertMatchingSystemFields(input, existing);

    const normalizedPatch = normalizeAndCloneConvexValue(
      input,
      "patch",
      fastRes !== null ? value : undefined,
    ) as Record<string, Value | undefined>;
    const patchHadPending = lastNormalizeMeta.hadPending;

    const currentEntry = this._getRawEntry(tableName, id);
    if (currentEntry === null) {
      throw new Error(`Patch on non-existent document with ID "${id}"`);
    }
    const currentDoc = currentEntry.doc;

    const existKeys = rawKeys(currentDoc);
    const patchKeys = rawKeys(normalizedPatch);
    sortKeys(existKeys);
    sortKeys(patchKeys);
    const eLen = existKeys.length;
    const pLen = patchKeys.length;
    const existingIsFlat = currentEntry.nestedKeys === null;

    const patched: Record<string, Value> = {};
    let newSize = currentEntry.size;
    let nestedKeys: string[] | null = null;
    let ei = 0;
    let pi = 0;

    const copyExisting = (ek: string): void => {
      const ev = currentDoc[ek]!;
      setOwnProp(patched, ek, ev);
      if (!existingIsFlat && isNestedFieldValue(ev)) {
        if (nestedKeys === null) nestedKeys = [ek];
        else nestedKeys.push(ek);
      }
    };

    const addPatchField = (pk: string): void => {
      if (pk === "_id" || pk === "_creationTime") return;
      const pv = normalizedPatch[pk];
      if (pv === undefined) return;
      setOwnProp(patched, pk, pv);
      newSize += pk.length + 1 + computeConvexValueSize(pv);
      if (isNestedFieldValue(pv)) {
        if (nestedKeys === null) nestedKeys = [pk];
        else nestedKeys.push(pk);
      }
    };

    while (ei < eLen && pi < pLen) {
      const ek = existKeys[ei]!;
      const pk = patchKeys[pi]!;
      if (ek < pk) {
        copyExisting(ek);
        ei++;
      } else if (ek === pk) {
        if (pk === "_id" || pk === "_creationTime") {
          patched[ek] = currentDoc[ek]!;
        } else {
          const ev = currentDoc[ek]!;
          const pv = normalizedPatch[pk];
          if (pv === undefined) {
            newSize -= ek.length + 1 + computeConvexValueSize(ev);
          } else {
            setOwnProp(patched, ek, pv);
            newSize += computeConvexValueSize(pv) - computeConvexValueSize(ev);
            if (isNestedFieldValue(pv)) {
              if (nestedKeys === null) nestedKeys = [ek];
              else nestedKeys.push(ek);
            }
          }
        }
        ei++;
        pi++;
      } else {
        addPatchField(pk);
        pi++;
      }
    }

    while (ei < eLen) {
      copyExisting(existKeys[ei++]!);
    }
    while (pi < pLen) {
      addPatchField(patchKeys[pi++]!);
    }

    const actualTable = tableNameFromId(currentDoc._id)!;
    const mightHavePending =
      patchHadPending || this._hasPendingInStack(actualTable, currentDoc._id);
    const docHasPending = patchHadPending
      ? true
      : mightHavePending
        ? hasPendingValues(patched)
        : false;

    this._validateDoc(actualTable, patched, !docHasPending, true, !docHasPending);
    checkMaxDocSize(actualTable, newSize);

    const newEntry: DocEntry = {
      doc: patched as StoredDocument,
      size: newSize,
      nestedKeys: internNestedKeys(nestedKeys),
    };
    this._lastWriteSize = newSize;
    this._stageWrite(
      actualTable,
      currentDoc._id,
      newEntry,
      docHasPending,
      currentEntry,
    );
  }

  replace(
    tableName: string | undefined,
    id: string,
    value: Record<string, Value>,
  ): void {
    this._validateId(tableName, id);
    if (typeof value !== "object" || value === null || !isSimpleObject(value)) {
      throw new Error(
        `Invalid argument \`value\` in \`db.replace\`, expected object but got '${typeof value}': ${String(value)}`,
      );
    }

    const existingEntry = this._getRawEntry(tableName, id);
    this._recordGetOcc(tableName, id);
    if (existingEntry === null) {
      throw new Error(`Replace on non-existent document with ID "${id}"`);
    }
    const existing = existingEntry.doc;
    const actualTable = tableNameFromId(existing._id)!;

    const fastRes = this._tryBuildDoc(actualTable, value, true, existing);
    if (fastRes === FAST_BUILD_HIT) {
      const doc = fastBuild.doc!;
      const rawNestedKeys = fastBuild.nestedKeys;
      const baseSize = fastBuild.size;
      fastBuild.doc = null;
      fastBuild.nestedKeys = null;
      const currentEntry = this._getRawEntry(tableName, id);
      if (currentEntry === null) {
        throw new Error(`Replace on non-existent document with ID "${id}"`);
      }
      const currentDoc = currentEntry.doc;
      doc._creationTime = currentDoc._creationTime;
      doc._id = currentDoc._id;
      const size = baseSize + utf8ByteLength(currentDoc._id);
      checkMaxDocSize(actualTable, size);
      const entry: DocEntry = {
        doc,
        size,
        nestedKeys: internNestedKeys(rawNestedKeys),
      };
      this._lastWriteSize = size;
      this._stageWrite(actualTable, currentDoc._id, entry, false, currentEntry);
      return;
    }

    const input = fastRes ?? value;
    assertMatchingSystemFields(input, existing);

    const normalized = normalizeAndCloneConvexValue(
      input,
      "replace",
      fastRes !== null ? value : undefined,
    ) as Record<string, Value>;
    const hadPending = lastNormalizeMeta.hadPending;
    const normSize = lastNormalizeMeta.size;
    const allKeysAfterId = lastNormalizeMeta.allKeysAfterId;
    const hadSystemKeys = lastNormalizeMeta.hadSystemKeys;
    const rawNestedKeys = lastNormalizeMeta.nestedKeys;
    lastNormalizeMeta.nestedKeys = null;
    if (!allKeysAfterId && hadSystemKeys) {
      delete normalized._id;
      delete normalized._creationTime;
    }

    const currentEntry = this._getRawEntry(tableName, id);
    if (currentEntry === null) {
      throw new Error(`Replace on non-existent document with ID "${id}"`);
    }
    const currentDoc = currentEntry.doc;

    this._validateDoc(actualTable, normalized, !hadPending, false, !hadPending);
    const newEntry = this._buildNormalizedDocEntry(
      actualTable,
      normalized,
      currentDoc._id,
      currentDoc._creationTime,
      normSize,
      allKeysAfterId,
      hadSystemKeys,
      rawNestedKeys,
    );

    this._lastWriteSize = newEntry.size;
    this._stageWrite(
      actualTable,
      currentDoc._id,
      newEntry,
      hadPending,
      currentEntry,
    );
  }

  delete(tableName: string | undefined, id: string): void {
    this._validateId(tableName, id);
    const existingEntry = this._getRawEntry(tableName, id);
    this._recordGetOcc(tableName, id);
    if (existingEntry === null) {
      throw new Error("Delete on non-existent doc");
    }
    const actualTable = tableNameFromId(existingEntry.doc._id)!;
    this._stageWrite(
      actualTable,
      existingEntry.doc._id,
      null,
      false,
      existingEntry,
    );
  }

  private _validateDoc(
    tableName: string,
    doc: Record<string, unknown>,
    skipPendingResolve: boolean,
    allowSystemFields: boolean,
    isNormalized = false,
  ): void {
    validateDocument(
      this._schema,
      tableName,
      doc,
      skipPendingResolve,
      allowSystemFields,
      isNormalized,
    );
  }

  storeFile(storageId: DocumentId, blob: Blob): void {
    const layer = this._ensureTopLayer(storageId, true);
    if (layer.files === null) {
      layer.files = new RawMap();
    }
    layer.files.set(storageId, blob);
  }

  getFile(storageId: DocumentId): Blob | null {
    if (this._getRawEntry("_storage", storageId) === null) {
      return null;
    }
    return this._pendingFile(storageId) ?? this._storage.get(storageId) ?? null;
  }

  getCommittedFile(storageId: DocumentId): Blob | null {
    if (this._tables.get("_storage")?.byId.get(storageId) === undefined) {
      return null;
    }
    return this._storage.get(storageId) ?? null;
  }

  isPendingFile(storageId: DocumentId): boolean {
    return (
      this._getRawEntry("_storage", storageId) !== null &&
      this._pendingFile(storageId) !== undefined
    );
  }

  private _pendingFile(storageId: DocumentId): Blob | undefined {
    for (let i = this._txStack.length - 1; i >= 0; i--) {
      const layer = this._txStack[i]!.layer;
      if (layer !== null && layer.files !== null) {
        const file = layer.files.get(storageId);
        if (file !== undefined) {
          return file;
        }
      }
    }
    return undefined;
  }

  getIndexFields(tableName: string, indexName: string): string[] {
    if (indexName === "by_id") {
      return BY_ID_INDEX_FIELDS;
    }
    if (indexName === "by_creation_time") {
      return BY_CREATION_TIME_INDEX_FIELDS;
    }
    const meta = getCompiledIndexMeta(this._schema, tableName, indexName);
    if (meta === null) {
      throw new Error(
        `Cannot use index "${indexName}" for table "${tableName}" because ` +
          `it is not declared in the schema.`,
      );
    }
    return meta.fields;
  }

  private _getIndexComparator(
    tableName: string,
    indexName: string,
  ): IndexKeyComparator {
    if (indexName === "by_creation_time") {
      return BY_CREATION_TIME_COMPARATOR;
    }
    return (
      getCompiledIndexMeta(this._schema, tableName, indexName)?.comparator ??
      compareKeyTuples
    );
  }

  private _getIndexExtractor(
    tableName: string,
    indexName: string,
    fields: readonly string[],
  ): IndexKeyExtractor {
    if (indexName === "by_creation_time") {
      return BY_CREATION_TIME_EXTRACTOR;
    }
    const meta = getCompiledIndexMeta(this._schema, tableName, indexName);
    if (meta !== null) {
      return meta.extractor;
    }
    return compileIndexExtractor(fields);
  }

  private _getOrMaterializeByCreationTime(
    tableName: string,
  ): PersistentBTree<IndexKeyTuple, DocEntry> | null {
    const tableState = this._tables.get(tableName);
    if (tableState === undefined) {
      return null;
    }
    if (tableState.byCreationTime !== null) {
      return tableState.byCreationTime;
    }
    const base = tableState.baseTable;
    const deltaIds = tableState.deltaIds;
    if (
      !tableState.shared &&
      base !== null &&
      deltaIds !== null &&
      base.byId.size >= 16 &&
      deltaIds.size <= base.byId.size >> 2
    ) {
      let baseTree = base.byCreationTime;
      if (baseTree === null) {
        baseTree = buildSortedIndexTree(
          base.byId,
          BY_CREATION_TIME_EXTRACTOR,
          BY_CREATION_TIME_COMPARATOR,
        );
        baseTree.freeze();
        base.byCreationTime = baseTree;
      }
      const tree = applyDeltaToClonedIndex(
        baseTree,
        base.byId,
        tableState.byId,
        deltaIds,
        BY_CREATION_TIME_EXTRACTOR,
        BY_CREATION_TIME_COMPARATOR,
      );
      tableState.byCreationTime = tree;
      this._maybeClearBaseTracking(tableName, tableState);
      return tree;
    }
    const tree = buildSortedIndexTree(
      tableState.byId,
      BY_CREATION_TIME_EXTRACTOR,
      BY_CREATION_TIME_COMPARATOR,
    );
    if (tableState.shared) {
      tree.freeze();
    }
    tableState.byCreationTime = tree;
    this._maybeClearBaseTracking(tableName, tableState);
    return tree;
  }

  private _getOrMaterializeIndex(
    tableName: string,
    indexName: string,
    fields: readonly string[],
  ): PersistentBTree<IndexKeyTuple, DocEntry> | null {
    if (indexName === "by_creation_time") {
      return this._getOrMaterializeByCreationTime(tableName);
    }
    const tableState = this._tables.get(tableName);
    if (tableState === undefined) {
      return null;
    }
    const indexMeta = getCompiledIndexMeta(this._schema, tableName, indexName);
    if (indexMeta === null) {
      const extractor = compileIndexExtractor(fields);
      return buildSortedIndexTree(tableState.byId, extractor, compareKeyTuples);
    }
    let tree = tableState.indexes?.get(indexMeta);
    if (tree !== undefined) {
      return tree;
    }
    const base = tableState.baseTable;
    const deltaIds = tableState.deltaIds;
    if (
      !tableState.shared &&
      base !== null &&
      deltaIds !== null &&
      base.byId.size >= 16 &&
      deltaIds.size <= base.byId.size >> 2
    ) {
      let baseTree = base.indexes?.get(indexMeta);
      if (baseTree === undefined) {
        baseTree = buildSortedIndexTree(
          base.byId,
          indexMeta.extractor,
          indexMeta.comparator,
        );
        baseTree.freeze();
        if (base.indexes === null) {
          base.indexes = new RawMap();
        }
        base.indexes.set(indexMeta, baseTree);
      }
      tree = applyDeltaToClonedIndex(
        baseTree,
        base.byId,
        tableState.byId,
        deltaIds,
        indexMeta.extractor,
        indexMeta.comparator,
      );
      if (tableState.indexes === null) {
        tableState.indexes = new RawMap();
      }
      tableState.indexes.set(indexMeta, tree);
      this._maybeClearBaseTracking(tableName, tableState);
      return tree;
    }
    tree = buildSortedIndexTree(
      tableState.byId,
      indexMeta.extractor,
      indexMeta.comparator,
    );
    if (tableState.shared) {
      tree.freeze();
    }
    if (tableState.indexes === null) {
      tableState.indexes = new RawMap();
    }
    tableState.indexes.set(indexMeta, tree);
    this._maybeClearBaseTracking(tableName, tableState);
    return tree;
  }

  private _getOrMaterializeSearchFilterIndex(
    tableName: string,
    fieldPath: string,
  ): PersistentBTree<IndexKeyTuple, DocEntry> | null {
    const tableState = this._tables.get(tableName);
    if (tableState === undefined) {
      return null;
    }
    let tree = tableState.searchFilterIndexes?.get(fieldPath);
    if (tree !== undefined) {
      return tree;
    }
    const extractor = compileIndexExtractor([fieldPath, "_id"]);
    tree = buildSortedIndexTree(tableState.byId, extractor, compareKeyTuples);
    if (tableState.shared) {
      tree.freeze();
    }
    if (tableState.searchFilterIndexes === null) {
      tableState.searchFilterIndexes = new RawMap();
    }
    tableState.searchFilterIndexes.set(fieldPath, tree);
    return tree;
  }

  private _hasUncommittedWritesForTable(tableName: string): boolean {
    for (let i = 0; i < this._txStack.length; i++) {
      const layer = this._txStack[i]!.layer;
      if (layer !== null && layer.tableMaps.has(tableName)) {
        return true;
      }
    }
    return false;
  }

  private _collectTableOverlay(tableName: string): {
    map: Map<DocumentId, DocEntry | null>;
    bucket: TableOverlayBucket | null;
    singleLayer: WriteLayer | null;
  } | null {
    let matchingLayers = 0;
    let lastLayer: WriteLayer | null = null;
    let lastBucket: TableOverlayBucket | null = null;
    for (let i = 0; i < this._txStack.length; i++) {
      const layer = this._txStack[i]!.layer;
      if (layer !== null) {
        const bucket = layer.tableMaps.get(tableName);
        if (bucket !== undefined) {
          matchingLayers += 1;
          lastLayer = layer;
          lastBucket = bucket;
        }
      }
    }
    if (matchingLayers === 0) {
      return null;
    }
    if (matchingLayers === 1) {
      return {
        map: lastBucket!.map,
        bucket: lastBucket!,
        singleLayer: lastLayer!,
      };
    }

    const overlay = new RawMap<DocumentId, DocEntry | null>();
    for (let i = 0; i < this._txStack.length; i++) {
      const layer = this._txStack[i]!.layer;
      if (layer === null) continue;
      const bucket = layer.tableMaps.get(tableName);
      if (bucket === undefined) continue;
      for (const [id, entry] of bucket.map) {
        overlay.set(id, entry);
      }
    }

    return {
      map: overlay,
      bucket: null,
      singleLayer: null,
    };
  }

  private _openOverlayStream(
    tableName: string,
    cacheKey: string,
    extractor: IndexKeyExtractor,
    comparator: IndexKeyComparator,
    overlayInfo: {
      map: Map<DocumentId, DocEntry | null>;
      bucket: TableOverlayBucket | null;
      singleLayer: WriteLayer | null;
    },
    lower: BTreeBound<IndexKeyTuple> | null,
    upper: BTreeBound<IndexKeyTuple> | null,
    order: QueryOrder,
  ): InternalEntryStream {
    const singleLayer = overlayInfo.singleLayer;
    if (
      singleLayer !== null &&
      overlayInfo.map.size > LAYER_INDEX_TREE_THRESHOLD
    ) {
      if (singleLayer.layerIndexTrees === null) {
        singleLayer.layerIndexTrees = new RawMap();
      }
      let tableTrees = singleLayer.layerIndexTrees.get(tableName);
      if (tableTrees === undefined) {
        tableTrees = new RawMap();
        singleLayer.layerIndexTrees.set(tableName, tableTrees);
      }
      let entry = tableTrees.get(cacheKey);
      if (entry === undefined) {
        let tree = new PersistentBTree<IndexKeyTuple, DocEntry>(comparator);
        for (const docEntry of overlayInfo.map.values()) {
          if (docEntry !== null) {
            tree = tree.set(extractor(docEntry.doc), docEntry);
          }
        }
        entry = { extractor, comparator, tree };
        tableTrees.set(cacheKey, entry);
      }
      return entry.tree.rangeSnapshot(lower, upper, order);
    }

    const matching: SortedOverlayEntry[] = [];
    for (const docEntry of overlayInfo.map.values()) {
      if (docEntry === null) {
        continue;
      }
      const key = extractor(docEntry.doc);
      if (keyInBounds(key, lower, upper, comparator)) {
        matching.push({ key, entry: docEntry });
      }
    }
    const orderMul = order === "asc" ? 1 : -1;
    matching.sort((a, b) => comparator(a.key, b.key) * orderMul);
    return new ArrayEntryStream(matching);
  }

  private _openMergedRangeStream(
    tableName: string,
    indexName: string,
    fields: readonly string[],
    committedTree: PersistentBTree<IndexKeyTuple, DocEntry> | null,
    lower: BTreeBound<IndexKeyTuple> | null,
    upper: BTreeBound<IndexKeyTuple> | null,
    order: QueryOrder,
  ): InternalEntryStream {
    if (isEmptyRange(lower, upper)) {
      return EMPTY_ENTRY_STREAM;
    }

    const overlayInfo = this._collectTableOverlay(tableName);

    if (overlayInfo === null) {
      if (committedTree === null) {
        return EMPTY_ENTRY_STREAM;
      }
      return committedTree.rangeSnapshot(lower, upper, order);
    }

    const extractor = this._getIndexExtractor(tableName, indexName, fields);
    const comparator = this._getIndexComparator(tableName, indexName);
    const overlayStream = this._openOverlayStream(
      tableName,
      indexName,
      extractor,
      comparator,
      overlayInfo,
      lower,
      upper,
      order,
    );

    if (committedTree === null) {
      return overlayStream;
    }

    return new MergedRangeStream(
      committedTree.rangeSnapshot(lower, upper, order),
      overlayStream,
      overlayInfo.map,
      overlayInfo.bucket,
      order === "asc" ? 1 : -1,
      comparator,
    );
  }

  private _openMergedByIdStream(
    tableName: string,
    lowerId: BTreeBound<DocumentId> | null,
    upperId: BTreeBound<DocumentId> | null,
    order: QueryOrder,
  ): InternalEntryStream {
    const lowerTuple: BTreeBound<IndexKeyTuple> | null =
      lowerId === null
        ? null
        : { key: [lowerId.key], inclusive: lowerId.inclusive };
    const upperTuple: BTreeBound<IndexKeyTuple> | null =
      upperId === null
        ? null
        : { key: [upperId.key], inclusive: upperId.inclusive };
    if (isEmptyRange(lowerTuple, upperTuple)) {
      return EMPTY_ENTRY_STREAM;
    }

    const byIdTree = this._tables.get(tableName)?.byId ?? null;
    const overlayInfo = this._collectTableOverlay(tableName);

    if (overlayInfo === null) {
      if (byIdTree === null) {
        return EMPTY_ENTRY_STREAM;
      }
      return new ByIdEntryStream(
        byIdTree.rangeSnapshot(lowerId, upperId, order),
      );
    }

    const extractor = this._getIndexExtractor(
      tableName,
      "by_id",
      BY_ID_INDEX_FIELDS,
    );
    const comparator = this._getIndexComparator(tableName, "by_id");
    const overlayStream = this._openOverlayStream(
      tableName,
      "by_id",
      extractor,
      comparator,
      overlayInfo,
      lowerTuple,
      upperTuple,
      order,
    );

    if (byIdTree === null) {
      return overlayStream;
    }

    return new MergedRangeStream(
      new ByIdEntryStream(byIdTree.rangeSnapshot(lowerId, upperId, order)),
      overlayStream,
      overlayInfo.map,
      overlayInfo.bucket,
      order === "asc" ? 1 : -1,
      BY_ID_COMPARATOR,
    );
  }

  private _resolveQueryPlan(
    query: QuerySpec,
    cursorLower: BTreeBound<IndexKeyTuple> | null,
    cursorUpper: BTreeBound<IndexKeyTuple> | null,
  ): {
    tableName: string;
    sourceType: "FullTableScan" | "IndexRange" | "Search";
    indexName: string | null;
    occIndexName: string;
    cursorFields: string[];
    order: QueryOrder;
    predLower: BTreeBound<IndexKeyTuple> | null;
    predUpper: BTreeBound<IndexKeyTuple> | null;
    filterFn: ((doc: StoredDocument) => boolean) | null;
    limit: number | null;
    stages: QueryPipelineStage[] | null;
    zeroLimit: boolean;
    sourceStream: InternalEntryStream;
  } {
    const { filterFn, limit, stages, zeroLimit } = parseQueryOperators(
      query.operators,
    );

    const source = query.source;
    switch (source.type) {
      case "FullTableScan": {
        const tableName = source.tableName;
        const order: QueryOrder = source.order ?? "asc";
        const cursorFields = BY_CREATION_TIME_INDEX_FIELDS;
        const committedTree = this._getOrMaterializeByCreationTime(tableName);
        const sourceStream = this._openMergedRangeStream(
          tableName,
          "by_creation_time",
          cursorFields,
          committedTree,
          cursorLower,
          cursorUpper,
          order,
        );
        return {
          tableName,
          sourceType: "FullTableScan",
          indexName: null,
          occIndexName: "by_creation_time",
          cursorFields,
          order,
          predLower: cursorLower,
          predUpper: cursorUpper,
          filterFn,
          limit,
          stages,
          zeroLimit,
          sourceStream,
        };
      }

      case "IndexRange": {
        const [tableName, indexName] = splitTableAndIndex(source.indexName);
        const order: QueryOrder = source.order ?? "asc";
        const fields = this.getIndexFields(tableName, indexName);

        validateIndexRangeExpression(source.range, fields);

        const { lower: rangeLower, upper: rangeUpper } = buildIndexRangeBounds(
          source.range,
          fields,
        );
        const effLower = maxLowerBound(rangeLower, cursorLower);
        const effUpper = minUpperBound(rangeUpper, cursorUpper);

        let sourceStream: InternalEntryStream;
        if (
          indexName === "by_id" &&
          (effLower === null || typeof effLower.key[0] === "string") &&
          (effUpper === null || typeof effUpper.key[0] === "string")
        ) {
          sourceStream = this._openMergedByIdStream(
            tableName,
            toStringBound(effLower),
            toStringBound(effUpper),
            order,
          );
        } else {
          const committedTree = this._getOrMaterializeIndex(
            tableName,
            indexName,
            fields,
          );
          sourceStream = this._openMergedRangeStream(
            tableName,
            indexName,
            fields,
            committedTree,
            effLower,
            effUpper,
            order,
          );
        }

        return {
          tableName,
          sourceType: "IndexRange",
          indexName,
          occIndexName: indexName,
          cursorFields: fields,
          order,
          predLower: effLower,
          predUpper: effUpper,
          filterFn,
          limit,
          stages,
          zeroLimit,
          sourceStream,
        };
      }

      case "Search": {
        const [tableName, indexName] = splitTableAndIndex(source.indexName);

        validateSearchIndex(
          this._schema?.tables ?? null,
          tableName,
          indexName,
          source.filters,
        );

        const cursorFields = BY_ID_INDEX_FIELDS;
        const order: QueryOrder = "asc";
        const eqFilter = source.filters.find((f) => f.type === "Eq");

        let candidateBaseStream: InternalEntryStream;
        if (eqFilter !== undefined) {
          const eqVal = decodeWireValue(eqFilter.value);
          const sfTree = this._getOrMaterializeSearchFilterIndex(
            tableName,
            eqFilter.fieldPath,
          );
          const lowerIdPart: IndexKeyElement =
            cursorLower !== null ? cursorLower.key[0]! : KEY_MIN_SENTINEL;
          const upperIdPart: IndexKeyElement =
            cursorUpper !== null ? cursorUpper.key[0]! : KEY_MAX_SENTINEL;
          const sfLower: BTreeBound<IndexKeyTuple> = {
            key: [eqVal, lowerIdPart],
            inclusive: cursorLower !== null ? cursorLower.inclusive : true,
          };
          const sfUpper: BTreeBound<IndexKeyTuple> = {
            key: [eqVal, upperIdPart],
            inclusive: cursorUpper !== null ? cursorUpper.inclusive : true,
          };
          candidateBaseStream = this._openMergedRangeStream(
            tableName,
            `__sf__:${eqFilter.fieldPath}`,
            [eqFilter.fieldPath, "_id"],
            sfTree,
            sfLower,
            sfUpper,
            "asc",
          );
        } else {
          candidateBaseStream = this._openMergedByIdStream(
            tableName,
            toStringBound(cursorLower),
            toStringBound(cursorUpper),
            "asc",
          );
        }

        const compiledSearchFilters = source.filters.map(compileSearchFilter);
        const filteredSearchStream = new SearchFilterStream(
          candidateBaseStream,
          compiledSearchFilters,
        );

        return {
          tableName,
          sourceType: "Search",
          indexName,
          occIndexName: "by_id",
          cursorFields,
          order,
          predLower: cursorLower,
          predUpper: cursorUpper,
          filterFn,
          limit,
          stages,
          zeroLimit,
          sourceStream: filteredSearchStream,
        };
      }
    }
  }

  openQueryStream(
    query: QuerySpec,
    profileOut?: QueryProfileEntry[],
    onRead?: (doc: StoredDocument, size: number) => void,
  ): QueryStreamCursor {
    const plan = this._resolveQueryPlan(query, null, null);
    const {
      tableName,
      sourceType,
      indexName,
      occIndexName,
      cursorFields,
      order,
      predLower,
      predUpper,
      filterFn,
      limit,
      stages,
      zeroLimit,
      sourceStream,
    } = plan;

    let profileEntry: QueryProfileEntry | null = null;
    if (profileOut !== undefined) {
      profileEntry = {
        componentPath: this._componentPath,
        tableName,
        sourceType,
        indexName,
        rowsScanned: 0,
        rowsReturned: 0,
        bytesRead: 0,
      };
      profileOut.push(profileEntry);
    }

    const effectiveZero = zeroLimit || (limit !== null && !(limit > 0));
    let occInterval: OccReadInterval | null = null;
    if (this._isRecordingOcc() && !effectiveZero) {
      occInterval = {
        componentPath: this._componentPath,
        tableName,
        indexName: occIndexName,
        fields: cursorFields,
        lower: toKeyBound(predLower),
        upper: toKeyBound(predUpper),
      };
      this._pushOccInterval(occInterval);
    }

    let scanned = 0;
    let returned = 0;
    let closed = false;
    let exhausted = false;
    let lastScannedKey: IndexKeyTuple | null = null;
    let lastDocSize = 0;
    const stageCounts =
      stages !== null ? new Array<number>(stages.length).fill(0) : null;

    const finalizeOcc = (): void => {
      if (occInterval === null || exhausted || lastScannedKey === null) {
        return;
      }
      const keyBound: BTreeBound<IndexKeyTuple> = {
        key: lastScannedKey,
        inclusive: true,
      };
      if (order === "asc") {
        occInterval.upper = toKeyBound(minUpperBound(predUpper, keyBound));
      } else {
        occInterval.lower = toKeyBound(maxLowerBound(predLower, keyBound));
      }
    };

    const isSearch = sourceType === "Search";

    return {
      get lastDocSize(): number {
        return lastDocSize;
      },
      next(): { value: StoredDocument | null; done: boolean } {
        if (closed) {
          lastDocSize = 0;
          return { value: null, done: true };
        }
        if (effectiveZero) {
          closed = true;
          lastDocSize = 0;
          sourceStream.close();
          return { value: null, done: true };
        }
        if (stages !== null && stageCounts !== null) {
          while (true) {
            let stageExhausted = false;
            for (let s = 0; s < stages.length; s++) {
              const st = stages[s]!;
              if (st.limit !== null && stageCounts[s]! >= st.limit) {
                stageExhausted = true;
                break;
              }
            }
            if (stageExhausted) {
              break;
            }
            if (isSearch) {
              checkSearchCandidateLimit(query.source, scanned);
            }
            let docEntry: DocEntry | null;
            if (occInterval !== null) {
              const entry = sourceStream.nextEntry();
              if (entry === null) {
                exhausted = true;
                closed = true;
                lastDocSize = 0;
                sourceStream.close();
                return { value: null, done: true };
              }
              lastScannedKey = entry[0];
              docEntry = entry[1];
            } else {
              docEntry = sourceStream.nextDoc();
              if (docEntry === null) {
                exhausted = true;
                closed = true;
                lastDocSize = 0;
                sourceStream.close();
                return { value: null, done: true };
              }
            }
            scanned += 1;
            onRead?.(docEntry.doc, docEntry.size);
            if (profileEntry !== null) {
              profileEntry.rowsScanned += 1;
              profileEntry.bytesRead += docEntry.size;
            }
            let passedAll = true;
            for (let s = 0; s < stages.length; s++) {
              const st = stages[s]!;
              if (st.filterFn !== null && !st.filterFn(docEntry.doc)) {
                passedAll = false;
                break;
              }
              stageCounts[s] = stageCounts[s]! + 1;
            }
            if (passedAll) {
              returned += 1;
              if (profileEntry !== null) {
                profileEntry.rowsReturned += 1;
              }
              lastDocSize = docEntry.size;
              return { value: cloneDocEntry(docEntry), done: false };
            }
          }
          closed = true;
          lastDocSize = 0;
          finalizeOcc();
          sourceStream.close();
          return { value: null, done: true };
        }
        while (limit === null || returned < limit) {
          if (isSearch) {
            checkSearchCandidateLimit(query.source, scanned);
          }
          let docEntry: DocEntry | null;
          if (occInterval !== null) {
            const entry = sourceStream.nextEntry();
            if (entry === null) {
              exhausted = true;
              closed = true;
              lastDocSize = 0;
              sourceStream.close();
              return { value: null, done: true };
            }
            lastScannedKey = entry[0];
            docEntry = entry[1];
          } else {
            docEntry = sourceStream.nextDoc();
            if (docEntry === null) {
              exhausted = true;
              closed = true;
              lastDocSize = 0;
              sourceStream.close();
              return { value: null, done: true };
            }
          }
          scanned += 1;
          onRead?.(docEntry.doc, docEntry.size);
          if (profileEntry !== null) {
            profileEntry.rowsScanned += 1;
            profileEntry.bytesRead += docEntry.size;
          }
          if (filterFn === null || filterFn(docEntry.doc)) {
            returned += 1;
            if (profileEntry !== null) {
              profileEntry.rowsReturned += 1;
            }
            lastDocSize = docEntry.size;
            return { value: cloneDocEntry(docEntry), done: false };
          }
        }
        closed = true;
        lastDocSize = 0;
        finalizeOcc();
        sourceStream.close();
        return { value: null, done: true };
      },
      close(): void {
        if (!closed) {
          closed = true;
          finalizeOcc();
          sourceStream.close();
        }
      },
    };
  }

  private _prepareUnfilteredFastSeek(query: QuerySpec): {
    tableName: string;
    sourceType: "FullTableScan" | "IndexRange";
    indexName: string | null;
    occIndexName: string;
    fields: string[];
    order: QueryOrder;
    lower: BTreeBound<IndexKeyTuple> | null;
    upper: BTreeBound<IndexKeyTuple> | null;
    limit: number | null;
    useByIdTree: boolean;
  } | null {
    let limit: number | null = null;
    for (let i = 0; i < query.operators.length; i++) {
      const op = query.operators[i]!;
      if ("filter" in op) {
        return null;
      }
      if ("limit" in op) {
        limit = tightenLimit(limit, op.limit);
      }
    }

    const source = query.source;
    if (source.type === "Search") {
      return null;
    }

    if (source.type === "FullTableScan") {
      if (this._hasUncommittedWritesForTable(source.tableName)) {
        return null;
      }
      return {
        tableName: source.tableName,
        sourceType: "FullTableScan",
        indexName: null,
        occIndexName: "by_creation_time",
        fields: BY_CREATION_TIME_INDEX_FIELDS,
        order: source.order ?? "asc",
        lower: null,
        upper: null,
        limit,
        useByIdTree: false,
      };
    }

    const [tableName, indexName] = splitTableAndIndex(source.indexName);
    if (this._hasUncommittedWritesForTable(tableName)) {
      return null;
    }
    const fields = this.getIndexFields(tableName, indexName);
    validateIndexRangeExpression(source.range, fields);
    const { lower, upper } = buildIndexRangeBounds(source.range, fields);
    const useByIdTree =
      indexName === "by_id" &&
      (lower === null || typeof lower.key[0] === "string") &&
      (upper === null || typeof upper.key[0] === "string");
    return {
      tableName,
      sourceType: "IndexRange",
      indexName,
      occIndexName: indexName,
      fields,
      order: source.order ?? "asc",
      lower,
      upper,
      limit,
      useByIdTree,
    };
  }

  private _recordFastSeekOcc(
    tableName: string,
    indexName: string,
    fields: string[],
    order: QueryOrder,
    lower: BTreeBound<IndexKeyTuple> | null,
    upper: BTreeBound<IndexKeyTuple> | null,
    stopKey: IndexKeyTuple | null,
  ): void {
    if (!this._isRecordingOcc()) {
      return;
    }
    let effLower = lower;
    let effUpper = upper;
    if (stopKey !== null) {
      const keyBound: BTreeBound<IndexKeyTuple> = {
        key: stopKey,
        inclusive: true,
      };
      if (order === "asc") {
        effUpper = minUpperBound(upper, keyBound);
      } else {
        effLower = maxLowerBound(lower, keyBound);
      }
    }
    this._pushOccInterval({
      componentPath: this._componentPath,
      tableName,
      indexName,
      fields,
      lower: toKeyBound(effLower),
      upper: toKeyBound(effUpper),
    });
  }

  collect(
    query: QuerySpec,
    profileOut?: QueryProfileEntry[],
    onRead?: (doc: StoredDocument, size: number) => void,
    maxDocsRead?: number,
  ): StoredDocument[] {
    const source = query.source;
    if (source.type !== "Search") {
      const tableName =
        source.type === "FullTableScan"
          ? source.tableName
          : splitTableAndIndex(source.indexName)[0];
      if (!this._hasUncommittedWritesForTable(tableName)) {
        const parsedOps = parseQueryOperators(query.operators);
        if (parsedOps.stages === null) {
          const { filterFn, limit, zeroLimit } = parsedOps;

          let sourceType: "FullTableScan" | "IndexRange";
          let indexName: string | null;
          let occIndexName: string;
          let fields: string[];
          let order: QueryOrder;
          let lower: BTreeBound<IndexKeyTuple> | null;
          let upper: BTreeBound<IndexKeyTuple> | null;
          let useByIdTree = false;

          if (source.type === "FullTableScan") {
            sourceType = "FullTableScan";
            indexName = null;
            occIndexName = "by_creation_time";
            fields = BY_CREATION_TIME_INDEX_FIELDS;
            order = source.order ?? "asc";
            lower = null;
            upper = null;
          } else {
            sourceType = "IndexRange";
            indexName = splitTableAndIndex(source.indexName)[1];
            occIndexName = indexName;
            fields = this.getIndexFields(tableName, indexName);
            validateIndexRangeExpression(source.range, fields);
            const bounds = buildIndexRangeBounds(source.range, fields);
            lower = bounds.lower;
            upper = bounds.upper;
            order = source.order ?? "asc";
            useByIdTree =
              indexName === "by_id" &&
              (lower === null || typeof lower.key[0] === "string") &&
              (upper === null || typeof upper.key[0] === "string");
          }

          let profileEntry: QueryProfileEntry | null = null;
          if (profileOut !== undefined) {
            profileEntry = {
              componentPath: this._componentPath,
              tableName,
              sourceType,
              indexName,
              rowsScanned: 0,
              rowsReturned: 0,
              bytesRead: 0,
            };
            profileOut.push(profileEntry);
          }

          if (zeroLimit || (limit !== null && !(limit > 0))) {
            return [];
          }

          const out: StoredDocument[] = [];
          const recordOcc = this._isRecordingOcc();
          let scanned = 0;
          let returned = 0;
          let lastScannedKey: IndexKeyTuple | null = null;
          let exhausted = false;

          try {
            if (isEmptyRange(lower, upper)) {
              exhausted = true;
            } else if (useByIdTree) {
              const byId = this._tables.get(tableName)?.byId;
              if (byId === undefined) {
                exhausted = true;
              } else {
                exhausted = byId.forEachRange(
                  toStringBound(lower),
                  toStringBound(upper),
                  order,
                  (id, entry) => {
                    if (recordOcc) {
                      lastScannedKey = [id];
                    }
                    scanned += 1;
                    onRead?.(entry.doc, entry.size);
                    if (profileEntry !== null) {
                      profileEntry.rowsScanned += 1;
                      profileEntry.bytesRead += entry.size;
                    }
                    if (filterFn === null || filterFn(entry.doc)) {
                      returned += 1;
                      if (profileEntry !== null) {
                        profileEntry.rowsReturned += 1;
                      }
                      out.push(cloneDocEntry(entry));
                      if (limit !== null && !(returned < limit)) {
                        return false;
                      }
                    }
                    if (maxDocsRead !== undefined && scanned >= maxDocsRead) {
                      return false;
                    }
                    return true;
                  },
                );
              }
            } else {
              const tree = this._getOrMaterializeIndex(
                tableName,
                occIndexName,
                fields,
              );
              if (tree === null) {
                exhausted = true;
              } else {
                exhausted = tree.forEachRange(
                  lower,
                  upper,
                  order,
                  (key, entry) => {
                    if (recordOcc) {
                      lastScannedKey = key;
                    }
                    scanned += 1;
                    onRead?.(entry.doc, entry.size);
                    if (profileEntry !== null) {
                      profileEntry.rowsScanned += 1;
                      profileEntry.bytesRead += entry.size;
                    }
                    if (filterFn === null || filterFn(entry.doc)) {
                      returned += 1;
                      if (profileEntry !== null) {
                        profileEntry.rowsReturned += 1;
                      }
                      out.push(cloneDocEntry(entry));
                      if (limit !== null && !(returned < limit)) {
                        return false;
                      }
                    }
                    if (maxDocsRead !== undefined && scanned >= maxDocsRead) {
                      return false;
                    }
                    return true;
                  },
                );
              }
            }
            return out;
          } finally {
            if (recordOcc) {
              this._recordFastSeekOcc(
                tableName,
                occIndexName,
                fields,
                order,
                lower,
                upper,
                exhausted ? null : lastScannedKey,
              );
            }
          }
        }
      }
    }

    const cursor = this.openQueryStream(query, profileOut, onRead);
    const out: StoredDocument[] = [];
    try {
      while (true) {
        const { value, done } = cursor.next();
        if (done) {
          return out;
        }
        if (value !== null) {
          out.push(value);
        }
      }
    } finally {
      cursor.close();
    }
  }

  first(
    query: QuerySpec,
    profileOut?: QueryProfileEntry[],
    onRead?: (doc: StoredDocument, size: number) => void,
  ): StoredDocument | null {
    const fast = this._prepareUnfilteredFastSeek(query);
    if (fast !== null) {
      if (fast.limit !== null && !(fast.limit > 0)) {
        if (profileOut !== undefined) {
          profileOut.push({
            componentPath: this._componentPath,
            tableName: fast.tableName,
            sourceType: fast.sourceType,
            indexName: fast.indexName,
            rowsScanned: 0,
            rowsReturned: 0,
            bytesRead: 0,
          });
        }
        this._lastReadSize = 0;
        return null;
      }

      let entryKey: IndexKeyTuple | null = null;
      let docEntry: DocEntry | null = null;
      if (!isEmptyRange(fast.lower, fast.upper)) {
        if (fast.useByIdTree) {
          const byId = this._tables.get(fast.tableName)?.byId ?? null;
          const found =
            byId !== null
              ? byId.seekFirst(
                  toStringBound(fast.lower),
                  toStringBound(fast.upper),
                  fast.order,
                )
              : null;
          if (found !== null) {
            entryKey = [found[0]];
            docEntry = found[1];
          }
        } else {
          const tree = this._getOrMaterializeIndex(
            fast.tableName,
            fast.occIndexName,
            fast.fields,
          );
          const found =
            tree !== null
              ? tree.seekFirst(fast.lower, fast.upper, fast.order)
              : null;
          if (found !== null) {
            entryKey = found[0];
            docEntry = found[1];
          }
        }
      }

      let profileEntry: QueryProfileEntry | null = null;
      if (profileOut !== undefined) {
        profileEntry = {
          componentPath: this._componentPath,
          tableName: fast.tableName,
          sourceType: fast.sourceType,
          indexName: fast.indexName,
          rowsScanned: 0,
          rowsReturned: 0,
          bytesRead: 0,
        };
        profileOut.push(profileEntry);
      }
      this._recordFastSeekOcc(
        fast.tableName,
        fast.occIndexName,
        fast.fields,
        fast.order,
        fast.lower,
        fast.upper,
        entryKey,
      );
      if (docEntry === null) {
        this._lastReadSize = 0;
        return null;
      }
      onRead?.(docEntry.doc, docEntry.size);
      if (profileEntry !== null) {
        profileEntry.rowsScanned = 1;
        profileEntry.rowsReturned = 1;
        profileEntry.bytesRead = docEntry.size;
      }
      this._lastReadSize = docEntry.size;
      return cloneDocEntry(docEntry);
    }

    const cursor = this.openQueryStream(query, profileOut, onRead);
    try {
      const step = cursor.next();
      if (step.done || step.value === null) {
        this._lastReadSize = 0;
        return null;
      }
      this._lastReadSize = cursor.lastDocSize;
      return step.value;
    } finally {
      cursor.close();
    }
  }

  unique(
    query: QuerySpec,
    profileOut?: QueryProfileEntry[],
    onRead?: (doc: StoredDocument, size: number) => void,
  ): StoredDocument | null {
    const parsedOps = parseQueryOperators(query.operators);
    if (
      !parsedOps.zeroLimit &&
      parsedOps.stages === null &&
      parsedOps.limit === 1
    ) {
      return this.first(query, profileOut, onRead);
    }

    const source = query.source;
    const tableNameForError =
      source.type === "FullTableScan"
        ? source.tableName
        : splitTableAndIndex(source.indexName)[0];

    const fast = this._prepareUnfilteredFastSeek(query);
    if (fast !== null) {
      if (fast.limit !== null && !(fast.limit > 0)) {
        if (profileOut !== undefined) {
          profileOut.push({
            componentPath: this._componentPath,
            tableName: fast.tableName,
            sourceType: fast.sourceType,
            indexName: fast.indexName,
            rowsScanned: 0,
            rowsReturned: 0,
            bytesRead: 0,
          });
        }
        this._lastReadSize = 0;
        return null;
      }

      let entry1: DocEntry | null = null;
      let entry2: DocEntry | null = null;
      let key2: IndexKeyTuple | null = null;
      if (!isEmptyRange(fast.lower, fast.upper)) {
        if (fast.useByIdTree) {
          const byId = this._tables.get(fast.tableName)?.byId ?? null;
          const pair =
            byId !== null
              ? byId.seekFirstTwo(
                  toStringBound(fast.lower),
                  toStringBound(fast.upper),
                  fast.order,
                )
              : null;
          if (pair !== null) {
            entry1 = pair.first[1];
            if (pair.second !== null) {
              key2 = [pair.second[0]];
              entry2 = pair.second[1];
            }
          }
        } else {
          const tree = this._getOrMaterializeIndex(
            fast.tableName,
            fast.occIndexName,
            fast.fields,
          );
          const pair =
            tree !== null
              ? tree.seekFirstTwo(fast.lower, fast.upper, fast.order)
              : null;
          if (pair !== null) {
            entry1 = pair.first[1];
            if (pair.second !== null) {
              key2 = pair.second[0];
              entry2 = pair.second[1];
            }
          }
        }
      }

      let profileEntry: QueryProfileEntry | null = null;
      if (profileOut !== undefined) {
        profileEntry = {
          componentPath: this._componentPath,
          tableName: fast.tableName,
          sourceType: fast.sourceType,
          indexName: fast.indexName,
          rowsScanned: 0,
          rowsReturned: 0,
          bytesRead: 0,
        };
        profileOut.push(profileEntry);
      }
      this._recordFastSeekOcc(
        fast.tableName,
        fast.occIndexName,
        fast.fields,
        fast.order,
        fast.lower,
        fast.upper,
        key2,
      );
      if (entry1 === null) {
        this._lastReadSize = 0;
        return null;
      }
      onRead?.(entry1.doc, entry1.size);
      if (profileEntry !== null) {
        profileEntry.rowsScanned = 1;
        profileEntry.rowsReturned = 1;
        profileEntry.bytesRead = entry1.size;
      }
      if (entry2 !== null) {
        onRead?.(entry2.doc, entry2.size);
        if (profileEntry !== null) {
          profileEntry.rowsScanned = 2;
          profileEntry.rowsReturned = 2;
          profileEntry.bytesRead += entry2.size;
        }
        throw new Error(
          `unique() query returned more than one result from table ${tableNameForError}:\n [${entry1.doc._id}, ${entry2.doc._id}, ...]`,
        );
      }
      this._lastReadSize = entry1.size;
      return cloneDocEntry(entry1);
    }

    const cursor = this.openQueryStream(query, profileOut, onRead);
    try {
      const firstStep = cursor.next();
      if (firstStep.done || firstStep.value === null) {
        this._lastReadSize = 0;
        return null;
      }
      const firstSize = cursor.lastDocSize;
      const secondStep = cursor.next();
      if (!secondStep.done && secondStep.value !== null) {
        throw new Error(
          `unique() query returned more than one result from table ${tableNameForError}:\n [${firstStep.value._id}, ${secondStep.value._id}, ...]`,
        );
      }
      this._lastReadSize = firstSize;
      return firstStep.value;
    } finally {
      cursor.close();
    }
  }

  startQuery(open: () => QueryStreamCursor): number {
    const id = this._nextQueryId;
    this._nextQueryId += 1;
    if (this._queryResults === null) {
      this._queryResults = new RawMap();
    }
    this._queryResults.set(id, open);
    return id;
  }

  queryNext(queryId: number): { value: StoredDocument | null; done: boolean } {
    const queryResults = this._queryResults;
    let cursor = queryResults?.get(queryId);
    if (cursor === undefined) {
      throw new Error("Bad queryId");
    }
    if (typeof cursor === "function") {
      try {
        cursor = cursor();
      } catch (err) {
        queryResults!.delete(queryId);
        throw err;
      }
      queryResults!.set(queryId, cursor);
    }
    const res = cursor.next();
    this._lastReadSize = cursor.lastDocSize;
    return res;
  }

  queryCleanup(queryId: number): void {
    const queryResults = this._queryResults;
    if (queryResults === null) {
      return;
    }
    const cursor = queryResults.get(queryId);
    if (cursor !== undefined) {
      if (typeof cursor !== "function") {
        cursor.close();
      }
      queryResults.delete(queryId);
    }
  }

  clearQueryResults(): void {
    const queryResults = this._queryResults;
    if (queryResults === null || queryResults.size === 0) {
      return;
    }
    for (const cursor of queryResults.values()) {
      if (typeof cursor !== "function") {
        cursor.close();
      }
    }
    queryResults.clear();
  }

  count(query: QuerySpec, profileOut?: QueryProfileEntry[]): number {
    const source = query.source;

    if (
      source.type === "FullTableScan" &&
      query.operators.length === 0 &&
      !this._hasUncommittedWritesForTable(source.tableName)
    ) {
      const tableState = this._tables.get(source.tableName);
      const total = tableState !== undefined ? tableState.byId.size : 0;
      if (this._isRecordingOcc()) {
        this._pushOccInterval({
          componentPath: this._componentPath,
          tableName: source.tableName,
          indexName: "by_creation_time",
          fields: BY_CREATION_TIME_INDEX_FIELDS,
          lower: null,
          upper: null,
        });
      }
      if (profileOut !== undefined) {
        profileOut.push({
          componentPath: this._componentPath,
          tableName: source.tableName,
          sourceType: "FullTableScan",
          indexName: null,
          rowsScanned: total,
          rowsReturned: total,
          bytesRead: 0,
        });
      }
      return total;
    }

    if (source.type === "IndexRange" && query.operators.length === 0) {
      const [tableName, indexName] = splitTableAndIndex(source.indexName);
      if (!this._hasUncommittedWritesForTable(tableName)) {
        const fields = this.getIndexFields(tableName, indexName);
        validateIndexRangeExpression(source.range, fields);
        const { lower, upper } = buildIndexRangeBounds(source.range, fields);
        let total: number;
        if (
          indexName === "by_id" &&
          (lower === null || typeof lower.key[0] === "string") &&
          (upper === null || typeof upper.key[0] === "string")
        ) {
          const byId = this._tables.get(tableName)?.byId ?? null;
          total =
            byId !== null
              ? byId.countRange(toStringBound(lower), toStringBound(upper))
              : 0;
        } else {
          const tree = this._getOrMaterializeIndex(
            tableName,
            indexName,
            fields,
          );
          total = tree !== null ? tree.countRange(lower, upper) : 0;
        }
        if (this._isRecordingOcc()) {
          this._pushOccInterval({
            componentPath: this._componentPath,
            tableName,
            indexName,
            fields,
            lower: toKeyBound(lower),
            upper: toKeyBound(upper),
          });
        }
        if (profileOut !== undefined) {
          profileOut.push({
            componentPath: this._componentPath,
            tableName,
            sourceType: "IndexRange",
            indexName,
            rowsScanned: total,
            rowsReturned: total,
            bytesRead: 0,
          });
        }
        return total;
      }
    }

    const profileStart = profileOut !== undefined ? profileOut.length : -1;
    const cursor = this.openQueryStream(query, profileOut);
    let total = 0;
    try {
      while (true) {
        const step = cursor.next();
        if (step.done) {
          break;
        }
        total += 1;
      }
    } finally {
      cursor.close();
      if (profileOut !== undefined && profileStart < profileOut.length) {
        profileOut[profileStart]!.bytesRead = 0;
      }
    }
    return total;
  }

  paginate(
    {
      query,
      cursor,
      endCursor,
      pageSize,
      maximumRowsRead,
      maximumBytesRead,
      onRead,
    }: PaginateArgs,
    profileOut?: QueryProfileEntry[],
  ): PaginateResult {
    const startCursorKeys =
      cursor !== null && cursor !== "_end_cursor" ? parseCursor(cursor) : null;
    const hasEndBoundary = Boolean(endCursor && endCursor !== "_end_cursor");
    const endCursorKeys = hasEndBoundary ? parseCursor(endCursor) : null;

    const order: QueryOrder =
      query.source.type === "Search" ? "asc" : (query.source.order ?? "asc");

    let cursorLower: BTreeBound<IndexKeyTuple> | null = null;
    let cursorUpper: BTreeBound<IndexKeyTuple> | null = null;

    if (order === "asc") {
      if (startCursorKeys !== null) {
        cursorLower = { key: startCursorKeys, inclusive: false };
      }
      if (endCursorKeys !== null) {
        cursorUpper = { key: endCursorKeys, inclusive: true };
      }
    } else {
      if (startCursorKeys !== null) {
        cursorUpper = { key: startCursorKeys, inclusive: false };
      }
      if (endCursorKeys !== null) {
        cursorLower = { key: endCursorKeys, inclusive: true };
      }
    }

    const plan = this._resolveQueryPlan(query, cursorLower, cursorUpper);

    if (cursor === "_end_cursor") {
      plan.sourceStream.close();
      if (profileOut !== undefined) {
        profileOut.push({
          componentPath: this._componentPath,
          tableName: plan.tableName,
          sourceType: plan.sourceType,
          indexName: plan.indexName,
          rowsScanned: 0,
          rowsReturned: 0,
          bytesRead: 0,
        });
      }
      return {
        page: [],
        isDone: true,
        continueCursor: "_end_cursor",
        splitCursor: null,
        pageStatus: null,
      };
    }

    const {
      tableName,
      sourceType,
      indexName,
      occIndexName,
      cursorFields,
      predLower,
      predUpper,
      filterFn,
      sourceStream,
    } = plan;

    let profileEntry: QueryProfileEntry | null = null;
    if (profileOut !== undefined) {
      profileEntry = {
        componentPath: this._componentPath,
        tableName,
        sourceType,
        indexName,
        rowsScanned: 0,
        rowsReturned: 0,
        bytesRead: 0,
      };
      profileOut.push(profileEntry);
    }

    let occInterval: OccReadInterval | null = null;
    if (this._isRecordingOcc()) {
      occInterval = {
        componentPath: this._componentPath,
        tableName,
        indexName: occIndexName,
        fields: cursorFields,
        lower: toKeyBound(predLower),
        upper: toKeyBound(predUpper),
      };
      this._pushOccInterval(occInterval);
    }

    const page: StoredDocument[] = [];
    let isDone = false;
    let needContinueCursor = false;
    let continueCursor = "_end_cursor";
    let splitCursor: string | null = null;
    let pageStatus: "SplitRecommended" | "SplitRequired" | null = null;
    let rowsRead = 0;
    let bytesRead = 0;
    let stoppedAtLimit = false;
    let lastScannedKey: IndexKeyTuple | null = null;
    let occEndKey: IndexKeyTuple | null = null;
    const scannedKeys: IndexKeyTuple[] = [];
    const orderMul = order === "asc" ? 1 : -1;

    let current = sourceStream.nextEntry();

    try {
      while (current !== null) {
        const key = current[0];
        const docEntry = current[1];
        const doc = docEntry.doc;

        if (sourceType === "Search") {
          checkSearchCandidateLimit(query.source, rowsRead);
        }

        const docSize = docEntry.size;
        onRead?.(doc, docSize);
        rowsRead += 1;
        bytesRead += docSize;
        lastScannedKey = key;
        scannedKeys.push(key);
        if (profileEntry !== null) {
          profileEntry.rowsScanned += 1;
          profileEntry.bytesRead += docSize;
        }

        if (filterFn === null || filterFn(doc)) {
          page.push(cloneDocEntry(docEntry));
          if (profileEntry !== null) {
            profileEntry.rowsReturned += 1;
          }
        }

        if (
          hasEndBoundary &&
          endCursorKeys !== null &&
          compareKeyTuples(key, endCursorKeys) * orderMul === 0
        ) {
          needContinueCursor = true;
          break;
        }

        if (
          !endCursor &&
          ((maximumRowsRead && rowsRead >= maximumRowsRead) ||
            (maximumBytesRead && bytesRead >= maximumBytesRead))
        ) {
          pageStatus = "SplitRequired";
          needContinueCursor = true;
          stoppedAtLimit = true;
          break;
        }

        const nextEntry = sourceStream.nextEntry();

        if (!endCursor && page.length >= pageSize) {
          stoppedAtLimit = true;
          if (nextEntry !== null) {
            needContinueCursor = true;
            occEndKey = nextEntry[0];
          }
          break;
        }

        current = nextEntry;
      }

      if (!stoppedAtLimit && sourceType === "Search") {
        checkSearchCandidateLimit(query.source, rowsRead);
      }
    } finally {
      sourceStream.close();
    }

    if (hasEndBoundary) {
      continueCursor = endCursor!;
    } else if (needContinueCursor && scannedKeys.length > 0) {
      continueCursor = encodeCursorFromKey(
        scannedKeys[scannedKeys.length - 1]!,
      );
    }

    if (continueCursor === "_end_cursor") {
      isDone = true;
    }

    const occBoundKey = occEndKey ?? lastScannedKey;
    if (
      occInterval !== null &&
      !isDone &&
      !hasEndBoundary &&
      occBoundKey !== null
    ) {
      const bound: BTreeBound<IndexKeyTuple> = {
        key: occBoundKey,
        inclusive: true,
      };
      if (order === "asc") {
        occInterval.upper = toKeyBound(minUpperBound(predUpper, bound));
      } else {
        occInterval.lower = toKeyBound(maxLowerBound(predLower, bound));
      }
    }

    if (pageStatus === "SplitRequired" && scannedKeys.length >= 2) {
      const midIdx = Math.floor((scannedKeys.length - 1) / 2);
      splitCursor = encodeCursorFromKey(scannedKeys[midIdx]!);
    } else if (
      pageStatus === null &&
      rowsRead > pageSize + 1 &&
      scannedKeys.length >= 2
    ) {
      pageStatus = "SplitRecommended";
      const midIdx = Math.floor((scannedKeys.length - 1) / 2);
      splitCursor = encodeCursorFromKey(scannedKeys[midIdx]!);
    }

    return {
      page,
      isDone,
      continueCursor,
      splitCursor,
      pageStatus,
    };
  }

  vectorSearch(
    tableAndIndexName: string,
    vector: number[],
    expressions: VectorFilterExpr | VectorFilterExpr[] | null,
    limit: number,
  ): VectorSearchResult[] {
    const [tableName, indexName] = splitTableAndIndex(tableAndIndexName);

    const stream = this._openMergedByIdStream(tableName, null, null, "asc");
    const docsIter: Iterable<StoredDocument> = {
      [Symbol.iterator](): Iterator<StoredDocument> {
        return {
          next(): IteratorResult<StoredDocument> {
            const entry = stream.nextDoc();
            if (entry === null) {
              stream.close();
              return { value: undefined, done: true };
            }
            return { value: entry.doc, done: false };
          },
          return(): IteratorResult<StoredDocument> {
            stream.close();
            return { value: undefined, done: true };
          },
        };
      },
    };

    try {
      return evaluateVectorSearch(
        docsIter,
        this._schema?.tables ?? null,
        tableName,
        indexName,
        vector,
        expressions,
        limit,
      );
    } finally {
      stream.close();
    }
  }

  consumeOccReadIntervals(): OccReadInterval[] {
    const intervals = this._occReadIntervals;
    this._occReadIntervals = null;
    return intervals ?? [];
  }

  snapshot(): ComponentDbSnapshot {
    for (const tableState of this._tables.values()) {
      freezeTableState(tableState);
    }
    this._tablesShared = true;
    if (this._storage !== EMPTY_STORAGE_BTREE && !this._storageShared) {
      this._storage.freeze();
    }
    this._storageShared = true;
    if (this._nextDocIds !== null) {
      this._nextDocIdsShared = true;
    }
    const state: DatabaseSnapshotState = {
      tables: this._tables,
      storage: this._storage,
      nextDocIds: this._nextDocIds,
      lastCreationTime: this._lastCreationTime,
    };
    return {
      componentPath: this._componentPath,
      schema: this._schemaDef,
      state,
    };
  }

  restore(snapshot: ComponentDbSnapshot): void {
    if (snapshot.componentPath !== this._componentPath) {
      throw new Error(
        `Cannot restore snapshot for component "${snapshot.componentPath}" ` +
          `into component "${this._componentPath}"`,
      );
    }
    if (snapshot.schema !== this._schemaDef) {
      this._schemaDef = snapshot.schema;
      this._schema = exportSchemaTables(snapshot.schema);
    }
    const state = snapshot.state;
    this._tables = state.tables;
    this._tablesShared = true;
    this._storage = state.storage;
    this._storageShared = true;
    this._nextDocIds = state.nextDocIds;
    this._nextDocIdsShared = state.nextDocIds !== null;
    this._lastCreationTime = state.lastCreationTime;
    this._txStack = [];
    this.clearQueryResults();
    this._occRecording = false;
    this._occReadIntervals = null;
  }

  fork(): PersistentDatabase {
    return PersistentDatabase.fromSnapshot(this.snapshot());
  }
}
