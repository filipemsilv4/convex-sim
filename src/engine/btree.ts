import { RawMath } from "./intrinsics.js";

export type BTreeBound<K> = {
  key: K;
  inclusive: boolean;
};

const ORDER = 32;
const MAX_LEAF_KEYS = ORDER;
const MIN_LEAF_KEYS = ORDER >> 1;
const MAX_CHILDREN = ORDER;
const MIN_CHILDREN = ORDER >> 1;

let nextOwnerId = 1;

interface LeafNode<K, V> {
  readonly kind: "leaf";
  owner: number;
  keys: K[];
  values: V[];
  count: number;
}

interface InternalNode<K, V> {
  readonly kind: "internal";
  owner: number;
  keys: K[];
  children: BTreeNode<K, V>[];
  count: number;
}

type BTreeNode<K, V> = LeafNode<K, V> | InternalNode<K, V>;

export interface BTreeRangeCursor<K, V> extends IterableIterator<[K, V]> {
  nextEntry(): [K, V] | null;
  nextDoc(): V | null;
  close(): void;
}

const DONE_RESULT: IteratorReturnResult<undefined> = {
  value: undefined,
  done: true,
};

class EmptyBTreeCursor<K, V> implements BTreeRangeCursor<K, V> {
  nextEntry(): [K, V] | null {
    return null;
  }
  nextDoc(): V | null {
    return null;
  }
  close(): void {}
  next(): IteratorResult<[K, V]> {
    return DONE_RESULT;
  }
  return(): IteratorResult<[K, V]> {
    return DONE_RESULT;
  }
  [Symbol.iterator](): this {
    return this;
  }
}

const EMPTY_BTREE_CURSOR = new EmptyBTreeCursor<never, never>();

function emptyCursor<K, V>(): BTreeRangeCursor<K, V> {
  return EMPTY_BTREE_CURSOR as BTreeRangeCursor<K, V>;
}

function copyExact<T>(src: readonly T[]): T[] {
  const len = src.length;
  const out = new Array<T>(len);
  for (let i = 0; i < len; i++) {
    out[i] = src[i]!;
  }
  return out;
}

function copyExactSlice<T>(src: readonly T[], start: number, end: number): T[] {
  const len = end - start;
  const out = new Array<T>(len);
  for (let i = 0; i < len; i++) {
    out[i] = src[start + i]!;
  }
  return out;
}

function copyExactReplace<T>(src: readonly T[], idx: number, item: T): T[] {
  const len = src.length;
  const out = new Array<T>(len);
  for (let i = 0; i < len; i++) {
    out[i] = src[i]!;
  }
  out[idx] = item;
  return out;
}

function copyExactInsert<T>(src: readonly T[], idx: number, item: T): T[] {
  const len = src.length;
  const out = new Array<T>(len + 1);
  for (let i = 0; i < idx; i++) {
    out[i] = src[i]!;
  }
  out[idx] = item;
  for (let i = idx; i < len; i++) {
    out[i + 1] = src[i]!;
  }
  return out;
}

function copyExactInsertChild<T>(
  src: readonly T[],
  idx: number,
  leftItem: T,
  rightItem: T,
): T[] {
  const len = src.length;
  const out = new Array<T>(len + 1);
  for (let i = 0; i < idx; i++) {
    out[i] = src[i]!;
  }
  out[idx] = leftItem;
  out[idx + 1] = rightItem;
  for (let i = idx + 1; i < len; i++) {
    out[i + 1] = src[i]!;
  }
  return out;
}

function copyExactRemove<T>(src: readonly T[], idx: number): T[] {
  const len = src.length;
  const out = new Array<T>(len - 1);
  for (let i = 0; i < idx; i++) {
    out[i] = src[i]!;
  }
  for (let i = idx + 1; i < len; i++) {
    out[i - 1] = src[i]!;
  }
  return out;
}

function copyExactConcat<T>(left: readonly T[], right: readonly T[]): T[] {
  const lLen = left.length;
  const rLen = right.length;
  const out = new Array<T>(lLen + rLen);
  for (let i = 0; i < lLen; i++) {
    out[i] = left[i]!;
  }
  for (let i = 0; i < rLen; i++) {
    out[lLen + i] = right[i]!;
  }
  return out;
}

function copyExactConcatWithSep<T>(
  left: readonly T[],
  sep: T,
  right: readonly T[],
): T[] {
  const lLen = left.length;
  const rLen = right.length;
  const out = new Array<T>(lLen + 1 + rLen);
  for (let i = 0; i < lLen; i++) {
    out[i] = left[i]!;
  }
  out[lLen] = sep;
  for (let i = 0; i < rLen; i++) {
    out[lLen + 1 + i] = right[i]!;
  }
  return out;
}

function insertAt<T>(arr: T[], idx: number, item: T): void {
  const len = arr.length;
  if (idx === len) {
    arr.push(item);
  } else {
    arr.push(arr[len - 1]!);
    for (let i = len - 1; i > idx; i--) {
      arr[i] = arr[i - 1]!;
    }
    arr[idx] = item;
  }
}

function makeLeaf<K, V>(
  owner: number,
  keys: K[],
  values: V[],
): LeafNode<K, V> {
  return {
    kind: "leaf",
    owner,
    keys,
    values,
    count: keys.length,
  };
}

function makeInternal<K, V>(
  owner: number,
  keys: K[],
  children: BTreeNode<K, V>[],
  count: number,
): InternalNode<K, V> {
  return {
    kind: "internal",
    owner,
    keys,
    children,
    count,
  };
}

function sumCounts<K, V>(children: readonly BTreeNode<K, V>[]): number {
  let total = 0;
  for (let i = 0; i < children.length; i++) {
    total += children[i]!.count;
  }
  return total;
}

function firstLeafOf<K, V>(node: BTreeNode<K, V>): LeafNode<K, V> {
  let cur = node;
  while (cur.kind === "internal") {
    cur = cur.children[0]!;
  }
  return cur;
}

function lastLeafOf<K, V>(node: BTreeNode<K, V>): LeafNode<K, V> {
  let cur = node;
  while (cur.kind === "internal") {
    cur = cur.children[cur.children.length - 1]!;
  }
  return cur;
}

function buildBottomUpRoot<K, V>(
  owner: number,
  keys: readonly K[],
  values: readonly V[],
): BTreeNode<K, V> | null {
  const n = keys.length;
  if (n === 0) {
    return null;
  }
  if (n <= MAX_LEAF_KEYS) {
    return makeLeaf(owner, keys.slice(), values.slice());
  }

  const numLeaves = RawMath.ceil(n / MAX_LEAF_KEYS);
  const baseLeaf = RawMath.floor(n / numLeaves);
  const remLeaf = n % numLeaves;

  let level: BTreeNode<K, V>[] = new Array(numLeaves);
  let minKeys: K[] = new Array(numLeaves);
  let offset = 0;
  for (let i = 0; i < numLeaves; i++) {
    const chunk = baseLeaf + (i < remLeaf ? 1 : 0);
    const end = offset + chunk;
    const leafKeys = keys.slice(offset, end);
    const leafVals = values.slice(offset, end);
    level[i] = makeLeaf(owner, leafKeys, leafVals);
    minKeys[i] = leafKeys[0]!;
    offset = end;
  }

  while (level.length > 1) {
    const m = level.length;
    if (m <= MAX_CHILDREN) {
      return makeInternal(owner, minKeys.slice(1), level, sumCounts(level));
    }
    const numParents = RawMath.ceil(m / MAX_CHILDREN);
    const baseChildren = RawMath.floor(m / numParents);
    const remChildren = m % numParents;
    const nextLevel: BTreeNode<K, V>[] = new Array(numParents);
    const nextMinKeys: K[] = new Array(numParents);
    let childOffset = 0;
    for (let p = 0; p < numParents; p++) {
      const c = baseChildren + (p < remChildren ? 1 : 0);
      const end = childOffset + c;
      const children = level.slice(childOffset, end);
      const sepKeys = minKeys.slice(childOffset + 1, end);
      nextLevel[p] = makeInternal(owner, sepKeys, children, sumCounts(children));
      nextMinKeys[p] = minKeys[childOffset]!;
      childOffset = end;
    }
    level = nextLevel;
    minKeys = nextMinKeys;
  }

  return level[0]!;
}

function lowerBound<K>(
  keys: readonly K[],
  target: K,
  compare: (a: K, b: K) => number,
): number {
  let lo = 0;
  let hi = keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compare(keys[mid]!, target) < 0) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function upperBound<K>(
  keys: readonly K[],
  target: K,
  compare: (a: K, b: K) => number,
): number {
  let lo = 0;
  let hi = keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compare(keys[mid]!, target) <= 0) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function strLowerBound<K extends string>(keys: readonly K[], target: K): number {
  let lo = 0;
  let hi = keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (keys[mid]! < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function strUpperBound<K extends string>(keys: readonly K[], target: K): number {
  let lo = 0;
  let hi = keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (keys[mid]! <= target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

abstract class BaseBTreeCursor<K, V> implements BTreeRangeCursor<K, V> {
  protected _stackNodes: InternalNode<K, V>[] | null = null;
  protected _stackIdx: number[] | null = null;
  protected _leaf: LeafNode<K, V> | null = null;
  protected _leafIdx = 0;

  protected _advanceLeaf(): void {
    const stackNodes = this._stackNodes;
    const stackIdx = this._stackIdx;
    this._leaf = null;
    if (stackNodes === null || stackIdx === null) {
      return;
    }
    while (stackNodes.length > 0) {
      const top = stackNodes.length - 1;
      const parent = stackNodes[top]!;
      const nextChild = stackIdx[top]! + 1;
      if (nextChild < parent.children.length) {
        stackIdx[top] = nextChild;
        let next: BTreeNode<K, V> = parent.children[nextChild]!;
        while (next.kind === "internal") {
          stackNodes.push(next);
          stackIdx.push(0);
          next = next.children[0]!;
        }
        this._leaf = next;
        this._leafIdx = 0;
        return;
      }
      stackNodes.pop();
      stackIdx.pop();
    }
  }

  protected _retreatLeaf(): void {
    const stackNodes = this._stackNodes;
    const stackIdx = this._stackIdx;
    this._leaf = null;
    if (stackNodes === null || stackIdx === null) {
      return;
    }
    while (stackNodes.length > 0) {
      const top = stackNodes.length - 1;
      const parent = stackNodes[top]!;
      const prevChild = stackIdx[top]! - 1;
      if (prevChild >= 0) {
        stackIdx[top] = prevChild;
        let prev: BTreeNode<K, V> = parent.children[prevChild]!;
        while (prev.kind === "internal") {
          const lastIdx = prev.children.length - 1;
          stackNodes.push(prev);
          stackIdx.push(lastIdx);
          prev = prev.children[lastIdx]!;
        }
        this._leaf = prev;
        this._leafIdx = prev.keys.length - 1;
        return;
      }
      stackNodes.pop();
      stackIdx.pop();
    }
  }

  abstract nextEntry(): [K, V] | null;
  abstract nextDoc(): V | null;

  close(): void {
    this._leaf = null;
    this._stackNodes = null;
    this._stackIdx = null;
  }

  next(): IteratorResult<[K, V]> {
    const entry = this.nextEntry();
    if (entry === null) {
      return DONE_RESULT;
    }
    return { value: entry, done: false };
  }

  return(): IteratorResult<[K, V]> {
    this.close();
    return DONE_RESULT;
  }

  [Symbol.iterator](): this {
    return this;
  }
}

class BTreeAscCursor<K, V> extends BaseBTreeCursor<K, V> {
  private readonly _compare: (a: K, b: K) => number;
  private readonly _upper: BTreeBound<K> | null;

  constructor(
    root: BTreeNode<K, V>,
    compare: (a: K, b: K) => number,
    lower: BTreeBound<K> | null,
    upper: BTreeBound<K> | null,
  ) {
    super();
    this._compare = compare;
    this._upper = upper;
    let node: BTreeNode<K, V> = root;
    if (node.kind === "internal") {
      const stackNodes: InternalNode<K, V>[] = [];
      const stackIdx: number[] = [];
      while (node.kind === "internal") {
        const childIdx: number =
          lower === null ? 0 : upperBound(node.keys, lower.key, compare);
        stackNodes.push(node);
        stackIdx.push(childIdx);
        node = node.children[childIdx]!;
      }
      this._stackNodes = stackNodes;
      this._stackIdx = stackIdx;
    }
    this._leaf = node;
    this._leafIdx =
      lower === null
        ? 0
        : lower.inclusive
          ? lowerBound(node.keys, lower.key, compare)
          : upperBound(node.keys, lower.key, compare);
  }

  nextEntry(): [K, V] | null {
    const upper = this._upper;
    const compare = this._compare;
    while (this._leaf !== null) {
      const leaf = this._leaf;
      const idx = this._leafIdx;
      if (idx < leaf.keys.length) {
        const k = leaf.keys[idx]!;
        if (upper !== null) {
          const c = compare(k, upper.key);
          if (c > 0 || (c === 0 && !upper.inclusive)) {
            this._leaf = null;
            return null;
          }
        }
        this._leafIdx = idx + 1;
        return [k, leaf.values[idx]!];
      }
      this._advanceLeaf();
    }
    return null;
  }

  nextDoc(): V | null {
    const upper = this._upper;
    const compare = this._compare;
    while (this._leaf !== null) {
      const leaf = this._leaf;
      const idx = this._leafIdx;
      if (idx < leaf.keys.length) {
        if (upper !== null) {
          const c = compare(leaf.keys[idx]!, upper.key);
          if (c > 0 || (c === 0 && !upper.inclusive)) {
            this._leaf = null;
            return null;
          }
        }
        this._leafIdx = idx + 1;
        return leaf.values[idx]!;
      }
      this._advanceLeaf();
    }
    return null;
  }
}

class BTreeDescCursor<K, V> extends BaseBTreeCursor<K, V> {
  private readonly _compare: (a: K, b: K) => number;
  private readonly _lower: BTreeBound<K> | null;

  constructor(
    root: BTreeNode<K, V>,
    compare: (a: K, b: K) => number,
    lower: BTreeBound<K> | null,
    upper: BTreeBound<K> | null,
  ) {
    super();
    this._compare = compare;
    this._lower = lower;
    let node: BTreeNode<K, V> = root;
    if (node.kind === "internal") {
      const stackNodes: InternalNode<K, V>[] = [];
      const stackIdx: number[] = [];
      while (node.kind === "internal") {
        const childIdx: number =
          upper === null
            ? node.children.length - 1
            : upper.inclusive
              ? upperBound(node.keys, upper.key, compare)
              : lowerBound(node.keys, upper.key, compare);
        stackNodes.push(node);
        stackIdx.push(childIdx);
        node = node.children[childIdx]!;
      }
      this._stackNodes = stackNodes;
      this._stackIdx = stackIdx;
    }
    this._leaf = node;
    this._leafIdx =
      upper === null
        ? node.keys.length - 1
        : (upper.inclusive
            ? upperBound(node.keys, upper.key, compare)
            : lowerBound(node.keys, upper.key, compare)) - 1;
  }

  nextEntry(): [K, V] | null {
    const lower = this._lower;
    const compare = this._compare;
    while (this._leaf !== null) {
      const leaf = this._leaf;
      const idx = this._leafIdx;
      if (idx >= 0) {
        const k = leaf.keys[idx]!;
        if (lower !== null) {
          const c = compare(k, lower.key);
          if (c < 0 || (c === 0 && !lower.inclusive)) {
            this._leaf = null;
            return null;
          }
        }
        this._leafIdx = idx - 1;
        return [k, leaf.values[idx]!];
      }
      this._retreatLeaf();
    }
    return null;
  }

  nextDoc(): V | null {
    const lower = this._lower;
    const compare = this._compare;
    while (this._leaf !== null) {
      const leaf = this._leaf;
      const idx = this._leafIdx;
      if (idx >= 0) {
        if (lower !== null) {
          const c = compare(leaf.keys[idx]!, lower.key);
          if (c < 0 || (c === 0 && !lower.inclusive)) {
            this._leaf = null;
            return null;
          }
        }
        this._leafIdx = idx - 1;
        return leaf.values[idx]!;
      }
      this._retreatLeaf();
    }
    return null;
  }
}

class StringBTreeAscCursor<K extends string, V> extends BaseBTreeCursor<K, V> {
  private readonly _upper: BTreeBound<K> | null;

  constructor(
    root: BTreeNode<K, V>,
    lower: BTreeBound<K> | null,
    upper: BTreeBound<K> | null,
  ) {
    super();
    this._upper = upper;
    let node: BTreeNode<K, V> = root;
    if (node.kind === "internal") {
      const stackNodes: InternalNode<K, V>[] = [];
      const stackIdx: number[] = [];
      while (node.kind === "internal") {
        const childIdx: number =
          lower === null ? 0 : strUpperBound(node.keys, lower.key);
        stackNodes.push(node);
        stackIdx.push(childIdx);
        node = node.children[childIdx]!;
      }
      this._stackNodes = stackNodes;
      this._stackIdx = stackIdx;
    }
    this._leaf = node;
    this._leafIdx =
      lower === null
        ? 0
        : lower.inclusive
          ? strLowerBound(node.keys, lower.key)
          : strUpperBound(node.keys, lower.key);
  }

  nextEntry(): [K, V] | null {
    const upper = this._upper;
    while (this._leaf !== null) {
      const leaf = this._leaf;
      const idx = this._leafIdx;
      if (idx < leaf.keys.length) {
        const k = leaf.keys[idx]!;
        if (upper !== null) {
          if (k > upper.key || (k === upper.key && !upper.inclusive)) {
            this._leaf = null;
            return null;
          }
        }
        this._leafIdx = idx + 1;
        return [k, leaf.values[idx]!];
      }
      this._advanceLeaf();
    }
    return null;
  }

  nextDoc(): V | null {
    const upper = this._upper;
    while (this._leaf !== null) {
      const leaf = this._leaf;
      const idx = this._leafIdx;
      if (idx < leaf.keys.length) {
        if (upper !== null) {
          const k = leaf.keys[idx]!;
          if (k > upper.key || (k === upper.key && !upper.inclusive)) {
            this._leaf = null;
            return null;
          }
        }
        this._leafIdx = idx + 1;
        return leaf.values[idx]!;
      }
      this._advanceLeaf();
    }
    return null;
  }
}

class StringBTreeDescCursor<K extends string, V> extends BaseBTreeCursor<K, V> {
  private readonly _lower: BTreeBound<K> | null;

  constructor(
    root: BTreeNode<K, V>,
    lower: BTreeBound<K> | null,
    upper: BTreeBound<K> | null,
  ) {
    super();
    this._lower = lower;
    let node: BTreeNode<K, V> = root;
    if (node.kind === "internal") {
      const stackNodes: InternalNode<K, V>[] = [];
      const stackIdx: number[] = [];
      while (node.kind === "internal") {
        const childIdx: number =
          upper === null
            ? node.children.length - 1
            : upper.inclusive
              ? strUpperBound(node.keys, upper.key)
              : strLowerBound(node.keys, upper.key);
        stackNodes.push(node);
        stackIdx.push(childIdx);
        node = node.children[childIdx]!;
      }
      this._stackNodes = stackNodes;
      this._stackIdx = stackIdx;
    }
    this._leaf = node;
    this._leafIdx =
      upper === null
        ? node.keys.length - 1
        : (upper.inclusive
            ? strUpperBound(node.keys, upper.key)
            : strLowerBound(node.keys, upper.key)) - 1;
  }

  nextEntry(): [K, V] | null {
    const lower = this._lower;
    while (this._leaf !== null) {
      const leaf = this._leaf;
      const idx = this._leafIdx;
      if (idx >= 0) {
        const k = leaf.keys[idx]!;
        if (lower !== null) {
          if (k < lower.key || (k === lower.key && !lower.inclusive)) {
            this._leaf = null;
            return null;
          }
        }
        this._leafIdx = idx - 1;
        return [k, leaf.values[idx]!];
      }
      this._retreatLeaf();
    }
    return null;
  }

  nextDoc(): V | null {
    const lower = this._lower;
    while (this._leaf !== null) {
      const leaf = this._leaf;
      const idx = this._leafIdx;
      if (idx >= 0) {
        if (lower !== null) {
          const k = leaf.keys[idx]!;
          if (k < lower.key || (k === lower.key && !lower.inclusive)) {
            this._leaf = null;
            return null;
          }
        }
        this._leafIdx = idx - 1;
        return leaf.values[idx]!;
      }
      this._retreatLeaf();
    }
    return null;
  }
}

interface InsertScratch<K, V> {
  splitRight: BTreeNode<K, V> | null;
  promotedKey: K | undefined;
  inserted: boolean;
  prevValue: V | undefined;
}

const SHARED_INSERT_SCRATCH: InsertScratch<unknown, unknown> = {
  splitRight: null,
  promotedKey: undefined,
  inserted: false,
  prevValue: undefined,
};

interface DeleteScratch<V> {
  prevValue: V | undefined;
}

const SHARED_DELETE_SCRATCH: DeleteScratch<unknown> = {
  prevValue: undefined,
};

function readSplitRight<K, V>(
  scratch: InsertScratch<K, V>,
): BTreeNode<K, V> | null {
  return scratch.splitRight;
}

function insertIntoLeaf<K, V>(
  node: LeafNode<K, V>,
  idx: number,
  key: K,
  value: V,
  owner: number,
  scratch: InsertScratch<K, V>,
): LeafNode<K, V> {
  if (node.owner === owner) {
    const targetKeys = node.keys;
    const targetValues = node.values;
    insertAt(targetKeys, idx, key);
    insertAt(targetValues, idx, value);
    const nextLen = targetKeys.length;
    if (nextLen <= MAX_LEAF_KEYS) {
      scratch.splitRight = null;
      node.count = nextLen;
      return node;
    }
    const mid = idx === nextLen - 1 ? MAX_LEAF_KEYS : nextLen >> 1;
    const rightKeys = targetKeys.slice(mid);
    const rightValues = targetValues.slice(mid);
    targetKeys.length = mid;
    targetValues.length = mid;
    scratch.promotedKey = rightKeys[0]!;
    scratch.splitRight = makeLeaf(owner, rightKeys, rightValues);
    node.count = mid;
    return node;
  }

  const srcKeys = node.keys;
  const srcValues = node.values;
  const len = srcKeys.length;
  const nextLen = len + 1;
  if (nextLen <= MAX_LEAF_KEYS) {
    scratch.splitRight = null;
    return makeLeaf(
      owner,
      copyExactInsert(srcKeys, idx, key),
      copyExactInsert(srcValues, idx, value),
    );
  }

  const mid = idx === len ? MAX_LEAF_KEYS : nextLen >> 1;
  const rightLen = nextLen - mid;
  const leftKeys = new Array<K>(mid);
  const leftValues = new Array<V>(mid);
  const rightKeys = new Array<K>(rightLen);
  const rightValues = new Array<V>(rightLen);
  for (let i = 0; i < mid; i++) {
    if (i < idx) {
      leftKeys[i] = srcKeys[i]!;
      leftValues[i] = srcValues[i]!;
    } else if (i === idx) {
      leftKeys[i] = key;
      leftValues[i] = value;
    } else {
      leftKeys[i] = srcKeys[i - 1]!;
      leftValues[i] = srcValues[i - 1]!;
    }
  }
  for (let i = 0; i < rightLen; i++) {
    const pos = mid + i;
    if (pos < idx) {
      rightKeys[i] = srcKeys[pos]!;
      rightValues[i] = srcValues[pos]!;
    } else if (pos === idx) {
      rightKeys[i] = key;
      rightValues[i] = value;
    } else {
      rightKeys[i] = srcKeys[pos - 1]!;
      rightValues[i] = srcValues[pos - 1]!;
    }
  }
  scratch.promotedKey = rightKeys[0]!;
  scratch.splitRight = makeLeaf(owner, rightKeys, rightValues);
  return makeLeaf(owner, leftKeys, leftValues);
}

function insertIntoInternal<K, V>(
  node: InternalNode<K, V>,
  childIdx: number,
  childNode: BTreeNode<K, V>,
  owner: number,
  scratch: InsertScratch<K, V>,
): InternalNode<K, V> {
  const childSplitRight = scratch.splitRight;
  const nextCount = node.count + (scratch.inserted ? 1 : 0);

  if (childSplitRight === null) {
    if (node.owner === owner) {
      node.children[childIdx] = childNode;
      node.count = nextCount;
      return node;
    }
    return makeInternal(
      owner,
      copyExact(node.keys),
      copyExactReplace(node.children, childIdx, childNode),
      nextCount,
    );
  }

  if (node.owner === owner) {
    const targetKeys = node.keys;
    const targetChildren = node.children;
    insertAt(targetKeys, childIdx, scratch.promotedKey!);
    targetChildren[childIdx] = childNode;
    insertAt(targetChildren, childIdx + 1, childSplitRight);

    if (targetChildren.length <= MAX_CHILDREN) {
      scratch.splitRight = null;
      node.count = nextCount;
      return node;
    }

    const mid = targetKeys.length >> 1;
    const promotedKey = targetKeys[mid]!;
    const rightKeys = targetKeys.slice(mid + 1);
    targetKeys.length = mid;
    const rightChildren = targetChildren.slice(mid + 1);
    targetChildren.length = mid + 1;
    const leftCount = sumCounts(targetChildren);
    const rightCount = nextCount - leftCount;
    scratch.promotedKey = promotedKey;
    scratch.splitRight = makeInternal(
      owner,
      rightKeys,
      rightChildren,
      rightCount,
    );
    node.count = leftCount;
    return node;
  }

  const nextKeys = copyExactInsert(node.keys, childIdx, scratch.promotedKey!);
  const nextChildren = copyExactInsertChild(
    node.children,
    childIdx,
    childNode,
    childSplitRight,
  );

  if (nextChildren.length <= MAX_CHILDREN) {
    scratch.splitRight = null;
    return makeInternal(owner, nextKeys, nextChildren, nextCount);
  }

  const mid = nextKeys.length >> 1;
  const promotedKey = nextKeys[mid]!;
  const leftKeys = copyExactSlice(nextKeys, 0, mid);
  const rightKeys = copyExactSlice(nextKeys, mid + 1, nextKeys.length);
  const leftChildren = copyExactSlice(nextChildren, 0, mid + 1);
  const rightChildren = copyExactSlice(
    nextChildren,
    mid + 1,
    nextChildren.length,
  );
  const leftCount = sumCounts(leftChildren);
  const rightCount = nextCount - leftCount;
  scratch.promotedKey = promotedKey;
  scratch.splitRight = makeInternal(owner, rightKeys, rightChildren, rightCount);
  return makeInternal(owner, leftKeys, leftChildren, leftCount);
}

function replaceLeafValue<K, V>(
  node: LeafNode<K, V>,
  idx: number,
  value: V,
  owner: number,
): LeafNode<K, V> {
  if (node.owner === owner) {
    node.values[idx] = value;
    return node;
  }
  return makeLeaf(
    owner,
    copyExact(node.keys),
    copyExactReplace(node.values, idx, value),
  );
}

function removeFromLeaf<K, V>(
  node: LeafNode<K, V>,
  idx: number,
  owner: number,
): LeafNode<K, V> {
  if (node.owner === owner) {
    node.keys.splice(idx, 1);
    node.values.splice(idx, 1);
    node.count = node.keys.length;
    return node;
  }
  return makeLeaf(
    owner,
    copyExactRemove(node.keys, idx),
    copyExactRemove(node.values, idx),
  );
}

function shrinkDeletedRoot<K, V>(
  node: BTreeNode<K, V>,
): BTreeNode<K, V> | null {
  if (node.kind === "leaf") {
    return node.keys.length === 0 ? null : node;
  }
  return node.children.length === 1 ? node.children[0]! : node;
}

function rebalanceAfterDelete<K, V>(
  targetNode: InternalNode<K, V>,
  childIdx: number,
  owner: number,
): InternalNode<K, V> {
  const child = targetNode.children[childIdx]!;
  const underflow =
    child.kind === "leaf"
      ? child.keys.length < MIN_LEAF_KEYS
      : child.children.length < MIN_CHILDREN;

  if (!underflow) {
    return targetNode;
  }

  const keys = targetNode.keys;
  const children = targetNode.children;

  if (childIdx > 0) {
    const leftSib = children[childIdx - 1]!;
    if (
      leftSib.kind === "leaf" &&
      child.kind === "leaf" &&
      leftSib.keys.length > MIN_LEAF_KEYS
    ) {
      let movedKey: K;
      let movedVal: V;
      if (leftSib.owner === owner) {
        movedKey = leftSib.keys.pop()!;
        movedVal = leftSib.values.pop()!;
        leftSib.count = leftSib.keys.length;
      } else {
        movedKey = leftSib.keys[leftSib.keys.length - 1]!;
        movedVal = leftSib.values[leftSib.values.length - 1]!;
        children[childIdx - 1] = makeLeaf(
          owner,
          copyExactSlice(leftSib.keys, 0, leftSib.keys.length - 1),
          copyExactSlice(leftSib.values, 0, leftSib.values.length - 1),
        );
      }
      child.keys.unshift(movedKey);
      child.values.unshift(movedVal);
      child.count = child.keys.length;
      keys[childIdx - 1] = movedKey;
      return targetNode;
    }
    if (
      leftSib.kind === "internal" &&
      child.kind === "internal" &&
      leftSib.children.length > MIN_CHILDREN
    ) {
      const pulledSep = keys[childIdx - 1]!;
      let movedChild: BTreeNode<K, V>;
      let promotedKey: K;
      if (leftSib.owner === owner) {
        movedChild = leftSib.children.pop()!;
        promotedKey = leftSib.keys.pop()!;
        leftSib.count -= movedChild.count;
      } else {
        movedChild = leftSib.children[leftSib.children.length - 1]!;
        promotedKey = leftSib.keys[leftSib.keys.length - 1]!;
        children[childIdx - 1] = makeInternal(
          owner,
          copyExactSlice(leftSib.keys, 0, leftSib.keys.length - 1),
          copyExactSlice(leftSib.children, 0, leftSib.children.length - 1),
          leftSib.count - movedChild.count,
        );
      }
      child.keys.unshift(pulledSep);
      child.children.unshift(movedChild);
      child.count += movedChild.count;
      keys[childIdx - 1] = promotedKey;
      return targetNode;
    }
  }

  if (childIdx < children.length - 1) {
    const rightSib = children[childIdx + 1]!;
    if (
      rightSib.kind === "leaf" &&
      child.kind === "leaf" &&
      rightSib.keys.length > MIN_LEAF_KEYS
    ) {
      let movedKey: K;
      let movedVal: V;
      let newSep: K;
      if (rightSib.owner === owner) {
        movedKey = rightSib.keys.shift()!;
        movedVal = rightSib.values.shift()!;
        rightSib.count = rightSib.keys.length;
        newSep = rightSib.keys[0]!;
      } else {
        movedKey = rightSib.keys[0]!;
        movedVal = rightSib.values[0]!;
        const nextRightKeys = copyExactSlice(
          rightSib.keys,
          1,
          rightSib.keys.length,
        );
        const nextRightVals = copyExactSlice(
          rightSib.values,
          1,
          rightSib.values.length,
        );
        children[childIdx + 1] = makeLeaf(
          owner,
          nextRightKeys,
          nextRightVals,
        );
        newSep = nextRightKeys[0]!;
      }
      child.keys.push(movedKey);
      child.values.push(movedVal);
      child.count = child.keys.length;
      keys[childIdx] = newSep;
      return targetNode;
    }
    if (
      rightSib.kind === "internal" &&
      child.kind === "internal" &&
      rightSib.children.length > MIN_CHILDREN
    ) {
      const pulledSep = keys[childIdx]!;
      let movedChild: BTreeNode<K, V>;
      let promotedKey: K;
      if (rightSib.owner === owner) {
        movedChild = rightSib.children.shift()!;
        promotedKey = rightSib.keys.shift()!;
        rightSib.count -= movedChild.count;
      } else {
        movedChild = rightSib.children[0]!;
        promotedKey = rightSib.keys[0]!;
        children[childIdx + 1] = makeInternal(
          owner,
          copyExactSlice(rightSib.keys, 1, rightSib.keys.length),
          copyExactSlice(rightSib.children, 1, rightSib.children.length),
          rightSib.count - movedChild.count,
        );
      }
      child.keys.push(pulledSep);
      child.children.push(movedChild);
      child.count += movedChild.count;
      keys[childIdx] = promotedKey;
      return targetNode;
    }
  }

  const mergeIdx = childIdx > 0 ? childIdx - 1 : 0;
  const left = children[mergeIdx]!;
  const right = children[mergeIdx + 1]!;
  const sepKey = keys[mergeIdx]!;

  let merged: BTreeNode<K, V>;
  if (left.kind === "leaf" && right.kind === "leaf") {
    if (left.owner === owner) {
      left.keys.push(...right.keys);
      left.values.push(...right.values);
      left.count = left.keys.length;
      merged = left;
    } else {
      merged = makeLeaf(
        owner,
        copyExactConcat(left.keys, right.keys),
        copyExactConcat(left.values, right.values),
      );
    }
  } else if (left.kind === "internal" && right.kind === "internal") {
    if (left.owner === owner) {
      left.keys.push(sepKey, ...right.keys);
      left.children.push(...right.children);
      left.count += right.count;
      merged = left;
    } else {
      merged = makeInternal(
        owner,
        copyExactConcatWithSep(left.keys, sepKey, right.keys),
        copyExactConcat(left.children, right.children),
        left.count + right.count,
      );
    }
  } else {
    throw new Error(
      "PersistentBTree invariant violated: mismatched sibling heights",
    );
  }

  keys.splice(mergeIdx, 1);
  children.splice(mergeIdx, 2, merged);
  return targetNode;
}

function updateInternalAfterDelete<K, V>(
  node: InternalNode<K, V>,
  childIdx: number,
  nextChild: BTreeNode<K, V>,
  owner: number,
): InternalNode<K, V> {
  const nextCount = node.count - 1;
  let targetNode: InternalNode<K, V>;
  if (node.owner === owner) {
    targetNode = node;
    targetNode.children[childIdx] = nextChild;
    targetNode.count = nextCount;
  } else {
    targetNode = makeInternal(
      owner,
      copyExact(node.keys),
      copyExactReplace(node.children, childIdx, nextChild),
      nextCount,
    );
  }
  return rebalanceAfterDelete(targetNode, childIdx, owner);
}

interface SeekPosition<K, V> {
  readonly leaf: LeafNode<K, V>;
  readonly leafIdx: number;
  readonly altBranchNode: InternalNode<K, V> | null;
  readonly altBranchChildIdx: number;
  readonly jumped: boolean;
}

function seekAscPosition<K, V>(
  root: BTreeNode<K, V>,
  lower: BTreeBound<K> | null,
  findLower: (keys: readonly K[], target: K) => number,
  findUpper: (keys: readonly K[], target: K) => number,
): SeekPosition<K, V> | null {
  let node: BTreeNode<K, V> = root;
  let altBranchNode: InternalNode<K, V> | null = null;
  let altBranchChildIdx = 0;
  while (node.kind === "internal") {
    const childIdx = lower === null ? 0 : findUpper(node.keys, lower.key);
    if (childIdx + 1 < node.children.length) {
      altBranchNode = node;
      altBranchChildIdx = childIdx + 1;
    }
    node = node.children[childIdx]!;
  }
  let leaf: LeafNode<K, V> = node;
  let leafIdx =
    lower === null
      ? 0
      : lower.inclusive
        ? findLower(leaf.keys, lower.key)
        : findUpper(leaf.keys, lower.key);
  let jumped = false;
  if (leafIdx >= leaf.keys.length) {
    if (altBranchNode === null) {
      return null;
    }
    leaf = firstLeafOf(altBranchNode.children[altBranchChildIdx]!);
    leafIdx = 0;
    altBranchNode = null;
    altBranchChildIdx = 0;
    jumped = true;
  }
  return { leaf, leafIdx, altBranchNode, altBranchChildIdx, jumped };
}

function seekDescPosition<K, V>(
  root: BTreeNode<K, V>,
  upper: BTreeBound<K> | null,
  findLower: (keys: readonly K[], target: K) => number,
  findUpper: (keys: readonly K[], target: K) => number,
): SeekPosition<K, V> | null {
  let node: BTreeNode<K, V> = root;
  let altBranchNode: InternalNode<K, V> | null = null;
  let altBranchChildIdx = 0;
  while (node.kind === "internal") {
    const childIdx =
      upper === null
        ? node.children.length - 1
        : upper.inclusive
          ? findUpper(node.keys, upper.key)
          : findLower(node.keys, upper.key);
    if (childIdx > 0) {
      altBranchNode = node;
      altBranchChildIdx = childIdx - 1;
    }
    node = node.children[childIdx]!;
  }
  let leaf: LeafNode<K, V> = node;
  let leafIdx =
    upper === null
      ? leaf.keys.length - 1
      : (upper.inclusive
          ? findUpper(leaf.keys, upper.key)
          : findLower(leaf.keys, upper.key)) - 1;
  let jumped = false;
  if (leafIdx < 0) {
    if (altBranchNode === null) {
      return null;
    }
    leaf = lastLeafOf(altBranchNode.children[altBranchChildIdx]!);
    leafIdx = leaf.keys.length - 1;
    altBranchNode = null;
    altBranchChildIdx = 0;
    jumped = true;
  }
  return { leaf, leafIdx, altBranchNode, altBranchChildIdx, jumped };
}

function walkAscRange<K, V>(
  node: BTreeNode<K, V>,
  lower: BTreeBound<K> | null,
  upper: BTreeBound<K> | null,
  findLower: (keys: readonly K[], target: K) => number,
  findUpper: (keys: readonly K[], target: K) => number,
  visit: (key: K, value: V) => boolean,
): boolean {
  if (node.kind === "leaf") {
    const keys = node.keys;
    const values = node.values;
    const start =
      lower === null
        ? 0
        : lower.inclusive
          ? findLower(keys, lower.key)
          : findUpper(keys, lower.key);
    const end =
      upper === null
        ? keys.length
        : upper.inclusive
          ? findUpper(keys, upper.key)
          : findLower(keys, upper.key);
    for (let i = start; i < end; i++) {
      if (!visit(keys[i]!, values[i]!)) {
        return false;
      }
    }
    return true;
  }
  const keys = node.keys;
  const children = node.children;
  const cStart = lower === null ? 0 : findUpper(keys, lower.key);
  const cEnd =
    upper === null
      ? children.length - 1
      : upper.inclusive
        ? findUpper(keys, upper.key)
        : findLower(keys, upper.key);
  for (let c = cStart; c <= cEnd; c++) {
    if (
      !walkAscRange(
        children[c]!,
        c === cStart ? lower : null,
        c === cEnd ? upper : null,
        findLower,
        findUpper,
        visit,
      )
    ) {
      return false;
    }
  }
  return true;
}

function walkDescRange<K, V>(
  node: BTreeNode<K, V>,
  lower: BTreeBound<K> | null,
  upper: BTreeBound<K> | null,
  findLower: (keys: readonly K[], target: K) => number,
  findUpper: (keys: readonly K[], target: K) => number,
  visit: (key: K, value: V) => boolean,
): boolean {
  if (node.kind === "leaf") {
    const keys = node.keys;
    const values = node.values;
    const start =
      lower === null
        ? 0
        : lower.inclusive
          ? findLower(keys, lower.key)
          : findUpper(keys, lower.key);
    const end =
      upper === null
        ? keys.length
        : upper.inclusive
          ? findUpper(keys, upper.key)
          : findLower(keys, upper.key);
    for (let i = end - 1; i >= start; i--) {
      if (!visit(keys[i]!, values[i]!)) {
        return false;
      }
    }
    return true;
  }
  const keys = node.keys;
  const children = node.children;
  const cStart = lower === null ? 0 : findUpper(keys, lower.key);
  const cEnd =
    upper === null
      ? children.length - 1
      : upper.inclusive
        ? findUpper(keys, upper.key)
        : findLower(keys, upper.key);
  for (let c = cEnd; c >= cStart; c--) {
    if (
      !walkDescRange(
        children[c]!,
        c === cStart ? lower : null,
        c === cEnd ? upper : null,
        findLower,
        findUpper,
        visit,
      )
    ) {
      return false;
    }
  }
  return true;
}

export class PersistentBTree<K, V> {
  private readonly _compare: (a: K, b: K) => number;
  private _root: BTreeNode<K, V> | null;
  private _owner: number;

  constructor(
    compare: (a: K, b: K) => number,
    root: BTreeNode<K, V> | null = null,
    owner: number = nextOwnerId++,
  ) {
    this._compare = compare;
    this._root = root;
    this._owner = owner;
  }

  static fromSortedEntries<K, V>(
    compare: (a: K, b: K) => number,
    keys: readonly K[],
    values: readonly V[],
  ): PersistentBTree<K, V> {
    const owner = nextOwnerId++;
    const root = buildBottomUpRoot(owner, keys, values);
    return new PersistentBTree<K, V>(compare, root, owner);
  }

  get size(): number {
    return this._root === null ? 0 : this._root.count;
  }

  freeze(): void {
    this._owner = nextOwnerId++;
  }

  clone(): PersistentBTree<K, V> {
    this._owner = nextOwnerId++;
    return new PersistentBTree<K, V>(this._compare, this._root, nextOwnerId++);
  }

  has(key: K): boolean {
    return this.get(key) !== undefined;
  }

  get(key: K): V | undefined {
    let node = this._root;
    const compare = this._compare;
    while (node !== null) {
      if (node.kind === "leaf") {
        const idx = lowerBound(node.keys, key, compare);
        if (idx < node.keys.length && compare(node.keys[idx]!, key) === 0) {
          return node.values[idx];
        }
        return undefined;
      }
      const childIdx = upperBound(node.keys, key, compare);
      node = node.children[childIdx]!;
    }
    return undefined;
  }

  set(key: K, value: V): PersistentBTree<K, V> {
    if (this._root === null) {
      this._root = makeLeaf(this._owner, [key], [value]);
      return this;
    }
    const scratch = SHARED_INSERT_SCRATCH as InsertScratch<K, V>;
    scratch.splitRight = null;
    scratch.promotedKey = undefined;
    scratch.inserted = false;
    try {
      const nextNode = this._insertNode(this._root, key, value, scratch);
      const right = readSplitRight(scratch);
      if (right === null) {
        this._root = nextNode;
        return this;
      }
      const promotedKey = scratch.promotedKey!;
      this._root = makeInternal(
        this._owner,
        [promotedKey],
        [nextNode, right],
        nextNode.count + right.count,
      );
      return this;
    } finally {
      scratch.splitRight = null;
      scratch.promotedKey = undefined;
      scratch.inserted = false;
    }
  }

  delete(key: K): PersistentBTree<K, V> {
    if (this._root === null) {
      return this;
    }
    const nextRoot = this._deleteNode(this._root, key);
    if (nextRoot === null) {
      return this;
    }
    this._root = shrinkDeletedRoot(nextRoot);
    return this;
  }

  private _boundsInvalid(
    lower: BTreeBound<K> | null,
    upper: BTreeBound<K> | null,
  ): boolean {
    if (lower === null || upper === null) return false;
    const cmp = this._compare(lower.key, upper.key);
    return cmp > 0 || (cmp === 0 && (!lower.inclusive || !upper.inclusive));
  }

  private _withinUpper(k: K, upper: BTreeBound<K> | null): boolean {
    if (upper === null) return true;
    const c = this._compare(k, upper.key);
    return c < 0 || (c === 0 && upper.inclusive);
  }

  private _withinLower(k: K, lower: BTreeBound<K> | null): boolean {
    if (lower === null) return true;
    const c = this._compare(k, lower.key);
    return c > 0 || (c === 0 && lower.inclusive);
  }

  seekFirst(
    lower: BTreeBound<K> | null,
    upper: BTreeBound<K> | null,
    order: "asc" | "desc",
  ): [K, V] | null {
    const root = this._root;
    if (root === null || this._boundsInvalid(lower, upper)) {
      return null;
    }
    const compare = this._compare;
    const findLower = (keys: readonly K[], target: K) =>
      lowerBound(keys, target, compare);
    const findUpper = (keys: readonly K[], target: K) =>
      upperBound(keys, target, compare);

    if (order === "asc") {
      const pos = seekAscPosition(root, lower, findLower, findUpper);
      if (pos === null) return null;
      const k = pos.leaf.keys[pos.leafIdx]!;
      return this._withinUpper(k, upper)
        ? [k, pos.leaf.values[pos.leafIdx]!]
        : null;
    }
    const pos = seekDescPosition(root, upper, findLower, findUpper);
    if (pos === null) return null;
    const k = pos.leaf.keys[pos.leafIdx]!;
    return this._withinLower(k, lower)
      ? [k, pos.leaf.values[pos.leafIdx]!]
      : null;
  }

  seekFirstTwo(
    lower: BTreeBound<K> | null,
    upper: BTreeBound<K> | null,
    order: "asc" | "desc",
  ): { first: [K, V]; second: [K, V] | null } | null {
    const root = this._root;
    if (root === null || this._boundsInvalid(lower, upper)) {
      return null;
    }
    const compare = this._compare;
    const findLower = (keys: readonly K[], target: K) =>
      lowerBound(keys, target, compare);
    const findUpper = (keys: readonly K[], target: K) =>
      upperBound(keys, target, compare);

    if (order === "asc") {
      const pos = seekAscPosition(root, lower, findLower, findUpper);
      if (pos === null) return null;
      const { leaf, leafIdx, altBranchNode, altBranchChildIdx, jumped } = pos;
      const k1 = leaf.keys[leafIdx]!;
      if (!this._withinUpper(k1, upper)) return null;
      const first: [K, V] = [k1, leaf.values[leafIdx]!];

      let second: [K, V] | null = null;
      if (leafIdx + 1 < leaf.keys.length) {
        const k2 = leaf.keys[leafIdx + 1]!;
        if (this._withinUpper(k2, upper)) {
          second = [k2, leaf.values[leafIdx + 1]!];
        }
      } else if (altBranchNode !== null) {
        const nextLeaf = firstLeafOf(altBranchNode.children[altBranchChildIdx]!);
        const k2 = nextLeaf.keys[0]!;
        if (this._withinUpper(k2, upper)) {
          second = [k2, nextLeaf.values[0]!];
        }
      } else if (jumped) {
        const nextPos = seekAscPosition(
          root,
          { key: k1, inclusive: false },
          findLower,
          findUpper,
        );
        if (nextPos !== null) {
          const k2 = nextPos.leaf.keys[nextPos.leafIdx]!;
          if (this._withinUpper(k2, upper)) {
            second = [k2, nextPos.leaf.values[nextPos.leafIdx]!];
          }
        }
      }
      return { first, second };
    }

    const pos = seekDescPosition(root, upper, findLower, findUpper);
    if (pos === null) return null;
    const { leaf, leafIdx, altBranchNode, altBranchChildIdx, jumped } = pos;
    const k1 = leaf.keys[leafIdx]!;
    if (!this._withinLower(k1, lower)) return null;
    const first: [K, V] = [k1, leaf.values[leafIdx]!];

    let second: [K, V] | null = null;
    if (leafIdx - 1 >= 0) {
      const k2 = leaf.keys[leafIdx - 1]!;
      if (this._withinLower(k2, lower)) {
        second = [k2, leaf.values[leafIdx - 1]!];
      }
    } else if (altBranchNode !== null) {
      const prevLeaf = lastLeafOf(altBranchNode.children[altBranchChildIdx]!);
      const lastIdx = prevLeaf.keys.length - 1;
      const k2 = prevLeaf.keys[lastIdx]!;
      if (this._withinLower(k2, lower)) {
        second = [k2, prevLeaf.values[lastIdx]!];
      }
    } else if (jumped) {
      const prevPos = seekDescPosition(
        root,
        { key: k1, inclusive: false },
        findLower,
        findUpper,
      );
      if (prevPos !== null) {
        const k2 = prevPos.leaf.keys[prevPos.leafIdx]!;
        if (this._withinLower(k2, lower)) {
          second = [k2, prevPos.leaf.values[prevPos.leafIdx]!];
        }
      }
    }
    return { first, second };
  }

  range(
    lower: BTreeBound<K> | null,
    upper: BTreeBound<K> | null,
    order: "asc" | "desc",
  ): BTreeRangeCursor<K, V> {
    if (this._root === null || this._boundsInvalid(lower, upper)) {
      return emptyCursor<K, V>();
    }
    return order === "asc"
      ? new BTreeAscCursor(this._root, this._compare, lower, upper)
      : new BTreeDescCursor(this._root, this._compare, lower, upper);
  }

  rangeSnapshot(
    lower: BTreeBound<K> | null,
    upper: BTreeBound<K> | null,
    order: "asc" | "desc",
  ): BTreeRangeCursor<K, V> {
    if (this._root === null || this._boundsInvalid(lower, upper)) {
      return emptyCursor<K, V>();
    }
    this._owner = nextOwnerId++;
    return order === "asc"
      ? new BTreeAscCursor(this._root, this._compare, lower, upper)
      : new BTreeDescCursor(this._root, this._compare, lower, upper);
  }

  forEachRange(
    lower: BTreeBound<K> | null,
    upper: BTreeBound<K> | null,
    order: "asc" | "desc",
    visit: (key: K, value: V) => boolean,
  ): boolean {
    const root = this._root;
    if (root === null || this._boundsInvalid(lower, upper)) {
      return true;
    }
    const compare = this._compare;
    const findLower = (keys: readonly K[], target: K) =>
      lowerBound(keys, target, compare);
    const findUpper = (keys: readonly K[], target: K) =>
      upperBound(keys, target, compare);
    return order === "asc"
      ? walkAscRange(root, lower, upper, findLower, findUpper, visit)
      : walkDescRange(root, lower, upper, findLower, findUpper, visit);
  }

  countRange(lower: BTreeBound<K> | null, upper: BTreeBound<K> | null): number {
    if (this._root === null || this._boundsInvalid(lower, upper)) {
      return 0;
    }
    const beforeLower =
      lower === null
        ? 0
        : this._countBefore(this._root, lower.key, !lower.inclusive);
    const upToUpper =
      upper === null
        ? this._root.count
        : this._countBefore(this._root, upper.key, upper.inclusive);
    return upToUpper > beforeLower ? upToUpper - beforeLower : 0;
  }

  private _countBefore(
    node: BTreeNode<K, V>,
    target: K,
    inclusive: boolean,
  ): number {
    const compare = this._compare;
    if (node.kind === "leaf") {
      return inclusive
        ? upperBound(node.keys, target, compare)
        : lowerBound(node.keys, target, compare);
    }
    const idx = inclusive
      ? upperBound(node.keys, target, compare)
      : lowerBound(node.keys, target, compare);
    let total = 0;
    for (let i = 0; i < idx; i++) {
      total += node.children[i]!.count;
    }
    return total + this._countBefore(node.children[idx]!, target, inclusive);
  }

  private _insertNode(
    node: BTreeNode<K, V>,
    key: K,
    value: V,
    scratch: InsertScratch<K, V>,
  ): BTreeNode<K, V> {
    const compare = this._compare;
    const owner = this._owner;

    if (node.kind === "leaf") {
      const keys = node.keys;
      const len = keys.length;
      let idx: number;
      if (len > 0 && compare(keys[len - 1]!, key) < 0) {
        idx = len;
      } else {
        idx = lowerBound(keys, key, compare);
        if (idx < len && compare(keys[idx]!, key) === 0) {
          scratch.splitRight = null;
          scratch.inserted = false;
          return replaceLeafValue(node, idx, value, owner);
        }
      }
      scratch.inserted = true;
      return insertIntoLeaf(node, idx, key, value, owner, scratch);
    }

    const keys = node.keys;
    const len = keys.length;
    const childIdx =
      len > 0 && compare(keys[len - 1]!, key) <= 0
        ? len
        : upperBound(keys, key, compare);
    const childNode = this._insertNode(
      node.children[childIdx]!,
      key,
      value,
      scratch,
    );
    return insertIntoInternal(node, childIdx, childNode, owner, scratch);
  }

  private _deleteNode(
    node: BTreeNode<K, V>,
    key: K,
  ): BTreeNode<K, V> | null {
    const compare = this._compare;
    const owner = this._owner;

    if (node.kind === "leaf") {
      const idx = lowerBound(node.keys, key, compare);
      if (idx >= node.keys.length || compare(node.keys[idx]!, key) !== 0) {
        return null;
      }
      return removeFromLeaf(node, idx, owner);
    }

    const childIdx = upperBound(node.keys, key, compare);
    const nextChild = this._deleteNode(node.children[childIdx]!, key);
    if (nextChild === null) {
      return null;
    }
    return updateInternalAfterDelete(node, childIdx, nextChild, owner);
  }
}

export class StringBTree<V, K extends string = string> {
  private _root: BTreeNode<K, V> | null;
  private _owner: number;

  constructor(
    root: BTreeNode<K, V> | null = null,
    owner: number = nextOwnerId++,
  ) {
    this._root = root;
    this._owner = owner;
  }

  static fromSortedEntries<V, K extends string = string>(
    keys: readonly K[],
    values: readonly V[],
  ): StringBTree<V, K> {
    const owner = nextOwnerId++;
    const root = buildBottomUpRoot(owner, keys, values);
    return new StringBTree<V, K>(root, owner);
  }

  get size(): number {
    return this._root === null ? 0 : this._root.count;
  }

  freeze(): void {
    this._owner = nextOwnerId++;
  }

  clone(): StringBTree<V, K> {
    this._owner = nextOwnerId++;
    return new StringBTree<V, K>(this._root, nextOwnerId++);
  }

  has(key: K): boolean {
    return this.get(key) !== undefined;
  }

  get(key: K): V | undefined {
    let node = this._root;
    while (node !== null) {
      const keys = node.keys;
      if (node.kind === "leaf") {
        let lo = 0;
        let hi = keys.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (keys[mid]! < key) {
            lo = mid + 1;
          } else {
            hi = mid;
          }
        }
        return lo < keys.length && keys[lo] === key
          ? node.values[lo]
          : undefined;
      }
      let lo = 0;
      let hi = keys.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (keys[mid]! <= key) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      node = node.children[lo]!;
    }
    return undefined;
  }

  set(key: K, value: V): StringBTree<V, K> {
    this.setAndGetPrev(key, value);
    return this;
  }

  setAndGetPrev(key: K, value: V): V | undefined {
    if (this._root === null) {
      this._root = makeLeaf(this._owner, [key], [value]);
      return undefined;
    }
    const scratch = SHARED_INSERT_SCRATCH as InsertScratch<K, V>;
    scratch.splitRight = null;
    scratch.promotedKey = undefined;
    scratch.inserted = false;
    scratch.prevValue = undefined;
    try {
      const nextNode = this._insertNode(this._root, key, value, scratch);
      const prev = scratch.prevValue;
      const right = readSplitRight(scratch);
      if (right === null) {
        this._root = nextNode;
        return prev;
      }
      const promotedKey = scratch.promotedKey!;
      this._root = makeInternal(
        this._owner,
        [promotedKey],
        [nextNode, right],
        nextNode.count + right.count,
      );
      return prev;
    } finally {
      scratch.splitRight = null;
      scratch.promotedKey = undefined;
      scratch.inserted = false;
      scratch.prevValue = undefined;
    }
  }

  delete(key: K): StringBTree<V, K> {
    this.deleteAndGetPrev(key);
    return this;
  }

  deleteAndGetPrev(key: K): V | undefined {
    if (this._root === null) {
      return undefined;
    }
    const scratch = SHARED_DELETE_SCRATCH as DeleteScratch<V>;
    scratch.prevValue = undefined;
    try {
      const nextRoot = this._deleteNode(this._root, key, scratch);
      if (nextRoot === null) {
        return undefined;
      }
      this._root = shrinkDeletedRoot(nextRoot);
      return scratch.prevValue;
    } finally {
      scratch.prevValue = undefined;
    }
  }

  private _boundsInvalid(
    lower: BTreeBound<K> | null,
    upper: BTreeBound<K> | null,
  ): boolean {
    if (lower === null || upper === null) return false;
    return (
      lower.key > upper.key ||
      (lower.key === upper.key && (!lower.inclusive || !upper.inclusive))
    );
  }

  seekFirst(
    lower: BTreeBound<K> | null,
    upper: BTreeBound<K> | null,
    order: "asc" | "desc",
  ): [K, V] | null {
    const root = this._root;
    if (root === null || this._boundsInvalid(lower, upper)) {
      return null;
    }
    if (order === "asc") {
      const pos = seekAscPosition(root, lower, strLowerBound, strUpperBound);
      if (pos === null) return null;
      const k = pos.leaf.keys[pos.leafIdx]!;
      if (
        upper !== null &&
        (k > upper.key || (k === upper.key && !upper.inclusive))
      ) {
        return null;
      }
      return [k, pos.leaf.values[pos.leafIdx]!];
    }
    const pos = seekDescPosition(root, upper, strLowerBound, strUpperBound);
    if (pos === null) return null;
    const k = pos.leaf.keys[pos.leafIdx]!;
    if (
      lower !== null &&
      (k < lower.key || (k === lower.key && !lower.inclusive))
    ) {
      return null;
    }
    return [k, pos.leaf.values[pos.leafIdx]!];
  }

  seekFirstTwo(
    lower: BTreeBound<K> | null,
    upper: BTreeBound<K> | null,
    order: "asc" | "desc",
  ): { first: [K, V]; second: [K, V] | null } | null {
    const root = this._root;
    if (root === null || this._boundsInvalid(lower, upper)) {
      return null;
    }
    if (order === "asc") {
      const pos = seekAscPosition(root, lower, strLowerBound, strUpperBound);
      if (pos === null) return null;
      const { leaf, leafIdx, altBranchNode, altBranchChildIdx, jumped } = pos;
      const k1 = leaf.keys[leafIdx]!;
      if (
        upper !== null &&
        (k1 > upper.key || (k1 === upper.key && !upper.inclusive))
      ) {
        return null;
      }
      const first: [K, V] = [k1, leaf.values[leafIdx]!];
      let second: [K, V] | null = null;
      if (leafIdx + 1 < leaf.keys.length) {
        const k2 = leaf.keys[leafIdx + 1]!;
        if (
          upper === null ||
          k2 < upper.key ||
          (k2 === upper.key && upper.inclusive)
        ) {
          second = [k2, leaf.values[leafIdx + 1]!];
        }
      } else if (altBranchNode !== null) {
        const nextLeaf = firstLeafOf(altBranchNode.children[altBranchChildIdx]!);
        const k2 = nextLeaf.keys[0]!;
        if (
          upper === null ||
          k2 < upper.key ||
          (k2 === upper.key && upper.inclusive)
        ) {
          second = [k2, nextLeaf.values[0]!];
        }
      } else if (jumped) {
        const nextPos = seekAscPosition(
          root,
          { key: k1, inclusive: false },
          strLowerBound,
          strUpperBound,
        );
        if (nextPos !== null) {
          const k2 = nextPos.leaf.keys[nextPos.leafIdx]!;
          if (
            upper === null ||
            k2 < upper.key ||
            (k2 === upper.key && upper.inclusive)
          ) {
            second = [k2, nextPos.leaf.values[nextPos.leafIdx]!];
          }
        }
      }
      return { first, second };
    }

    const pos = seekDescPosition(root, upper, strLowerBound, strUpperBound);
    if (pos === null) return null;
    const { leaf, leafIdx, altBranchNode, altBranchChildIdx, jumped } = pos;
    const k1 = leaf.keys[leafIdx]!;
    if (
      lower !== null &&
      (k1 < lower.key || (k1 === lower.key && !lower.inclusive))
    ) {
      return null;
    }
    const first: [K, V] = [k1, leaf.values[leafIdx]!];
    let second: [K, V] | null = null;
    if (leafIdx - 1 >= 0) {
      const k2 = leaf.keys[leafIdx - 1]!;
      if (
        lower === null ||
        k2 > lower.key ||
        (k2 === lower.key && lower.inclusive)
      ) {
        second = [k2, leaf.values[leafIdx - 1]!];
      }
    } else if (altBranchNode !== null) {
      const prevLeaf = lastLeafOf(altBranchNode.children[altBranchChildIdx]!);
      const lastIdx = prevLeaf.keys.length - 1;
      const k2 = prevLeaf.keys[lastIdx]!;
      if (
        lower === null ||
        k2 > lower.key ||
        (k2 === lower.key && lower.inclusive)
      ) {
        second = [k2, prevLeaf.values[lastIdx]!];
      }
    } else if (jumped) {
      const prevPos = seekDescPosition(
        root,
        { key: k1, inclusive: false },
        strLowerBound,
        strUpperBound,
      );
      if (prevPos !== null) {
        const k2 = prevPos.leaf.keys[prevPos.leafIdx]!;
        if (
          lower === null ||
          k2 > lower.key ||
          (k2 === lower.key && lower.inclusive)
        ) {
          second = [k2, prevPos.leaf.values[prevPos.leafIdx]!];
        }
      }
    }
    return { first, second };
  }

  range(
    lower: BTreeBound<K> | null,
    upper: BTreeBound<K> | null,
    order: "asc" | "desc",
  ): BTreeRangeCursor<K, V> {
    if (this._root === null || this._boundsInvalid(lower, upper)) {
      return emptyCursor<K, V>();
    }
    return order === "asc"
      ? new StringBTreeAscCursor(this._root, lower, upper)
      : new StringBTreeDescCursor(this._root, lower, upper);
  }

  rangeSnapshot(
    lower: BTreeBound<K> | null,
    upper: BTreeBound<K> | null,
    order: "asc" | "desc",
  ): BTreeRangeCursor<K, V> {
    if (this._root === null || this._boundsInvalid(lower, upper)) {
      return emptyCursor<K, V>();
    }
    this._owner = nextOwnerId++;
    return order === "asc"
      ? new StringBTreeAscCursor(this._root, lower, upper)
      : new StringBTreeDescCursor(this._root, lower, upper);
  }

  forEachRange(
    lower: BTreeBound<K> | null,
    upper: BTreeBound<K> | null,
    order: "asc" | "desc",
    visit: (key: K, value: V) => boolean,
  ): boolean {
    const root = this._root;
    if (root === null || this._boundsInvalid(lower, upper)) {
      return true;
    }
    return order === "asc"
      ? walkAscRange(root, lower, upper, strLowerBound, strUpperBound, visit)
      : walkDescRange(root, lower, upper, strLowerBound, strUpperBound, visit);
  }

  countRange(lower: BTreeBound<K> | null, upper: BTreeBound<K> | null): number {
    if (this._root === null || this._boundsInvalid(lower, upper)) {
      return 0;
    }
    const beforeLower =
      lower === null
        ? 0
        : this._countBefore(this._root, lower.key, !lower.inclusive);
    const upToUpper =
      upper === null
        ? this._root.count
        : this._countBefore(this._root, upper.key, upper.inclusive);
    return upToUpper > beforeLower ? upToUpper - beforeLower : 0;
  }

  private _countBefore(
    node: BTreeNode<K, V>,
    target: K,
    inclusive: boolean,
  ): number {
    if (node.kind === "leaf") {
      return inclusive
        ? strUpperBound(node.keys, target)
        : strLowerBound(node.keys, target);
    }
    const idx = inclusive
      ? strUpperBound(node.keys, target)
      : strLowerBound(node.keys, target);
    let total = 0;
    for (let i = 0; i < idx; i++) {
      total += node.children[i]!.count;
    }
    return total + this._countBefore(node.children[idx]!, target, inclusive);
  }

  private _insertNode(
    node: BTreeNode<K, V>,
    key: K,
    value: V,
    scratch: InsertScratch<K, V>,
  ): BTreeNode<K, V> {
    const owner = this._owner;

    if (node.kind === "leaf") {
      const keys = node.keys;
      const len = keys.length;
      let idx: number;
      if (len > 0 && keys[len - 1]! < key) {
        idx = len;
      } else {
        idx = strLowerBound(keys, key);
        if (idx < len && keys[idx] === key) {
          scratch.splitRight = null;
          scratch.inserted = false;
          scratch.prevValue = node.values[idx];
          return replaceLeafValue(node, idx, value, owner);
        }
      }
      scratch.inserted = true;
      return insertIntoLeaf(node, idx, key, value, owner, scratch);
    }

    const keys = node.keys;
    const len = keys.length;
    const childIdx =
      len > 0 && keys[len - 1]! <= key ? len : strUpperBound(keys, key);
    const childNode = this._insertNode(
      node.children[childIdx]!,
      key,
      value,
      scratch,
    );
    return insertIntoInternal(node, childIdx, childNode, owner, scratch);
  }

  private _deleteNode(
    node: BTreeNode<K, V>,
    key: K,
    scratch: DeleteScratch<V>,
  ): BTreeNode<K, V> | null {
    const owner = this._owner;

    if (node.kind === "leaf") {
      const idx = strLowerBound(node.keys, key);
      if (idx >= node.keys.length || node.keys[idx] !== key) {
        return null;
      }
      scratch.prevValue = node.values[idx];
      return removeFromLeaf(node, idx, owner);
    }

    const childIdx = strUpperBound(node.keys, key);
    const nextChild = this._deleteNode(node.children[childIdx]!, key, scratch);
    if (nextChild === null) {
      return null;
    }
    return updateInternalAfterDelete(node, childIdx, nextChild, owner);
  }
}
