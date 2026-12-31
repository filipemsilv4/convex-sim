import type { Value } from "convex/values";
import { RawMath } from "../engine/intrinsics.js";
import type { DocumentId } from "../engine/types.js";
import {
  type ConvexGlobal,
  type FunctionPath,
  convexFrameStorage,
  ensureComponentDb,
  frameworkGetClearTimeout,
  frameworkGetSetTimeout,
  getCurrentFrame,
  originalGlobalSetTimeout,
  realClearTimeout,
  realDateNow,
  realSetTimeout,
  virtualNow,
} from "./context.js";

const MAX_TIMEOUT_MS = 2_147_483_647;
const NEAR_REAL_TIMER_THRESHOLD_MS = 250;

interface GlobalTrackedJob {
  readonly scheduler: Scheduler;
  readonly name: string;
  readonly counted: boolean;
  abandoned: boolean;
}

export interface ScheduledJobEntry {
  readonly jobId: DocumentId;
  readonly componentPath: string;
  readonly functionPath: FunctionPath;
  readonly args: Value;
  readonly name: string;
  readonly scheduledTime: number;
  readonly seq: number;
  readonly scheduledUnderRealTimers: boolean;
  readonly immediate?: boolean;
}

export interface ScheduledFunctionFailureInfo {
  readonly jobId: DocumentId;
  readonly componentPath: string;
  readonly name: string;
  readonly udfPath: string;
  readonly args: Value;
}

export interface ScheduledFunctionFailureEvent
  extends ScheduledFunctionFailureInfo {
  readonly error: unknown;
}

export type ScheduledFunctionFailureListener = (
  job: ScheduledFunctionFailureEvent,
) => void;

export const globalScheduledFailureListeners =
  new Set<ScheduledFunctionFailureListener>();

let globalScheduleEpoch = 0;
const activeSchedulers = new Set<Scheduler>();
const dueJobs = new Set<GlobalTrackedJob>();
const runningJobs = new Map<GlobalTrackedJob, Promise<void>>();

export function getGlobalScheduleEpoch(): number {
  return globalScheduleEpoch;
}

function onRealClock(): boolean {
  return frameworkGetSetTimeout() === originalGlobalSetTimeout;
}

export function cancelAllGlobalScheduledFunctions(): void {
  globalScheduleEpoch += 1;
  const schedulers = Array.from(activeSchedulers);
  activeSchedulers.clear();
  for (let i = 0; i < schedulers.length; i++) {
    schedulers[i]!.cancelPendingGlobally();
  }
  for (const job of dueJobs) {
    job.abandoned = true;
  }
  dueJobs.clear();
}

export async function settleAllGlobalScheduledFunctions(): Promise<void> {
  while (dueJobs.size > 0 || runningJobs.size > 0) {
    if (runningJobs.size > 0) {
      await Promise.all(Array.from(runningJobs.values()));
    }
    if (dueJobs.size > 0) {
      const currentSetTimeout = frameworkGetSetTimeout();
      const seen = new Set<Scheduler>();
      for (const job of dueJobs) {
        if (!seen.has(job.scheduler)) {
          seen.add(job.scheduler);
          job.scheduler.ensureDueJobsArmed(currentSetTimeout);
        }
      }
      await new Promise<void>((resolve) => {
        realSetTimeout(resolve, 0);
      });
    }
  }
}

export function abandonAllGlobalScheduledFunctions(): void {
  for (const job of dueJobs) {
    job.abandoned = true;
  }
  for (const job of runningJobs.keys()) {
    job.abandoned = true;
  }
  dueJobs.clear();
  runningJobs.clear();
}

export function listGlobalUnfinishedScheduledFunctions(): string[] {
  return [...dueJobs, ...runningJobs.keys()].map((j) => j.name);
}

interface LeftistNode<T> {
  readonly value: T;
  readonly rank: number;
  readonly left: LeftistNode<T> | null;
  readonly right: LeftistNode<T> | null;
}

function nodeRank<T>(node: LeftistNode<T> | null): number {
  return node === null ? 0 : node.rank;
}

function makeLeftistNode<T>(
  value: T,
  a: LeftistNode<T> | null,
  b: LeftistNode<T> | null,
): LeftistNode<T> {
  const ra = nodeRank(a);
  const rb = nodeRank(b);
  return ra >= rb
    ? { value, rank: rb + 1, left: a, right: b }
    : { value, rank: ra + 1, left: b, right: a };
}

function mergeLeftist<T>(
  a: LeftistNode<T> | null,
  b: LeftistNode<T> | null,
  cmp: (x: T, y: T) => number,
): LeftistNode<T> | null {
  if (a === null) return b;
  if (b === null) return a;
  if (cmp(a.value, b.value) <= 0) {
    return makeLeftistNode(a.value, a.left, mergeLeftist(a.right, b, cmp));
  }
  return makeLeftistNode(b.value, b.left, mergeLeftist(b.right, a, cmp));
}

function compareJobEntries(a: ScheduledJobEntry, b: ScheduledJobEntry): number {
  if (a.scheduledTime !== b.scheduledTime) {
    return a.scheduledTime - b.scheduledTime;
  }
  return a.seq - b.seq;
}

export interface PersistentMinHeapSnapshot<T> {
  readonly root: LeftistNode<T> | null;
  readonly size: number;
}

class PersistentMinHeap<T> {
  private _root: LeftistNode<T> | null = null;
  private _size = 0;

  constructor(private readonly _cmp: (a: T, b: T) => number) {}

  get size(): number {
    return this._size;
  }

  peek(): T | null {
    return this._root === null ? null : this._root.value;
  }

  push(value: T): void {
    const singleton: LeftistNode<T> = {
      value,
      rank: 1,
      left: null,
      right: null,
    };
    this._root = mergeLeftist(this._root, singleton, this._cmp);
    this._size += 1;
  }

  pop(): T | null {
    if (this._root === null) return null;
    const min = this._root.value;
    this._root = mergeLeftist(this._root.left, this._root.right, this._cmp);
    this._size -= 1;
    return min;
  }

  clear(): void {
    this._root = null;
    this._size = 0;
  }

  snapshot(): PersistentMinHeapSnapshot<T> {
    return { root: this._root, size: this._size };
  }

  restore(snap: PersistentMinHeapSnapshot<T>): void {
    this._root = snap.root;
    this._size = snap.size;
  }

  toArray(): T[] {
    const result: T[] = [];
    const stack: LeftistNode<T>[] = [];
    if (this._root !== null) stack.push(this._root);
    while (stack.length > 0) {
      const node = stack.pop()!;
      result.push(node.value);
      if (node.right !== null) stack.push(node.right);
      if (node.left !== null) stack.push(node.left);
    }
    result.sort(this._cmp);
    return result;
  }
}

export interface SchedulerSnapshot {
  readonly heap: PersistentMinHeapSnapshot<ScheduledJobEntry>;
  readonly nextSeq: number;
  readonly launchedSeqs: ReadonlySet<number> | null;
  readonly canceledJobIds: ReadonlySet<DocumentId> | null;
}

const EMPTY_HEAP_SNAPSHOT: PersistentMinHeapSnapshot<ScheduledJobEntry> =
  Object.freeze({ root: null, size: 0 });
export const EMPTY_SCHEDULER_SNAPSHOT: SchedulerSnapshot = Object.freeze({
  heap: EMPTY_HEAP_SNAPSHOT,
  nextSeq: 0,
  launchedSeqs: null,
  canceledJobIds: null,
});

export function isEmptySchedulerSnapshot(snap: SchedulerSnapshot): boolean {
  return (
    snap.nextSeq === 0 &&
    snap.heap.size === 0 &&
    (snap.launchedSeqs === null || snap.launchedSeqs.size === 0) &&
    (snap.canceledJobIds === null || snap.canceledJobIds.size === 0)
  );
}
const EMPTY_JOBS: readonly ScheduledJobEntry[] = Object.freeze([]);
const EMPTY_CANCELS: readonly DocumentId[] = Object.freeze([]);

interface ArmedJobTimer {
  handle: ReturnType<typeof setTimeout>;
  setTimeoutFn: typeof globalThis.setTimeout;
  clearTimeoutFn: typeof globalThis.clearTimeout;
  remainingDelayMs: number;
  armedAtRealMs: number;
  job: ScheduledJobEntry;
}

export type JobExecutor = (
  convexGlobal: ConvexGlobal,
  job: ScheduledJobEntry,
  isGlobalFailureCounted: () => boolean,
) => Promise<void>;

export class Scheduler {
  private _pendingJobs: PersistentMinHeap<ScheduledJobEntry> | null = null;
  private _stagedLayers: Array<ScheduledJobEntry[] | undefined> | null = null;
  private _stagedCancels: Array<DocumentId[] | undefined> | null = null;
  private _txDepth = 0;
  private _nextSeq = 0;
  private _inFlight: Set<Promise<void>> | null = null;
  private _dueTracked: Map<ScheduledJobEntry, GlobalTrackedJob> | null = null;
  private _launchedSeqs: Set<number> | null = null;
  private _canceledJobIds: Set<DocumentId> | null = null;
  private _jobTimers: Map<DocumentId, ArmedJobTimer> | null = null;
  private _disposeListeners: Set<() => void> | null = null;
  private _draining = false;
  private _advancing = false;
  private _autoArmScheduler: boolean;
  private _executor: JobExecutor | null;

  constructor(
    private readonly _convexGlobal: ConvexGlobal,
    autoArmScheduler = true,
    executor: JobExecutor | null = null,
  ) {
    this._autoArmScheduler = autoArmScheduler;
    this._executor = executor;
  }

  get isArmed(): boolean {
    return this._jobTimers !== null && this._jobTimers.size > 0;
  }

  ensureDueJobsArmed(setTimeoutFn: typeof globalThis.setTimeout): void {
    if (
      this._convexGlobal._disposed ||
      this._draining ||
      this._dueTracked === null ||
      this._dueTracked.size === 0
    ) {
      return;
    }
    for (const job of this._dueTracked.keys()) {
      if (
        (this._launchedSeqs !== null && this._launchedSeqs.has(job.seq)) ||
        (this._canceledJobIds !== null && this._canceledJobIds.has(job.jobId))
      ) {
        continue;
      }
      const existing = this._jobTimers?.get(job.jobId);
      if (existing === undefined || existing.setTimeoutFn !== setTimeoutFn) {
        this._armJobTimer(job, 0);
      }
    }
  }

  private _pruneTopPending(): void {
    const heap = this._pendingJobs;
    if (heap === null) {
      return;
    }
    const launched = this._launchedSeqs;
    const canceled = this._canceledJobIds;
    while (true) {
      const top = heap.peek();
      if (top === null) {
        return;
      }
      if (launched !== null && launched.has(top.seq)) {
        heap.pop();
        launched.delete(top.seq);
        continue;
      }
      if (canceled !== null && canceled.has(top.jobId)) {
        heap.pop();
        canceled.delete(top.jobId);
        continue;
      }
      return;
    }
  }

  private _syncActiveRegistration(): void {
    this._pruneTopPending();
    if (
      this._convexGlobal._disposed ||
      ((this._jobTimers === null || this._jobTimers.size === 0) &&
        (this._pendingJobs === null || this._pendingJobs.size === 0) &&
        (this._dueTracked === null || this._dueTracked.size === 0))
    ) {
      if (activeSchedulers.size > 0) {
        activeSchedulers.delete(this);
      }
    } else {
      activeSchedulers.add(this);
    }
  }

  private _peekNextPending(): ScheduledJobEntry | null {
    this._pruneTopPending();
    return this._pendingJobs !== null ? this._pendingJobs.peek() : null;
  }

  private _ceilLastCommitMs(): number {
    return Number(
      (this._convexGlobal.transactionManager.getLastCommitTs() + 999_999n) /
        1_000_000n,
    );
  }

  private _isJobDue(
    job: ScheduledJobEntry,
    upToTime: number,
    ceilLastCommitMs: number,
  ): boolean {
    return (
      job.scheduledTime <= upToTime ||
      (job.immediate === true && job.scheduledTime <= ceilLastCommitMs)
    );
  }

  anyFunctionsRunning(): boolean {
    return this._inFlight !== null && this._inFlight.size > 0;
  }

  startTransaction(): void {
    this._txDepth += 1;
  }

  syncTransactionDepth(depth: number): void {
    this._txDepth = depth;
  }

  stageJob(
    entry: Omit<ScheduledJobEntry, "seq" | "scheduledUnderRealTimers">,
  ): void {
    if (this._txDepth === 0) {
      throw new Error("Scheduled job staged outside of an active transaction");
    }
    if (
      typeof entry.scheduledTime !== "number" ||
      !Number.isFinite(entry.scheduledTime)
    ) {
      throw new Error(
        `Scheduled function timestamp must be a finite number, got ${String(entry.scheduledTime)}`,
      );
    }
    const frame = getCurrentFrame();
    const frameEpoch =
      frame !== undefined && frame.convexGlobal === this._convexGlobal
        ? frame.scheduledJobEpoch
        : undefined;
    if (frameEpoch !== undefined && frameEpoch !== globalScheduleEpoch) {
      return;
    }
    const scheduledUnderRealTimers =
      frameworkGetSetTimeout() === originalGlobalSetTimeout;
    this._nextSeq += 1;
    const depthIdx = this._txDepth - 1;
    let layers = this._stagedLayers;
    if (layers === null) {
      layers = [];
      this._stagedLayers = layers;
    }
    let bucket = layers[depthIdx];
    if (bucket === undefined) {
      bucket = [];
      layers[depthIdx] = bucket;
    }
    bucket.push({
      ...entry,
      seq: this._nextSeq,
      scheduledUnderRealTimers,
    });
  }

  stageCancel(jobId: DocumentId): void {
    if (this._txDepth === 0) {
      return;
    }
    const depthIdx = this._txDepth - 1;
    let cancels = this._stagedCancels;
    if (cancels === null) {
      cancels = [];
      this._stagedCancels = cancels;
    }
    let bucket = cancels[depthIdx];
    if (bucket === undefined) {
      bucket = [];
      cancels[depthIdx] = bucket;
    }
    bucket.push(jobId);
  }

  commit(isNested: boolean): void {
    if (this._txDepth === 0) {
      throw new Error("Scheduler transaction already committed or rolled back");
    }
    const depthIdx = this._txDepth - 1;
    this._txDepth = depthIdx;
    const layers = this._stagedLayers;
    const top = layers !== null ? layers[depthIdx] : undefined;
    if (top !== undefined) {
      layers![depthIdx] = undefined;
    }
    const cLayers = this._stagedCancels;
    const cancels = cLayers !== null ? cLayers[depthIdx] : undefined;
    if (cancels !== undefined) {
      cLayers![depthIdx] = undefined;
    }
    if (
      (top === undefined || top.length === 0) &&
      (cancels === undefined || cancels.length === 0)
    ) {
      return;
    }
    if (isNested) {
      if (this._txDepth === 0) {
        throw new Error("Missing parent scheduler transaction layer");
      }
      const parentIdx = this._txDepth - 1;
      if (top !== undefined && top.length > 0) {
        const parent = layers![parentIdx];
        if (parent === undefined) {
          layers![parentIdx] = top;
        } else {
          for (let i = 0; i < top.length; i++) {
            parent.push(top[i]!);
          }
        }
      }
      if (cancels !== undefined && cancels.length > 0) {
        const parentCancels = cLayers![parentIdx];
        if (parentCancels === undefined) {
          cLayers![parentIdx] = cancels;
        } else {
          for (let i = 0; i < cancels.length; i++) {
            parentCancels.push(cancels[i]!);
          }
        }
      }
      return;
    }
    this._commitJobsAndCancels(top ?? EMPTY_JOBS, cancels ?? EMPTY_CANCELS);
  }

  rollback(): void {
    if (this._txDepth === 0) {
      throw new Error("Scheduler transaction already committed or rolled back");
    }
    const depthIdx = this._txDepth - 1;
    this._txDepth = depthIdx;
    if (this._stagedLayers !== null) {
      this._stagedLayers[depthIdx] = undefined;
    }
    if (this._stagedCancels !== null) {
      this._stagedCancels[depthIdx] = undefined;
    }
  }

  extractAndRollbackTopLayer(): {
    jobs: ScheduledJobEntry[];
    cancels: DocumentId[];
  } {
    if (this._txDepth === 0) {
      throw new Error("Scheduler transaction already committed or rolled back");
    }
    const depthIdx = this._txDepth - 1;
    this._txDepth = depthIdx;
    const layers = this._stagedLayers;
    const top = layers !== null ? layers[depthIdx] : undefined;
    if (top !== undefined) {
      layers![depthIdx] = undefined;
    }
    const cLayers = this._stagedCancels;
    const cancels = cLayers !== null ? cLayers[depthIdx] : undefined;
    if (cancels !== undefined) {
      cLayers![depthIdx] = undefined;
    }
    return { jobs: top ?? [], cancels: cancels ?? [] };
  }

  commitExternalJobs(
    jobs: readonly ScheduledJobEntry[],
    cancels: readonly DocumentId[] = [],
  ): void {
    if (jobs.length === 0 && cancels.length === 0) return;
    this._commitJobsAndCancels(jobs, cancels);
  }

  private _trackDueJob(job: ScheduledJobEntry): void {
    let dueTracked = this._dueTracked;
    if (dueTracked === null) {
      dueTracked = new Map();
      this._dueTracked = dueTracked;
    } else if (dueTracked.has(job)) {
      return;
    }
    const tracked: GlobalTrackedJob = {
      scheduler: this,
      name: job.name,
      counted: true,
      abandoned: false,
    };
    dueTracked.set(job, tracked);
    dueJobs.add(tracked);
    activeSchedulers.add(this);
  }

  private _untrackDueJobById(jobId: DocumentId): void {
    const dueTracked = this._dueTracked;
    if (dueTracked === null || dueTracked.size === 0) {
      return;
    }
    for (const [job, tracked] of dueTracked) {
      if (job.jobId === jobId) {
        tracked.abandoned = true;
        dueJobs.delete(tracked);
        dueTracked.delete(job);
      }
    }
  }

  cancelJob(jobId: DocumentId): void {
    if (this._canceledJobIds === null) {
      this._canceledJobIds = new Set();
    }
    this._canceledJobIds.add(jobId);
    this._untrackDueJobById(jobId);
    const armed = this._jobTimers?.get(jobId);
    if (armed !== undefined) {
      this._jobTimers!.delete(jobId);
      const clearFn = armed.clearTimeoutFn;
      const handle = armed.handle;
      convexFrameStorage.exit(() => {
        clearFn(handle);
      });
    }
    this._syncActiveRegistration();
  }

  private _commitJobsAndCancels(
    jobs: readonly ScheduledJobEntry[],
    cancels: readonly DocumentId[],
  ): void {
    const frame = getCurrentFrame();
    const frameEpoch =
      frame !== undefined && frame.convexGlobal === this._convexGlobal
        ? frame.scheduledJobEpoch
        : undefined;
    if (frameEpoch !== undefined && frameEpoch !== globalScheduleEpoch) {
      return;
    }

    const cancelSet = cancels.length > 0 ? new Set(cancels) : null;
    if (cancelSet !== null) {
      for (let i = 0; i < cancels.length; i++) {
        this.cancelJob(cancels[i]!);
      }
    }

    if (jobs.length === 0) {
      this._syncActiveRegistration();
      return;
    }

    const realClock = onRealClock();
    const commitWallNow = virtualNow(this._convexGlobal);
    const trackDue =
      realClock && !this._draining && !this._convexGlobal._disposed;

    let heap = this._pendingJobs;
    if (heap === null) {
      heap = new PersistentMinHeap<ScheduledJobEntry>(compareJobEntries);
      this._pendingJobs = heap;
    }

    for (let i = 0; i < jobs.length; i++) {
      const job = jobs[i]!;
      if (cancelSet !== null && cancelSet.has(job.jobId)) {
        continue;
      }
      if (
        trackDue &&
        (job.immediate === true || job.scheduledTime - commitWallNow <= 1)
      ) {
        this._trackDueJob(job);
      }
      heap.push(job);
      if (!this._draining && !this._convexGlobal._disposed) {
        const initialDelay =
          job.immediate === true
            ? 0
            : RawMath.max(0, job.scheduledTime - commitWallNow);
        this._armJobTimer(job, initialDelay);
      }
    }
    this._syncActiveRegistration();
  }

  private _purgeOwnDueJobs(): void {
    const dueTracked = this._dueTracked;
    if (dueTracked === null || dueTracked.size === 0) {
      return;
    }
    for (const job of dueTracked.values()) {
      job.abandoned = true;
      dueJobs.delete(job);
    }
    dueTracked.clear();
  }

  private _clearArmedJobTimer(jobId: DocumentId): void {
    const timers = this._jobTimers;
    if (timers === null) {
      return;
    }
    const armed = timers.get(jobId);
    if (armed === undefined) {
      return;
    }
    timers.delete(jobId);
    const clearFn = armed.clearTimeoutFn;
    const handle = armed.handle;
    convexFrameStorage.exit(() => {
      clearFn(handle);
    });
  }

  disarmAllTimers(): void {
    const jobTimers = this._jobTimers;
    if (jobTimers !== null && jobTimers.size > 0) {
      const timers = Array.from(jobTimers.values());
      jobTimers.clear();
      convexFrameStorage.exit(() => {
        for (let i = 0; i < timers.length; i++) {
          const t = timers[i]!;
          t.clearTimeoutFn(t.handle);
        }
      });
    }
    this._syncActiveRegistration();
  }

  private _armJobTimer(job: ScheduledJobEntry, initialDelayMs: number): void {
    this._clearArmedJobTimer(job.jobId);
    if (
      this._convexGlobal._disposed ||
      this._draining ||
      (this._launchedSeqs !== null && this._launchedSeqs.has(job.seq)) ||
      (this._canceledJobIds !== null && this._canceledJobIds.has(job.jobId))
    ) {
      return;
    }

    const remainingDelayMs = RawMath.max(0, initialDelayMs);
    const chunk = RawMath.min(MAX_TIMEOUT_MS, remainingDelayMs);
    const setTimeoutFn = frameworkGetSetTimeout();
    const clearTimeoutFn = frameworkGetClearTimeout();
    const capturedGlobal = this._convexGlobal;

    const entry: ArmedJobTimer = {
      handle: undefined as unknown as ReturnType<typeof setTimeout>,
      setTimeoutFn,
      clearTimeoutFn,
      remainingDelayMs,
      armedAtRealMs: realDateNow(),
      job,
    };

    entry.handle = convexFrameStorage.exit(() =>
      setTimeoutFn(() => {
        if (
          this._jobTimers?.get(job.jobId) !== entry ||
          capturedGlobal._disposed ||
          this._draining
        ) {
          return;
        }
        this._jobTimers.delete(job.jobId);
        if (
          (this._launchedSeqs !== null && this._launchedSeqs.has(job.seq)) ||
          (this._canceledJobIds !== null &&
            this._canceledJobIds.has(job.jobId))
        ) {
          this._syncActiveRegistration();
          return;
        }
        if (entry.remainingDelayMs > MAX_TIMEOUT_MS) {
          this._armJobTimer(job, entry.remainingDelayMs - MAX_TIMEOUT_MS);
          return;
        }
        this._launchJob(job, false);
        this._syncActiveRegistration();
      }, chunk),
    );

    if (this._jobTimers === null) {
      this._jobTimers = new Map();
    }
    this._jobTimers.set(job.jobId, entry);
    activeSchedulers.add(this);
  }

  private _armPendingJobs(skipRealTimerJobs: boolean): void {
    if (
      this._convexGlobal._disposed ||
      this._draining ||
      this._pendingJobs === null ||
      this._pendingJobs.size === 0
    ) {
      return;
    }
    const now = virtualNow(this._convexGlobal);
    const jobs = this._pendingJobs.toArray();
    const toArm: Array<{ job: ScheduledJobEntry; delay: number }> = [];
    for (let i = 0; i < jobs.length; i++) {
      const job = jobs[i]!;
      if (
        (this._launchedSeqs !== null && this._launchedSeqs.has(job.seq)) ||
        (this._canceledJobIds !== null &&
          this._canceledJobIds.has(job.jobId)) ||
        (this._jobTimers !== null && this._jobTimers.has(job.jobId))
      ) {
        continue;
      }
      if (skipRealTimerJobs && job.scheduledUnderRealTimers) {
        continue;
      }
      const delay =
        job.immediate === true ? 0 : RawMath.max(0, job.scheduledTime - now);
      toArm.push({ job, delay });
    }
    toArm.sort((a, b) =>
      a.delay !== b.delay ? a.delay - b.delay : a.job.seq - b.job.seq,
    );
    for (let i = 0; i < toArm.length; i++) {
      this._armJobTimer(toArm[i]!.job, toArm[i]!.delay);
    }
  }

  private _launchJob(
    job: ScheduledJobEntry,
    explicitlyDriven = false,
  ): Promise<void> {
    if (this._executor === null) {
      throw new Error("Scheduler executor not initialized");
    }
    if (this._launchedSeqs === null) {
      this._launchedSeqs = new Set();
    }
    this._launchedSeqs.add(job.seq);
    this._clearArmedJobTimer(job.jobId);
    let tracked = this._dueTracked?.get(job);
    if (tracked !== undefined) {
      this._dueTracked!.delete(job);
      dueJobs.delete(tracked);
    } else {
      const counted = explicitlyDriven || !job.scheduledUnderRealTimers;
      tracked = {
        scheduler: this,
        name: job.name,
        counted,
        abandoned: false,
      };
    }
    const capturedTracked = tracked;
    const isGlobalFailureCounted = () =>
      capturedTracked.counted && !capturedTracked.abandoned;

    if (this._inFlight === null) {
      this._inFlight = new Set();
    }
    const inFlight = this._inFlight;
    const executor = this._executor;
    const convexGlobal = this._convexGlobal;
    let promise!: Promise<void>;
    promise = (async () => {
      try {
        await executor(convexGlobal, job, isGlobalFailureCounted);
      } finally {
        inFlight.delete(promise);
        runningJobs.delete(capturedTracked);
      }
    })();
    inFlight.add(promise);
    if (capturedTracked.counted && !capturedTracked.abandoned) {
      runningJobs.set(capturedTracked, promise);
    }
    return promise;
  }

  async finishInProgressScheduledFunctions(): Promise<void> {
    while (this._inFlight !== null && this._inFlight.size > 0) {
      await Promise.all(Array.from(this._inFlight));
    }
  }

  private _hasActionablePendingTimer(): boolean {
    const timers = this._jobTimers;
    if (timers === null || timers.size === 0) {
      return false;
    }
    if (this._convexGlobal.transactionManager.isInTransaction()) {
      return true;
    }
    const nowRealMs = realDateNow();
    for (const entry of timers.values()) {
      if (entry.setTimeoutFn !== originalGlobalSetTimeout) {
        return true;
      }
      if (
        entry.job.immediate === true ||
        entry.armedAtRealMs + entry.remainingDelayMs - nowRealMs <=
          NEAR_REAL_TIMER_THRESHOLD_MS
      ) {
        return true;
      }
    }
    return false;
  }

  async finishAllScheduledFunctions(
    advanceTimers: () => void,
    maxIterations = 100,
  ): Promise<void> {
    if (this._convexGlobal._disposed) {
      return;
    }
    const originalSetTimeout = frameworkGetSetTimeout();
    const assertTimersUnchanged = () => {
      const currentSetTimeout = frameworkGetSetTimeout();
      if (currentSetTimeout !== originalSetTimeout) {
        throw new Error(
          "finishAllScheduledFunctions: timers were restored or replaced " +
            "while waiting for scheduled functions.",
        );
      }
    };
    const advanceTimersIfActive = () => {
      assertTimersUnchanged();
      advanceTimers();
    };

    const maxIdleTurns = 20;
    let idleTurns = 0;

    for (let i = 0; i < maxIterations; i++) {
      if (this._convexGlobal._disposed) {
        return;
      }

      this._armPendingJobs(true);

      const nowBeforeAdvance = virtualNow(this._convexGlobal);
      advanceTimersIfActive();

      if (this._convexGlobal._disposed) {
        return;
      }

      if (!this.anyFunctionsRunning()) {
        if (
          !this._hasActionablePendingTimer() ||
          idleTurns >= maxIdleTurns
        ) {
          return;
        }
        const advancedMs = virtualNow(this._convexGlobal) - nowBeforeAdvance;
        if (advancedMs < MAX_TIMEOUT_MS) {
          idleTurns += 1;
        }
        await new Promise<void>((resolve) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const onDispose = () => {
            realClearTimeout(timer);
            resolve();
          };
          if (this._disposeListeners === null) {
            this._disposeListeners = new Set();
          }
          const listeners = this._disposeListeners;
          listeners.add(onDispose);
          timer = realSetTimeout(() => {
            listeners.delete(onDispose);
            resolve();
          }, 0);
        });
        if (this._convexGlobal._disposed) {
          return;
        }
        assertTimersUnchanged();
        continue;
      }

      idleTurns = 0;

      let timer: ReturnType<typeof setTimeout> | undefined;
      let onDispose: (() => void) | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          onDispose = () => {
            realClearTimeout(timer);
            resolve();
          };
          if (this._disposeListeners === null) {
            this._disposeListeners = new Set();
          }
          this._disposeListeners.add(onDispose);
          const pump = () => {
            if (this._convexGlobal._disposed) {
              resolve();
              return;
            }
            try {
              advanceTimersIfActive();
              if (this._convexGlobal._disposed) {
                resolve();
                return;
              }
              timer = realSetTimeout(pump, 0);
            } catch (error) {
              reject(error);
            }
          };
          void this.finishInProgressScheduledFunctions().then(resolve, reject);
          pump();
        });
      } finally {
        realClearTimeout(timer);
        if (onDispose !== undefined) {
          this._disposeListeners?.delete(onDispose);
        }
      }

      if (this._convexGlobal._disposed) {
        return;
      }
    }

    throw new Error(
      "finishAllScheduledFunctions: too many iterations. " +
        "Check for infinitely recursive scheduled functions, " +
        "or increase maxIterations.",
    );
  }

  private async _runDrainingSteps(
    callerName: "advanceTime" | "drainScheduled",
    maxSteps: number,
    targetTime: number | null,
  ): Promise<void> {
    if (this._convexGlobal._disposed) {
      throw new Error(
        `${callerName}: cannot ${callerName === "advanceTime" ? "advance time" : "drain scheduled functions"} on a disposed instance.`,
      );
    }
    if (this._advancing) {
      throw new Error(
        callerName === "advanceTime"
          ? "advanceTime: re-entrant advanceTime() call is not allowed."
          : "drainScheduled: cannot drain while advanceTime() is already running.",
      );
    }
    if (this._convexGlobal.transactionManager.isInTransaction()) {
      throw new Error(
        `${callerName}: cannot ${callerName === "advanceTime" ? "advance time" : "drain scheduled functions"} while a transaction is in progress.`,
      );
    }

    const wasArmed = this.isArmed;
    this._advancing = true;
    this._draining = true;
    this.disarmAllTimers();

    try {
      if (this.anyFunctionsRunning()) {
        await this.finishInProgressScheduledFunctions();
      }
      let steps = 0;
      while (!this._convexGlobal._disposed) {
        const now = virtualNow(this._convexGlobal);
        const ceilLastCommitMs = this._ceilLastCommitMs();
        const limitTime = targetTime ?? now;
        const next = this._peekNextPending();
        if (next !== null && this._isJobDue(next, limitTime, ceilLastCommitMs)) {
          if (steps >= maxSteps) {
            throw new Error(
              `${callerName}: exceeded maximum of ${maxSteps} scheduled function steps. ` +
                `Check for infinitely recursive scheduled functions, or increase maxSteps.`,
            );
          }
          if (
            targetTime !== null &&
            next.scheduledTime > now &&
            next.scheduledTime <= targetTime
          ) {
            this._convexGlobal._clockOffsetMs +=
              RawMath.trunc(next.scheduledTime) - now;
          }
          const job = this._pendingJobs!.pop()!;
          steps += 1;
          await this._launchJob(job, true);
          continue;
        }
        if (
          targetTime === null &&
          this._dueTracked !== null &&
          this._dueTracked.size > 0
        ) {
          const dueJob = this._dueTracked.keys().next().value;
          if (dueJob !== undefined) {
            if (steps >= maxSteps) {
              throw new Error(
                `${callerName}: exceeded maximum of ${maxSteps} scheduled function steps. ` +
                  `Check for infinitely recursive scheduled functions, or increase maxSteps.`,
              );
            }
            steps += 1;
            await this._launchJob(dueJob, true);
            continue;
          }
        }
        break;
      }

      if (targetTime !== null && !this._convexGlobal._disposed) {
        const nowAfter = virtualNow(this._convexGlobal);
        if (targetTime > nowAfter) {
          this._convexGlobal._clockOffsetMs += targetTime - nowAfter;
        }
      }
    } finally {
      this._advancing = false;
      this._draining = false;
      this._syncActiveRegistration();
      if (
        !this._convexGlobal._disposed &&
        this._pendingJobs !== null &&
        this._pendingJobs.size > 0 &&
        (wasArmed || this._autoArmScheduler)
      ) {
        this._armPendingJobs(false);
      }
    }
  }

  async advanceTime(
    ms: number,
    options?: { maxSteps?: number },
  ): Promise<void> {
    if (
      typeof ms !== "number" ||
      !Number.isFinite(ms) ||
      !Number.isSafeInteger(ms) ||
      ms < 0
    ) {
      throw new Error(
        `advanceTime: \`ms\` must be a finite non-negative integer, got ${String(ms)}`,
      );
    }
    const targetTime = virtualNow(this._convexGlobal) + ms;
    await this._runDrainingSteps(
      "advanceTime",
      options?.maxSteps ?? 10_000,
      targetTime,
    );
  }

  async drainScheduled(options?: { maxSteps?: number }): Promise<void> {
    await this._runDrainingSteps(
      "drainScheduled",
      options?.maxSteps ?? 10_000,
      null,
    );
  }

  snapshot(): SchedulerSnapshot {
    const hasPending =
      this._pendingJobs !== null && this._pendingJobs.size > 0;
    const hasLaunched =
      this._launchedSeqs !== null && this._launchedSeqs.size > 0;
    const hasCanceled =
      this._canceledJobIds !== null && this._canceledJobIds.size > 0;
    if (this._nextSeq === 0 && !hasPending && !hasLaunched && !hasCanceled) {
      return EMPTY_SCHEDULER_SNAPSHOT;
    }
    return {
      heap: hasPending ? this._pendingJobs!.snapshot() : EMPTY_HEAP_SNAPSHOT,
      nextSeq: this._nextSeq,
      launchedSeqs: hasLaunched ? new Set(this._launchedSeqs!) : null,
      canceledJobIds: hasCanceled ? new Set(this._canceledJobIds!) : null,
    };
  }

  restore(snap: SchedulerSnapshot, armIfPending: boolean): void {
    this._purgeOwnDueJobs();
    this.disarmAllTimers();
    this._launchedSeqs =
      snap.launchedSeqs !== null && snap.launchedSeqs.size > 0
        ? new Set(snap.launchedSeqs)
        : null;
    this._canceledJobIds =
      snap.canceledJobIds !== null && snap.canceledJobIds.size > 0
        ? new Set(snap.canceledJobIds)
        : null;
    if (snap.heap.size > 0) {
      if (this._pendingJobs === null) {
        this._pendingJobs = new PersistentMinHeap<ScheduledJobEntry>(
          compareJobEntries,
        );
      }
      this._pendingJobs.restore(snap.heap);
    } else if (this._pendingJobs !== null) {
      this._pendingJobs.clear();
    }
    this._nextSeq = snap.nextSeq;
    this._syncActiveRegistration();
    if (
      armIfPending &&
      !this._convexGlobal._disposed &&
      this._pendingJobs !== null &&
      this._pendingJobs.size > 0
    ) {
      if (onRealClock() && !this._draining) {
        const now = virtualNow(this._convexGlobal);
        const jobs = this._pendingJobs.toArray();
        for (let i = 0; i < jobs.length; i++) {
          const job = jobs[i]!;
          if (
            (this._launchedSeqs !== null && this._launchedSeqs.has(job.seq)) ||
            (this._canceledJobIds !== null &&
              this._canceledJobIds.has(job.jobId))
          ) {
            continue;
          }
          if (job.immediate === true || job.scheduledTime - now <= 1) {
            this._trackDueJob(job);
          }
        }
      }
      this._armPendingJobs(false);
    }
  }

  cancelPendingGlobally(): void {
    this.abandonAll();
    const tm = this._convexGlobal.transactionManager;
    if (this._convexGlobal._disposed || tm.isInTransaction()) {
      return;
    }
    const commitTs = tm.allocateCommitTs();
    for (const comp of this._convexGlobal.components.values()) {
      if (
        comp.db === null &&
        !comp.snapshot!.state.tables.has("_scheduled_functions")
      ) {
        continue;
      }
      const db = ensureComponentDb(comp);
      const toCancel: DocumentId[] = [];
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
          if (
            value !== null &&
            (value.state as { kind?: string })?.kind === "pending"
          ) {
            toCancel.push(value._id);
          }
        }
      } finally {
        cursor.close();
      }
      if (toCancel.length > 0) {
        db.startTransaction(false);
        try {
          for (let i = 0; i < toCancel.length; i++) {
            db.patch("_scheduled_functions", toCancel[i]!, {
              state: { kind: "canceled" },
            });
          }
          db.commit(commitTs);
        } catch (err) {
          db.rollbackWrites();
          throw err;
        }
      }
    }
  }

  abandonAll(): void {
    this._purgeOwnDueJobs();
    this._launchedSeqs?.clear();
    this._canceledJobIds?.clear();
    this._pendingJobs?.clear();
    this.disarmAllTimers();
  }

  dispose(): void {
    this._purgeOwnDueJobs();
    if (runningJobs.size > 0) {
      for (const job of runningJobs.keys()) {
        if (job.scheduler === this) {
          job.abandoned = true;
          runningJobs.delete(job);
        }
      }
    }
    this._launchedSeqs?.clear();
    this._canceledJobIds?.clear();
    this._pendingJobs?.clear();
    this.disarmAllTimers();
    if (activeSchedulers.size > 0) {
      activeSchedulers.delete(this);
    }
    if (this._disposeListeners !== null && this._disposeListeners.size > 0) {
      const listeners = Array.from(this._disposeListeners);
      this._disposeListeners.clear();
      for (let i = 0; i < listeners.length; i++) {
        listeners[i]!();
      }
    }
  }
}
