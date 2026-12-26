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
  evaluateFilter,
  evaluateSearchFilter,
  evaluateVectorSearch,
  validateIndexRangeExpression,
  validateSearchIndex,
} from "./filters.js";
import { rawAssign, rawKeys } from "./intrinsics.js";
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
  SearchFilterExpr,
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
  compileIndexExtractor,
  exportSchemaTables,
  validateDocument,
  type IndexKeyComparator,
  type IndexKeyExtractor,
  type ParsedSchema,
} from "./validators.js";
import {
  buildCanonicalDocument,
  buildDocEntry,
  cloneDocEntry,
  compareKeyTuples,
  computeConvexValueSize,
  decodeWireValue,
  evaluateFieldPath,
  hasPendingValues,
  isCommitTsPlaceholder,
  isIdForTable,
  isSimpleObject,
  KEY_MAX_SENTINEL,
  KEY_MIN_SENTINEL,
  lastNormalizeMeta,
  normalizeAndCloneConvexValue,
  setOwnProp,
  sortKeys,
  substituteCommitTsEntry,
  tableNameFromId,
  utf8ByteLength,
  type IndexKeyElement,
} from "./values.js";

const TYPICAL_CONVEX_ID_LENGTH = 32;
const LAYER_INDEX_TREE_THRESHOLD = 16;

type IndexKeyTuple = IndexKeyElement[];

interface PersistentTableState {
  byId: StringBTree<DocEntry, DocumentId>;
  byCreationTime: PersistentBTree<IndexKeyTuple, DocEntry> | null;
  indexes: Map<string, PersistentBTree<IndexKeyTuple, DocEntry>>;
  searchFilterIndexes: Map<string, PersistentBTree<IndexKeyTuple, DocEntry>>;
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
  docs: Map<DocumentId, DocEntry | null>;
  tableMaps: Map<string, TableOverlayBucket>;
  pendingCommitTsIds: Set<DocumentId>;
  files: Map<DocumentId, Blob>;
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
  nextDocIds: Map<string, number>;
  lastCreationTime: number;
}

interface InternalEntryStream {
  nextEntry(): [IndexKeyTuple, DocEntry] | null;
  nextDoc(): DocEntry | null;
  close(): void;
}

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
  constructor(private readonly _inner: BTreeRangeCursor<DocumentId, DocEntry>) {}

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
    private readonly _filters: readonly SearchFilterExpr[],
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
        if (!evaluateSearchFilter(doc, filters[i]!)) {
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
    indexes: new Map(),
    searchFilterIndexes: new Map(),
  };
}

function cloneTableState(state: PersistentTableState): PersistentTableState {
  const indexes = new Map<string, PersistentBTree<IndexKeyTuple, DocEntry>>();
  for (const [name, tree] of state.indexes) {
    indexes.set(name, tree.clone());
  }
  const searchFilterIndexes = new Map<
    string,
    PersistentBTree<IndexKeyTuple, DocEntry>
  >();
  for (const [name, tree] of state.searchFilterIndexes) {
    searchFilterIndexes.set(name, tree.clone());
  }
  return {
    byId: state.byId.clone(),
    byCreationTime:
      state.byCreationTime !== null ? state.byCreationTime.clone() : null,
    indexes,
    searchFilterIndexes,
  };
}

function createWriteLayer(recordOcc: boolean): WriteLayer {
  return {
    docs: new Map(),
    tableMaps: new Map(),
    pendingCommitTsIds: new Set(),
    files: new Map(),
    oldDocs: recordOcc ? new Map() : null,
    layerIndexTrees: null,
  };
}

function getOrCloneOverlayBucket(
  tableMaps: Map<string, TableOverlayBucket>,
  tableName: string,
): TableOverlayBucket {
  let bucket = tableMaps.get(tableName);
  if (bucket === undefined) {
    bucket = { map: new Map(), readers: 0 };
    tableMaps.set(tableName, bucket);
  } else if (bucket.readers > 0) {
    bucket = { map: new Map(bucket.map), readers: 0 };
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

export class PersistentDatabase {
  private readonly _componentPath: string;
  private _schemaDef: SchemaDefinition<GenericSchema, boolean> | null;
  private _schema: ParsedSchema | null;

  private _tables: Map<string, PersistentTableState> = new Map();
  private _storage: StringBTree<Blob, DocumentId> = new StringBTree();
  private _nextDocIds: Map<string, number> = new Map();
  private _lastCreationTime = 0;
  private _lastReadSize = 0;
  private _lastWriteSize = 0;

  private _txStack: TxFrame[] = [];
  private _nextQueryId = 1;
  private _queryResults: Map<
    number,
    QueryStreamCursor | (() => QueryStreamCursor)
  > = new Map();
  private _occReadIntervals: OccReadInterval[] = [];
  private _occRecording = false;

  constructor(
    schema: SchemaDefinition<GenericSchema, boolean> | null = null,
    componentPath = "",
  ) {
    this._componentPath = componentPath;
    this._schemaDef = schema;
    this._schema = exportSchemaTables(schema);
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

  clearOccState(): void {
    this._occRecording = false;
    this._occReadIntervals = [];
  }

  startTransaction(recordOcc = false): void {
    const parent = this._txStack[this._txStack.length - 1];
    if (parent === undefined) {
      if (recordOcc) {
        this._occReadIntervals = [];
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
        const write = layer.docs.get(id);
        if (write !== undefined) {
          return write;
        }
      }
    }
    return this._tables.get(tableName)?.byId.get(id) ?? null;
  }

  private _hasPendingInStack(id: DocumentId): boolean {
    for (let i = this._txStack.length - 1; i >= 0; i--) {
      const layer = this._txStack[i]!.layer;
      if (layer !== null && layer.docs.has(id)) {
        return layer.pendingCommitTsIds.has(id);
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
    layer.docs.set(id, newEntry);
    if (tableName === "_storage" && newEntry === null) {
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
      layer.pendingCommitTsIds.add(id);
    } else if (layer.pendingCommitTsIds.size > 0) {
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
          pLayer.docs.set(id, newEntry);
          pBucket.map.set(id, newEntry);
          if (tableName === "_storage" && newEntry === null) {
            pLayer.files.delete(id);
          }

          if (pTableTrees !== undefined) {
            updateLayerIndexTrees(pTableTrees, prevInParent, newEntry);
          }

          if (
            layer.pendingCommitTsIds.size > 0 &&
            layer.pendingCommitTsIds.has(id)
          ) {
            pLayer.pendingCommitTsIds.add(id);
          } else if (pLayer.pendingCommitTsIds.size > 0) {
            pLayer.pendingCommitTsIds.delete(id);
          }
        }
      }

      for (const [fileId, blob] of layer.files) {
        if (this._getRawEntry("_storage", fileId) === null) {
          continue;
        }
        pLayer.files.set(fileId, blob);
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
    files: ReadonlyMap<DocumentId, Blob>,
    pendingCommitTsIds: ReadonlySet<DocumentId>,
    commitTs: bigint | null,
  ): void {
    const checkPending = commitTs !== null && pendingCommitTsIds.size > 0;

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
            checkPending && pendingCommitTsIds.has(id)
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
            indexes: new Map(),
            searchFilterIndexes: new Map(),
          };
          this._tables.set(tableName, tableState);
        }
        continue;
      }

      for (const [id, rawNewEntry] of bucket.map) {
        const oldEntry = tableState?.byId.get(id) ?? null;
        const finalEntry =
          rawNewEntry !== null && checkPending && pendingCommitTsIds.has(id)
            ? substituteCommitTsEntry(rawNewEntry, commitTs!)
            : rawNewEntry;

        if (finalEntry === null) {
          if (tableName === "_storage") {
            this._storage = this._storage.delete(id);
          }
          if (tableState !== undefined && oldEntry !== null) {
            this._removeEntryFromTableState(tableName, tableState, oldEntry);
          }
        } else {
          if (tableState === undefined) {
            tableState = createEmptyTableState();
            this._tables.set(tableName, tableState);
          }
          this._upsertEntryInTableState(
            tableName,
            tableState,
            oldEntry,
            finalEntry,
          );
        }
      }
    }

    if (files.size > 0) {
      const storageTable = this._tables.get("_storage");
      for (const [fileId, blob] of files) {
        if (storageTable === undefined || !storageTable.byId.has(fileId)) {
          continue;
        }
        this._storage = this._storage.set(fileId, blob);
      }
    }
  }

  private _removeEntryFromTableState(
    tableName: string,
    tableState: PersistentTableState,
    oldEntry: DocEntry,
  ): void {
    const oldDoc = oldEntry.doc;
    tableState.byId = tableState.byId.delete(oldDoc._id);
    if (tableState.byCreationTime !== null) {
      tableState.byCreationTime = tableState.byCreationTime.delete([
        oldDoc._creationTime,
        oldDoc._id,
      ]);
    }
    if (tableState.indexes.size > 0) {
      for (const [indexName, indexTree] of tableState.indexes) {
        const extractor = this._getIndexExtractor(
          tableName,
          indexName,
          this.getIndexFields(tableName, indexName),
        );
        tableState.indexes.set(indexName, indexTree.delete(extractor(oldDoc)));
      }
    }
    if (tableState.searchFilterIndexes.size > 0) {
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
    tableName: string,
    tableState: PersistentTableState,
    oldEntry: DocEntry | null,
    newEntry: DocEntry,
  ): void {
    const newDoc = newEntry.doc;
    const oldDoc = oldEntry !== null ? oldEntry.doc : null;
    tableState.byId = tableState.byId.set(newDoc._id, newEntry);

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

    if (tableState.indexes.size > 0) {
      for (const [indexName, existingTree] of tableState.indexes) {
        const fields = this.getIndexFields(tableName, indexName);
        const extractor = this._getIndexExtractor(tableName, indexName, fields);
        const comparator = this._getIndexComparator(tableName, indexName);
        const newKey = extractor(newDoc);
        let tree = existingTree;
        if (oldDoc !== null) {
          const oldKey = extractor(oldDoc);
          if (comparator(oldKey, newKey) !== 0) {
            tree = tree.delete(oldKey);
          }
        }
        tableState.indexes.set(indexName, tree.set(newKey, newEntry));
      }
    }

    if (tableState.searchFilterIndexes.size > 0) {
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
        writes: new Map(),
        files: new Map(),
        pendingCommitTsIds: new Set(),
        writeEntries: [],
      };
    }

    const writes = new Map<DocumentId, StoredDocument | null>();
    const writeEntries: OccWriteEntry[] = [];
    for (const [id, newEntry] of layer.docs) {
      const newDoc = newEntry !== null ? newEntry.doc : null;
      const oldEntry = layer.oldDocs?.get(id) ?? null;
      writes.set(id, newDoc);
      writeEntries.push({
        componentPath: this._componentPath,
        tableName: tableNameFromId(id)!,
        id,
        oldDoc: oldEntry !== null ? oldEntry.doc : null,
        newDoc,
      });
    }

    return {
      writes,
      files: layer.files,
      pendingCommitTsIds: layer.pendingCommitTsIds,
      writeEntries,
    };
  }

  applyRebasedDelta(delta: OccWriteDelta, commitTs: bigint): void {
    const tableMaps = new Map<string, TableOverlayBucket>();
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
    for (let i = this._txStack.length - 1; i >= 0; i--) {
      const layer = this._txStack[i]!.layer;
      if (layer !== null) {
        const write = layer.docs.get(id as DocumentId);
        if (write !== undefined) {
          return write;
        }
      }
    }
    const resolvedTable = tableName ?? tableNameFromId(id);
    if (resolvedTable === null) {
      return null;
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
    this._occReadIntervals.push({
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
    const entry = this._tables.get(tableName)?.byId.get(id as DocumentId) ?? null;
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
    const map = sharedCounters?.nextDocIds ?? this._nextDocIds;
    const nextNum = map.get(tableName) ?? 10000;
    map.set(tableName, nextNum + 1);
    const counterPadLen = Math.max(
      0,
      TYPICAL_CONVEX_ID_LENGTH - tableName.length,
    );
    const counter = nextNum.toString().padStart(counterPadLen, "0");
    return (counter + tableName) as DocumentId;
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
    normalized: Record<string, Value>,
    id: DocumentId,
    creationTime: number,
  ): DocEntry {
    const { size, isFlat, nestedKeys, allKeysAfterId, hadSystemKeys } =
      lastNormalizeMeta;
    if (allKeysAfterId) {
      const doc = rawAssign(
        { _creationTime: creationTime, _id: id },
        normalized,
      ) as StoredDocument;
      return {
        doc,
        size: size + 29 + utf8ByteLength(id),
        isFlat,
        nestedKeys,
      };
    }
    const doc = buildCanonicalDocument(normalized, id, creationTime);
    if (!hadSystemKeys) {
      return {
        doc,
        size: size + 29 + utf8ByteLength(id),
        isFlat,
        nestedKeys,
      };
    }
    return buildDocEntry(doc);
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
    const normalized = normalizeAndCloneConvexValue(value, "insert") as Record<
      string,
      Value
    >;
    const hadPending = lastNormalizeMeta.hadPending;

    this._validateDoc(tableName, normalized, !hadPending, false);

    const _id = this._generateId(tableName, sharedCounters);
    const _creationTime = this._nextCreationTime(nowMs, sharedCounters);
    const entry = this._buildNormalizedDocEntry(normalized, _id, _creationTime);

    checkMaxDocSize(tableName, entry.size);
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
    assertMatchingSystemFields(value, existing);

    const normalizedPatch = normalizeAndCloneConvexValue(
      value,
      "patch",
    ) as Record<string, Value | undefined>;
    const patchHadPending = lastNormalizeMeta.hadPending;

    const existKeys = rawKeys(existing);
    const patchKeys = rawKeys(normalizedPatch);
    sortKeys(existKeys);
    sortKeys(patchKeys);
    const eLen = existKeys.length;
    const pLen = patchKeys.length;
    const existingIsFlat = existingEntry.isFlat;

    const patched: Record<string, Value> = {};
    let newSize = existingEntry.size;
    let nestedKeys: string[] | null = null;
    let ei = 0;
    let pi = 0;

    const copyExisting = (ek: string): void => {
      const ev = existing[ek]!;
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
          patched[ek] = existing[ek]!;
        } else {
          const ev = existing[ek]!;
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

    const actualTable = tableNameFromId(existing._id)!;
    const mightHavePending =
      patchHadPending || this._hasPendingInStack(existing._id);
    const docHasPending = patchHadPending
      ? true
      : mightHavePending
        ? hasPendingValues(patched)
        : false;

    this._validateDoc(actualTable, patched, !docHasPending, true);
    checkMaxDocSize(actualTable, newSize);

    const newEntry: DocEntry = {
      doc: patched as StoredDocument,
      size: newSize,
      isFlat: nestedKeys === null,
      nestedKeys,
    };
    this._lastWriteSize = newSize;
    this._stageWrite(
      actualTable,
      existing._id,
      newEntry,
      docHasPending,
      existingEntry,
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
    assertMatchingSystemFields(value, existing);

    const normalized = normalizeAndCloneConvexValue(
      value,
      "replace",
    ) as Record<string, Value>;
    const hadPending = lastNormalizeMeta.hadPending;
    if (!lastNormalizeMeta.allKeysAfterId && lastNormalizeMeta.hadSystemKeys) {
      delete normalized._id;
      delete normalized._creationTime;
    }

    const actualTable = tableNameFromId(existing._id)!;
    this._validateDoc(actualTable, normalized, !hadPending, false);
    const newEntry = this._buildNormalizedDocEntry(
      normalized,
      existing._id,
      existing._creationTime,
    );

    checkMaxDocSize(actualTable, newEntry.size);
    this._lastWriteSize = newEntry.size;
    this._stageWrite(
      actualTable,
      existing._id,
      newEntry,
      hadPending,
      existingEntry,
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
  ): void {
    validateDocument(
      this._schema,
      tableName,
      doc,
      skipPendingResolve,
      allowSystemFields,
    );
  }

  storeFile(storageId: DocumentId, blob: Blob): void {
    const layer = this._ensureTopLayer(storageId, true);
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
      if (layer !== null) {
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
    const fields = this._schema?.indexFieldsByTable
      .get(tableName)
      ?.get(indexName);
    if (fields === undefined) {
      throw new Error(
        `Cannot use index "${indexName}" for table "${tableName}" because ` +
          `it is not declared in the schema.`,
      );
    }
    return fields;
  }

  private _getIndexComparator(
    tableName: string,
    indexName: string,
  ): IndexKeyComparator {
    if (indexName === "by_creation_time") {
      return BY_CREATION_TIME_COMPARATOR;
    }
    return (
      this._schema?.indexComparatorsByTable.get(tableName)?.get(indexName) ??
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
    const cached = this._schema?.indexExtractorsByTable
      .get(tableName)
      ?.get(indexName);
    if (cached !== undefined) {
      return cached;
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
    const tree = buildSortedIndexTree(
      tableState.byId,
      BY_CREATION_TIME_EXTRACTOR,
      BY_CREATION_TIME_COMPARATOR,
    );
    tableState.byCreationTime = tree;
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
    let tree = tableState.indexes.get(indexName);
    if (tree !== undefined) {
      return tree;
    }
    const extractor = this._getIndexExtractor(tableName, indexName, fields);
    const comparator = this._getIndexComparator(tableName, indexName);
    tree = buildSortedIndexTree(tableState.byId, extractor, comparator);
    tableState.indexes.set(indexName, tree);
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
    let tree = tableState.searchFilterIndexes.get(fieldPath);
    if (tree !== undefined) {
      return tree;
    }
    const extractor = compileIndexExtractor([fieldPath, "_id"]);
    tree = buildSortedIndexTree(tableState.byId, extractor, compareKeyTuples);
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

    const overlay = new Map<DocumentId, DocEntry | null>();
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
        singleLayer.layerIndexTrees = new Map();
      }
      let tableTrees = singleLayer.layerIndexTrees.get(tableName);
      if (tableTrees === undefined) {
        tableTrees = new Map();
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
      return entry.tree.clone().range(lower, upper, order);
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
      return committedTree.clone().range(lower, upper, order);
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
      committedTree.clone().range(lower, upper, order),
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
        byIdTree.clone().range(lowerId, upperId, order),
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
      new ByIdEntryStream(byIdTree.clone().range(lowerId, upperId, order)),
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
    sourceStream: InternalEntryStream;
  } {
    const filters: Record<string, unknown>[] = [];
    let limit: number | null = null;
    for (let i = 0; i < query.operators.length; i++) {
      const op = query.operators[i]!;
      if ("filter" in op) {
        filters.push(op.filter);
      } else if ("limit" in op && limit === null) {
        limit = op.limit;
      }
    }

    const filterFn =
      filters.length === 0
        ? null
        : (doc: StoredDocument) => {
            for (let i = 0; i < filters.length; i++) {
              if (!evaluateFilter(doc, filters[i]!)) {
                return false;
              }
            }
            return true;
          };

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

        const filteredSearchStream = new SearchFilterStream(
          candidateBaseStream,
          source.filters,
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
    if (this._isRecordingOcc() && (limit === null || limit > 0)) {
      occInterval = {
        componentPath: this._componentPath,
        tableName,
        indexName: occIndexName,
        fields: cursorFields,
        lower: toKeyBound(predLower),
        upper: toKeyBound(predUpper),
      };
      this._occReadIntervals.push(occInterval);
    }

    let scanned = 0;
    let returned = 0;
    let closed = false;
    let exhausted = false;
    let lastScannedKey: IndexKeyTuple | null = null;
    let lastDocSize = 0;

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
      if ("limit" in op && limit === null) {
        limit = op.limit;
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
    this._occReadIntervals.push({
      componentPath: this._componentPath,
      tableName,
      indexName,
      fields,
      lower: toKeyBound(effLower),
      upper: toKeyBound(effUpper),
    });
  }

  first(
    query: QuerySpec,
    profileOut?: QueryProfileEntry[],
    onRead?: (doc: StoredDocument, size: number) => void,
  ): StoredDocument | null {
    const fast = this._prepareUnfilteredFastSeek(query);
    if (fast !== null) {
      if (fast.limit === 0) {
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

      if (profileOut !== undefined) {
        profileOut.push({
          componentPath: this._componentPath,
          tableName: fast.tableName,
          sourceType: fast.sourceType,
          indexName: fast.indexName,
          rowsScanned: docEntry !== null ? 1 : 0,
          rowsReturned: docEntry !== null ? 1 : 0,
          bytesRead: docEntry !== null ? docEntry.size : 0,
        });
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
      this._lastReadSize = docEntry.size;
      onRead?.(docEntry.doc, docEntry.size);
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
    let limit: number | null = null;
    for (let i = 0; i < query.operators.length; i++) {
      const op = query.operators[i]!;
      if ("limit" in op && limit === null) {
        limit = op.limit;
      }
    }
    if (limit === 1) {
      return this.first(query, profileOut, onRead);
    }

    const source = query.source;
    const tableNameForError =
      source.type === "FullTableScan"
        ? source.tableName
        : splitTableAndIndex(source.indexName)[0];

    const fast = this._prepareUnfilteredFastSeek(query);
    if (fast !== null) {
      if (fast.limit === 0) {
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

      if (profileOut !== undefined) {
        profileOut.push({
          componentPath: this._componentPath,
          tableName: fast.tableName,
          sourceType: fast.sourceType,
          indexName: fast.indexName,
          rowsScanned: entry2 !== null ? 2 : entry1 !== null ? 1 : 0,
          rowsReturned: entry2 !== null ? 2 : entry1 !== null ? 1 : 0,
          bytesRead:
            (entry1 !== null ? entry1.size : 0) +
            (entry2 !== null ? entry2.size : 0),
        });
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
      if (entry2 !== null) {
        onRead?.(entry2.doc, entry2.size);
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
    this._queryResults.set(id, open);
    return id;
  }

  queryNext(queryId: number): { value: StoredDocument | null; done: boolean } {
    let cursor = this._queryResults.get(queryId);
    if (cursor === undefined) {
      throw new Error("Bad queryId");
    }
    if (typeof cursor === "function") {
      try {
        cursor = cursor();
      } catch (err) {
        this._queryResults.delete(queryId);
        throw err;
      }
      this._queryResults.set(queryId, cursor);
    }
    const res = cursor.next();
    this._lastReadSize = cursor.lastDocSize;
    return res;
  }

  queryCleanup(queryId: number): void {
    const cursor = this._queryResults.get(queryId);
    if (cursor !== undefined) {
      if (typeof cursor !== "function") {
        cursor.close();
      }
      this._queryResults.delete(queryId);
    }
  }

  clearQueryResults(): void {
    if (this._queryResults.size === 0) {
      return;
    }
    for (const cursor of this._queryResults.values()) {
      if (typeof cursor !== "function") {
        cursor.close();
      }
    }
    this._queryResults.clear();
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
        this._occReadIntervals.push({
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
          this._occReadIntervals.push({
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
      this._occReadIntervals.push(occInterval);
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
      continueCursor = encodeCursorFromKey(scannedKeys[scannedKeys.length - 1]!);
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
    this._occReadIntervals = [];
    return intervals;
  }

  snapshot(): ComponentDbSnapshot {
    const tablesCopy = new Map<string, PersistentTableState>();
    for (const [name, tableState] of this._tables) {
      tablesCopy.set(name, cloneTableState(tableState));
    }
    const state: DatabaseSnapshotState = {
      tables: tablesCopy,
      storage: this._storage.clone(),
      nextDocIds: new Map(this._nextDocIds),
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
    this._tables = new Map();
    for (const [name, tableState] of state.tables) {
      this._tables.set(name, cloneTableState(tableState));
    }
    this._storage = state.storage.clone();
    this._nextDocIds = new Map(state.nextDocIds);
    this._lastCreationTime = state.lastCreationTime;
    this._txStack = [];
    this.clearQueryResults();
    this._occRecording = false;
    this._occReadIntervals = [];
  }

  fork(): PersistentDatabase {
    const forked = new PersistentDatabase(this._schemaDef, this._componentPath);
    forked.restore(this.snapshot());
    return forked;
  }
}
