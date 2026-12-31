import type { GenericSchema, SchemaDefinition } from "convex/server";
import type { GenericId, Value } from "convex/values";
import type { DatabaseSnapshotState } from "./database.js";
import type { IndexKeyElement } from "./values.js";

export type DocumentId = GenericId<string>;

export type StoredDocument = Record<string, Value> & {
  _id: DocumentId;
  _creationTime: number;
};

export interface DocEntry {
  readonly doc: StoredDocument;
  readonly sizeAndSlot: number;
  readonly nestedKeys: readonly string[] | null;
}

export type QueryOrder = "asc" | "desc";

export type IndexRangeBound =
  | { type: "Eq"; fieldPath: string; value: Value }
  | { type: "Gt"; fieldPath: string; value: Value }
  | { type: "Gte"; fieldPath: string; value: Value }
  | { type: "Lt"; fieldPath: string; value: Value }
  | { type: "Lte"; fieldPath: string; value: Value };

export type SearchFilterExpr =
  | { type: "Search"; fieldPath: string; value: string }
  | { type: "Eq"; fieldPath: string; value: Value };

export type QuerySourceSpec =
  | {
      type: "FullTableScan";
      tableName: string;
      order: QueryOrder | null;
    }
  | {
      type: "IndexRange";
      indexName: string;
      range: IndexRangeBound[];
      order: QueryOrder | null;
    }
  | {
      type: "Search";
      indexName: string;
      filters: SearchFilterExpr[];
    };

export type QueryOperatorSpec =
  | { filter: Record<string, unknown> }
  | { limit: number };

export type QuerySpec = {
  source: QuerySourceSpec;
  operators: QueryOperatorSpec[];
};

export type PaginateArgs = {
  query: QuerySpec;
  cursor: string | null;
  endCursor?: string | null;
  pageSize: number;
  maximumRowsRead?: number | null;
  maximumBytesRead?: number | null;
  onRead?: (doc: StoredDocument, size: number) => void;
};

export type PaginateResult = {
  page: StoredDocument[];
  isDone: boolean;
  continueCursor: string;
  splitCursor: string | null;
  pageStatus: "SplitRecommended" | "SplitRequired" | null;
};

export type VectorFilterExpr =
  | { type: "Eq"; fieldPath: string; value: Value }
  | { type: "Or"; expressions: VectorFilterExpr[] };

export type VectorSearchResult = {
  _id: DocumentId;
  _score: number;
};

export type QueryProfileEntry = {
  componentPath: string;
  tableName: string;
  sourceType: "FullTableScan" | "IndexRange" | "Search" | "Get";
  indexName: string | null;
  rowsScanned: number;
  rowsReturned: number;
  bytesRead: number;
};

export type KeyBound = {
  key: IndexKeyElement[];
  inclusive: boolean;
};

export type OccReadInterval = {
  componentPath: string;
  tableName: string;
  indexName: string;
  fields: string[];
  lower: KeyBound | null;
  upper: KeyBound | null;
};

export type OccWriteEntry = {
  componentPath: string;
  tableName: string;
  id: DocumentId;
  oldDoc: StoredDocument | null;
  newDoc: StoredDocument | null;
};

export type OccWriteDelta = {
  writes: Map<DocumentId, StoredDocument | null>;
  files: Map<DocumentId, Blob>;
  pendingCommitTsIds: Set<DocumentId>;
  writeEntries: OccWriteEntry[];
};

export type OccConflictDetails = {
  componentPath: string;
  tableName: string;
  indexName: string;
  conflictingId: DocumentId;
  readInterval: OccReadInterval;
};

export type ComponentDbSnapshot = {
  readonly componentPath: string;
  readonly schema: SchemaDefinition<GenericSchema, boolean> | null;
  readonly state: DatabaseSnapshotState;
};

export type NormalizeMode =
  | "insert"
  | "replace"
  | "patch"
  | "args"
  | "return"
  | "nestedArgs"
  | "nestedReturn"
  | "schedulerArgs"
  | "actionArgs"
  | "convexError";

export interface QueryStreamCursor {
  readonly lastDocSize: number;
  next(): { value: StoredDocument | null; done: boolean };
  close(): void;
}

export type SharedCounters = {
  nextDocIds: Map<string, number>;
  nextDocIdsShared?: boolean;
  overlayTable?: string | null;
  overlayNext?: number;
  lastCreationTime: number;
};
