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
 * Portions (public API types, `defineTestApp`, module resolution, and
 * error/identity helpers) adapted from convex/convex-test (Apache-2.0).
 */

import {
  anyApi,
  actionGeneric,
  componentsGeneric,
  filterApi,
  httpActionGeneric,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  mutationGeneric,
  queryGeneric,
  type ActionBuilder,
  type ApiFromModules,
  type DataModelFromSchemaDefinition,
  type DocumentByName,
  type FilterApi,
  type FunctionReference,
  type FunctionReference_future,
  type FunctionReturnType,
  type GenericActionCtx,
  type GenericDataModel,
  type GenericMutationCtx,
  type GenericQueryCtx,
  type GenericSchema,
  type HttpRouter,
  type MutationBuilder,
  type OptionalRestArgs,
  type QueryBuilder,
  type RequestMetadata,
  type SchemaDefinition,
  type SystemDataModel,
  type UserIdentity,
} from "convex/server";
import { convexToJson, jsonToConvex, type Value } from "convex/values";
import { PersistentDatabase, type TxFrame } from "../engine/database.js";
import {
  RawMath,
  rawDefineProperty,
  rawHasOwn,
  rawKeys,
} from "../engine/intrinsics.js";
import { OccConflictError, detectOccConflict } from "../engine/occ.js";
import {
  TransactionMetricsTracker,
  type TransactionMetrics,
} from "../engine/transactionMetrics.js";
import type {
  ComponentDbSnapshot,
  DocumentId,
  OccReadInterval,
  OccWriteDelta,
  OccWriteEntry,
  QueryProfileEntry,
  SharedCounters,
} from "../engine/types.js";
import {
  validateFunctionArgs,
  validateFunctionReturn,
  validateValidatorDefinition,
  type ValidatorJSON,
} from "../engine/validators.js";
import {
  computeConvexValueSize,
  isSimpleObject,
  lastNormalizeMeta,
  normalizeAndCloneConvexValue,
  normalizeValueWithFlags,
  substituteCommitTs,
} from "../engine/values.js";
import {
  ACTION_OVERRIDE_BITS,
  AuthFake,
  DEFAULT_REQUEST_OPTIONS,
  EMPTY_GLOBAL_OVERRIDES,
  NestedLock,
  ROOT_COMPONENT_PATH,
  TX_OVERRIDE_BITS,
  checkConvexProxyForUdf,
  createActionGlobalOverrides,
  createTransactionGlobalOverrides,
  ensureComponentDb,
  ensureGlobalProxy,
  findActiveNestedLock,
  findNestedLock,
  getCurrentComponentPath,
  getCurrentFrame,
  realClearTimeout,
  realSetTimeout,
  runInUdfFrame,
  runWithConvexGlobal,
  runWithProfileSession,
  virtualNow,
  type ComponentInfo,
  type ConvexFrame,
  type ConvexGlobal,
  type DeploymentJwks,
  type DeploymentJwtKey,
  type ExecutionContext,
  type FunctionPath,
  type ProfileSession,
  type RequestMetadataFake,
  type RequestOptions,
  type TransactionLayer,
} from "./context.js";
import {
  createFastActionCtx,
  createFastMutationCtx,
  createFastQueryCtx,
  createSyscallBridge,
  createTestJwt,
  deploymentJwks,
  getFunctionPathFromReference,
  isSelfCancellationBlockedVersion,
  parseArgs,
  validateNotQueryReturn,
  type FastRuntimeHooks,
} from "./fastCtx.js";
import {
  EMPTY_SCHEDULER_SNAPSHOT,
  Scheduler,
  abandonAllGlobalScheduledFunctions,
  cancelAllGlobalScheduledFunctions,
  getGlobalScheduleEpoch,
  globalScheduledFailureListeners,
  isEmptySchedulerSnapshot,
  listGlobalUnfinishedScheduledFunctions,
  settleAllGlobalScheduledFunctions,
  type ScheduledFunctionFailureEvent,
  type ScheduledFunctionFailureListener,
  type ScheduledJobEntry,
  type SchedulerSnapshot,
} from "./scheduler.js";

type ScheduledFunctionDoc = DocumentByName<
  SystemDataModel,
  "_scheduled_functions"
>;

const DISPOSE_SYMBOL: typeof Symbol.dispose =
  (Symbol as unknown as { dispose?: typeof Symbol.dispose }).dispose ??
  (Symbol.for("Symbol.dispose") as unknown as typeof Symbol.dispose);

const ASYNC_DISPOSE_SYMBOL: typeof Symbol.asyncDispose =
  (Symbol as unknown as { asyncDispose?: typeof Symbol.asyncDispose })
    .asyncDispose ??
  (Symbol.for("Symbol.asyncDispose") as unknown as typeof Symbol.asyncDispose);

const DEFAULT_AUTH_FAKE = new AuthFake();
const ACCESSOR_GLOBAL_SYMBOL = Symbol("convex-sim.accessorGlobal");

function getGlobalForAccessor(t: object): ConvexGlobalImpl {
  if (
    t !== null &&
    typeof t === "object" &&
    rawHasOwn.call(t, ACCESSOR_GLOBAL_SYMBOL)
  ) {
    return (t as Record<symbol, ConvexGlobalImpl>)[ACCESSOR_GLOBAL_SYMBOL]!;
  }
  throw new Error(
    "Expected a convexTest instance or derived accessor created by convexTest() / defineTestApp().",
  );
}

let nextRequestId = 0;

function newRequestId(): string {
  return `fake-request-id-${nextRequestId++}`;
}

function simpleHash(str: string): number {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash;
  }
  return hash;
}

function deserializeConvexErrorData(thrown: unknown): unknown {
  if (
    typeof thrown === "object" &&
    thrown !== null &&
    Symbol.for("ConvexError") in thrown &&
    typeof (thrown as { data?: unknown }).data === "string"
  ) {
    try {
      (thrown as { data: unknown }).data = jsonToConvex(
        JSON.parse((thrown as { data: string }).data),
      );
    } catch {}
  }
  return thrown;
}

interface CapturedArgs {
  readonly value: any;
  readonly normalized: boolean;
  readonly knownNoPending: boolean;
  readonly hasError?: boolean;
  readonly error?: unknown;
}

function captureArgsWithFlags(args: any): CapturedArgs {
  if (args === undefined) {
    return { value: {}, normalized: true, knownNoPending: true };
  }
  if (!isSimpleObject(args)) {
    return { value: args, normalized: false, knownNoPending: false };
  }
  try {
    const res = normalizeValueWithFlags(args, "nestedArgs");
    return {
      value: res.value,
      normalized: true,
      knownNoPending: !res.hadPending,
    };
  } catch (err) {
    return {
      value: args,
      normalized: false,
      knownNoPending: false,
      hasError: true,
      error: err,
    };
  }
}

function addDirtyDb(layer: TransactionLayer, db: PersistentDatabase): void {
  if (layer.dirtyDb0 === null) {
    layer.dirtyDb0 = db;
    return;
  }
  if (layer.dirtyDb0 === db) {
    return;
  }
  if (layer.dirtyDbsExtra === null) {
    layer.dirtyDbsExtra = new Set();
  }
  layer.dirtyDbsExtra.add(db);
}

function hasDirtyDb(layer: TransactionLayer, db: PersistentDatabase): boolean {
  return (
    layer.dirtyDb0 === db ||
    (layer.dirtyDbsExtra !== null && layer.dirtyDbsExtra.has(db))
  );
}

function normalizeThrownError(thrown: unknown): unknown {
  if (
    typeof thrown === "object" &&
    thrown !== null &&
    Symbol.for("ConvexError") in thrown
  ) {
    const err = thrown as { data?: unknown; ConvexErrorSymbol?: symbol };
    err.ConvexErrorSymbol = Symbol.for("ConvexError");
    if (err.data === undefined) {
      err.data = null;
    } else if (typeof err.data !== "string") {
      err.data = normalizeAndCloneConvexValue(err.data, "convexError");
    }
  }
  return thrown;
}

function addMetrics(
  acc: TransactionMetrics | null,
  snap: Record<keyof TransactionMetrics, { used: number; remaining: number }>,
): TransactionMetrics {
  const base: TransactionMetrics = acc ?? {
    bytesRead: 0,
    bytesWritten: 0,
    databaseQueries: 0,
    documentsRead: 0,
    documentsWritten: 0,
    functionsScheduled: 0,
    scheduledFunctionArgsBytes: 0,
    filesWritten: 0,
    fileWriteBytes: 0,
    filesRead: 0,
    fileReadBytes: 0,
  };
  return {
    bytesRead: base.bytesRead + snap.bytesRead.used,
    bytesWritten: base.bytesWritten + snap.bytesWritten.used,
    databaseQueries: base.databaseQueries + snap.databaseQueries.used,
    documentsRead: base.documentsRead + snap.documentsRead.used,
    documentsWritten: base.documentsWritten + snap.documentsWritten.used,
    functionsScheduled: base.functionsScheduled + snap.functionsScheduled.used,
    scheduledFunctionArgsBytes:
      base.scheduledFunctionArgsBytes + snap.scheduledFunctionArgsBytes.used,
    filesWritten: base.filesWritten + snap.filesWritten.used,
    fileWriteBytes: base.fileWriteBytes + snap.fileWriteBytes.used,
    filesRead: base.filesRead + snap.filesRead.used,
    fileReadBytes: base.fileReadBytes + snap.fileReadBytes.used,
  };
}

export class TransactionManager {
  private readonly _rootLock = new NestedLock(null, undefined);
  private _locked = false;
  private _exclusiveHeld = false;
  private _metricsTracker: TransactionMetricsTracker | null = null;
  private _limitsConfig: Partial<TransactionMetrics> | boolean;
  private _lastCommitTs: bigint = 0n;
  private _udfTime: number | null = null;
  private _filesRead: Set<string> | null = null;
  private _layers: TransactionLayer[] = [];
  private _componentLayerDepth: Map<PersistentDatabase, number> | null = null;
  private _stashedWrites: Map<PersistentDatabase, TxFrame[]> | null = null;
  private _stashedAtDepth = 0;
  private _occMode = false;
  private _txEpoch = 0;

  constructor(
    private readonly _convexGlobal: ConvexGlobal,
    limitsConfig: Partial<TransactionMetrics> | boolean = false,
  ) {
    this._limitsConfig = limitsConfig;
  }

  get layerDepth(): number {
    return this._layers.length;
  }

  getLimitsConfig(): Partial<TransactionMetrics> | boolean {
    return this._limitsConfig;
  }

  setLimitsConfig(config: Partial<TransactionMetrics> | boolean): void {
    this._limitsConfig = config;
  }

  getLastCommitTs(): bigint {
    return this._lastCommitTs;
  }

  setLastCommitTs(ts: bigint): void {
    this._lastCommitTs = ts;
  }

  private async _acquireTopLevelLock(): Promise<void> {
    const pending = this._rootLock.acquire();
    if (pending !== undefined) {
      await pending;
    }
    this._locked = true;
    if (this._convexGlobal._disposed) {
      this._releaseTopLevelLock();
      throw new Error(
        "Cannot execute functions on a disposed convexTest instance.",
      );
    }
  }

  private _releaseTopLevelLock(): void {
    this._locked = false;
    this._rootLock.release();
  }

  async runWithExclusiveLock<T>(fn: () => Promise<T>): Promise<T> {
    await this._acquireTopLevelLock();
    this._exclusiveHeld = true;
    try {
      return await fn();
    } finally {
      this._exclusiveHeld = false;
      this._releaseTopLevelLock();
    }
  }

  private _initRootEpochState(): void {
    this._txEpoch += 1;
    this._udfTime = RawMath.max(
      virtualNow(this._convexGlobal),
      Number((this._lastCommitTs + 999_999n) / 1_000_000n),
    );
    this._metricsTracker = new TransactionMetricsTracker(this._limitsConfig);
    this._filesRead = null;
    this._layers.length = 0;
    this._componentLayerDepth = null;
    this._stashedWrites = null;
    this._stashedAtDepth = 0;
  }

  private _pushLayer(
    parentLayer: TransactionLayer | null,
    parentLockForChain: NestedLock | undefined,
    transactionLimits?: Partial<TransactionMetrics>,
    readOnly = false,
  ): TransactionLayer {
    const depth = this._layers.length + 1;
    const lock = new NestedLock(this, parentLockForChain, this._txEpoch);
    const layer: TransactionLayer = {
      epoch: this._txEpoch,
      depth,
      parent: parentLayer,
      lock,
      active: true,
      readOnly,
      dirtyDb0: null,
      dirtyDbsExtra: null,
    };
    lock.layer = layer;
    this._layers.push(layer);

    if (this._occMode && this._stashedWrites === null) {
      for (const comp of this._convexGlobal.components.values()) {
        this._openComponentLayersTo(ensureComponentDb(comp), depth, true);
      }
    }

    (this._convexGlobal.schedulerOrNull as Scheduler | null)?.startTransaction();
    this._metricsTracker?.startTransaction(transactionLimits);
    return layer;
  }

  private _openComponentLayersTo(
    db: PersistentDatabase,
    targetDepth: number,
    recordOcc: boolean,
  ): void {
    if (this._stashedWrites !== null) {
      throw new Error(
        "Cannot perform writes while a stale snapshot query is active.",
      );
    }
    let depthMap = this._componentLayerDepth;
    if (depthMap === null) {
      depthMap = new Map();
      this._componentLayerDepth = depthMap;
    }
    let cur = depthMap.get(db) ?? 0;
    while (cur < targetDepth) {
      db.startTransaction(recordOcc);
      addDirtyDb(this._layers[cur]!, db);
      cur += 1;
    }
    depthMap.set(db, targetDepth);
  }

  async beginLayer(
    parentLayer: TransactionLayer | null,
    parentLockForChain: NestedLock | undefined,
    transactionLimits?: Partial<TransactionMetrics>,
    isWrite = false,
  ): Promise<TransactionLayer> {
    if (parentLayer !== null) {
      this.assertActiveLayer(parentLayer);
      if (isWrite && this._stashedWrites !== null) {
        throw new Error(
          "Cannot perform writes while a stale snapshot query is active.",
        );
      }
      if (isWrite && parentLayer.readOnly) {
        throw new Error(
          "Cannot start a mutation or write transaction inside a read-only query transaction.",
        );
      }
    } else {
      await this._acquireTopLevelLock();
      this._initRootEpochState();
    }
    return this._pushLayer(
      parentLayer,
      parentLockForChain,
      transactionLimits,
      !isWrite,
    );
  }

  private _assertLayerAncestorsActive(layer: TransactionLayer): void {
    if (!this._locked) {
      throw new Error("Parent transaction is no longer active.");
    }
    for (let l: TransactionLayer | null = layer; l !== null; l = l.parent) {
      if (!l.active || l.epoch !== this._txEpoch || !l.lock.transactionActive) {
        throw new Error("Parent transaction is no longer active.");
      }
    }
  }

  assertActiveLayer(layer?: TransactionLayer): void {
    if (!this._locked || this._layers.length === 0) {
      throw new Error("Parent transaction is no longer active.");
    }
    const target = layer ?? findNestedLock(this)?.layer;
    if (target === undefined) {
      return;
    }
    this._assertLayerAncestorsActive(target);
    if (this._layers[this._layers.length - 1] !== target) {
      throw new Error(
        "Cannot use parent transaction while a nested transaction is active.",
      );
    }
  }

  assertUsableLayer(layer?: TransactionLayer): TransactionLayer | undefined {
    if (!this._locked || this._layers.length === 0) {
      throw new Error("Parent transaction is no longer active.");
    }
    const frameLayer = findNestedLock(this)?.layer;
    const target = layer ?? frameLayer;
    if (target === undefined) {
      return undefined;
    }
    this._assertLayerAncestorsActive(target);
    if (frameLayer !== undefined && frameLayer !== target) {
      for (let l = frameLayer; l.parent !== null; l = l.parent) {
        if (l.parent === target) {
          throw new Error(
            "Cannot use parent transaction while a nested transaction is active.",
          );
        }
      }
    }
    return target;
  }

  async acquireLayerTurn(layer?: TransactionLayer): Promise<() => void> {
    const target = this.assertUsableLayer(layer);
    if (target === undefined) {
      return () => {};
    }
    const pending = target.lock.acquire();
    if (pending !== undefined) {
      await pending;
    }
    try {
      this.assertActiveLayer(target);
    } catch (err) {
      target.lock.release();
      throw err;
    }
    return () => target.lock.release();
  }

  runInLayer<T>(
    layer: TransactionLayer | undefined,
    op: () => T,
  ): T | Promise<T> {
    const target = this.assertUsableLayer(layer);
    if (target === undefined || !target.lock.held) {
      this.assertActiveLayer(target);
      return op();
    }
    return this._runQueued(target, op);
  }

  private async _runQueued<T>(
    layer: TransactionLayer,
    op: () => T,
  ): Promise<T> {
    const pending = layer.lock.acquire();
    if (pending !== undefined) {
      await pending;
    }
    try {
      this.assertActiveLayer(layer);
      return op();
    } finally {
      layer.lock.release();
    }
  }

  getActiveLayerForCurrentFrame(): TransactionLayer | null {
    const lock = findActiveNestedLock(this);
    if (
      lock === null ||
      !this._locked ||
      lock.layer === undefined ||
      !lock.layer.active ||
      lock.layer.epoch !== this._txEpoch
    ) {
      return null;
    }
    return lock.layer;
  }

  ensureComponentWritable(
    db: PersistentDatabase,
    layer?: TransactionLayer,
  ): void {
    this.assertActiveLayer(layer);
    const targetDepth = this._layers.length;
    if (targetDepth === 0) {
      throw new Error("Write outside of transaction");
    }
    this._openComponentLayersTo(db, targetDepth, this._occMode);
  }

  isInTransaction(): boolean {
    return this._locked;
  }

  getMetricsTracker(): TransactionMetricsTracker | null {
    return this._metricsTracker;
  }

  getFilesRead(): Set<string> {
    if (!this._locked) {
      throw new Error("Transaction not started");
    }
    if (this._filesRead === null) {
      this._filesRead = new Set();
    }
    return this._filesRead;
  }

  getTime(): number {
    if (this._udfTime === null) {
      throw new Error("Transaction not started");
    }
    return this._udfTime;
  }

  getSnapshotTs(): bigint {
    if (!this._locked || this._layers.length === 0) {
      throw new Error(
        "getSnapshotTs() can only be called from a query or mutation.",
      );
    }
    return this._lastCommitTs;
  }

  allocateCommitTs(): bigint {
    const nowNanos =
      BigInt(RawMath.trunc(virtualNow(this._convexGlobal))) * 1_000_000n;
    const commitTs =
      nowNanos > this._lastCommitTs ? nowNanos : this._lastCommitTs + 1n;
    this._lastCommitTs = commitTs;
    return commitTs;
  }

  private _restoreActiveStashedWrites(): void {
    if (this._stashedWrites === null) {
      return;
    }
    const stashed = this._stashedWrites;
    this._stashedWrites = null;
    this._stashedAtDepth = 0;
    for (const [db, writes] of stashed) {
      db.restoreWrites(writes);
    }
  }

  private _decrementComponentDepth(db: PersistentDatabase): void {
    const depthMap = this._componentLayerDepth;
    if (depthMap === null) {
      return;
    }
    const cur = (depthMap.get(db) ?? 1) - 1;
    if (cur <= 0) {
      depthMap.delete(db);
    } else {
      depthMap.set(db, cur);
    }
  }

  private _popAndRollbackTopLayer(): void {
    const popped = this._layers.pop();
    if (popped === undefined) return;
    popped.active = false;
    popped.lock.transactionActive = false;
    if (popped.dirtyDb0 !== null) {
      const db0 = popped.dirtyDb0;
      if (db0.hasActiveTransaction) {
        db0.rollbackWrites();
      }
      this._decrementComponentDepth(db0);
      if (popped.dirtyDbsExtra !== null) {
        for (const db of popped.dirtyDbsExtra) {
          if (db.hasActiveTransaction) {
            db.rollbackWrites();
          }
          this._decrementComponentDepth(db);
        }
      }
    }
    this._metricsTracker?.rollback();
    (this._convexGlobal.schedulerOrNull as Scheduler | null)?.rollback();
  }

  private _unwindLayersAbove(targetDepth: number): void {
    while (this._layers.length > targetDepth) {
      if (
        this._stashedWrites !== null &&
        this._layers.length <= this._stashedAtDepth
      ) {
        this._restoreActiveStashedWrites();
      }
      this._popAndRollbackTopLayer();
    }
    if (this._stashedWrites !== null && this._stashedAtDepth >= targetDepth) {
      this._restoreActiveStashedWrites();
    }
  }

  private _recordProfileMetrics(): void {
    const frame = getCurrentFrame();
    const profileSession =
      frame !== undefined && frame.convexGlobal === this._convexGlobal
        ? frame.profileSession
        : undefined;
    if (profileSession !== undefined && this._metricsTracker !== null) {
      profileSession.metrics = addMetrics(
        profileSession.metrics,
        this._metricsTracker.getTransactionMetrics(),
      );
    }
  }

  commitLayer(layer: TransactionLayer): bigint | null {
    this._assertLayerAncestorsActive(layer);

    if (layer.parent === null) {
      try {
        this._unwindLayersAbove(layer.depth);
        if (this._stashedWrites !== null) {
          this._restoreActiveStashedWrites();
        }
        if (this._layers[this._layers.length - 1] !== layer) {
          throw new Error("Transaction already committed or rolled back");
        }
        const commitTs = this.allocateCommitTs();
        this._recordProfileMetrics();
        this._layers.pop();
        layer.active = false;
        layer.lock.transactionActive = false;
        if (layer.dirtyDb0 !== null) {
          const db0 = layer.dirtyDb0;
          db0.commit(commitTs);
          this._decrementComponentDepth(db0);
          if (layer.dirtyDbsExtra !== null) {
            for (const db of layer.dirtyDbsExtra) {
              db.commit(commitTs);
              this._decrementComponentDepth(db);
            }
          }
        }
        this._metricsTracker?.commit();
        (this._convexGlobal.schedulerOrNull as Scheduler | null)?.commit(false);
        return commitTs;
      } catch (err) {
        this._stashedWrites = null;
        this._stashedAtDepth = 0;
        while (this._layers.length > 0) {
          this._popAndRollbackTopLayer();
        }
        throw err;
      } finally {
        this._endTransaction(true);
      }
    }

    this._unwindLayersAbove(layer.depth);
    if (this._layers[this._layers.length - 1] !== layer) {
      throw new Error("Transaction already committed or rolled back");
    }
    this._layers.pop();
    layer.active = false;
    layer.lock.transactionActive = false;
    if (layer.dirtyDb0 !== null) {
      const db0 = layer.dirtyDb0;
      db0.commit(null);
      this._decrementComponentDepth(db0);
      if (layer.dirtyDbsExtra !== null) {
        for (const db of layer.dirtyDbsExtra) {
          db.commit(null);
          this._decrementComponentDepth(db);
        }
      }
    }
    this._metricsTracker?.commit();
    (this._convexGlobal.schedulerOrNull as Scheduler | null)?.commit(true);
    return null;
  }

  rollbackLayer(layer: TransactionLayer): void {
    if (!this._locked || !layer.active || layer.epoch !== this._txEpoch) {
      layer.active = false;
      layer.lock.transactionActive = false;
      return;
    }

    if (layer.parent === null) {
      try {
        this._recordProfileMetrics();
        this._stashedWrites = null;
        this._stashedAtDepth = 0;
        while (this._layers.length > 0) {
          this._popAndRollbackTopLayer();
        }
      } finally {
        this._endTransaction(true);
      }
      return;
    }

    this._unwindLayersAbove(layer.depth);
    if (this._layers[this._layers.length - 1] === layer) {
      this._popAndRollbackTopLayer();
    }
  }

  beginOccTrial(): TransactionLayer {
    if (!this._exclusiveHeld) {
      throw new Error("OCC trial requires exclusive race lock");
    }
    this._occMode = true;
    this._initRootEpochState();
    return this._pushLayer(null, undefined, undefined, false);
  }

  extractOccTrial(layer: TransactionLayer): {
    readIntervalsByComponent: Map<string, OccReadInterval[]>;
    deltasByComponent: Map<string, OccWriteDelta>;
    stagedJobs: ScheduledJobEntry[];
    stagedCancels: DocumentId[];
  } {
    try {
      this._unwindLayersAbove(layer.depth);
      if (
        !layer.active ||
        layer.epoch !== this._txEpoch ||
        this._layers.length !== 1 ||
        this._layers[0] !== layer
      ) {
        throw new Error("OCC trial transaction not active");
      }
      this._layers.pop();
      layer.active = false;
      layer.lock.transactionActive = false;

      const readIntervalsByComponent = new Map<string, OccReadInterval[]>();
      const deltasByComponent = new Map<string, OccWriteDelta>();
      for (const [path, comp] of this._convexGlobal.components) {
        const db = comp.db;
        if (db === null) continue;
        const intervals = db.consumeOccReadIntervals();
        if (intervals.length > 0) {
          readIntervalsByComponent.set(path, intervals);
        }
        if (hasDirtyDb(layer, db)) {
          const delta = db.extractAndRollbackTopLayer();
          if (
            delta.writes.size > 0 ||
            delta.files.size > 0 ||
            delta.writeEntries.length > 0
          ) {
            deltasByComponent.set(path, delta);
          }
          this._componentLayerDepth?.delete(db);
        }
      }
      const sched = this._convexGlobal.schedulerOrNull as Scheduler | null;
      const { jobs: stagedJobs, cancels: stagedCancels } =
        sched !== null
          ? sched.extractAndRollbackTopLayer()
          : { jobs: [], cancels: [] };
      this._metricsTracker?.rollback();
      return {
        readIntervalsByComponent,
        deltasByComponent,
        stagedJobs,
        stagedCancels,
      };
    } finally {
      this._occMode = false;
      this._endTransaction(false);
    }
  }

  abortOccTrial(layer: TransactionLayer): void {
    this._occMode = false;
    try {
      this._stashedWrites = null;
      this._stashedAtDepth = 0;
      if (layer.active && layer.epoch === this._txEpoch) {
        while (this._layers.length > 0) {
          this._popAndRollbackTopLayer();
        }
      }
      layer.active = false;
      layer.lock.transactionActive = false;
    } finally {
      this._endTransaction(false);
    }
  }

  private _endTransaction(releaseLock: boolean): void {
    for (const comp of this._convexGlobal.components.values()) {
      if (comp.db !== null) {
        comp.db.clearQueryResults();
        comp.db.clearOccState();
      }
    }
    this._txEpoch += 1;
    this._udfTime = null;
    this._metricsTracker = null;
    this._filesRead = null;
    this._layers.length = 0;
    this._componentLayerDepth = null;
    this._stashedWrites = null;
    this._stashedAtDepth = 0;
    if (releaseLock && !this._exclusiveHeld) {
      this._releaseTopLevelLock();
    }
  }

  stashWrites(
    layer: TransactionLayer,
  ): Map<PersistentDatabase, TxFrame[]> | null {
    this.assertActiveLayer(layer);
    if (this._stashedWrites !== null) {
      return null;
    }
    const stashed = new Map<PersistentDatabase, TxFrame[]>();
    if (this._componentLayerDepth !== null) {
      for (const db of this._componentLayerDepth.keys()) {
        stashed.set(db, db.stashWrites());
      }
    }
    this._stashedWrites = stashed;
    this._stashedAtDepth = layer.depth;
    return stashed;
  }

  restoreWrites(
    stashed: Map<PersistentDatabase, TxFrame[]>,
    layer: TransactionLayer,
  ): void {
    if (
      !this._locked ||
      !layer.active ||
      layer.epoch !== this._txEpoch ||
      this._stashedWrites !== stashed
    ) {
      return;
    }
    this._restoreActiveStashedWrites();
  }
}

function findModulesRoot(
  modulesPaths: string[],
  userProvidedModules: boolean,
): string {
  const depth = (p: string) => p.split("_generated", 1)[0]!.split("/").length;
  const [generatedFilePath] = modulesPaths
    .filter((p) => p.includes("_generated"))
    .sort((a, b) => depth(a) - depth(b));
  if (generatedFilePath !== undefined) {
    return generatedFilePath.split("_generated", 2)[0]!;
  }

  throw new Error(
    'Could not find the "_generated" directory, make sure to run ' +
      "`npx convex dev` or `npx convex codegen`. " +
      (userProvidedModules
        ? "Make sure your `import.meta.glob` includes the files in the " +
          '"_generated" directory'
        : "If your Convex functions aren't defined in a directory " +
          'called "convex" sibling to your node_modules, ' +
          "provide the second argument to `convexTest`"),
  );
}

let defaultModulesProvider: () => Record<string, () => Promise<any>> = () => {
  throw new Error(
    "Default modules provider not configured. Import `convexTest` from the package entrypoint or pass `modules` explicitly.",
  );
};

export function setDefaultModulesProvider(
  provider: () => Record<string, () => Promise<any>>,
): void {
  defaultModulesProvider = provider;
}

interface CachedSpecifiedModules {
  readonly keys: string[];
  readonly values: Array<() => Promise<any>>;
  readonly resolver: (path: string) => Promise<any>;
}

const specifiedModuleCache = new WeakMap<object, CachedSpecifiedModules>();
const defaultModuleCache = new WeakMap<
  object,
  (path: string) => Promise<any>
>();

function buildModuleResolver(
  modules: Record<string, () => Promise<any>>,
  userProvidedModules: boolean,
): (path: string) => Promise<any> {
  const keys = rawKeys(modules);
  const prefix = findModulesRoot(keys, userProvidedModules);
  const modulesWithoutExtension = new Map<string, () => Promise<any>>();
  for (let i = 0; i < keys.length; i++) {
    const p = keys[i]!;
    modulesWithoutExtension.set(p.replace(/\.[^.]+$/, ""), modules[p]!);
  }
  return async (path: string) => {
    const mod = modulesWithoutExtension.get(prefix + path);
    if (mod === undefined) {
      throw new Error(`Could not find module for: "${path}"`);
    }
    return await mod();
  };
}

function moduleCache(
  specifiedModules?: Record<string, () => Promise<any>>,
): (path: string) => Promise<any> {
  if (specifiedModules !== undefined) {
    const keys = rawKeys(specifiedModules);
    const cached = specifiedModuleCache.get(specifiedModules);
    if (cached !== undefined && cached.keys.length === keys.length) {
      let unchanged = true;
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]!;
        if (cached.keys[i] !== k || cached.values[i] !== specifiedModules[k]) {
          unchanged = false;
          break;
        }
      }
      if (unchanged) {
        return cached.resolver;
      }
    }
    const resolver = buildModuleResolver(specifiedModules, true);
    const values = new Array<() => Promise<any>>(keys.length);
    for (let i = 0; i < keys.length; i++) {
      values[i] = specifiedModules[keys[i]!]!;
    }
    specifiedModuleCache.set(specifiedModules, { keys, values, resolver });
    return resolver;
  }

  const cachedDefault = defaultModuleCache.get(defaultModulesProvider);
  if (cachedDefault !== undefined) {
    return cachedDefault;
  }
  const modules = defaultModulesProvider();
  const cachedByObj = defaultModuleCache.get(modules);
  if (cachedByObj !== undefined) {
    return cachedByObj;
  }
  const resolver = buildModuleResolver(modules, false);
  defaultModuleCache.set(modules, resolver);
  defaultModuleCache.set(defaultModulesProvider, resolver);
  return resolver;
}

function getHandler(func: any): (ctx: any, args: any) => any {
  return "_handler" in func ? func._handler : func;
}

type ResolvedFunction = {
  func: any;
  functionPath: FunctionPath;
  handler: (ctx: any, args: any) => any;
  returns: ValidatorJSON | null;
  args: ValidatorJSON;
  isInternal: boolean;
};

const resolvedValidatorCache = new WeakMap<
  object,
  { args: ValidatorJSON; returns: ValidatorJSON | null }
>();

function formatUnregisteredComponentError(
  convexGlobal: ConvexGlobal,
  componentPath: string,
): string {
  const registered = Array.from(convexGlobal.components.keys()).filter(
    (p) => p !== ROOT_COMPONENT_PATH,
  );
  const registeredHint =
    registered.length === 0
      ? "No components have been registered on this `convexTest` instance."
      : `Registered components: ${registered.map((p) => `"${p}"`).join(", ")}.`;
  return (
    `Component "${componentPath}" is not registered on this \`convexTest\` instance. ` +
    `If it is a published component, import its test helper and call it on \`t\` ` +
    `(e.g. \`import { register } from "<component>/test"; register(t);\`). ` +
    `Otherwise call \`t.registerComponent("${componentPath}", componentSchema, componentModules)\` directly ` +
    `(see https://docs.convex.dev/components/using#testing-components). ` +
    registeredHint
  );
}

function getComponentInfoFrom(
  convexGlobal: ConvexGlobal,
  componentPath: string,
): ComponentInfo {
  const info = convexGlobal.components.get(componentPath);
  if (info === undefined) {
    throw new Error(
      formatUnregisteredComponentError(convexGlobal, componentPath),
    );
  }
  return info;
}

async function resolveFunction(
  convexGlobal: ConvexGlobal,
  functionPath: FunctionPath,
  type: "query" | "mutation" | "action" | "any",
): Promise<ResolvedFunction> {
  const [modulePath, maybeExportName] = functionPath.udfPath.split(":");
  const exportName =
    maybeExportName === undefined ? "default" : maybeExportName;

  const info = getComponentInfoFrom(convexGlobal, functionPath.componentPath);
  const mod = await runWithConvexGlobal(convexGlobal, () =>
    info.modules(modulePath!),
  );

  const func = mod[exportName];
  if (func === undefined) {
    throw new Error(
      `Expected a Convex function exported from module "${modulePath}" as \`${exportName}\`, but there is no such export.`,
    );
  }
  const handler = getHandler(func);
  if (typeof handler !== "function") {
    throw new Error(
      `Expected a Convex function exported from module "${modulePath}" as \`${exportName}\`, but got: ${String(func)}`,
    );
  }
  switch (type) {
    case "query":
      if (!func.isQuery) {
        throw new Error(
          `Expected a query function, but the function exported from module "${modulePath}" as \`${exportName}\` is not a query.`,
        );
      }
      break;
    case "mutation":
      if (!func.isMutation) {
        throw new Error(
          `Expected a mutation function, but the function exported from module "${modulePath}" as \`${exportName}\` is not a mutation.`,
        );
      }
      break;
    case "action":
      if (!func.isAction) {
        throw new Error(
          `Expected an action function, but the function exported from module "${modulePath}" as \`${exportName}\` is not an action.`,
        );
      }
      break;
    case "any":
      break;
  }

  let cached = resolvedValidatorCache.get(func);
  if (cached === undefined) {
    const args = JSON.parse(func.exportArgs()) as ValidatorJSON;
    if (args.type !== "object" && args.type !== "any") {
      throw new Error(
        `Invalid JSON returned from ${modulePath}.js:${exportName}.exportArgs(): ` +
          `Args validator must be an object or any`,
      );
    }
    const returns = JSON.parse(func.exportReturns()) as ValidatorJSON | null;
    validateValidatorDefinition(args);
    if (returns !== null) {
      validateValidatorDefinition(returns);
    }
    cached = { args, returns };
    resolvedValidatorCache.set(func, cached);
  }

  return {
    func,
    functionPath,
    handler,
    returns: cached.returns,
    args: cached.args,
    isInternal: func.isInternal === true,
  };
}

export interface ForkOptions {
  autoArmScheduler?: boolean;
}

interface InternalWorldSnapshot {
  readonly componentSnapshots: ReadonlyMap<string, ComponentDbSnapshot>;
  readonly componentModules: ReadonlyMap<string, ComponentInfo["modules"]>;
  readonly pendingJobsSnapshot: SchedulerSnapshot;
  readonly clockOffsetMs: number;
  readonly lastCommitTs: bigint;
  readonly sharedCounters: SharedCounters;
  readonly limitsConfig: Partial<TransactionMetrics> | boolean;
  readonly deploymentJwtKey: Promise<DeploymentJwtKey> | null;
}

class WorldSnapshotImpl<DataModel extends GenericDataModel>
  implements WorldSnapshot<DataModel>
{
  #internal: InternalWorldSnapshot;
  readonly fork: (options?: ForkOptions) => TestConvexSimRoot<DataModel>;

  constructor(internal: InternalWorldSnapshot) {
    this.#internal = internal;
    this.fork = (options?: ForkOptions): TestConvexSimRoot<DataModel> =>
      forkFromInternalSnapshot<DataModel>(this.#internal, options);
  }

  static getInternal(snap: unknown): InternalWorldSnapshot | undefined {
    return snap !== null && typeof snap === "object" && #internal in snap
      ? (snap as WorldSnapshotImpl<any>).#internal
      : undefined;
  }
}

export interface WorldSnapshot<
  DataModel extends GenericDataModel = GenericDataModel,
> {
  readonly fork: (options?: ForkOptions) => TestConvexSimRoot<DataModel>;
}

export type RaceCandidate<
  DataModel extends GenericDataModel = GenericDataModel,
> =
  | ((ctx: GenericMutationCtx<DataModel>) => Promise<any>)
  | readonly [
      (
        | FunctionReference<"mutation", any>
        | FunctionReference_future<"mutation", any>
      ),
      Record<string, any>?,
    ];

type CapturedRaceCandidate<DataModel extends GenericDataModel = GenericDataModel> =
  | ((ctx: GenericMutationCtx<DataModel>) => Promise<any>)
  | {
      readonly ref:
        | FunctionReference<"mutation", any>
        | FunctionReference_future<"mutation", any>;
      readonly capturedArgs: CapturedArgs;
    };

export interface RaceOptions {
  order?: "declared" | "both";
  throwOnConflict?: boolean;
}

export interface RaceOutcomeEntry {
  index: number;
  result: unknown;
}

export interface RaceConflictEntry {
  index: number;
  error: OccConflictError;
}

export interface RaceOrderResult {
  committed: RaceOutcomeEntry[];
  conflicts: RaceConflictEntry[];
  results: Array<
    | { status: "committed"; value: unknown }
    | { status: "conflict"; error: OccConflictError }
  >;
}

export interface RaceResult extends RaceOrderResult {
  reverse?: RaceOrderResult;
}

export interface ProfileReport<T = unknown> {
  result: T;
  queries: QueryProfileEntry[];
  metrics: TransactionMetrics | null;
  totalRowsScanned: number;
  totalRowsReturned: number;
  totalBytesRead: number;
  fullTableScans: QueryProfileEntry[];
}

export interface UnfinishedScheduledFunction {
  readonly id: DocumentId;
  readonly componentPath: string;
  readonly name: string;
  readonly scheduledTime: number;
  readonly state: "pending" | "inProgress";
}

export type TestConvex<SchemaDef extends SchemaDefinition<any, boolean>> =
  TestConvexRoot<DataModelFromSchemaDefinition<SchemaDef>>;

export type ComponentRegistration<Api> = (
  t: TestConvexRoot<any>,
  name: string,
) => Api | void;

type ComponentApiForName<Api, Name extends string> =
  Api extends FunctionReference<
    infer Type,
    infer Visibility,
    infer Args,
    infer ReturnType
  >
    ? FunctionReference<Type, Visibility, Args, ReturnType, Name>
    : { [Key in keyof Api]: ComponentApiForName<Api[Key], Name> };

type ComponentRegistrations = Record<
  string,
  { register: ComponentRegistration<any> }
>;

type RegisteredComponents<Components extends ComponentRegistrations> = {
  [Name in keyof Components]: Components[Name]["register"] extends ComponentRegistration<
    infer Api
  >
    ? ComponentApiForName<Api, Name & string>
    : never;
};

export type TestApp<
  SchemaDef extends SchemaDefinition<any, boolean>,
  Components extends ComponentRegistrations = Record<never, never>,
> = {
  components: RegisteredComponents<Components>;
  query: QueryBuilder<DataModelFromSchemaDefinition<SchemaDef>, "public">;
  internalQuery: QueryBuilder<
    DataModelFromSchemaDefinition<SchemaDef>,
    "internal"
  >;
  mutation: MutationBuilder<DataModelFromSchemaDefinition<SchemaDef>, "public">;
  internalMutation: MutationBuilder<
    DataModelFromSchemaDefinition<SchemaDef>,
    "internal"
  >;
  action: ActionBuilder<DataModelFromSchemaDefinition<SchemaDef>, "public">;
  internalAction: ActionBuilder<
    DataModelFromSchemaDefinition<SchemaDef>,
    "internal"
  >;
  defineModules<Modules extends Record<string, object>>(
    this: void,
    modules: Modules,
  ): TestAppDefinition<SchemaDef, Modules>;
};

export type TestAppDefinition<
  SchemaDef extends SchemaDefinition<any, boolean>,
  Modules extends Record<string, object>,
> = {
  api: FilterApi<ApiFromModules<Modules>, FunctionReference<any, "public">>;
  internal: FilterApi<
    ApiFromModules<Modules>,
    FunctionReference<any, "internal">
  >;
  createTest(
    this: void,
    options?: { transactionLimits?: Partial<TransactionMetrics> | boolean },
  ): TestConvex<SchemaDef>;
};

export type TestConvexForDataModel<DataModel extends GenericDataModel> = {
  query: <
    QueryOrFunc extends
      | FunctionReference<"query", any>
      | FunctionReference_future<"query", any>
      | ((ctx: GenericQueryCtx<DataModel>) => Promise<any>),
  >(
    queryOrFunc: QueryOrFunc,
    ...args: QueryOrFunc extends
      | FunctionReference<"query", any>
      | FunctionReference_future<"query", any>
      ? OptionalRestArgs<QueryOrFunc>
      : []
  ) => Promise<
    QueryOrFunc extends
      | FunctionReference<"query", any>
      | FunctionReference_future<"query", any>
      ? FunctionReturnType<QueryOrFunc>
      : QueryOrFunc extends (ctx: any) => Promise<infer Output>
        ? Output
        : never
  >;

  mutation: <
    MutationOrFunc extends
      | FunctionReference<"mutation", any>
      | FunctionReference_future<"mutation", any>
      | ((ctx: GenericMutationCtx<DataModel>) => Promise<any>),
  >(
    mutationOrFunc: MutationOrFunc,
    ...args: MutationOrFunc extends
      | FunctionReference<"mutation", any>
      | FunctionReference_future<"mutation", any>
      ? OptionalRestArgs<MutationOrFunc>
      : []
  ) => Promise<
    MutationOrFunc extends
      | FunctionReference<"mutation", any>
      | FunctionReference_future<"mutation", any>
      ? FunctionReturnType<MutationOrFunc>
      : MutationOrFunc extends (ctx: any) => Promise<infer Output>
        ? Output
        : never
  >;

  action: <
    ActionOrFunc extends
      | FunctionReference<"action", any>
      | FunctionReference_future<"action", any>
      | ((ctx: GenericActionCtx<DataModel>) => Promise<any>),
  >(
    actionOrFunc: ActionOrFunc,
    ...args: ActionOrFunc extends
      | FunctionReference<"action", any>
      | FunctionReference_future<"action", any>
      ? OptionalRestArgs<ActionOrFunc>
      : []
  ) => Promise<
    ActionOrFunc extends
      | FunctionReference<"action", any>
      | FunctionReference_future<"action", any>
      ? FunctionReturnType<ActionOrFunc>
      : ActionOrFunc extends (ctx: any) => Promise<infer Output>
        ? Output
        : never
  >;

  run: <Output>(
    func: (
      ctx: GenericMutationCtx<DataModel> &
        Pick<GenericActionCtx<DataModel>, "storage">,
    ) => Promise<Output>,
  ) => Promise<Output>;

  runInComponent: <Output>(
    componentPath: string,
    func: (
      ctx: GenericMutationCtx<any> & Pick<GenericActionCtx<any>, "storage">,
    ) => Promise<Output>,
  ) => Promise<Output>;

  fetch(pathQueryFragment: string, init?: RequestInit): Promise<Response>;

  finishInProgressScheduledFunctions: () => Promise<void>;

  finishAllScheduledFunctions: (
    advanceTimers: () => void,
    maxIterations?: number,
  ) => Promise<void>;

  withIdentity(
    identity: Partial<UserIdentity>,
  ): TestConvexForDataModel<DataModel>;

  withRequestMetadata(
    metadata: Partial<Pick<RequestMetadata, "ip" | "userAgent">>,
  ): TestConvexForDataModel<DataModel>;

  jwks(): Promise<DeploymentJwks>;
} & TestConvexSimExtensions<DataModel>;

export type TestConvexRoot<DataModel extends GenericDataModel> = {
  registerComponent: <ComponentApi = unknown>(
    componentPath: string,
    schema: SchemaDefinition<GenericSchema, boolean>,
    glob: Record<string, () => Promise<any>>,
  ) => ComponentApi;
} & TestConvexForDataModel<DataModel>;

export type TestConvexForDataModelAndIdentity<
  DataModel extends GenericDataModel,
> = TestConvexRoot<DataModel>;

type TestConvexSimExtensions<DataModel extends GenericDataModel> = {
  advanceTime(ms: number, options?: { maxSteps?: number }): Promise<void>;
  drainScheduled(options?: { maxSteps?: number }): Promise<void>;
  snapshot(): WorldSnapshot<DataModel>;
  restore(snapshot: WorldSnapshot<DataModel>): void;
  race(
    candidates: ReadonlyArray<RaceCandidate<DataModel>>,
    options?: RaceOptions,
  ): Promise<RaceResult>;
  profile<T>(fn: () => Promise<T>): Promise<ProfileReport<T>>;
  explain<T>(fn: () => Promise<T>): Promise<ProfileReport<T>>;
  dispose(): void;
  [Symbol.dispose](): void;
  [Symbol.asyncDispose](): Promise<void>;
};

export type TestConvexSimForDataModel<DataModel extends GenericDataModel> =
  TestConvexForDataModel<DataModel>;

export type TestConvexSimRoot<DataModel extends GenericDataModel> =
  TestConvexRoot<DataModel>;

export type TestConvexSim<SchemaDef extends SchemaDefinition<any, boolean>> =
  TestConvex<SchemaDef>;

class RuntimeHooks implements FastRuntimeHooks {
  readonly _global: ConvexGlobalImpl;
  readonly _tm: TransactionManager;
  readonly _auth: AuthFake;
  readonly _requestOptions: RequestOptions;

  constructor(
    convexGlobal: ConvexGlobalImpl,
    auth: AuthFake,
    requestOptions: RequestOptions,
  ) {
    this._global = convexGlobal;
    this._tm = convexGlobal.transactionManager;
    this._auth = auth;
    this._requestOptions = requestOptions;
  }

  private _freshRequestMetadata(): RequestMetadataFake {
    return {
      ip: this._requestOptions.ip,
      userAgent: this._requestOptions.userAgent,
      requestId: newRequestId(),
      scheduledFunctionId: null,
      authToken: this._auth.token,
    };
  }

  private _currentSameGlobalFrame(): ConvexFrame | undefined {
    const frame = getCurrentFrame();
    return frame !== undefined && frame.convexGlobal === this._global
      ? frame
      : undefined;
  }

  private _authForComponent(
    componentPath: string,
    fromTopLevel: boolean,
  ): AuthFake {
    if (fromTopLevel) {
      return this._auth;
    }
    const frame = this._currentSameGlobalFrame();
    const execCtx = frame?.execCtx;
    const isCrossComponent =
      execCtx !== undefined
        ? componentPath !== execCtx.componentPath
        : componentPath !== ROOT_COMPONENT_PATH;
    return isCrossComponent ? DEFAULT_AUTH_FAKE : (frame?.auth ?? this._auth);
  }

  private _requestMetadataForExecution(
    fromTopLevel: boolean,
  ): RequestMetadataFake {
    if (fromTopLevel) {
      return this._freshRequestMetadata();
    }
    return this._currentSameGlobalFrame()?.reqMeta ?? this._freshRequestMetadata();
  }

  private _assertNotDisposed(): void {
    if (this._global._disposed) {
      throw new Error(
        "Cannot execute functions on a disposed convexTest instance.",
      );
    }
  }

  private async _withActiveParentLock<T>(
    fn: (parentLayer: TransactionLayer | null) => Promise<T>,
  ): Promise<T> {
    const tm = this._tm;
    const ownLock = findNestedLock(tm, false);
    const frameUdfType = this._currentSameGlobalFrame()?.execCtx?.udfType;
    if (
      ownLock !== null &&
      !ownLock.transactionActive &&
      (frameUdfType === "query" || frameUdfType === "mutation")
    ) {
      throw new Error("Parent transaction is no longer active.");
    }
    const parentLock =
      ownLock !== null && ownLock.transactionActive ? ownLock : null;
    if (parentLock !== null) {
      await parentLock.acquire();
    }
    try {
      if (parentLock !== null) {
        if (!parentLock.transactionActive || parentLock.layer === undefined) {
          throw new Error("Parent transaction is no longer active.");
        }
        tm.assertActiveLayer(parentLock.layer);
      }
      return await fn(parentLock?.layer ?? null);
    } finally {
      parentLock?.release();
    }
  }

  private async _runTxWithHandler<T>(opts: {
    kind: "query" | "mutation";
    handler: (ctx: any, args: any) => T;
    args: any;
    argsNormalized?: boolean;
    argsKnownNoPending?: boolean;
    argsHasError?: boolean;
    argsError?: unknown;
    functionPath: FunctionPath;
    parentLayer: TransactionLayer | null;
    transactionLimits?: Partial<TransactionMetrics>;
    isInternal?: boolean;
    returnsValidator?: ValidatorJSON | null;
    isRunCtx?: boolean;
    fromTopLevel?: boolean;
  }): Promise<T> {
    this._assertNotDisposed();
    const convexGlobal = this._global;
    const tm = this._tm;
    const {
      kind,
      handler,
      args,
      argsNormalized = false,
      argsKnownNoPending = true,
      argsHasError = false,
      argsError,
      functionPath,
      parentLayer,
      transactionLimits,
      isInternal = false,
      returnsValidator = null,
      isRunCtx = false,
      fromTopLevel = false,
    } = opts;
    const isNested = parentLayer !== null;
    const authForChild = this._authForComponent(
      functionPath.componentPath,
      fromTopLevel,
    );
    const parentFrame = getCurrentFrame();
    const sameGlobalFrame = this._currentSameGlobalFrame();
    const parentCtx = fromTopLevel ? undefined : sameGlobalFrame?.execCtx;
    const childCtx: ExecutionContext =
      kind === "query"
        ? {
            componentPath: functionPath.componentPath,
            udfPath: functionPath.udfPath,
            udfType: "query",
            depth: parentCtx ? parentCtx.depth + 1 : 0,
            pagination: (isNested && parentCtx?.pagination) || { calls: 0 },
          }
        : {
            componentPath: functionPath.componentPath,
            udfPath: functionPath.udfPath,
            udfType: "mutation",
            depth: parentCtx ? parentCtx.depth + 1 : 0,
          };
    const reqMeta = this._requestMetadataForExecution(fromTopLevel);
    const db = ensureComponentDb(
      getComponentInfoFrom(convexGlobal, functionPath.componentPath),
    );

    const layer = await tm.beginLayer(
      parentLayer,
      parentFrame?.nestedTx,
      transactionLimits,
      kind === "mutation",
    );
    let useSyscallCtx = false;
    let committed = false;
    try {
      const txTime = tm.getTime();
      useSyscallCtx = checkConvexProxyForUdf();
      if (argsHasError) {
        throw argsError;
      }
      const normalizedArgs = argsNormalized
        ? args
        : normalizeAndCloneConvexValue(
            parseArgs(args),
            isNested ? "nestedArgs" : "args",
          );
      if (argsNormalized && !argsKnownNoPending && !isNested) {
        throw new Error(
          "Invalid arguments: an unresolved placeholder value can only be passed to a query or mutation called from a mutation.",
        );
      }
      const frameOpts = {
        convexGlobal,
        nestedTx: layer.lock,
        execCtx: childCtx,
        reqMeta,
        auth: authForChild,
        globalOverrides: createTransactionGlobalOverrides(),
        overridesShared: true,
        knownOverrideBits: TX_OVERRIDE_BITS,
        txTime,
        isNested,
      };
      let rawResult: unknown;
      if (useSyscallCtx) {
        if (kind === "query") {
          const q = (isInternal ? internalQueryGeneric : queryGeneric)({
            handler: (ctx: any, a: any) => handler(ctx, a),
          }) as unknown as {
            invokeQuery: (argsStr: string) => Promise<string>;
          };
          const rawJson = await runInUdfFrame(frameOpts, () =>
            q.invokeQuery(JSON.stringify(convexToJson([normalizedArgs]))),
          );
          rawResult = jsonToConvex(JSON.parse(rawJson));
        } else {
          let capturedStorage: unknown;
          if (isRunCtx) {
            const probeAction = actionGeneric({
              handler: (actionCtx: any) => {
                capturedStorage = actionCtx.storage;
                return null;
              },
            }) as unknown as {
              invokeAction: (
                requestId: string,
                argsStr: string,
              ) => Promise<string>;
            };
            await runWithConvexGlobal(convexGlobal, () =>
              probeAction.invokeAction(reqMeta.requestId, "[{}]"),
            );
          }
          const m = (isInternal ? internalMutationGeneric : mutationGeneric)({
            handler: (ctx: any, a: any) =>
              handler(
                capturedStorage !== undefined
                  ? { ...ctx, storage: capturedStorage }
                  : ctx,
                a,
              ),
          }) as unknown as {
            invokeMutation: (argsStr: string) => Promise<string>;
          };
          const rawJson = await runInUdfFrame(frameOpts, () =>
            m.invokeMutation(JSON.stringify(convexToJson([normalizedArgs]))),
          );
          rawResult = jsonToConvex(JSON.parse(rawJson));
        }
      } else {
        const ctx =
          kind === "query"
            ? createFastQueryCtx({
                db,
                auth: authForChild,
                execCtx: childCtx,
                visibility: isInternal ? "internal" : "public",
                hooks: this,
                layer,
              })
            : createFastMutationCtx({
                convexGlobal,
                db,
                auth: authForChild,
                execCtx: childCtx,
                reqMeta,
                visibility: isRunCtx
                  ? "public"
                  : isInternal
                    ? "internal"
                    : "public",
                hooks: this,
                layer,
                trackFileMetrics: !isRunCtx,
              });
        rawResult = await runInUdfFrame(frameOpts, () =>
          handler(ctx, normalizedArgs),
        );
      }
      validateNotQueryReturn(rawResult);
      const definedResult = rawResult === undefined ? null : rawResult;
      const normResult = normalizeValueWithFlags(
        definedResult,
        kind === "mutation"
          ? "nestedReturn"
          : isNested
            ? "nestedReturn"
            : "return",
      );
      const normalizedResult = normResult.value;
      if (returnsValidator !== null) {
        validateFunctionReturn(
          returnsValidator,
          normalizedResult,
          kind,
          functionPath.udfPath,
          !normResult.hadPending,
          true,
        );
      }

      if (kind === "mutation") {
        const commitTs = tm.commitLayer(layer);
        committed = true;
        return (
          commitTs === null || !normResult.hadPending
            ? normalizedResult
            : substituteCommitTs(normalizedResult, commitTs)
        ) as T;
      }
      return normalizedResult as T;
    } catch (e) {
      throw useSyscallCtx
        ? deserializeConvexErrorData(e)
        : normalizeThrownError(e);
    } finally {
      if (!committed) {
        tm.rollbackLayer(layer);
      }
    }
  }

  private async _runActionWithHandler<T>(
    handler: (ctx: any, args: any) => T,
    args: any,
    functionPath: FunctionPath,
    isInternal = false,
    returnsValidator: ValidatorJSON | null = null,
    fromTopLevel = false,
    argsNormalized = false,
    argsKnownNoPending = true,
  ): Promise<T> {
    this._assertNotDisposed();
    const convexGlobal = this._global;
    const authForChild = this._authForComponent(
      functionPath.componentPath,
      fromTopLevel,
    );
    const parentFrame = getCurrentFrame();
    const sameGlobalFrame = this._currentSameGlobalFrame();
    const parentCtx = fromTopLevel ? undefined : sameGlobalFrame?.execCtx;
    const childCtx: ExecutionContext = {
      componentPath: functionPath.componentPath,
      udfPath: functionPath.udfPath,
      udfType: "action",
      depth: parentCtx ? parentCtx.depth + 1 : 0,
    };
    const reqMeta = this._requestMetadataForExecution(fromTopLevel);
    const db = ensureComponentDb(
      getComponentInfoFrom(convexGlobal, functionPath.componentPath),
    );

    const useSyscallCtx = checkConvexProxyForUdf();
    const frameOpts = {
      convexGlobal,
      nestedTx: parentFrame?.nestedTx,
      execCtx: childCtx,
      reqMeta,
      auth: authForChild,
      globalOverrides: createActionGlobalOverrides(),
      overridesShared: true,
      knownOverrideBits: ACTION_OVERRIDE_BITS,
      txTime: undefined,
      isNested: false,
    };
    try {
      const normalizedArgs = argsNormalized
        ? args
        : normalizeAndCloneConvexValue(parseArgs(args), "actionArgs");
      if (argsNormalized && !argsKnownNoPending) {
        throw new Error(
          "Invalid arguments: an unresolved placeholder value can only be passed to a query or mutation called from a mutation.",
        );
      }
      let rawResult: unknown;
      if (useSyscallCtx) {
        const a = (isInternal ? internalActionGeneric : actionGeneric)({
          handler: (ctx: any, innerArgs: any) => handler(ctx, innerArgs),
        }) as unknown as {
          invokeAction: (
            requestId: string,
            argsStr: string,
          ) => Promise<string>;
        };
        const rawJson = await runInUdfFrame(frameOpts, () =>
          a.invokeAction(
            reqMeta.requestId,
            JSON.stringify(convexToJson([normalizedArgs])),
          ),
        );
        rawResult = jsonToConvex(JSON.parse(rawJson));
      } else {
        const actionCtx = createFastActionCtx({
          convexGlobal,
          db,
          auth: authForChild,
          execCtx: childCtx,
          reqMeta,
          visibility: isInternal ? "internal" : "public",
          hooks: this,
        });
        rawResult = await runInUdfFrame(frameOpts, () =>
          handler(actionCtx, normalizedArgs),
        );
      }
      const definedResult = rawResult === undefined ? null : rawResult;
      const normResult = normalizeValueWithFlags(definedResult, "return");
      const normalizedResult = normResult.value;
      if (returnsValidator !== null) {
        validateFunctionReturn(
          returnsValidator,
          normalizedResult,
          "action",
          functionPath.udfPath,
          !normResult.hadPending,
          true,
        );
      }
      return normalizedResult as T;
    } catch (e) {
      throw useSyscallCtx
        ? deserializeConvexErrorData(e)
        : normalizeThrownError(e);
    }
  }

  async executeOccCandidate(
    candidate: CapturedRaceCandidate<any>,
    layer: TransactionLayer,
  ): Promise<unknown> {
    this._assertNotDisposed();
    const convexGlobal = this._global;
    const tm = this._tm;
    let handler: (ctx: any, args: any) => any;
    let argsObj: Record<string, Value> = {};
    let argsNormalized = true;
    let functionPath: FunctionPath = {
      componentPath: ROOT_COMPONENT_PATH,
      udfPath: "inline",
    };
    let isInternal = false;
    let returnsValidator: ValidatorJSON | null = null;

    if (typeof candidate === "function") {
      handler = candidate;
    } else {
      const { ref, capturedArgs } = candidate;
      functionPath = getFunctionPathFromReference(ref, ROOT_COMPONENT_PATH);
      const resolved = await resolveFunction(
        convexGlobal,
        functionPath,
        "mutation",
      );
      validateFunctionArgs(
        resolved.args,
        capturedArgs.value,
        resolved.functionPath.udfPath,
        false,
        capturedArgs.knownNoPending,
        capturedArgs.normalized,
      );
      argsObj = capturedArgs.value;
      argsNormalized = capturedArgs.normalized;
      handler = resolved.handler;
      isInternal = resolved.isInternal;
      returnsValidator = resolved.returns;
    }

    const authForChild = this._authForComponent(
      functionPath.componentPath,
      true,
    );
    const childCtx: ExecutionContext = {
      componentPath: functionPath.componentPath,
      udfPath: functionPath.udfPath,
      udfType: "mutation",
      depth: 0,
    };
    const reqMeta = this._requestMetadataForExecution(true);
    const db = ensureComponentDb(
      getComponentInfoFrom(convexGlobal, functionPath.componentPath),
    );

    let useSyscallCtx = false;
    try {
      const txTime = tm.getTime();
      useSyscallCtx = checkConvexProxyForUdf();
      const normalizedArgs = argsNormalized
        ? argsObj
        : normalizeAndCloneConvexValue(argsObj, "args");
      const frameOpts = {
        convexGlobal,
        nestedTx: layer.lock,
        execCtx: childCtx,
        reqMeta,
        auth: authForChild,
        globalOverrides: createTransactionGlobalOverrides(),
        overridesShared: true,
        knownOverrideBits: TX_OVERRIDE_BITS,
        txTime,
        isNested: false,
      };
      let rawResult: unknown;
      if (useSyscallCtx) {
        const m = (isInternal ? internalMutationGeneric : mutationGeneric)({
          handler: (ctx: any, a: any) => handler(ctx, a),
        }) as unknown as {
          invokeMutation: (argsStr: string) => Promise<string>;
        };
        const rawJson = await runInUdfFrame(frameOpts, () =>
          m.invokeMutation(JSON.stringify(convexToJson([normalizedArgs]))),
        );
        rawResult = jsonToConvex(JSON.parse(rawJson));
      } else {
        const mutCtx = createFastMutationCtx({
          convexGlobal,
          db,
          auth: authForChild,
          execCtx: childCtx,
          reqMeta,
          visibility: isInternal ? "internal" : "public",
          hooks: this,
          layer,
        });
        rawResult = await runInUdfFrame(frameOpts, () =>
          handler(mutCtx, normalizedArgs),
        );
      }
      validateNotQueryReturn(rawResult);
      const definedResult = rawResult === undefined ? null : rawResult;
      const normResult = normalizeValueWithFlags(definedResult, "nestedReturn");
      const normalizedResult = normResult.value;
      if (returnsValidator !== null) {
        validateFunctionReturn(
          returnsValidator,
          normalizedResult,
          "mutation",
          functionPath.udfPath,
          !normResult.hadPending,
          true,
        );
      }
      return normalizedResult;
    } catch (e) {
      throw useSyscallCtx
        ? deserializeConvexErrorData(e)
        : normalizeThrownError(e);
    }
  }

  private _cancelScheduledJob(
    db: PersistentDatabase,
    id: DocumentId,
    layer?: TransactionLayer,
  ): void {
    const job = db.get("_scheduled_functions", id) as
      | ScheduledFunctionDoc
      | null;
    if (job === null) {
      throw new Error(`Patch on non-existent document with ID "${id}"`);
    }
    const kind = job.state.kind;
    if (kind === "success" || kind === "failed" || kind === "canceled") {
      return;
    }
    this._tm.ensureComponentWritable(db, layer);
    db.patch("_scheduled_functions", id, { state: { kind: "canceled" } });
    this._global.ensureScheduler().stageCancel(id);
  }

  getDb(componentPath = getCurrentComponentPath()): PersistentDatabase {
    return ensureComponentDb(getComponentInfoFrom(this._global, componentPath));
  }

  getComponentInfo(componentPath: string): ComponentInfo {
    return getComponentInfoFrom(this._global, componentPath);
  }

  ensureComponentWritable(
    db: PersistentDatabase,
    layer?: TransactionLayer,
  ): void {
    this._tm.ensureComponentWritable(db, layer);
  }

  assertActiveLayer(layer?: TransactionLayer): void {
    this._tm.assertActiveLayer(layer);
  }

  assertUsableLayer(layer?: TransactionLayer): TransactionLayer | undefined {
    return this._tm.assertUsableLayer(layer);
  }

  acquireLayerTurn(layer?: TransactionLayer): Promise<() => void> {
    return this._tm.acquireLayerTurn(layer);
  }

  runInLayer<T>(
    layer: TransactionLayer | undefined,
    op: () => T,
  ): T | Promise<T> {
    return this._tm.runInLayer(layer, op);
  }

  getActiveLayerForCurrentFrame(): TransactionLayer | null {
    return this._tm.getActiveLayerForCurrentFrame();
  }

  getMetricsTracker(): TransactionMetricsTracker | null {
    return this._tm.getMetricsTracker();
  }

  getFilesRead(): Set<string> {
    return this._tm.getFilesRead();
  }

  getTxTime(): number {
    return this._tm.getTime();
  }

  getSnapshotTs(): bigint {
    return this._tm.getSnapshotTs();
  }

  getProfileOut(): QueryProfileEntry[] | undefined {
    return this._currentSameGlobalFrame()?.profileSession?.queries;
  }

  async runInComponent<T>(
    componentPath: string,
    fn: (ctx: any) => Promise<T>,
    fromTopLevel = false,
  ): Promise<T> {
    return await this._withActiveParentLock((parentLayer) =>
      this._runTxWithHandler({
        kind: "mutation",
        handler: fn,
        args: {},
        argsNormalized: true,
        functionPath: { componentPath, udfPath: "custom" },
        parentLayer,
        isRunCtx: true,
        fromTopLevel,
      }),
    );
  }

  private async _queryFromPathCaptured(
    functionPath: FunctionPath,
    captured: CapturedArgs,
    transactionLimits?: Partial<TransactionMetrics>,
    fromTopLevel = false,
  ): Promise<any> {
    const capturedLimits = transactionLimits
      ? { ...transactionLimits }
      : undefined;
    return await this._withActiveParentLock(async (parentLayer) => {
      const resolved = await resolveFunction(
        this._global,
        functionPath,
        "query",
      );
      if (parentLayer !== null) {
        this._tm.assertActiveLayer(parentLayer);
      }
      if (captured.hasError) {
        throw captured.error;
      }
      validateFunctionArgs(
        resolved.args,
        captured.value ?? {},
        resolved.functionPath.udfPath,
        parentLayer !== null,
        captured.knownNoPending,
        captured.normalized,
      );
      return await this._runTxWithHandler({
        kind: "query",
        handler: resolved.handler,
        args: captured.value,
        argsNormalized: captured.normalized,
        argsKnownNoPending: captured.knownNoPending,
        functionPath: resolved.functionPath,
        parentLayer,
        transactionLimits: capturedLimits,
        isInternal: resolved.isInternal,
        returnsValidator: resolved.returns,
        fromTopLevel,
      });
    });
  }

  async queryFromPath(
    functionPath: FunctionPath,
    args: any,
    transactionLimits?: Partial<TransactionMetrics>,
    fromTopLevel = false,
  ): Promise<any> {
    const captured = captureArgsWithFlags(args);
    return await this._queryFromPathCaptured(
      functionPath,
      captured,
      transactionLimits,
      fromTopLevel,
    );
  }

  async snapshotQueryFromPath(
    functionPath: FunctionPath,
    args: any,
    transactionLimits?: Partial<TransactionMetrics>,
  ): Promise<any> {
    const captured = captureArgsWithFlags(args);
    const capturedLimits = transactionLimits
      ? { ...transactionLimits }
      : undefined;
    return await this._withActiveParentLock(async (parentLayer) => {
      if (parentLayer === null) {
        throw new Error("Parent transaction is no longer active.");
      }
      let stashed: Map<PersistentDatabase, TxFrame[]> | null = null;
      try {
        const resolved = await resolveFunction(
          this._global,
          functionPath,
          "query",
        );
        this._tm.assertActiveLayer(parentLayer);
        if (captured.hasError) {
          throw captured.error;
        }
        validateFunctionArgs(
          resolved.args,
          captured.value ?? {},
          resolved.functionPath.udfPath,
          true,
          captured.knownNoPending,
          captured.normalized,
        );
        stashed = this._tm.stashWrites(parentLayer);
        return await this._runTxWithHandler({
          kind: "query",
          handler: resolved.handler,
          args: captured.value,
          argsNormalized: captured.normalized,
          argsKnownNoPending: captured.knownNoPending,
          functionPath: resolved.functionPath,
          parentLayer,
          transactionLimits: capturedLimits,
          isInternal: resolved.isInternal,
          returnsValidator: resolved.returns,
        });
      } finally {
        if (stashed !== null) {
          this._tm.restoreWrites(stashed, parentLayer);
        }
      }
    });
  }

  private async _mutationFromPathCaptured(
    functionPath: FunctionPath,
    captured: CapturedArgs,
    transactionLimits?: Partial<TransactionMetrics>,
    fromTopLevel = false,
  ): Promise<any> {
    const capturedLimits = transactionLimits
      ? { ...transactionLimits }
      : undefined;
    return await this._withActiveParentLock(async (parentLayer) => {
      const resolved = await resolveFunction(
        this._global,
        functionPath,
        "mutation",
      );
      if (parentLayer !== null) {
        this._tm.assertActiveLayer(parentLayer);
      }
      if (captured.hasError) {
        throw captured.error;
      }
      validateFunctionArgs(
        resolved.args,
        captured.value ?? {},
        resolved.functionPath.udfPath,
        parentLayer !== null,
        captured.knownNoPending,
        captured.normalized,
      );
      return await this._runTxWithHandler({
        kind: "mutation",
        handler: resolved.handler,
        args: captured.value,
        argsNormalized: captured.normalized,
        argsKnownNoPending: captured.knownNoPending,
        functionPath: resolved.functionPath,
        parentLayer,
        transactionLimits: capturedLimits,
        isInternal: resolved.isInternal,
        returnsValidator: resolved.returns,
        fromTopLevel,
      });
    });
  }

  async mutationFromPath(
    functionPath: FunctionPath,
    args: any,
    transactionLimits?: Partial<TransactionMetrics>,
    fromTopLevel = false,
  ): Promise<any> {
    const captured = captureArgsWithFlags(args);
    return await this._mutationFromPathCaptured(
      functionPath,
      captured,
      transactionLimits,
      fromTopLevel,
    );
  }

  private async _actionFromPathCaptured(
    functionPath: FunctionPath,
    captured: CapturedArgs,
    fromTopLevel = false,
  ): Promise<any> {
    const resolved = await resolveFunction(
      this._global,
      functionPath,
      "action",
    );
    if (captured.hasError) {
      throw captured.error;
    }
    validateFunctionArgs(
      resolved.args,
      captured.value ?? {},
      resolved.functionPath.udfPath,
      false,
      captured.knownNoPending,
      captured.normalized,
    );
    return await this._runActionWithHandler(
      resolved.handler,
      captured.value,
      resolved.functionPath,
      resolved.isInternal,
      resolved.returns,
      fromTopLevel,
      captured.normalized,
      captured.knownNoPending,
    );
  }

  async actionFromPath(
    functionPath: FunctionPath,
    args: any,
    fromTopLevel = false,
  ): Promise<any> {
    const captured = captureArgsWithFlags(args);
    return await this._actionFromPathCaptured(
      functionPath,
      captured,
      fromTopLevel,
    );
  }

  scheduleJobInTx(
    db: PersistentDatabase,
    componentPath: string,
    functionPath: FunctionPath,
    parsedArgs: Value,
    scheduledTimeMs: number,
    name: string,
    immediate?: boolean,
    layer?: TransactionLayer,
  ): DocumentId {
    this._tm.assertActiveLayer(layer);
    getComponentInfoFrom(this._global, functionPath.componentPath);
    const normalizedArgs = normalizeAndCloneConvexValue(
      parsedArgs,
      "nestedArgs",
    );
    if (lastNormalizeMeta.hadPending) {
      throw new Error(
        `Invalid arguments for "${functionPath.udfPath}": a scheduled ` +
          `function cannot take an unresolved placeholder value.`,
      );
    }
    this._tm
      .getMetricsTracker()
      ?.trackScheduledFunction(computeConvexValueSize(normalizedArgs));
    this._tm.ensureComponentWritable(db, layer);
    const jobId = db.insert(
      "_scheduled_functions",
      {
        args: [normalizedArgs],
        name: functionPath.udfPath,
        scheduledTime: scheduledTimeMs,
        state: { kind: "pending" },
      },
      this._tm.getTime(),
      this._global.sharedCounters,
    );
    this._global.ensureScheduler().stageJob({
      jobId,
      componentPath,
      functionPath,
      args: normalizedArgs,
      name,
      scheduledTime: scheduledTimeMs,
      immediate,
    });
    return jobId;
  }

  cancelJobInMutation(
    db: PersistentDatabase,
    id: DocumentId,
    layer?: TransactionLayer,
  ): void {
    this._tm.assertActiveLayer(layer);
    if (this._currentSameGlobalFrame()?.reqMeta?.scheduledFunctionId === id) {
      if (isSelfCancellationBlockedVersion()) {
        throw new Error(
          "ScheduledFunctionCancelingItself: A mutation cannot cancel itself",
        );
      }
      console.warn(
        "A scheduled mutation canceling itself is deprecated and will throw an error in a future version of Convex.",
      );
      return;
    }
    this._cancelScheduledJob(db, id, layer);
  }

  cancelJobInAction(db: PersistentDatabase, id: DocumentId): void {
    this._cancelScheduledJob(db, id);
  }

  async query(fnOrRef: any, args?: any): Promise<any> {
    if (typeof fnOrRef === "function") {
      const captured = captureArgsWithFlags(args ?? {});
      return await this._withActiveParentLock((parentLayer) =>
        this._runTxWithHandler({
          kind: "query",
          handler: fnOrRef,
          args: captured.value,
          argsNormalized: captured.normalized,
          argsKnownNoPending: captured.knownNoPending,
          argsHasError: captured.hasError,
          argsError: captured.error,
          functionPath: {
            componentPath: ROOT_COMPONENT_PATH,
            udfPath: "inline",
          },
          parentLayer,
          fromTopLevel: true,
        }),
      );
    }
    const functionPath = getFunctionPathFromReference(
      fnOrRef,
      ROOT_COMPONENT_PATH,
    );
    return await this.queryFromPath(functionPath, args, undefined, true);
  }

  async mutation(fnOrRef: any, args?: any): Promise<any> {
    if (typeof fnOrRef === "function") {
      const captured = captureArgsWithFlags(args ?? {});
      return await this._withActiveParentLock((parentLayer) =>
        this._runTxWithHandler({
          kind: "mutation",
          handler: fnOrRef,
          args: captured.value,
          argsNormalized: captured.normalized,
          argsKnownNoPending: captured.knownNoPending,
          argsHasError: captured.hasError,
          argsError: captured.error,
          functionPath: {
            componentPath: ROOT_COMPONENT_PATH,
            udfPath: "inline",
          },
          parentLayer,
          fromTopLevel: true,
        }),
      );
    }
    const functionPath = getFunctionPathFromReference(
      fnOrRef,
      ROOT_COMPONENT_PATH,
    );
    return await this.mutationFromPath(functionPath, args, undefined, true);
  }

  async action(fnOrRef: any, args?: any): Promise<any> {
    if (typeof fnOrRef === "function") {
      return await this._runActionWithHandler(
        fnOrRef,
        args ?? {},
        { componentPath: ROOT_COMPONENT_PATH, udfPath: "inline" },
        false,
        null,
        true,
        false,
      );
    }
    const functionPath = getFunctionPathFromReference(
      fnOrRef,
      ROOT_COMPONENT_PATH,
    );
    return await this.actionFromPath(functionPath, args, true);
  }

  async run<T>(handler: (ctx: any) => Promise<T>): Promise<T> {
    return await this._withActiveParentLock((parentLayer) =>
      this._runTxWithHandler({
        kind: "mutation",
        handler,
        args: {},
        argsNormalized: true,
        functionPath: {
          componentPath: ROOT_COMPONENT_PATH,
          udfPath: "custom",
        },
        parentLayer,
        isRunCtx: true,
        fromTopLevel: true,
      }),
    );
  }

  async fun(functionPath: FunctionPath, args: any): Promise<any> {
    const captured = captureArgsWithFlags(args);
    const { func } = await resolveFunction(this._global, functionPath, "any");
    if (func.isQuery) {
      return await this._queryFromPathCaptured(functionPath, captured);
    }
    if (func.isMutation) {
      return await this._mutationFromPathCaptured(functionPath, captured);
    }
    if (func.isAction) {
      return await this._actionFromPathCaptured(functionPath, captured);
    }
    throw new Error(`Expected a Convex function at "${functionPath.udfPath}"`);
  }

  async fetch(path: string, init?: RequestInit): Promise<Response> {
    this._assertNotDisposed();
    const convexGlobal = this._global;
    const componentPath = ROOT_COMPONENT_PATH;
    const router: HttpRouter = (
      await runWithConvexGlobal(convexGlobal, () =>
        getComponentInfoFrom(convexGlobal, componentPath).modules("http"),
      )
    ).default;
    if (!path.startsWith("/")) {
      throw new Error(`Path given to \`t.fetch\` must start with a \`/\``);
    }
    const url = new URL(`https://some.convex.site${path}`);
    const request = new Request(url, init);
    const found = router.lookup(url.pathname, request.method as any);
    if (!found) {
      return new Response(`No HttpAction routed for ${url.pathname}`, {
        status: 404,
      });
    }
    const [func] = found;
    const httpCtx: ExecutionContext = {
      componentPath,
      udfPath: "http",
      udfType: "http",
      depth: 0,
    };
    const reqMeta = this._requestMetadataForExecution(true);
    const db = ensureComponentDb(
      getComponentInfoFrom(convexGlobal, componentPath),
    );
    const parentFrame = getCurrentFrame();
    const frameOpts = {
      convexGlobal,
      nestedTx: parentFrame?.nestedTx,
      execCtx: httpCtx,
      reqMeta,
      auth: this._auth,
      globalOverrides: createActionGlobalOverrides(),
      overridesShared: true,
      knownOverrideBits: ACTION_OVERRIDE_BITS,
      txTime: undefined,
      isNested: false,
    };
    const useSyscallCtx = checkConvexProxyForUdf();
    if (useSyscallCtx) {
      const httpFn = httpActionGeneric((ctx: any, req: Request) =>
        getHandler(func)(ctx, req),
      ) as unknown as {
        invokeHttpAction: (req: Request) => Promise<Response>;
      };
      try {
        return await runInUdfFrame(frameOpts, () =>
          httpFn.invokeHttpAction(request),
        );
      } catch (e) {
        throw deserializeConvexErrorData(e);
      }
    }
    const actionCtx = createFastActionCtx({
      convexGlobal,
      db,
      auth: this._auth,
      execCtx: httpCtx,
      reqMeta,
      visibility: "public",
      hooks: this,
    });
    return await runInUdfFrame(frameOpts, () =>
      getHandler(func)(actionCtx, request),
    );
  }
}

async function executeScheduledJob(
  rawGlobal: ConvexGlobal,
  job: ScheduledJobEntry,
  isGlobalFailureCounted: () => boolean,
): Promise<void> {
  const convexGlobal = rawGlobal as ConvexGlobalImpl;
  if (convexGlobal._disposed) return;
  const tm = convexGlobal.transactionManager;
  const jobEpoch = getGlobalScheduleEpoch();
  const reqMeta: RequestMetadataFake = {
    ip: null,
    userAgent: null,
    requestId: newRequestId(),
    scheduledFunctionId: job.jobId,
    authToken: null,
  };
  const jobHooks = convexGlobal.defaultHooks;

  await runInUdfFrame(
    {
      convexGlobal,
      nestedTx: undefined,
      execCtx: {
        componentPath: job.componentPath,
        udfPath: job.functionPath.udfPath,
        udfType: "mutation",
        depth: 0,
      },
      reqMeta,
      auth: DEFAULT_AUTH_FAKE,
      globalOverrides: EMPTY_GLOBAL_OVERRIDES,
      overridesShared: true,
      knownOverrideBits: 0,
      txTime: undefined,
      isNested: false,
      scheduledJobEpoch: jobEpoch,
    },
    async () => {
      if (convexGlobal._disposed) return;
      const db = ensureComponentDb(
        getComponentInfoFrom(convexGlobal, job.componentPath),
      );
      const canceled = await jobHooks.runInComponent(
        job.componentPath,
        async () => {
          const doc = db.get("_scheduled_functions", job.jobId) as
            | ScheduledFunctionDoc
            | null;
          if (!doc || doc.state.kind === "canceled") return true;
          if (doc.state.kind !== "pending") {
            throw new Error(
              `\`convexTest\` invariant error: Unexpected scheduled function state when starting it: ${doc.state.kind}`,
            );
          }
          tm.ensureComponentWritable(db);
          db.patch("_scheduled_functions", job.jobId, {
            state: { kind: "inProgress" },
          });
          return false;
        },
      );
      if (canceled || convexGlobal._disposed) return;

      try {
        await jobHooks.fun(job.functionPath, job.args);
      } catch (error) {
        if (convexGlobal._disposed) return;
        console.error(
          `Error when running scheduled function ${job.name}`,
          error,
        );
        await jobHooks.runInComponent(job.componentPath, async () => {
          const doc = db.get("_scheduled_functions", job.jobId) as
            | ScheduledFunctionDoc
            | null;
          if (!doc || doc.state.kind === "canceled") return;
          tm.ensureComponentWritable(db);
          db.patch("_scheduled_functions", job.jobId, {
            state: { kind: "failed" },
            completedTime: virtualNow(convexGlobal),
          });
        });
        const failureEvent: ScheduledFunctionFailureEvent = {
          name: job.name,
          error,
          jobId: job.jobId,
          componentPath: job.componentPath,
          udfPath: job.functionPath.udfPath,
          args: job.args,
        };
        const notifyListeners = (
          listeners: Iterable<ScheduledFunctionFailureListener>,
        ) => {
          for (const listener of listeners) {
            try {
              listener(failureEvent);
            } catch (listenerError) {
              console.error(
                "Error in scheduled function failure listener",
                listenerError,
              );
            }
          }
        };
        if (
          convexGlobal._failureListeners !== null &&
          convexGlobal._failureListeners.size > 0
        ) {
          notifyListeners(convexGlobal._failureListeners);
        }
        if (isGlobalFailureCounted()) {
          notifyListeners(globalScheduledFailureListeners);
        }
        return;
      }

      if (convexGlobal._disposed) return;
      await jobHooks.runInComponent(job.componentPath, async () => {
        const doc = db.get("_scheduled_functions", job.jobId) as
          | ScheduledFunctionDoc
          | null;
        if (!doc || doc.state.kind === "canceled") return;
        if (doc.state.kind !== "inProgress") {
          throw new Error(
            `\`convexTest\` invariant error: Unexpected scheduled function state after it finished running: ${doc.state.kind}`,
          );
        }
        tm.ensureComponentWritable(db);
        db.patch("_scheduled_functions", job.jobId, {
          state: { kind: "success" },
          completedTime: virtualNow(convexGlobal),
        });
      });
    },
  );
}

function forkFromInternalSnapshot<DataModel extends GenericDataModel>(
  internal: InternalWorldSnapshot,
  options?: ForkOptions,
): TestConvexSimRoot<DataModel> {
  const autoArm = options?.autoArmScheduler ?? false;
  const components = new Map<string, ComponentInfo>();
  for (const [path, compSnap] of internal.componentSnapshots) {
    components.set(path, {
      db: null,
      snapshot: compSnap,
      modules: internal.componentModules.get(path)!,
    });
  }
  const forkedGlobal = new ConvexGlobalImpl(
    components,
    internal.limitsConfig,
    autoArm,
    {
      nextDocIds: internal.sharedCounters.nextDocIds,
      nextDocIdsShared: true,
      overlayTable: null,
      lastCreationTime: internal.sharedCounters.lastCreationTime,
    },
    internal.clockOffsetMs,
    internal.lastCommitTs,
    internal.deploymentJwtKey,
  );
  if (!isEmptySchedulerSnapshot(internal.pendingJobsSnapshot)) {
    forkedGlobal
      .ensureScheduler()
      .restore(internal.pendingJobsSnapshot, autoArm);
  }
  return createRootAccessor<DataModel>(forkedGlobal, forkedGlobal.defaultHooks);
}

async function runRaceOrderLocked<DataModel extends GenericDataModel>(
  targetGlobal: ConvexGlobalImpl,
  targetHooks: RuntimeHooks,
  candidates: ReadonlyArray<CapturedRaceCandidate<DataModel>>,
  indexMap: readonly number[],
  throwOnConflict: boolean,
): Promise<RaceOrderResult> {
  const targetTm = targetGlobal.transactionManager;

  const s0Components = new Map<string, ComponentDbSnapshot>();
  for (const [path, comp] of targetGlobal.components) {
    s0Components.set(
      path,
      comp.db !== null ? comp.db.snapshot() : comp.snapshot!,
    );
  }

  const restoreAllToS0 = () => {
    for (const [path, snap] of s0Components) {
      const comp = targetGlobal.components.get(path)!;
      if (comp.db !== null) {
        comp.db.restore(snap);
      } else {
        comp.snapshot = snap;
      }
    }
  };

  type TrialCapture = {
    originalIndex: number;
    rawResult: unknown;
    readIntervalsByComponent: Map<string, OccReadInterval[]>;
    deltasByComponent: Map<string, OccWriteDelta>;
    stagedJobs: ScheduledJobEntry[];
    stagedCancels: DocumentId[];
  };

  const trials: TrialCapture[] = [];

  try {
    for (let i = 0; i < candidates.length; i++) {
      restoreAllToS0();
      const trialLayer = targetTm.beginOccTrial();
      let rawResult: unknown;
      try {
        rawResult = await targetHooks.executeOccCandidate(
          candidates[i]!,
          trialLayer,
        );
      } catch (err) {
        targetTm.abortOccTrial(trialLayer);
        throw err;
      }
      const extracted = targetTm.extractOccTrial(trialLayer);
      trials.push({
        originalIndex: indexMap[i]!,
        rawResult,
        ...extracted,
      });
    }
  } catch (err) {
    restoreAllToS0();
    throw err;
  }

  restoreAllToS0();
  const committedWriteEntriesByComponent = new Map<string, OccWriteEntry[]>();
  const committed: RaceOutcomeEntry[] = [];
  const conflicts: RaceConflictEntry[] = [];
  const results: RaceOrderResult["results"] = new Array(candidates.length);

  for (let i = 0; i < trials.length; i++) {
    const trial = trials[i]!;
    let conflictDetails = null;

    if (i > 0) {
      for (const [compPath, readIntervals] of trial.readIntervalsByComponent) {
        const written = committedWriteEntriesByComponent.get(compPath);
        if (written === undefined || written.length === 0) continue;
        const compDb = ensureComponentDb(targetGlobal.components.get(compPath)!);
        const found = detectOccConflict(compDb, readIntervals, written);
        if (found !== null) {
          conflictDetails = found;
          break;
        }
      }
    }

    if (conflictDetails !== null) {
      const occError = new OccConflictError(conflictDetails);
      if (throwOnConflict) {
        throw occError;
      }
      conflicts.push({ index: trial.originalIndex, error: occError });
      results[trial.originalIndex] = { status: "conflict", error: occError };
      continue;
    }

    const commitTs = targetTm.allocateCommitTs();
    for (const [compPath, delta] of trial.deltasByComponent) {
      const compDb = ensureComponentDb(targetGlobal.components.get(compPath)!);
      compDb.applyRebasedDelta(delta, commitTs);
      let bucket = committedWriteEntriesByComponent.get(compPath);
      if (bucket === undefined) {
        bucket = [];
        committedWriteEntriesByComponent.set(compPath, bucket);
      }
      for (let k = 0; k < delta.writeEntries.length; k++) {
        const entry = delta.writeEntries[k]!;
        bucket.push({
          ...entry,
          newDoc:
            entry.newDoc === null
              ? null
              : (substituteCommitTs(
                  entry.newDoc,
                  commitTs,
                ) as OccWriteEntry["newDoc"]),
        });
      }
    }
    if (trial.stagedJobs.length > 0 || trial.stagedCancels.length > 0) {
      targetGlobal
        .ensureScheduler()
        .commitExternalJobs(trial.stagedJobs, trial.stagedCancels);
    }
    const finalResult = substituteCommitTs(trial.rawResult, commitTs);
    committed.push({ index: trial.originalIndex, result: finalResult });
    results[trial.originalIndex] = {
      status: "committed",
      value: finalResult,
    };
  }

  return { committed, conflicts, results };
}

class ConvexGlobalImpl implements ConvexGlobal {
  components: Map<string, ComponentInfo>;
  transactionManager: TransactionManager;
  #scheduler: Scheduler | null = null;
  #autoArmScheduler: boolean;
  deploymentJwtKey: Promise<DeploymentJwtKey> | null;
  sharedCounters: SharedCounters;
  _clockOffsetMs: number;
  _disposed = false;
  _failureListeners: Set<(job: any) => void> | null = null;
  readonly defaultHooks: RuntimeHooks;
  #syscallBridge: {
    syscall: (op: string, args: string) => string;
    asyncSyscall: (op: string, args: string) => Promise<string>;
    jsSyscall: (op: string, args: Record<string, unknown>) => Promise<unknown>;
  } | null = null;

  constructor(
    components: Map<string, ComponentInfo>,
    limitsConfig: Partial<TransactionMetrics> | boolean,
    autoArmScheduler: boolean,
    sharedCounters: SharedCounters,
    clockOffsetMs: number,
    lastCommitTs: bigint,
    deploymentJwtKey: Promise<DeploymentJwtKey> | null,
  ) {
    this.components = components;
    this.deploymentJwtKey = deploymentJwtKey;
    this.sharedCounters = sharedCounters;
    this._clockOffsetMs = clockOffsetMs;
    this.#autoArmScheduler = autoArmScheduler;

    const tm = new TransactionManager(this, limitsConfig);
    tm.setLastCommitTs(lastCommitTs);
    this.transactionManager = tm;
    this.defaultHooks = new RuntimeHooks(
      this,
      DEFAULT_AUTH_FAKE,
      DEFAULT_REQUEST_OPTIONS,
    );

    ensureGlobalProxy();
  }

  get schedulerOrNull(): Scheduler | null {
    return this.#scheduler;
  }

  ensureScheduler(): Scheduler {
    if (this.#scheduler === null) {
      const sched = new Scheduler(
        this,
        this.#autoArmScheduler,
        executeScheduledJob,
      );
      const depth = this.transactionManager.layerDepth;
      if (depth > 0) {
        sched.syncTransactionDepth(depth);
      }
      this.#scheduler = sched;
    }
    return this.#scheduler;
  }

  #ensureSyscallBridge() {
    if (this.#syscallBridge === null) {
      this.#syscallBridge = createSyscallBridge(this, this.defaultHooks);
    }
    return this.#syscallBridge;
  }

  syscall(op: string, args: string): string {
    return this.#ensureSyscallBridge().syscall(op, args);
  }

  asyncSyscall(op: string, args: string): Promise<string> {
    return this.#ensureSyscallBridge().asyncSyscall(op, args);
  }

  jsSyscall(op: string, args: Record<string, unknown>): Promise<unknown> {
    return this.#ensureSyscallBridge().jsSyscall(op, args);
  }

  makeHooks(auth: AuthFake, requestOptions: RequestOptions): RuntimeHooks {
    if (
      auth === DEFAULT_AUTH_FAKE &&
      requestOptions === DEFAULT_REQUEST_OPTIONS
    ) {
      return this.defaultHooks;
    }
    return new RuntimeHooks(this, auth, requestOptions);
  }

  captureSnapshotUnchecked<
    DataModel extends GenericDataModel,
  >(): WorldSnapshot<DataModel> {
    const componentSnapshots = new Map<string, ComponentDbSnapshot>();
    const componentModules = new Map<string, ComponentInfo["modules"]>();
    for (const [path, comp] of this.components) {
      componentSnapshots.set(
        path,
        comp.db !== null ? comp.db.snapshot() : comp.snapshot!,
      );
      componentModules.set(path, comp.modules);
    }

    const sc = this.sharedCounters;
    if (sc.overlayTable !== undefined && sc.overlayTable !== null) {
      const cloned = new Map(sc.nextDocIds);
      cloned.set(sc.overlayTable, sc.overlayNext!);
      sc.nextDocIds = cloned;
      sc.overlayTable = null;
    }
    sc.nextDocIdsShared = true;

    const internal: InternalWorldSnapshot = {
      componentSnapshots,
      componentModules,
      pendingJobsSnapshot:
        this.#scheduler !== null
          ? this.#scheduler.snapshot()
          : EMPTY_SCHEDULER_SNAPSHOT,
      clockOffsetMs: this._clockOffsetMs,
      lastCommitTs: this.transactionManager.getLastCommitTs(),
      sharedCounters: {
        nextDocIds: sc.nextDocIds,
        nextDocIdsShared: true,
        overlayTable: null,
        lastCreationTime: sc.lastCreationTime,
      },
      limitsConfig: this.transactionManager.getLimitsConfig(),
      deploymentJwtKey: this.deploymentJwtKey,
    };

    return new WorldSnapshotImpl<DataModel>(internal);
  }

  takeSnapshot<
    DataModel extends GenericDataModel,
  >(): WorldSnapshot<DataModel> {
    if (this._disposed) {
      throw new Error(
        "Cannot take a snapshot of a disposed convexTest instance.",
      );
    }
    if (this.transactionManager.isInTransaction()) {
      throw new Error(
        "Cannot take a snapshot while a transaction is in progress.",
      );
    }
    if (this.#scheduler !== null && this.#scheduler.anyFunctionsRunning()) {
      throw new Error(
        "Cannot take a snapshot while scheduled functions are in progress.",
      );
    }
    return this.captureSnapshotUnchecked<DataModel>();
  }

  restoreSnapshot<DataModel extends GenericDataModel>(
    snap: WorldSnapshot<DataModel>,
  ): void {
    if (this._disposed) {
      throw new Error(
        "Cannot restore a snapshot on a disposed convexTest instance.",
      );
    }
    if (this.transactionManager.isInTransaction()) {
      throw new Error(
        "Cannot restore a snapshot while a transaction is in progress.",
      );
    }
    if (this.#scheduler !== null && this.#scheduler.anyFunctionsRunning()) {
      throw new Error(
        "Cannot restore a snapshot while scheduled functions are in progress.",
      );
    }

    const internal = WorldSnapshotImpl.getInternal(snap);
    if (internal === undefined) {
      throw new Error(
        "Expected a WorldSnapshot created by convexTest().snapshot().",
      );
    }

    const wasArmed = this.#scheduler !== null && this.#scheduler.isArmed;
    this.#scheduler?.disarmAllTimers();

    for (const existingPath of Array.from(this.components.keys())) {
      if (!internal.componentSnapshots.has(existingPath)) {
        this.components.delete(existingPath);
      }
    }
    for (const [path, compSnap] of internal.componentSnapshots) {
      const existing = this.components.get(path);
      if (existing !== undefined) {
        if (existing.db !== null) {
          existing.db.restore(compSnap);
        } else {
          existing.snapshot = compSnap;
        }
        existing.modules = internal.componentModules.get(path)!;
      } else {
        this.components.set(path, {
          db: null,
          snapshot: compSnap,
          modules: internal.componentModules.get(path)!,
        });
      }
    }

    this._clockOffsetMs = internal.clockOffsetMs;
    this.transactionManager.setLastCommitTs(internal.lastCommitTs);
    this.transactionManager.setLimitsConfig(internal.limitsConfig);
    this.sharedCounters = {
      nextDocIds: internal.sharedCounters.nextDocIds,
      nextDocIdsShared: true,
      overlayTable: null,
      lastCreationTime: internal.sharedCounters.lastCreationTime,
    };
    this.deploymentJwtKey = internal.deploymentJwtKey;
    if (
      this.#scheduler !== null ||
      !isEmptySchedulerSnapshot(internal.pendingJobsSnapshot)
    ) {
      this.ensureScheduler().restore(
        internal.pendingJobsSnapshot,
        wasArmed || this.#autoArmScheduler,
      );
    }
  }

  dispose(): void {
    this._disposed = true;
    this.#scheduler?.dispose();
  }

  async asyncDispose(): Promise<void> {
    if (
      !this._disposed &&
      this.#scheduler !== null &&
      this.#scheduler.anyFunctionsRunning()
    ) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          runWithConvexGlobal(this, () =>
            this.#scheduler!.finishInProgressScheduledFunctions(),
          ),
          new Promise<void>((resolve) => {
            timer = realSetTimeout(resolve, 500);
          }),
        ]);
      } finally {
        if (timer !== undefined) {
          realClearTimeout(timer);
        }
      }
    }
    this.dispose();
  }

  async runRace<DataModel extends GenericDataModel>(
    auth: AuthFake,
    requestOptions: RequestOptions,
    candidates: ReadonlyArray<RaceCandidate<DataModel>>,
    options?: RaceOptions,
  ): Promise<RaceResult> {
    if (this._disposed) {
      throw new Error("Cannot call race() on a disposed convexTest instance.");
    }
    if (findActiveNestedLock(this.transactionManager) !== null) {
      throw new Error("Cannot call race() while a transaction is in progress.");
    }
    if (candidates.length === 0) {
      return { committed: [], conflicts: [], results: [] };
    }

    const order = options?.order ?? "declared";
    const throwOnConflict = options?.throwOnConflict ?? false;

    const declaredCandidates: CapturedRaceCandidate<DataModel>[] =
      candidates.map((c) => {
        if (typeof c === "function") {
          return c;
        }
        const [ref, maybeArgs] = c;
        return {
          ref,
          capturedArgs: captureArgsWithFlags(parseArgs(maybeArgs)),
        };
      });

    const reverseCandidates: CapturedRaceCandidate<DataModel>[] | null =
      order === "both"
        ? declaredCandidates
            .map((c): CapturedRaceCandidate<DataModel> => {
              if (typeof c === "function") {
                return c;
              }
              return {
                ref: c.ref,
                capturedArgs: c.capturedArgs.normalized
                  ? {
                      value: normalizeAndCloneConvexValue(
                        c.capturedArgs.value,
                        "nestedArgs",
                      ),
                      normalized: true,
                      knownNoPending: c.capturedArgs.knownNoPending,
                    }
                  : c.capturedArgs,
              };
            })
            .reverse()
        : null;

    const { declaredResult, reverseSnapshot } =
      await this.transactionManager.runWithExclusiveLock(async () => {
        const snap =
          order === "both" ? this.captureSnapshotUnchecked<DataModel>() : null;
        const declaredHooks = this.makeHooks(auth, requestOptions);
        const declaredIndexMap = declaredCandidates.map((_, idx) => idx);
        const res = await runRaceOrderLocked(
          this,
          declaredHooks,
          declaredCandidates,
          declaredIndexMap,
          throwOnConflict,
        );
        return { declaredResult: res, reverseSnapshot: snap };
      });

    if (
      order !== "both" ||
      reverseSnapshot === null ||
      reverseCandidates === null
    ) {
      return declaredResult;
    }

    const forkedRoot = reverseSnapshot.fork({ autoArmScheduler: false });
    const forkedGlobal = getGlobalForAccessor(forkedRoot);
    const forkedTm = forkedGlobal.transactionManager;
    try {
      const reversedIndexMap = declaredCandidates
        .map((_, idx) => idx)
        .reverse();
      const reverseOutcome = await runWithConvexGlobal(forkedGlobal, () =>
        forkedTm.runWithExclusiveLock(() =>
          runRaceOrderLocked(
            forkedGlobal,
            forkedGlobal.makeHooks(auth, requestOptions),
            reverseCandidates,
            reversedIndexMap,
            throwOnConflict,
          ),
        ),
      );
      return {
        ...declaredResult,
        reverse: reverseOutcome,
      };
    } finally {
      forkedRoot.dispose();
    }
  }

  async runProfile<T>(fn: () => Promise<T>): Promise<ProfileReport<T>> {
    const session: ProfileSession = { queries: [], metrics: null };
    const result = await runWithProfileSession(this, session, fn);
    let totalRowsScanned = 0;
    let totalRowsReturned = 0;
    let totalBytesRead = 0;
    const fullTableScans: QueryProfileEntry[] = [];
    for (let i = 0; i < session.queries.length; i++) {
      const entry = session.queries[i]!;
      totalRowsScanned += entry.rowsScanned;
      totalRowsReturned += entry.rowsReturned;
      totalBytesRead += entry.bytesRead;
      if (entry.sourceType === "FullTableScan") {
        fullTableScans.push(entry);
      }
    }
    return {
      result,
      queries: session.queries,
      metrics: session.metrics,
      totalRowsScanned,
      totalRowsReturned,
      totalBytesRead,
      fullTableScans,
    };
  }

  registerComponent<ComponentApi = unknown>(
    componentPath: string,
    schema: SchemaDefinition<GenericSchema, boolean>,
    glob: Record<string, () => Promise<any>>,
  ): ComponentApi {
    if (this.transactionManager.isInTransaction()) {
      throw new Error(
        `Cannot register component "${componentPath}" while a transaction is in progress. ` +
          `Register components before running queries or mutations.`,
      );
    }
    this.components.set(componentPath, {
      db: new PersistentDatabase(schema, componentPath),
      snapshot: null,
      modules: moduleCache(glob),
    });
    return componentsGeneric()[componentPath] as unknown as ComponentApi;
  }
}

function createAccessor<DataModel extends GenericDataModel>(
  convexGlobal: ConvexGlobalImpl,
  hooks: RuntimeHooks,
): TestConvexSimForDataModel<DataModel> {
  const auth = hooks._auth;
  const requestOptions = hooks._requestOptions;

  const accessor: TestConvexSimForDataModel<DataModel> = {
    query: ((fnOrRef: any, ...args: any[]) =>
      hooks.query(fnOrRef, args[0])) as TestConvexForDataModel<DataModel>["query"],
    mutation: ((fnOrRef: any, ...args: any[]) =>
      hooks.mutation(
        fnOrRef,
        args[0],
      )) as TestConvexForDataModel<DataModel>["mutation"],
    action: ((fnOrRef: any, ...args: any[]) =>
      hooks.action(
        fnOrRef,
        args[0],
      )) as TestConvexForDataModel<DataModel>["action"],
    run: <Output>(handler: any): Promise<Output> => hooks.run<Output>(handler),
    runInComponent: <Output>(
      componentPath: string,
      handler: (ctx: any) => Promise<Output>,
    ): Promise<Output> => hooks.runInComponent<Output>(componentPath, handler, true),
    fetch: (path: string, init?: RequestInit) => hooks.fetch(path, init),
    finishInProgressScheduledFunctions: () => {
      const sched = convexGlobal.schedulerOrNull;
      if (sched === null) return Promise.resolve();
      return runWithConvexGlobal(convexGlobal, () =>
        sched.finishInProgressScheduledFunctions(),
      );
    },
    finishAllScheduledFunctions: (
      advanceTimers: () => void,
      maxIterations?: number,
    ) =>
      runWithConvexGlobal(convexGlobal, () =>
        convexGlobal
          .ensureScheduler()
          .finishAllScheduledFunctions(advanceTimers, maxIterations),
      ),
    jwks: () =>
      runWithConvexGlobal(convexGlobal, () => deploymentJwks(convexGlobal)),
    withIdentity: (identity: Partial<UserIdentity>) => {
      const subject =
        identity.subject ?? "" + simpleHash(JSON.stringify(identity));
      const issuer = identity.issuer ?? "https://convex.test";
      const tokenIdentifier =
        identity.tokenIdentifier ?? `${issuer}|${subject}`;
      const fullIdentity = { ...identity, subject, issuer, tokenIdentifier };
      return createAccessor<DataModel>(
        convexGlobal,
        convexGlobal.makeHooks(
          new AuthFake(fullIdentity, createTestJwt(fullIdentity)),
          requestOptions,
        ),
      );
    },
    withRequestMetadata: (
      metadata: Partial<Pick<RequestMetadata, "ip" | "userAgent">>,
    ) =>
      createAccessor<DataModel>(
        convexGlobal,
        convexGlobal.makeHooks(auth, {
          ip: metadata.ip ?? null,
          userAgent: metadata.userAgent ?? null,
        }),
      ),
    advanceTime: (ms: number, options?: { maxSteps?: number }) =>
      runWithConvexGlobal(convexGlobal, () =>
        convexGlobal.ensureScheduler().advanceTime(ms, options),
      ),
    drainScheduled: (options?: { maxSteps?: number }) =>
      runWithConvexGlobal(convexGlobal, () =>
        convexGlobal.ensureScheduler().drainScheduled(options),
      ),
    snapshot: () => convexGlobal.takeSnapshot<DataModel>(),
    restore: (snap: WorldSnapshot<DataModel>) =>
      convexGlobal.restoreSnapshot(snap),
    race: (candidates, options) =>
      runWithConvexGlobal(convexGlobal, () =>
        convexGlobal.runRace(auth, requestOptions, candidates, options),
      ),
    profile: <T>(fn: () => Promise<T>) => convexGlobal.runProfile(fn),
    explain: <T>(fn: () => Promise<T>) => convexGlobal.runProfile(fn),
    dispose: () => convexGlobal.dispose(),
    [DISPOSE_SYMBOL]: () => convexGlobal.dispose(),
    [ASYNC_DISPOSE_SYMBOL]: () => convexGlobal.asyncDispose(),
  };

  rawDefineProperty(accessor, ACCESSOR_GLOBAL_SYMBOL, { value: convexGlobal });
  return accessor;
}

function createRootAccessor<DataModel extends GenericDataModel>(
  convexGlobal: ConvexGlobalImpl,
  hooks: RuntimeHooks,
): TestConvexSimRoot<DataModel> {
  const auth = hooks._auth;
  const requestOptions = hooks._requestOptions;

  const root: TestConvexSimRoot<DataModel> = {
    query: ((fnOrRef: any, ...args: any[]) =>
      hooks.query(fnOrRef, args[0])) as TestConvexForDataModel<DataModel>["query"],
    mutation: ((fnOrRef: any, ...args: any[]) =>
      hooks.mutation(
        fnOrRef,
        args[0],
      )) as TestConvexForDataModel<DataModel>["mutation"],
    action: ((fnOrRef: any, ...args: any[]) =>
      hooks.action(
        fnOrRef,
        args[0],
      )) as TestConvexForDataModel<DataModel>["action"],
    run: <Output>(handler: any): Promise<Output> => hooks.run<Output>(handler),
    runInComponent: <Output>(
      componentPath: string,
      handler: (ctx: any) => Promise<Output>,
    ): Promise<Output> => hooks.runInComponent<Output>(componentPath, handler, true),
    fetch: (path: string, init?: RequestInit) => hooks.fetch(path, init),
    finishInProgressScheduledFunctions: () => {
      const sched = convexGlobal.schedulerOrNull;
      if (sched === null) return Promise.resolve();
      return runWithConvexGlobal(convexGlobal, () =>
        sched.finishInProgressScheduledFunctions(),
      );
    },
    finishAllScheduledFunctions: (
      advanceTimers: () => void,
      maxIterations?: number,
    ) =>
      runWithConvexGlobal(convexGlobal, () =>
        convexGlobal
          .ensureScheduler()
          .finishAllScheduledFunctions(advanceTimers, maxIterations),
      ),
    jwks: () =>
      runWithConvexGlobal(convexGlobal, () => deploymentJwks(convexGlobal)),
    withIdentity: (identity: Partial<UserIdentity>) => {
      const subject =
        identity.subject ?? "" + simpleHash(JSON.stringify(identity));
      const issuer = identity.issuer ?? "https://convex.test";
      const tokenIdentifier =
        identity.tokenIdentifier ?? `${issuer}|${subject}`;
      const fullIdentity = { ...identity, subject, issuer, tokenIdentifier };
      return createAccessor<DataModel>(
        convexGlobal,
        convexGlobal.makeHooks(
          new AuthFake(fullIdentity, createTestJwt(fullIdentity)),
          requestOptions,
        ),
      );
    },
    withRequestMetadata: (
      metadata: Partial<Pick<RequestMetadata, "ip" | "userAgent">>,
    ) =>
      createAccessor<DataModel>(
        convexGlobal,
        convexGlobal.makeHooks(auth, {
          ip: metadata.ip ?? null,
          userAgent: metadata.userAgent ?? null,
        }),
      ),
    advanceTime: (ms: number, options?: { maxSteps?: number }) =>
      runWithConvexGlobal(convexGlobal, () =>
        convexGlobal.ensureScheduler().advanceTime(ms, options),
      ),
    drainScheduled: (options?: { maxSteps?: number }) =>
      runWithConvexGlobal(convexGlobal, () =>
        convexGlobal.ensureScheduler().drainScheduled(options),
      ),
    snapshot: () => convexGlobal.takeSnapshot<DataModel>(),
    restore: (snap: WorldSnapshot<DataModel>) =>
      convexGlobal.restoreSnapshot(snap),
    race: (candidates, options) =>
      runWithConvexGlobal(convexGlobal, () =>
        convexGlobal.runRace(auth, requestOptions, candidates, options),
      ),
    profile: <T>(fn: () => Promise<T>) => convexGlobal.runProfile(fn),
    explain: <T>(fn: () => Promise<T>) => convexGlobal.runProfile(fn),
    dispose: () => convexGlobal.dispose(),
    [DISPOSE_SYMBOL]: () => convexGlobal.dispose(),
    [ASYNC_DISPOSE_SYMBOL]: () => convexGlobal.asyncDispose(),
    registerComponent: <ComponentApi = unknown>(
      componentPath: string,
      schema: SchemaDefinition<GenericSchema, boolean>,
      glob: Record<string, () => Promise<any>>,
    ): ComponentApi =>
      convexGlobal.registerComponent<ComponentApi>(componentPath, schema, glob),
  };

  rawDefineProperty(root, ACCESSOR_GLOBAL_SYMBOL, { value: convexGlobal });
  return root;
}

function createConvexTest<SchemaDef extends SchemaDefinition<any, boolean>>(
  schema: SchemaDef | undefined,
  modules: ComponentInfo["modules"],
  limitsConfig: Partial<TransactionMetrics> | boolean,
): TestConvexSim<SchemaDef> {
  const rootDb = new PersistentDatabase(schema ?? null, ROOT_COMPONENT_PATH);
  const components = new Map<string, ComponentInfo>([
    [ROOT_COMPONENT_PATH, { db: rootDb, snapshot: null, modules }],
  ]);
  const convexGlobal = new ConvexGlobalImpl(
    components,
    limitsConfig,
    true,
    {
      nextDocIds: new Map(),
      lastCreationTime: 0,
    },
    0,
    0n,
    null,
  );
  return createRootAccessor<DataModelFromSchemaDefinition<SchemaDef>>(
    convexGlobal,
    convexGlobal.defaultHooks,
  );
}

export function convexTest<Schema extends GenericSchema>(
  schema?: SchemaDefinition<Schema, boolean>,
  modules?: Record<string, () => Promise<any>>,
): TestConvexSim<SchemaDefinition<Schema, boolean>>;
export function convexTest<Schema extends GenericSchema>(options: {
  schema?: SchemaDefinition<Schema, boolean>;
  modules?: Record<string, () => Promise<any>>;
  transactionLimits?: Partial<TransactionMetrics> | boolean;
}): TestConvexSim<SchemaDefinition<Schema, boolean>>;
export function convexTest<Schema extends GenericSchema>(
  schemaOrOptions?:
    | SchemaDefinition<Schema, boolean>
    | {
        schema?: SchemaDefinition<Schema, boolean>;
        modules?: Record<string, () => Promise<any>>;
        transactionLimits?: Partial<TransactionMetrics> | boolean;
      },
  modules?: Record<string, () => Promise<any>>,
): TestConvexSim<SchemaDefinition<Schema, boolean>> {
  let schema: SchemaDefinition<Schema, boolean> | undefined = undefined;
  let limitsConfig: Partial<TransactionMetrics> | boolean = false;

  const isSchemaDefinition = (
    value: unknown,
  ): value is SchemaDefinition<Schema, boolean> =>
    value !== null &&
    typeof value === "object" &&
    "tables" in value &&
    typeof (value as { tables?: unknown }).tables === "object";

  if (schemaOrOptions !== undefined) {
    if (isSchemaDefinition(schemaOrOptions)) {
      schema = schemaOrOptions;
    } else {
      schema = schemaOrOptions.schema;
      modules = schemaOrOptions.modules;
      limitsConfig = schemaOrOptions.transactionLimits ?? false;
    }
  }

  return createConvexTest(schema, moduleCache(modules), limitsConfig);
}

export function defineTestApp<
  SchemaDef extends SchemaDefinition<any, boolean>,
  Components extends ComponentRegistrations = Record<never, never>,
>({
  schema,
  components,
}: {
  schema: SchemaDef;
  components?: Components;
}): TestApp<SchemaDef, Components> {
  const registrations = Object.entries(components ?? {});
  for (const [name] of registrations) {
    if (name.length === 0 || name.includes("/") || name.includes(" ")) {
      throw new Error(
        `Invalid component instance name "${name}": expected a nonempty name without slashes or spaces. Register nested components inside the parent's "register" function.`,
      );
    }
  }
  return {
    components: componentsGeneric() as RegisteredComponents<Components>,
    query: queryGeneric,
    internalQuery: internalQueryGeneric,
    mutation: mutationGeneric,
    internalMutation: internalMutationGeneric,
    action: actionGeneric,
    internalAction: internalActionGeneric,

    defineModules<Modules extends Record<string, object>>(modules: Modules) {
      const moduleMap = new Map(Object.entries(modules));
      const loadModule = async (path: string) => {
        const mod = moduleMap.get(path);
        if (mod === undefined) {
          throw new Error(`Could not find module for: "${path}"`);
        }
        return mod;
      };
      const fullApi = anyApi as unknown as ApiFromModules<Modules>;
      return {
        api: filterApi<typeof fullApi, FunctionReference<any, "public">>(
          fullApi,
        ),
        internal: filterApi<typeof fullApi, FunctionReference<any, "internal">>(
          fullApi,
        ),
        createTest(
          options: {
            transactionLimits?: Partial<TransactionMetrics> | boolean;
          } = {},
        ): TestConvex<SchemaDef> {
          const t = createConvexTest(
            schema,
            loadModule,
            options.transactionLimits ?? false,
          );
          for (const [name, registration] of registrations) {
            const result = registration.register(t, name);
            if (typeof (result as Promise<unknown> | void)?.then === "function") {
              throw new Error(
                `Component registration for "${name}" returned a Promise. ` +
                  `The "register" function must be synchronous.`,
              );
            }
          }
          return t;
        },
      };
    },
  };
}

async function cancelInstanceScheduledFunctions(
  t: TestConvexForDataModel<any>,
): Promise<number> {
  const convexGlobal = getGlobalForAccessor(t);
  convexGlobal.schedulerOrNull?.abandonAll();
  const tm = convexGlobal.transactionManager as TransactionManager;
  let canceled = 0;

  await runWithConvexGlobal(convexGlobal, async () => {
    const layer = await tm.beginLayer(null, undefined, undefined, true);
    try {
      for (const comp of convexGlobal.components.values()) {
        if (
          comp.db === null &&
          !comp.snapshot!.state.tables.has("_scheduled_functions")
        ) {
          continue;
        }
        const db = ensureComponentDb(comp);
        const cursor = db.openQueryStream({
          source: {
            type: "FullTableScan",
            tableName: "_scheduled_functions",
            order: "asc",
          },
          operators: [],
        });
        const toCancel: DocumentId[] = [];
        try {
          while (true) {
            const { value, done } = cursor.next();
            if (done) break;
            if (
              value !== null &&
              ((value.state as { kind?: string })?.kind === "pending" ||
                (value.state as { kind?: string })?.kind === "inProgress")
            ) {
              toCancel.push(value._id);
            }
          }
        } finally {
          cursor.close();
        }
        for (const id of toCancel) {
          tm.ensureComponentWritable(db, layer);
          db.patch("_scheduled_functions", id, {
            state: { kind: "canceled" },
          });
          canceled += 1;
        }
      }
      tm.commitLayer(layer);
    } catch (e) {
      tm.rollbackLayer(layer);
      throw e;
    }
  });

  return canceled;
}

export function cancelScheduledFunctions(): void;
export function cancelScheduledFunctions(
  t: TestConvexForDataModel<any>,
): Promise<number>;
export function cancelScheduledFunctions(
  t?: TestConvexForDataModel<any>,
): void | Promise<number> {
  if (t === undefined) {
    cancelAllGlobalScheduledFunctions();
    return;
  }
  return cancelInstanceScheduledFunctions(t);
}

export function settleScheduledFunctions(): Promise<void>;
export function settleScheduledFunctions(
  t: TestConvexForDataModel<any>,
  options?: { maxSteps?: number },
): Promise<void>;
export async function settleScheduledFunctions(
  t?: TestConvexForDataModel<any>,
  options?: { maxSteps?: number },
): Promise<void> {
  if (t === undefined) {
    await settleAllGlobalScheduledFunctions();
    return;
  }
  const convexGlobal = getGlobalForAccessor(t);
  const scheduler = convexGlobal.schedulerOrNull;
  if (scheduler === null) {
    if (convexGlobal._disposed) {
      throw new Error(
        "drainScheduled: cannot drain scheduled functions on a disposed instance.",
      );
    }
    if (convexGlobal.transactionManager.isInTransaction()) {
      throw new Error(
        "drainScheduled: cannot drain scheduled functions while a transaction is in progress.",
      );
    }
    return;
  }
  await runWithConvexGlobal(convexGlobal, async () => {
    await scheduler.finishInProgressScheduledFunctions();
    await scheduler.drainScheduled(options);
    await scheduler.finishInProgressScheduledFunctions();
  });
}

export function abandonScheduledFunctions(): void;
export function abandonScheduledFunctions(
  t: TestConvexForDataModel<any>,
): void;
export function abandonScheduledFunctions(
  t?: TestConvexForDataModel<any>,
): void {
  if (t === undefined) {
    abandonAllGlobalScheduledFunctions();
    return;
  }
  const convexGlobal = getGlobalForAccessor(t);
  convexGlobal.schedulerOrNull?.abandonAll();
}

export function unfinishedScheduledFunctions(): string[];
export function unfinishedScheduledFunctions(
  t: TestConvexForDataModel<any>,
): UnfinishedScheduledFunction[];
export function unfinishedScheduledFunctions(
  t?: TestConvexForDataModel<any>,
): string[] | UnfinishedScheduledFunction[] {
  if (t === undefined) {
    return listGlobalUnfinishedScheduledFunctions();
  }
  const convexGlobal = getGlobalForAccessor(t);
  const results: UnfinishedScheduledFunction[] = [];
  for (const [componentPath, comp] of convexGlobal.components) {
    if (
      comp.db === null &&
      !comp.snapshot!.state.tables.has("_scheduled_functions")
    ) {
      continue;
    }
    const db = ensureComponentDb(comp);
    const cursor = db.openQueryStream({
      source: {
        type: "FullTableScan",
        tableName: "_scheduled_functions",
        order: "asc",
      },
      operators: [],
    });
    try {
      while (true) {
        const { value, done } = cursor.next();
        if (done) break;
        if (value === null) continue;
        const kind = (value.state as { kind?: string })?.kind;
        if (kind === "pending" || kind === "inProgress") {
          results.push({
            id: value._id,
            componentPath,
            name: value.name as string,
            scheduledTime: value.scheduledTime as number,
            state: kind,
          });
        }
      }
    } finally {
      cursor.close();
    }
  }
  results.sort((a, b) => a.scheduledTime - b.scheduledTime);
  return results;
}

export function onScheduledFunctionFailed(
  listener: ScheduledFunctionFailureListener,
): () => void;
export function onScheduledFunctionFailed(
  t: TestConvexForDataModel<any>,
  listener: ScheduledFunctionFailureListener,
): () => void;
export function onScheduledFunctionFailed(
  tOrListener: TestConvexForDataModel<any> | ScheduledFunctionFailureListener,
  maybeListener?: ScheduledFunctionFailureListener,
): () => void {
  if (typeof tOrListener === "function") {
    globalScheduledFailureListeners.add(tOrListener);
    return () => {
      globalScheduledFailureListeners.delete(tOrListener);
    };
  }
  const convexGlobal = getGlobalForAccessor(tOrListener);
  const listener = maybeListener!;
  let listeners = convexGlobal._failureListeners;
  if (listeners === null) {
    listeners = new Set();
    convexGlobal._failureListeners = listeners;
  }
  listeners.add(listener);
  return () => {
    convexGlobal._failureListeners?.delete(listener);
  };
}
