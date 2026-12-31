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
  RawMath,
  RawSet,
  hasEnumerableObjectProtoKeys,
  rawAssign,
  rawGetPrototypeOf,
  rawHasOwn,
  rawKeys,
  rawObjectIs,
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
  OVERFLOW_CLONE_SLOT,
  buildCanonicalDocument,
  buildDocEntry,
  cloneBuildDocTemplateSharded,
  cloneDocEntry,
  cloneDocObjectSharded,
  compareKeyTuples,
  compareStrings,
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
  packSizeAndSlot,
  resolveKeyShapeFromKeys,
  setOwnProp,
  sortKeys,
  substituteCommitTsEntry,
  tableNameFromId,
  unpackEntrySize,
  unpackEntrySlot,
  utf8ByteLength,
  type IndexKeyElement,
  type KeyShape,
} from "./values.js";

const LAYER_INDEX_TREE_THRESHOLD = 16;
const PREFIX_BUCKET_MIN_ROWS = 32;
const OVERLAY_BYPASS_MAX_ENTRIES = 8;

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
  docSlot: number;
  nestedKeys: readonly string[] | null;
} = { doc: null, size: 0, docSlot: OVERFLOW_CLONE_SLOT, nestedKeys: null };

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

function stableMergeSortByFloat64(
  idxs: Int32Array,
  nums: Float64Array,
  tmpIdx: Int32Array,
  tmpNum: Float64Array,
  len: number,
): void {
  const RUN = 16;
  for (let start = 0; start < len; start += RUN) {
    const end = start + RUN < len ? start + RUN : len;
    for (let i = start + 1; i < end; i++) {
      const v = nums[i]!;
      const id = idxs[i]!;
      let j = i - 1;
      while (j >= start && nums[j]! > v) {
        nums[j + 1] = nums[j]!;
        idxs[j + 1] = idxs[j]!;
        j--;
      }
      nums[j + 1] = v;
      idxs[j + 1] = id;
    }
  }
  let srcIdx = idxs;
  let srcNum = nums;
  let dstIdx = tmpIdx;
  let dstNum = tmpNum;
  for (let width = RUN; width < len; width <<= 1) {
    for (let left = 0; left < len; left += width << 1) {
      const mid = left + width < len ? left + width : len;
      const right = left + (width << 1) < len ? left + (width << 1) : len;
      let i = left;
      let j = mid;
      let k = left;
      while (i < mid && j < right) {
        if (srcNum[i]! <= srcNum[j]!) {
          dstNum[k] = srcNum[i]!;
          dstIdx[k] = srcIdx[i]!;
          i++;
        } else {
          dstNum[k] = srcNum[j]!;
          dstIdx[k] = srcIdx[j]!;
          j++;
        }
        k++;
      }
      while (i < mid) {
        dstNum[k] = srcNum[i]!;
        dstIdx[k] = srcIdx[i]!;
        i++;
        k++;
      }
      while (j < right) {
        dstNum[k] = srcNum[j]!;
        dstIdx[k] = srcIdx[j]!;
        j++;
        k++;
      }
    }
    const swapIdx = srcIdx;
    srcIdx = dstIdx;
    dstIdx = swapIdx;
    const swapNum = srcNum;
    srcNum = dstNum;
    dstNum = swapNum;
  }
  if (srcIdx !== idxs) {
    for (let i = 0; i < len; i++) {
      idxs[i] = srcIdx[i]!;
      nums[i] = srcNum[i]!;
    }
  }
}

function buildSortedIndexTree(
  byId: StringBTree<DocEntry, DocumentId>,
  extractor: IndexKeyExtractor,
  comparator: IndexKeyComparator,
  fields?: readonly string[],
): PersistentBTree<IndexKeyTuple, DocEntry> {
  const count = byId.size;
  if (count === 0) {
    return new PersistentBTree<IndexKeyTuple, DocEntry>(comparator);
  }
  const keys = new Array<IndexKeyTuple>(count);
  const values = new Array<DocEntry>(count);

  let bucketKind = 0;
  if (count >= PREFIX_BUCKET_MIN_ROWS && fields !== undefined) {
    const flen = fields.length;
    if (
      flen === 3 &&
      fields[1] === "_creationTime" &&
      fields[2] === "_id"
    ) {
      bucketKind = 1;
    } else if (flen === 2 && fields[1] === "_id") {
      bucketKind = 2;
    } else if (
      flen === 4 &&
      fields[2] === "_creationTime" &&
      fields[3] === "_id"
    ) {
      bucketKind = 3;
    }
  }

  let bucketEligible = bucketKind !== 0;
  let leadType = 0;
  let prevCt = -Infinity;
  let hasPrevCt = false;
  const maxBuckets = count >> 1;
  let nextIdx: Int32Array | null = bucketEligible ? new Int32Array(count) : null;
  let strMap: Map<string, number> | null = null;
  let bucketKeys: string[] | null = null;
  let bucketHead: number[] | null = null;
  let bucketTail: number[] | null = null;
  let bucketLen: number[] | null = null;
  let boolHead0 = -1;
  let boolTail0 = -1;
  let boolLen0 = 0;
  let boolHead1 = -1;
  let boolTail1 = -1;
  let boolLen1 = 0;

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

    if (bucketEligible) {
      if (bucketKind !== 2) {
        const ct = entry.doc._creationTime;
        if (
          typeof ct !== "number" ||
          ct !== ct ||
          (ct === 0 && rawObjectIs(ct, -0)) ||
          (hasPrevCt && ct < prevCt)
        ) {
          bucketEligible = false;
        } else {
          prevCt = ct;
          hasPrevCt = true;
        }
      }
      if (bucketEligible) {
        const k0 = key[0];
        if (leadType === 0) {
          if (typeof k0 === "string") {
            leadType = 1;
            strMap = new RawMap();
            bucketKeys = [];
            bucketHead = [];
            bucketTail = [];
            bucketLen = [];
          } else if (typeof k0 === "boolean") {
            leadType = 2;
          } else {
            bucketEligible = false;
          }
        }
        if (bucketEligible) {
          if (leadType === 1) {
            if (typeof k0 !== "string") {
              bucketEligible = false;
            } else {
              const bid = strMap!.get(k0);
              nextIdx![i] = -1;
              if (bid === undefined) {
                const newBid = bucketKeys!.length;
                if (newBid >= maxBuckets) {
                  bucketEligible = false;
                } else {
                  strMap!.set(k0, newBid);
                  bucketKeys!.push(k0);
                  bucketHead!.push(i);
                  bucketTail!.push(i);
                  bucketLen!.push(1);
                }
              } else {
                nextIdx![bucketTail![bid]!] = i;
                bucketTail![bid] = i;
                bucketLen![bid] = bucketLen![bid]! + 1;
              }
            }
          } else {
            if (typeof k0 !== "boolean") {
              bucketEligible = false;
            } else {
              nextIdx![i] = -1;
              if (!k0) {
                if (boolHead0 === -1) {
                  boolHead0 = i;
                  boolTail0 = i;
                } else {
                  nextIdx![boolTail0] = i;
                  boolTail0 = i;
                }
                boolLen0 += 1;
              } else {
                if (boolHead1 === -1) {
                  boolHead1 = i;
                  boolTail1 = i;
                } else {
                  nextIdx![boolTail1] = i;
                  boolTail1 = i;
                }
                boolLen1 += 1;
              }
            }
          }
        }
      }
    }

    i++;
  }

  if (sorted) {
    return PersistentBTree.fromSortedEntries(comparator, keys, values);
  }

  if (bucketEligible && i > 0) {
    const outKeys = new Array<IndexKeyTuple>(i);
    const outValues = new Array<DocEntry>(i);
    let outPos = 0;

    let orderedHeads: number[];
    let orderedLens: number[];
    if (leadType === 2) {
      orderedHeads = [];
      orderedLens = [];
      if (boolLen0 > 0) {
        orderedHeads.push(boolHead0);
        orderedLens.push(boolLen0);
      }
      if (boolLen1 > 0) {
        orderedHeads.push(boolHead1);
        orderedLens.push(boolLen1);
      }
    } else {
      const nb = bucketKeys!.length;
      const perm = new Array<number>(nb);
      for (let b = 0; b < nb; b++) {
        perm[b] = b;
      }
      const bKeys = bucketKeys!;
      perm.sort((a, b) => compareStrings(bKeys[a]!, bKeys[b]!));
      orderedHeads = new Array<number>(nb);
      orderedLens = new Array<number>(nb);
      for (let b = 0; b < nb; b++) {
        const bid = perm[b]!;
        orderedHeads[b] = bucketHead![bid]!;
        orderedLens[b] = bucketLen![bid]!;
      }
    }

    let bIdxBuf: Int32Array | null = null;
    let bNumBuf: Float64Array | null = null;
    let tmpIdxBuf: Int32Array | null = null;
    let tmpNumBuf: Float64Array | null = null;

    for (let b = 0; b < orderedHeads.length; b++) {
      const head = orderedHeads[b]!;
      const len = orderedLens[b]!;
      if (bucketKind !== 3 || len <= 1) {
        let idx = head;
        while (idx !== -1) {
          outKeys[outPos] = keys[idx]!;
          outValues[outPos] = values[idx]!;
          outPos += 1;
          idx = nextIdx![idx]!;
        }
        continue;
      }

      if (bIdxBuf === null || bIdxBuf.length < len) {
        bIdxBuf = new Int32Array(len);
        bNumBuf = new Float64Array(len);
        tmpIdxBuf = new Int32Array(len);
        tmpNumBuf = new Float64Array(len);
      }
      let allCleanNumbers = true;
      let alreadySubSorted = true;
      let prevNum = -Infinity;
      let pos = 0;
      let idx = head;
      while (idx !== -1) {
        bIdxBuf[pos] = idx;
        if (allCleanNumbers) {
          const k1 = keys[idx]![1];
          if (
            typeof k1 !== "number" ||
            k1 !== k1 ||
            (k1 === 0 && rawObjectIs(k1, -0))
          ) {
            allCleanNumbers = false;
          } else {
            bNumBuf![pos] = k1;
            if (pos > 0 && k1 < prevNum) {
              alreadySubSorted = false;
            }
            prevNum = k1;
          }
        }
        pos += 1;
        idx = nextIdx![idx]!;
      }

      if (allCleanNumbers) {
        if (!alreadySubSorted) {
          stableMergeSortByFloat64(
            bIdxBuf,
            bNumBuf!,
            tmpIdxBuf!,
            tmpNumBuf!,
            len,
          );
        }
        for (let p = 0; p < len; p++) {
          const rowIdx = bIdxBuf[p]!;
          outKeys[outPos] = keys[rowIdx]!;
          outValues[outPos] = values[rowIdx]!;
          outPos += 1;
        }
      } else {
        const pairs = new Array<{ key: IndexKeyTuple; entry: DocEntry }>(len);
        for (let p = 0; p < len; p++) {
          const rowIdx = bIdxBuf[p]!;
          pairs[p] = { key: keys[rowIdx]!, entry: values[rowIdx]! };
        }
        pairs.sort((a, b) => comparator(a.key, b.key));
        for (let p = 0; p < len; p++) {
          outKeys[outPos] = pairs[p]!.key;
          outValues[outPos] = pairs[p]!.entry;
          outPos += 1;
        }
      }
    }

    return PersistentBTree.fromSortedEntries(comparator, outKeys, outValues);
  }

  const pairs = new Array<{ key: IndexKeyTuple; entry: DocEntry }>(i);
  for (let j = 0; j < i; j++) {
    pairs[j] = { key: keys[j]!, entry: values[j]! };
  }
  pairs.sort((a, b) => comparator(a.key, b.key));
  for (let j = 0; j < i; j++) {
    keys[j] = pairs[j]!.key;
    values[j] = pairs[j]!.entry;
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

function syncNormalizedNestedFields(
  captured: Record<string, unknown>,
  out: Record<string, unknown>,
  nestedKeys: readonly string[],
): void {
  for (let i = 0; i < nestedKeys.length; i++) {
    const k = nestedKeys[i]!;
    setOwnProp(captured, k, out[k]);
  }
}

function buildPartialTryBuildCaptured(
  keys: readonly string[],
  out: Record<string, unknown>,
  upto: number,
  hasSysId: boolean,
  rawSysId: unknown,
  hasSysCt: boolean,
  rawSysCt: unknown,
  skippedUndefPos: readonly number[] | null,
  skippedUndefKeys: readonly string[] | null,
): Record<string, unknown> {
  const res: Record<string, unknown> = {};
  const uLen = skippedUndefPos !== null ? skippedUndefPos.length : 0;
  let uIdx = 0;
  for (let j = 0; j < upto; j++) {
    while (uIdx < uLen && skippedUndefPos![uIdx] === j) {
      setOwnProp(res, skippedUndefKeys![uIdx]!, undefined);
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
  while (uIdx < uLen && skippedUndefPos![uIdx] === upto) {
    setOwnProp(res, skippedUndefKeys![uIdx]!, undefined);
    uIdx += 1;
  }
  return res;
}

function buildCapturedKeysPrefix(
  keys: readonly string[],
  upto: number,
  curKey?: string,
  curVal?: unknown,
): string[] {
  const res = new Array<string>(upto);
  for (let j = 0; j < upto; j++) {
    res[j] = keys[j]!;
  }
  if (curKey !== undefined && curVal !== undefined) {
    res.push(curKey);
  }
  return res;
}

function buildPatchCaptured(
  readKeys: readonly string[],
  readVals: readonly unknown[],
  curKey: string,
  curVal: unknown,
): Record<string, unknown> {
  const captured: Record<string, unknown> = {};
  for (let i = 0; i < readKeys.length; i++) {
    setOwnProp(captured, readKeys[i]!, readVals[i]);
  }
  setOwnProp(captured, curKey, curVal);
  return captured;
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
  const out = cloneBuildDocTemplateSharded(docTemplate, shape.docCloneSlot);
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
    if (hadPending) {
      syncNormalizedNestedFields(captured, out, nestedKeys);
      return false;
    }
    if (nestedChecks !== null) {
      for (let i = 0; i < nestedKeys.length; i++) {
        const check = nestedChecks[i]!;
        const val = out[nestedKeys[i]!];
        if (typeof check === "string" || check(val, true) !== null) {
          syncNormalizedNestedFields(captured, out, nestedKeys);
          return false;
        }
      }
    }
    if (plan.mode === "full" && plan.fullCheck!(out, true) !== null) {
      syncNormalizedNestedFields(captured, out, nestedKeys);
      return false;
    }
  } else if (plan.mode === "full" && plan.fullCheck!(out, true) !== null) {
    return false;
  }

  fastBuild.doc = out as StoredDocument;
  fastBuild.size = size;
  fastBuild.docSlot = shape.docCloneSlot;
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
  private _tableOverlayName: string | null = null;
  private _tableOverlayState: PersistentTableState | null = null;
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

  private _getTableState(tableName: string): PersistentTableState | undefined {
    if (this._tableOverlayName === tableName) {
      return this._tableOverlayState!;
    }
    return this._tables.get(tableName);
  }

  private _materializeTableOverlay(): void {
    if (this._tablesShared) {
      this._tables =
        this._tables === EMPTY_TABLES_MAP
          ? new RawMap()
          : new RawMap(this._tables);
      this._tablesShared = false;
    }
    if (this._tableOverlayName !== null) {
      this._tables.set(this._tableOverlayName, this._tableOverlayState!);
      this._tableOverlayName = null;
      this._tableOverlayState = null;
    }
  }

  private _setTableState(
    tableName: string,
    state: PersistentTableState,
  ): void {
    if (this._tablesShared && this._tables !== EMPTY_TABLES_MAP) {
      if (
        this._tableOverlayName === null ||
        this._tableOverlayName === tableName
      ) {
        this._tableOverlayName = tableName;
        this._tableOverlayState = state;
        return;
      }
      this._materializeTableOverlay();
    } else if (this._tablesShared) {
      this._tables = new RawMap();
      this._tablesShared = false;
    }
    this._tables.set(tableName, state);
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
      if (this._tablesShared && this._tableOverlayName === tableName) {
        this._materializeTableOverlay();
      }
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
    return this._getTableState(tableName)?.byId.get(id) ?? null;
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
      let tableState = this._getTableState(tableName);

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
          tableState = {
            byId: StringBTree.fromSortedEntries(ids, entries),
            byCreationTime: null,
            indexes: null,
            searchFilterIndexes: null,
            shared: false,
            baseTable: null,
            deltaIds: null,
          };
          this._setTableState(tableName, tableState);
        }
        continue;
      }

      if (tableState !== undefined && tableState.shared) {
        tableState = unshareTableState(tableState);
        this._setTableState(tableName, tableState);
        this._maybeClearBaseTracking(tableName, tableState);
      }

      const wasTrackingBase =
        tableState !== undefined && tableState.baseTable !== null;

      for (const [id, rawNewEntry] of bucket.map) {
        const finalEntry =
          rawNewEntry !== null && checkPending && pendingCommitTsIds!.has(id)
            ? substituteCommitTsEntry(rawNewEntry, commitTs!)
            : rawNewEntry;

        if (finalEntry === null) {
          if (tableName === "_storage" && this._storage !== EMPTY_STORAGE_BTREE) {
            this._ensureMutableStorage();
            this._storage = this._storage.delete(id);
          }
          if (tableState !== undefined) {
            const oldEntry = tableState.byId.deleteAndGetPrev(id);
            if (oldEntry !== undefined) {
              this._removeSecondaryIndexesFromTableState(tableState, oldEntry);
            }
          }
        } else {
          if (tableState === undefined) {
            tableState = createEmptyTableState();
            this._setTableState(tableName, tableState);
          }
          const oldEntry = tableState.byId.setAndGetPrev(id, finalEntry) ?? null;
          this._upsertSecondaryIndexesInTableState(
            tableState,
            oldEntry,
            finalEntry,
          );
        }
      }

      if (
        tableState !== undefined &&
        this._tablesShared &&
        this._tableOverlayName === tableName &&
        tableState.baseTable === null
      ) {
        if (wasTrackingBase) {
          this._materializeTableOverlay();
        } else {
          const oldShared = this._tables.get(tableName);
          if (
            oldShared !== undefined &&
            oldShared !== tableState &&
            (tableState.byId.size === 0 ||
              (oldShared.byId.size > 0 &&
                tableState.byId.size <=
                  oldShared.byId.size - (oldShared.byId.size >> 2)))
          ) {
            this._materializeTableOverlay();
          }
        }
      }
    }

    if (files !== null && files.size > 0) {
      const storageTable = this._getTableState("_storage");
      for (const [fileId, blob] of files) {
        if (storageTable === undefined || !storageTable.byId.has(fileId)) {
          continue;
        }
        this._ensureMutableStorage();
        this._storage = this._storage.set(fileId, blob);
      }
    }
  }

  private _removeSecondaryIndexesFromTableState(
    tableState: PersistentTableState,
    oldEntry: DocEntry,
  ): void {
    const oldDoc = oldEntry.doc;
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

  private _upsertSecondaryIndexesInTableState(
    tableState: PersistentTableState,
    oldEntry: DocEntry | null,
    newEntry: DocEntry,
  ): void {
    const newDoc = newEntry.doc;
    const oldDoc = oldEntry !== null ? oldEntry.doc : null;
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

  private _getRawEntryResolved(
    resolvedTable: string | null,
    id: DocumentId,
  ): DocEntry | null {
    if (resolvedTable === null) {
      return null;
    }
    for (let i = this._txStack.length - 1; i >= 0; i--) {
      const layer = this._txStack[i]!.layer;
      if (layer !== null) {
        const write = layer.tableMaps.get(resolvedTable)?.map.get(id);
        if (write !== undefined) {
          return write;
        }
      }
    }
    return this._getTableState(resolvedTable)?.byId.get(id) ?? null;
  }

  private _getRawEntry(
    tableName: string | undefined,
    id: string,
  ): DocEntry | null {
    this._validateId(tableName, id);
    return this._getRawEntryResolved(
      tableName ?? tableNameFromId(id),
      id as DocumentId,
    );
  }

  private _recordGetOccResolved(
    resolvedTable: string | null,
    id: string,
  ): void {
    if (!this._isRecordingOcc() || resolvedTable === null) {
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
    const resolvedTable = tableName ?? tableNameFromId(id);
    const entry = this._getRawEntryResolved(resolvedTable, id as DocumentId);
    this._recordGetOccResolved(resolvedTable, id);
    if (entry === null) {
      this._lastReadSize = 0;
      return null;
    }
    this._lastReadSize = unpackEntrySize(entry.sizeAndSlot);
    return cloneDocEntry(entry);
  }

  getCommitted(tableName: string, id: string): StoredDocument | null {
    this._validateId(tableName, id);
    const entry =
      this._getTableState(tableName)?.byId.get(id as DocumentId) ?? null;
    return entry === null ? null : cloneDocEntry(entry);
  }

  getStoredDocSize(tableName: string | undefined, id: string): number | null {
    const entry = this._getRawEntry(tableName, id);
    return entry === null ? null : unpackEntrySize(entry.sizeAndSlot);
  }

  normalizeId(tableName: string, idString: string): DocumentId | null {
    return isIdForTable(idString, tableName) ? (idString as DocumentId) : null;
  }

  private _generateId(
    tableName: string,
    sharedCounters?: SharedCounters,
  ): DocumentId {
    if (sharedCounters !== undefined) {
      if (sharedCounters.nextDocIdsShared) {
        const ovTable = sharedCounters.overlayTable;
        if (ovTable === tableName) {
          const nextNum = sharedCounters.overlayNext!;
          sharedCounters.overlayNext = nextNum + 1;
          return internDocumentId(tableName, nextNum) as DocumentId;
        }
        if (ovTable === undefined || ovTable === null) {
          const nextNum = sharedCounters.nextDocIds.get(tableName) ?? 10000;
          sharedCounters.overlayTable = tableName;
          sharedCounters.overlayNext = nextNum + 1;
          return internDocumentId(tableName, nextNum) as DocumentId;
        }
        const cloned = new RawMap(sharedCounters.nextDocIds);
        cloned.set(ovTable, sharedCounters.overlayNext!);
        sharedCounters.nextDocIds = cloned;
        sharedCounters.nextDocIdsShared = false;
        sharedCounters.overlayTable = null;
        const nextNum = cloned.get(tableName) ?? 10000;
        cloned.set(tableName, nextNum + 1);
        return internDocumentId(tableName, nextNum) as DocumentId;
      }
      const map = sharedCounters.nextDocIds;
      const nextNum = map.get(tableName) ?? 10000;
      map.set(tableName, nextNum + 1);
      return internDocumentId(tableName, nextNum) as DocumentId;
    }
    const map = this._ensureMutableNextDocIds();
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
        sizeAndSlot: packSizeAndSlot(totalSize, OVERFLOW_CLONE_SLOT),
        nestedKeys: internNestedKeys(rawNestedKeys),
      };
    }
    const doc = buildCanonicalDocument(normalized, id, creationTime);
    if (!hadSystemKeys) {
      const totalSize = size + 29 + utf8ByteLength(id);
      checkMaxDocSize(tableName, totalSize);
      return {
        doc,
        sizeAndSlot: packSizeAndSlot(totalSize, OVERFLOW_CLONE_SLOT),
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
      const out = cloneBuildDocTemplateSharded(
        docTemplate,
        predShape.docCloneSlot,
      );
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
          captured = buildPartialTryBuildCaptured(
            keys,
            out,
            i,
            hasSysId,
            rawSysId,
            hasSysCt,
            rawSysCt,
            skippedUndefPos,
            skippedUndefKeys,
          );
          setOwnProp(captured, k, v);
          capturedKeys = buildCapturedKeysPrefix(keys, i, k, v);
          continue;
        }
        if (k === "_id") {
          if (!allowSystemKeys || existing === null || v !== existing._id) {
            captured = buildPartialTryBuildCaptured(
              keys,
              out,
              i,
              hasSysId,
              rawSysId,
              hasSysCt,
              rawSysCt,
              skippedUndefPos,
              skippedUndefKeys,
            );
            setOwnProp(captured, k, v);
            capturedKeys = buildCapturedKeysPrefix(keys, i, k, v);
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
            captured = buildPartialTryBuildCaptured(
              keys,
              out,
              i,
              hasSysId,
              rawSysId,
              hasSysCt,
              rawSysCt,
              skippedUndefPos,
              skippedUndefKeys,
            );
            setOwnProp(captured, k, v);
            capturedKeys = buildCapturedKeysPrefix(keys, i, k, v);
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
            captured = buildPartialTryBuildCaptured(
              keys,
              out,
              i,
              hasSysId,
              rawSysId,
              hasSysCt,
              rawSysCt,
              skippedUndefPos,
              skippedUndefKeys,
            );
            setOwnProp(captured, k, v);
            capturedKeys = buildCapturedKeysPrefix(keys, i, k, v);
            continue;
          }
          size += 1;
          out[k] = null;
        } else {
          const t = typeof v;
          if (t === "string") {
            if (check !== null && !checkFieldValue(check, v, "string")) {
              captured = buildPartialTryBuildCaptured(
                keys,
                out,
                i,
                hasSysId,
                rawSysId,
                hasSysCt,
                rawSysCt,
                skippedUndefPos,
                skippedUndefKeys,
              );
              setOwnProp(captured, k, v);
              capturedKeys = buildCapturedKeysPrefix(keys, i, k, v);
              continue;
            }
            size += 2 + utf8ByteLength(v as string);
            out[k] = v;
          } else if (t === "number") {
            if (check !== null && !checkFieldValue(check, v, "number")) {
              captured = buildPartialTryBuildCaptured(
                keys,
                out,
                i,
                hasSysId,
                rawSysId,
                hasSysCt,
                rawSysCt,
                skippedUndefPos,
                skippedUndefKeys,
              );
              setOwnProp(captured, k, v);
              capturedKeys = buildCapturedKeysPrefix(keys, i, k, v);
              continue;
            }
            size += 9;
            out[k] = v;
          } else if (t === "boolean") {
            if (check !== null && !checkFieldValue(check, v, "boolean")) {
              captured = buildPartialTryBuildCaptured(
                keys,
                out,
                i,
                hasSysId,
                rawSysId,
                hasSysCt,
                rawSysCt,
                skippedUndefPos,
                skippedUndefKeys,
              );
              setOwnProp(captured, k, v);
              capturedKeys = buildCapturedKeysPrefix(keys, i, k, v);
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
            captured = buildPartialTryBuildCaptured(
              keys,
              out,
              i,
              hasSysId,
              rawSysId,
              hasSysCt,
              rawSysCt,
              skippedUndefPos,
              skippedUndefKeys,
            );
            setOwnProp(captured, k, v);
            capturedKeys = buildCapturedKeysPrefix(keys, i, k, v);
            continue;
          }
        }
        i += 1;
        ui += 1;
      }

      if (captured === null && i !== keyLen) {
        captured = buildPartialTryBuildCaptured(
          keys,
          out,
          i,
          hasSysId,
          rawSysId,
          hasSysCt,
          rawSysCt,
          skippedUndefPos,
          skippedUndefKeys,
        );
        capturedKeys = buildCapturedKeysPrefix(keys, i);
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
          fastBuild.docSlot = predShape.docCloneSlot;
          fastBuild.nestedKeys = nestedKeys;
          return FAST_BUILD_HIT;
        }

        return buildPartialTryBuildCaptured(
          keys,
          out,
          keyLen,
          hasSysId,
          rawSysId,
          hasSysCt,
          rawSysCt,
          skippedUndefPos,
          skippedUndefKeys,
        );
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
    actualTable: string,
  ): typeof FAST_BUILD_HIT | Record<string, unknown> | null {
    const proto = rawGetPrototypeOf(value);
    const existing = existingEntry.doc;
    if (
      proto !== rawObjectProto ||
      hasEnumerableObjectProtoKeys() ||
      rawHasOwn.call(existing, "__proto__") ||
      this._hasPendingInStack(actualTable, existing._id)
    ) {
      return null;
    }

    const existingSlot = unpackEntrySlot(existingEntry.sizeAndSlot);
    const patched = cloneDocObjectSharded(
      existing,
      existingSlot,
    ) as Record<string, Value>;
    let size = unpackEntrySize(existingEntry.sizeAndSlot);
    let nestedChanged = false;
    const readKeys: string[] = [];
    const readVals: unknown[] = [];
    let nestedKeys: string[] | null = null;
    let nestedVals: unknown[] | null = null;
    let captured: Record<string, unknown> | null = null;

    for (const k in value) {
      const rawV = value[k];
      if (captured !== null) {
        setOwnProp(captured, k, rawV);
        continue;
      }
      if (k === "_id") {
        if (rawV !== undefined && rawV !== existing._id) {
          captured = buildPatchCaptured(readKeys, readVals, k, rawV);
          continue;
        }
        readKeys.push(k);
        readVals.push(rawV);
        continue;
      }
      if (k === "_creationTime") {
        if (rawV !== undefined && rawV !== existing._creationTime) {
          captured = buildPatchCaptured(readKeys, readVals, k, rawV);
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
        captured = buildPatchCaptured(readKeys, readVals, k, rawV);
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
        captured = buildPatchCaptured(readKeys, readVals, k, rawV);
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

    const latestEntry = this._getRawEntryResolved(actualTable, existing._id);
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
      ? buildDocEntry(patched as StoredDocument, size, existingSlot)
      : {
          doc: patched as StoredDocument,
          sizeAndSlot: packSizeAndSlot(size, existingSlot),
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
      const docSlot = fastBuild.docSlot;
      fastBuild.doc = null;
      fastBuild.nestedKeys = null;
      const _id = this._generateId(tableName, sharedCounters);
      doc._creationTime = this._nextCreationTime(nowMs, sharedCounters);
      doc._id = _id;
      const size = baseSize + utf8ByteLength(_id);
      checkMaxDocSize(tableName, size);
      const entry: DocEntry = {
        doc,
        sizeAndSlot: packSizeAndSlot(size, docSlot),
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

    this._lastWriteSize = unpackEntrySize(entry.sizeAndSlot);
    this._stageWrite(tableName, _id, entry, hadPending, null);
    return _id;
  }

  patch(
    tableName: string | undefined,
    id: string,
    value: Record<string, Value | undefined>,
    onReadExisting?: (size: number) => void,
    onBeforeWrite?: () => void,
  ): void {
    this._validateId(tableName, id);
    const resolvedTable = tableName ?? tableNameFromId(id);
    const existingEntry = this._getRawEntryResolved(
      resolvedTable,
      id as DocumentId,
    );
    if (existingEntry !== null && onReadExisting !== undefined) {
      onReadExisting(unpackEntrySize(existingEntry.sizeAndSlot));
    }
    if (typeof value !== "object" || value === null || !isSimpleObject(value)) {
      throw new Error(
        `Invalid argument \`value\` in \`db.patch\`, expected object but got '${typeof value}': ${String(value)}`,
      );
    }
    onBeforeWrite?.();
    this._recordGetOccResolved(resolvedTable, id);
    if (existingEntry === null) {
      throw new Error(`Patch on non-existent document with ID "${id}"`);
    }
    const existing = existingEntry.doc;
    const actualTable = resolvedTable!;

    const fastRes = this._patchFast(value, existingEntry, actualTable);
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

    const currentEntry = this._getRawEntryResolved(
      actualTable,
      id as DocumentId,
    );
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
    let newSize = unpackEntrySize(currentEntry.sizeAndSlot);
    let nestedKeys: string[] | null = null;
    let ei = 0;
    let pi = 0;

    while (ei < eLen && pi < pLen) {
      const ek = existKeys[ei]!;
      const pk = patchKeys[pi]!;
      if (ek < pk) {
        const ev = currentDoc[ek]!;
        setOwnProp(patched, ek, ev);
        if (!existingIsFlat && isNestedFieldValue(ev)) {
          if (nestedKeys === null) nestedKeys = [ek];
          else nestedKeys.push(ek);
        }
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
        if (pk !== "_id" && pk !== "_creationTime") {
          const pv = normalizedPatch[pk];
          if (pv !== undefined) {
            setOwnProp(patched, pk, pv);
            newSize += pk.length + 1 + computeConvexValueSize(pv);
            if (isNestedFieldValue(pv)) {
              if (nestedKeys === null) nestedKeys = [pk];
              else nestedKeys.push(pk);
            }
          }
        }
        pi++;
      }
    }

    while (ei < eLen) {
      const ek = existKeys[ei++]!;
      const ev = currentDoc[ek]!;
      setOwnProp(patched, ek, ev);
      if (!existingIsFlat && isNestedFieldValue(ev)) {
        if (nestedKeys === null) nestedKeys = [ek];
        else nestedKeys.push(ek);
      }
    }
    while (pi < pLen) {
      const pk = patchKeys[pi++]!;
      if (pk !== "_id" && pk !== "_creationTime") {
        const pv = normalizedPatch[pk];
        if (pv !== undefined) {
          setOwnProp(patched, pk, pv);
          newSize += pk.length + 1 + computeConvexValueSize(pv);
          if (isNestedFieldValue(pv)) {
            if (nestedKeys === null) nestedKeys = [pk];
            else nestedKeys.push(pk);
          }
        }
      }
    }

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
      sizeAndSlot: packSizeAndSlot(newSize, OVERFLOW_CLONE_SLOT),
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
    onReadExisting?: (size: number) => void,
    onBeforeWrite?: () => void,
  ): void {
    this._validateId(tableName, id);
    const resolvedTable = tableName ?? tableNameFromId(id);
    const existingEntry = this._getRawEntryResolved(
      resolvedTable,
      id as DocumentId,
    );
    if (existingEntry !== null && onReadExisting !== undefined) {
      onReadExisting(unpackEntrySize(existingEntry.sizeAndSlot));
    }
    if (typeof value !== "object" || value === null || !isSimpleObject(value)) {
      throw new Error(
        `Invalid argument \`value\` in \`db.replace\`, expected object but got '${typeof value}': ${String(value)}`,
      );
    }
    onBeforeWrite?.();
    this._recordGetOccResolved(resolvedTable, id);
    if (existingEntry === null) {
      throw new Error(`Replace on non-existent document with ID "${id}"`);
    }
    const existing = existingEntry.doc;
    const actualTable = resolvedTable!;

    const fastRes = this._tryBuildDoc(actualTable, value, true, existing);
    if (fastRes === FAST_BUILD_HIT) {
      const doc = fastBuild.doc!;
      const rawNestedKeys = fastBuild.nestedKeys;
      const baseSize = fastBuild.size;
      const docSlot = fastBuild.docSlot;
      fastBuild.doc = null;
      fastBuild.nestedKeys = null;
      const currentEntry = this._getRawEntryResolved(
        actualTable,
        id as DocumentId,
      );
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
        sizeAndSlot: packSizeAndSlot(size, docSlot),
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

    const currentEntry = this._getRawEntryResolved(
      actualTable,
      id as DocumentId,
    );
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

    this._lastWriteSize = unpackEntrySize(newEntry.sizeAndSlot);
    this._stageWrite(
      actualTable,
      currentDoc._id,
      newEntry,
      hadPending,
      currentEntry,
    );
  }

  delete(
    tableName: string | undefined,
    id: string,
    onReadExisting?: (size: number) => void,
    onBeforeWrite?: () => void,
  ): void {
    this._validateId(tableName, id);
    const resolvedTable = tableName ?? tableNameFromId(id);
    const existingEntry = this._getRawEntryResolved(
      resolvedTable,
      id as DocumentId,
    );
    if (existingEntry !== null && onReadExisting !== undefined) {
      onReadExisting(unpackEntrySize(existingEntry.sizeAndSlot));
    }
    onBeforeWrite?.();
    this._recordGetOccResolved(resolvedTable, id);
    if (existingEntry === null) {
      throw new Error("Delete on non-existent doc");
    }
    this._stageWrite(
      resolvedTable!,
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
    if (this._getTableState("_storage")?.byId.get(storageId) === undefined) {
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
    const tableState = this._getTableState(tableName);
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
    const tableState = this._getTableState(tableName);
    if (tableState === undefined) {
      return null;
    }
    const indexMeta = getCompiledIndexMeta(this._schema, tableName, indexName);
    if (indexMeta === null) {
      const extractor = compileIndexExtractor(fields);
      return buildSortedIndexTree(
        tableState.byId,
        extractor,
        compareKeyTuples,
        fields,
      );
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
          indexMeta.fields,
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
      indexMeta.fields,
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
    const tableState = this._getTableState(tableName);
    if (tableState === undefined) {
      return null;
    }
    let tree = tableState.searchFilterIndexes?.get(fieldPath);
    if (tree !== undefined) {
      return tree;
    }
    const sfFields = [fieldPath, "_id"];
    const extractor = compileIndexExtractor(sfFields);
    tree = buildSortedIndexTree(
      tableState.byId,
      extractor,
      compareKeyTuples,
      sfFields,
    );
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

  private _canBypassOverlayMap(
    tableName: string,
    overlayMap: ReadonlyMap<DocumentId, DocEntry | null>,
    extractor: IndexKeyExtractor,
    comparator: IndexKeyComparator,
    lower: BTreeBound<IndexKeyTuple> | null,
    upper: BTreeBound<IndexKeyTuple> | null,
  ): boolean {
    if (
      (lower === null && upper === null) ||
      overlayMap.size > OVERLAY_BYPASS_MAX_ENTRIES
    ) {
      return false;
    }
    const committedById = this._getTableState(tableName)?.byId ?? null;
    for (const [id, newEntry] of overlayMap) {
      if (
        newEntry !== null &&
        keyInBounds(extractor(newEntry.doc), lower, upper, comparator)
      ) {
        return false;
      }
      if (committedById !== null) {
        const oldEntry = committedById.get(id);
        if (
          oldEntry !== undefined &&
          keyInBounds(extractor(oldEntry.doc), lower, upper, comparator)
        ) {
          return false;
        }
      }
    }
    return true;
  }

  private _canBypassByIdOverlayMap(
    overlayMap: ReadonlyMap<DocumentId, DocEntry | null>,
    lowerId: BTreeBound<DocumentId> | null,
    upperId: BTreeBound<DocumentId> | null,
  ): boolean {
    if (
      (lowerId === null && upperId === null) ||
      overlayMap.size > OVERLAY_BYPASS_MAX_ENTRIES
    ) {
      return false;
    }
    for (const id of overlayMap.keys()) {
      const aboveLower =
        lowerId === null ||
        id > lowerId.key ||
        (id === lowerId.key && lowerId.inclusive);
      const belowUpper =
        upperId === null ||
        id < upperId.key ||
        (id === upperId.key && upperId.inclusive);
      if (aboveLower && belowUpper) {
        return false;
      }
    }
    return true;
  }

  private _canBypassTableOverlay(
    tableName: string,
    indexName: string,
    fields: readonly string[],
    useByIdTree: boolean,
    lower: BTreeBound<IndexKeyTuple> | null,
    upper: BTreeBound<IndexKeyTuple> | null,
  ): boolean {
    if (lower === null && upper === null) {
      return false;
    }
    const overlayInfo = this._collectTableOverlay(tableName);
    if (overlayInfo === null) {
      return true;
    }
    if (useByIdTree) {
      return this._canBypassByIdOverlayMap(
        overlayInfo.map,
        toStringBound(lower),
        toStringBound(upper),
      );
    }
    const extractor = this._getIndexExtractor(tableName, indexName, fields);
    const comparator = this._getIndexComparator(tableName, indexName);
    return this._canBypassOverlayMap(
      tableName,
      overlayInfo.map,
      extractor,
      comparator,
      lower,
      upper,
    );
  }

  private _openMergedRangeStream(
    tableName: string,
    indexName: string,
    fields: readonly string[],
    committedTree: PersistentBTree<IndexKeyTuple, DocEntry> | null,
    lower: BTreeBound<IndexKeyTuple> | null,
    upper: BTreeBound<IndexKeyTuple> | null,
    order: QueryOrder,
    allowOverlayBypass = false,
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

    if (
      allowOverlayBypass &&
      this._canBypassOverlayMap(
        tableName,
        overlayInfo.map,
        extractor,
        comparator,
        lower,
        upper,
      )
    ) {
      if (committedTree === null) {
        return EMPTY_ENTRY_STREAM;
      }
      return committedTree.rangeSnapshot(lower, upper, order);
    }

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
    allowOverlayBypass = false,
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

    const byIdTree = this._getTableState(tableName)?.byId ?? null;
    const overlayInfo = this._collectTableOverlay(tableName);

    if (overlayInfo === null) {
      if (byIdTree === null) {
        return EMPTY_ENTRY_STREAM;
      }
      return new ByIdEntryStream(
        byIdTree.rangeSnapshot(lowerId, upperId, order),
      );
    }

    if (
      allowOverlayBypass &&
      this._canBypassByIdOverlayMap(overlayInfo.map, lowerId, upperId)
    ) {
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
    allowOverlayBypass = false,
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
          allowOverlayBypass,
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
            allowOverlayBypass,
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
            allowOverlayBypass,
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
            allowOverlayBypass,
          );
        } else {
          candidateBaseStream = this._openMergedByIdStream(
            tableName,
            toStringBound(cursorLower),
            toStringBound(cursorUpper),
            "asc",
            allowOverlayBypass,
          );
        }

        const compiledEqFilters: Array<(doc: StoredDocument) => boolean> = [];
        const compiledTextFilters: Array<(doc: StoredDocument) => boolean> = [];
        for (let i = 0; i < source.filters.length; i++) {
          const f = source.filters[i]!;
          if (f.type === "Eq") {
            compiledEqFilters.push(compileSearchFilter(f));
          } else {
            compiledTextFilters.push(compileSearchFilter(f));
          }
        }
        const compiledSearchFilters =
          compiledEqFilters.concat(compiledTextFilters);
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
            const docSize = unpackEntrySize(docEntry.sizeAndSlot);
            onRead?.(docEntry.doc, docSize);
            if (profileEntry !== null) {
              profileEntry.rowsScanned += 1;
              profileEntry.bytesRead += docSize;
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
              lastDocSize = docSize;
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
          const docSize = unpackEntrySize(docEntry.sizeAndSlot);
          onRead?.(docEntry.doc, docSize);
          if (profileEntry !== null) {
            profileEntry.rowsScanned += 1;
            profileEntry.bytesRead += docSize;
          }
          if (filterFn === null || filterFn(docEntry.doc)) {
            returned += 1;
            if (profileEntry !== null) {
              profileEntry.rowsReturned += 1;
            }
            lastDocSize = docSize;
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
      const hasUncommitted = this._hasUncommittedWritesForTable(tableName);
      if (!hasUncommitted || source.type === "IndexRange") {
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

          const canDirectScan =
            !hasUncommitted ||
            ((limit === null || limit > 2) &&
              this._canBypassTableOverlay(
                tableName,
                occIndexName,
                fields,
                useByIdTree,
                lower,
                upper,
              ));

          if (canDirectScan) {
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
                const byId = this._getTableState(tableName)?.byId;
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
                      const entrySize = unpackEntrySize(entry.sizeAndSlot);
                      onRead?.(entry.doc, entrySize);
                      if (profileEntry !== null) {
                        profileEntry.rowsScanned += 1;
                        profileEntry.bytesRead += entrySize;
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
                      const entrySize = unpackEntrySize(entry.sizeAndSlot);
                      onRead?.(entry.doc, entrySize);
                      if (profileEntry !== null) {
                        profileEntry.rowsScanned += 1;
                        profileEntry.bytesRead += entrySize;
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
          const byId = this._getTableState(fast.tableName)?.byId ?? null;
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
      const docSize = unpackEntrySize(docEntry.sizeAndSlot);
      onRead?.(docEntry.doc, docSize);
      if (profileEntry !== null) {
        profileEntry.rowsScanned = 1;
        profileEntry.rowsReturned = 1;
        profileEntry.bytesRead = docSize;
      }
      this._lastReadSize = docSize;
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
          const byId = this._getTableState(fast.tableName)?.byId ?? null;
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
      const size1 = unpackEntrySize(entry1.sizeAndSlot);
      onRead?.(entry1.doc, size1);
      if (profileEntry !== null) {
        profileEntry.rowsScanned = 1;
        profileEntry.rowsReturned = 1;
        profileEntry.bytesRead = size1;
      }
      if (entry2 !== null) {
        const size2 = unpackEntrySize(entry2.sizeAndSlot);
        onRead?.(entry2.doc, size2);
        if (profileEntry !== null) {
          profileEntry.rowsScanned = 2;
          profileEntry.rowsReturned = 2;
          profileEntry.bytesRead += size2;
        }
        throw new Error(
          `unique() query returned more than one result from table ${tableNameForError}:\n [${entry1.doc._id}, ${entry2.doc._id}, ...]`,
        );
      }
      this._lastReadSize = size1;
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
      const tableState = this._getTableState(source.tableName);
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
      const fields = this.getIndexFields(tableName, indexName);
      validateIndexRangeExpression(source.range, fields);
      const { lower, upper } = buildIndexRangeBounds(source.range, fields);
      const useByIdTree =
        indexName === "by_id" &&
        (lower === null || typeof lower.key[0] === "string") &&
        (upper === null || typeof upper.key[0] === "string");
      if (
        !this._hasUncommittedWritesForTable(tableName) ||
        this._canBypassTableOverlay(
          tableName,
          indexName,
          fields,
          useByIdTree,
          lower,
          upper,
        )
      ) {
        let total: number;
        if (useByIdTree) {
          const byId = this._getTableState(tableName)?.byId ?? null;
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

    const plan = this._resolveQueryPlan(query, cursorLower, cursorUpper, true);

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

        const docSize = unpackEntrySize(docEntry.sizeAndSlot);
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
      const midIdx = RawMath.floor((scannedKeys.length - 1) / 2);
      splitCursor = encodeCursorFromKey(scannedKeys[midIdx]!);
    } else if (
      pageStatus === null &&
      rowsRead > pageSize + 1 &&
      scannedKeys.length >= 2
    ) {
      pageStatus = "SplitRecommended";
      const midIdx = RawMath.floor((scannedKeys.length - 1) / 2);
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
    includeUncommitted = false,
  ): VectorSearchResult[] {
    const [tableName, indexName] = splitTableAndIndex(tableAndIndexName);

    let stream: InternalEntryStream;
    if (includeUncommitted) {
      stream = this._openMergedByIdStream(tableName, null, null, "asc");
    } else {
      const byIdTree = this._getTableState(tableName)?.byId ?? null;
      stream =
        byIdTree !== null
          ? new ByIdEntryStream(byIdTree.rangeSnapshot(null, null, "asc"))
          : EMPTY_ENTRY_STREAM;
    }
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
    if (this._tableOverlayName !== null) {
      this._materializeTableOverlay();
    }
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
    this._tableOverlayName = null;
    this._tableOverlayState = null;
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
