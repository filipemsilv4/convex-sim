import type { PersistentDatabase } from "./database.js";
import type {
  KeyBound,
  OccConflictDetails,
  OccReadInterval,
  OccWriteEntry,
  StoredDocument,
} from "./types.js";
import {
  compareKeyTuples,
  evaluateFieldPath,
  type IndexKeyElement,
} from "./values.js";

export class OccConflictError extends Error {
  readonly details: OccConflictDetails;

  constructor(details: OccConflictDetails, message?: string) {
    super(
      message ??
        `OCC conflict on table "${details.tableName}" (index "${details.indexName}")` +
          (details.componentPath ? ` in component "${details.componentPath}"` : "") +
          ` for document "${details.conflictingId}"`,
    );
    this.name = "OccConflictError";
    this.details = details;
  }
}

function keyInBounds(
  key: readonly IndexKeyElement[],
  lower: KeyBound | null,
  upper: KeyBound | null,
): boolean {
  if (lower !== null) {
    const cmp = compareKeyTuples(key, lower.key);
    if (cmp < 0 || (cmp === 0 && !lower.inclusive)) {
      return false;
    }
  }
  if (upper !== null) {
    const cmp = compareKeyTuples(key, upper.key);
    if (cmp > 0 || (cmp === 0 && !upper.inclusive)) {
      return false;
    }
  }
  return true;
}

function extractKeyTuple(
  doc: StoredDocument,
  fields: readonly string[],
): IndexKeyElement[] {
  const key = new Array<IndexKeyElement>(fields.length);
  for (let i = 0; i < fields.length; i++) {
    key[i] = evaluateFieldPath(fields[i]!, doc);
  }
  return key;
}

export function detectOccConflict(
  db: PersistentDatabase,
  readIntervals: readonly OccReadInterval[],
  writeEntries: readonly OccWriteEntry[],
): OccConflictDetails | null {
  if (readIntervals.length === 0 || writeEntries.length === 0) {
    return null;
  }

  const writesByTable = new Map<string, OccWriteEntry[]>();
  for (let i = 0; i < writeEntries.length; i++) {
    const entry = writeEntries[i]!;
    const bucketKey = `${entry.componentPath}\0${entry.tableName}`;
    let bucket = writesByTable.get(bucketKey);
    if (bucket === undefined) {
      bucket = [];
      writesByTable.set(bucketKey, bucket);
    }
    bucket.push(entry);
  }

  for (let i = 0; i < readIntervals.length; i++) {
    const readInterval = readIntervals[i]!;
    const bucketKey = `${readInterval.componentPath}\0${readInterval.tableName}`;
    const writes = writesByTable.get(bucketKey);
    if (writes === undefined) {
      continue;
    }

    const fields =
      readInterval.fields.length > 0
        ? readInterval.fields
        : db.getIndexFields(readInterval.tableName, readInterval.indexName);

    for (let j = 0; j < writes.length; j++) {
      const write = writes[j]!;
      const docHits = (doc: StoredDocument | null) =>
        doc !== null &&
        keyInBounds(
          extractKeyTuple(doc, fields),
          readInterval.lower,
          readInterval.upper,
        );
      if (docHits(write.oldDoc) || docHits(write.newDoc)) {
        return {
          componentPath: readInterval.componentPath,
          tableName: readInterval.tableName,
          indexName: readInterval.indexName,
          conflictingId: write.id,
          readInterval,
        };
      }
    }
  }

  return null;
}
