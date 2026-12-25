import type { Value } from "convex/values";
import type { DocumentId } from "../engine/types.js";
import {
  type ConvexGlobal,
  type FunctionPath,
  convexFrameStorage,
  frameworkGetClearTimeout,
  frameworkGetSetTimeout,
  getCurrentFrame,
  originalGlobalSetTimeout,
  realClearTimeout,
  realSetTimeout,
  virtualNow,
} from "./context.js";

const MAX_TIMEOUT_MS = 2_147_483_647;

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
          if (job.scheduler.needsRearmFor(currentSetTimeout)) {
            job.scheduler.rearmWakeupTimer();
          }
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
}

interface ArmedTimer {
  handle: ReturnType<typeof setTimeout>;
  setTimeoutFn: typeof globalThis.setTimeout;
  clearTimeoutFn: typeof globalThis.clearTimeout;
}

export type JobExecutor = (
  job: ScheduledJobEntry,
  isGlobalFailureCounted: () => boolean,
) => Promise<void>;

export class Scheduler {
  private _pendingJobs = new PersistentMinHeap<ScheduledJobEntry>(
    compareJobEntries,
  );
  private _stagedLayers: ScheduledJobEntry[][] = [];
  private _nextSeq = 0;
  private _inFlight = new Set<Promise<void>>();
  private _dueTracked = new Map<ScheduledJobEntry, GlobalTrackedJob>();
  private _launchedSeqs = new Set<number>();
  private _armed: ArmedTimer | null = null;
  private _armGeneration = 0;
  private _draining = false;
  private _advancing = false;
  private _autoArmScheduler: boolean;
  private _executor: JobExecutor | null = null;

  constructor(
    private readonly _convexGlobal: ConvexGlobal,
    autoArmScheduler = true,
  ) {
    this._autoArmScheduler = autoArmScheduler;
  }

  setExecutor(executor: JobExecutor): void {
    this._executor = executor;
  }

  get autoArmScheduler(): boolean {
    return this._autoArmScheduler;
  }

  get isArmed(): boolean {
    return this._armed !== null;
  }

  needsRearmFor(setTimeoutFn: typeof globalThis.setTimeout): boolean {
    if (
      this._convexGlobal._disposed ||
      this._draining ||
      (this._pendingJobs.size === 0 && this._dueTracked.size === 0)
    ) {
      return false;
    }
    return this._armed === null || this._armed.setTimeoutFn !== setTimeoutFn;
  }

  private _syncActiveRegistration(): void {
    if (
      this._convexGlobal._disposed ||
      (this._armed === null &&
        this._pendingJobs.size === 0 &&
        this._dueTracked.size === 0)
    ) {
      activeSchedulers.delete(this);
    } else {
      activeSchedulers.add(this);
    }
  }

  private _peekNextPending(): ScheduledJobEntry | null {
    while (true) {
      const top = this._pendingJobs.peek();
      if (top === null) {
        return null;
      }
      if (this._launchedSeqs.has(top.seq)) {
        this._pendingJobs.pop();
        this._launchedSeqs.delete(top.seq);
        continue;
      }
      return top;
    }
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
    return this._inFlight.size > 0;
  }

  startTransaction(): void {
    this._stagedLayers.push([]);
  }

  stageJob(
    entry: Omit<ScheduledJobEntry, "seq" | "scheduledUnderRealTimers">,
  ): void {
    const top = this._stagedLayers[this._stagedLayers.length - 1];
    if (top === undefined) {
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
    const frameEpoch = getCurrentFrame()?.scheduledJobEpoch;
    if (frameEpoch !== undefined && frameEpoch !== globalScheduleEpoch) {
      return;
    }
    const scheduledUnderRealTimers =
      frameworkGetSetTimeout() === originalGlobalSetTimeout;
    this._nextSeq += 1;
    top.push({
      ...entry,
      seq: this._nextSeq,
      scheduledUnderRealTimers,
    });
  }

  commit(isNested: boolean): void {
    const top = this._stagedLayers.pop();
    if (top === undefined) {
      throw new Error("Scheduler transaction already committed or rolled back");
    }
    if (top.length === 0) {
      return;
    }
    if (isNested) {
      const parent = this._stagedLayers[this._stagedLayers.length - 1];
      if (parent === undefined) {
        throw new Error("Missing parent scheduler transaction layer");
      }
      for (let i = 0; i < top.length; i++) {
        parent.push(top[i]!);
      }
      return;
    }
    this._commitJobs(top);
  }

  rollback(): void {
    if (this._stagedLayers.length === 0) {
      throw new Error("Scheduler transaction already committed or rolled back");
    }
    this._stagedLayers.pop();
  }

  extractAndRollbackTopLayer(): ScheduledJobEntry[] {
    const top = this._stagedLayers.pop();
    if (top === undefined) {
      throw new Error("Scheduler transaction already committed or rolled back");
    }
    return top;
  }

  commitExternalJobs(jobs: readonly ScheduledJobEntry[]): void {
    if (jobs.length === 0) return;
    this._commitJobs(jobs);
  }

  private _trackDueJob(job: ScheduledJobEntry): void {
    if (this._dueTracked.has(job)) {
      return;
    }
    const tracked: GlobalTrackedJob = {
      scheduler: this,
      name: job.name,
      counted: true,
      abandoned: false,
    };
    this._dueTracked.set(job, tracked);
    dueJobs.add(tracked);
    activeSchedulers.add(this);
  }

  private _commitJobs(jobs: readonly ScheduledJobEntry[]): void {
    const frameEpoch = getCurrentFrame()?.scheduledJobEpoch;
    if (frameEpoch !== undefined && frameEpoch !== globalScheduleEpoch) {
      return;
    }
    const realClock = onRealClock();
    const now = virtualNow(this._convexGlobal);
    const trackDue =
      realClock && !this._draining && !this._convexGlobal._disposed;

    for (let i = 0; i < jobs.length; i++) {
      const job = jobs[i]!;
      if (trackDue && (job.immediate === true || job.scheduledTime - now <= 1)) {
        this._trackDueJob(job);
      }
      this._pendingJobs.push(job);
    }
    this._syncActiveRegistration();
    if (!this._draining && !this._convexGlobal._disposed) {
      this.rearmWakeupTimer();
    }
  }

  private _purgeOwnDueJobs(): void {
    for (const job of this._dueTracked.values()) {
      job.abandoned = true;
      dueJobs.delete(job);
    }
    this._dueTracked.clear();
  }

  disarmWakeupTimer(): void {
    this._armGeneration += 1;
    const armed = this._armed;
    if (armed !== null) {
      this._armed = null;
      const clearFn = armed.clearTimeoutFn;
      const handle = armed.handle;
      convexFrameStorage.exit(() => {
        clearFn(handle);
      });
    }
    this._syncActiveRegistration();
  }

  rearmWakeupTimer(): void {
    this.disarmWakeupTimer();
    if (this._convexGlobal._disposed || this._draining) {
      return;
    }
    const next = this._peekNextPending();
    const hasDueTracked = this._dueTracked.size > 0;
    if (next === null && !hasDueTracked) {
      this._syncActiveRegistration();
      return;
    }

    const now = virtualNow(this._convexGlobal);
    const remaining =
      hasDueTracked || next?.immediate === true
        ? 0
        : Math.max(0, next!.scheduledTime - now);
    const isFinalChunk = !hasDueTracked && remaining <= MAX_TIMEOUT_MS;
    const targetScheduledTime = next !== null ? next.scheduledTime : now;
    const chunk = Math.min(remaining, MAX_TIMEOUT_MS);

    const setTimeoutFn = frameworkGetSetTimeout();
    const clearTimeoutFn = frameworkGetClearTimeout();
    const gen = ++this._armGeneration;
    const capturedGlobal = this._convexGlobal;

    const handle = convexFrameStorage.exit(() =>
      setTimeoutFn(() => {
        if (
          gen !== this._armGeneration ||
          capturedGlobal._disposed ||
          this._draining
        ) {
          return;
        }
        this._armed = null;
        const fireUpTo = isFinalChunk
          ? Math.max(virtualNow(capturedGlobal), targetScheduledTime)
          : virtualNow(capturedGlobal);
        this._fireDueJobs(false, fireUpTo, false);
        if (!capturedGlobal._disposed && this._dueTracked.size > 0) {
          const remainingDue = Array.from(this._dueTracked.keys());
          for (let i = 0; i < remainingDue.length; i++) {
            this._launchJob(remainingDue[i]!, false);
          }
        }
        if (!capturedGlobal._disposed && !this._draining) {
          this.rearmWakeupTimer();
        } else {
          this._syncActiveRegistration();
        }
      }, chunk),
    );

    this._armed = {
      handle,
      setTimeoutFn,
      clearTimeoutFn,
    };
    activeSchedulers.add(this);
  }

  private _fireDueJobs(
    explicitlyDriven = false,
    upToTime?: number,
    onlyRealTimerJobs = false,
  ): number {
    const now = upToTime ?? virtualNow(this._convexGlobal);
    const ceilLastCommitMs = this._ceilLastCommitMs();
    let fired = 0;
    while (!this._convexGlobal._disposed) {
      const next = this._peekNextPending();
      if (
        next === null ||
        (onlyRealTimerJobs && !next.scheduledUnderRealTimers) ||
        !this._isJobDue(next, now, ceilLastCommitMs)
      ) {
        break;
      }
      const job = this._pendingJobs.pop()!;
      fired += 1;
      this._launchJob(job, explicitlyDriven);
    }
    this._syncActiveRegistration();
    return fired;
  }

  private _launchJob(
    job: ScheduledJobEntry,
    explicitlyDriven = false,
  ): Promise<void> {
    if (this._executor === null) {
      throw new Error("Scheduler executor not initialized");
    }
    this._launchedSeqs.add(job.seq);
    let tracked = this._dueTracked.get(job);
    if (tracked !== undefined) {
      this._dueTracked.delete(job);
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

    const executor = this._executor;
    let promise!: Promise<void>;
    promise = (async () => {
      try {
        await executor(job, isGlobalFailureCounted);
      } finally {
        this._inFlight.delete(promise);
        runningJobs.delete(capturedTracked);
      }
    })();
    this._inFlight.add(promise);
    if (capturedTracked.counted && !capturedTracked.abandoned) {
      runningJobs.set(capturedTracked, promise);
    }
    return promise;
  }

  async finishInProgressScheduledFunctions(): Promise<void> {
    while (this._inFlight.size > 0) {
      await Promise.all(Array.from(this._inFlight));
    }
  }

  async finishAllScheduledFunctions(
    advanceTimers: () => void,
    maxIterations = 100,
  ): Promise<void> {
    const originalSetTimeout = frameworkGetSetTimeout();
    const advanceTimersIfActive = () => {
      const currentSetTimeout = frameworkGetSetTimeout();
      if (currentSetTimeout !== originalSetTimeout) {
        throw new Error(
          "finishAllScheduledFunctions: timers were restored or replaced " +
            "while waiting for scheduled functions.",
        );
      }
      advanceTimers();
    };

    const isUnfirableRealTimerFutureJob = (job: ScheduledJobEntry): boolean =>
      job.scheduledUnderRealTimers &&
      job.immediate !== true &&
      originalSetTimeout !== originalGlobalSetTimeout &&
      this._armed !== null &&
      this._armed.setTimeoutFn === originalGlobalSetTimeout &&
      job.scheduledTime > virtualNow(this._convexGlobal);

    const maxIdleTurns = 20;
    let idleTurns = 0;

    for (let i = 0; i < maxIterations; i++) {
      const firedDirectly = this._fireDueJobs(true, undefined, true);

      const nextBefore = this._peekNextPending();
      if (
        nextBefore !== null &&
        !isUnfirableRealTimerFutureJob(nextBefore) &&
        (this._armed === null ||
          this._armed.setTimeoutFn !== originalSetTimeout)
      ) {
        this.rearmWakeupTimer();
      }

      const nowBeforeAdvance = virtualNow(this._convexGlobal);
      advanceTimersIfActive();

      const firedAfter = this._fireDueJobs(true, undefined, false);

      if (!this.anyFunctionsRunning()) {
        const nextAfter = this._peekNextPending();
        if (
          nextAfter === null ||
          isUnfirableRealTimerFutureJob(nextAfter) ||
          idleTurns >= maxIdleTurns
        ) {
          return;
        }
        const nowAfterAdvance = virtualNow(this._convexGlobal);
        if (nextAfter.scheduledTime <= nowAfterAdvance) {
          idleTurns = 0;
          continue;
        }
        const advancedMs = nowAfterAdvance - nowBeforeAdvance;
        if (advancedMs > 0 || firedDirectly > 0 || firedAfter > 0) {
          if (advancedMs < MAX_TIMEOUT_MS) {
            idleTurns += 1;
          }
          continue;
        }
        return;
      }

      idleTurns = 0;

      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          const pump = () => {
            try {
              advanceTimersIfActive();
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

    const wasArmed = this._armed !== null;
    this._advancing = true;
    this._draining = true;
    this.disarmWakeupTimer();

    try {
      if (this._inFlight.size > 0) {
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
              Math.trunc(next.scheduledTime) - now;
          }
          const job = this._pendingJobs.pop()!;
          steps += 1;
          await this._launchJob(job, true);
          continue;
        }
        if (targetTime === null && this._dueTracked.size > 0) {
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
        this._pendingJobs.size > 0 &&
        (wasArmed || this._autoArmScheduler)
      ) {
        this.rearmWakeupTimer();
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
    await this._runDrainingSteps("advanceTime", options?.maxSteps ?? 10_000, targetTime);
  }

  async drainScheduled(options?: { maxSteps?: number }): Promise<void> {
    await this._runDrainingSteps("drainScheduled", options?.maxSteps ?? 10_000, null);
  }

  snapshot(): SchedulerSnapshot {
    return {
      heap: this._pendingJobs.snapshot(),
      nextSeq: this._nextSeq,
      launchedSeqs:
        this._launchedSeqs.size > 0 ? new Set(this._launchedSeqs) : null,
    };
  }

  restore(snap: SchedulerSnapshot, armIfPending: boolean): void {
    this._purgeOwnDueJobs();
    this.disarmWakeupTimer();
    this._launchedSeqs =
      snap.launchedSeqs !== null ? new Set(snap.launchedSeqs) : new Set();
    this._pendingJobs.restore(snap.heap);
    this._nextSeq = snap.nextSeq;
    this._syncActiveRegistration();
    if (
      armIfPending &&
      !this._convexGlobal._disposed &&
      this._pendingJobs.size > 0
    ) {
      if (onRealClock() && !this._draining) {
        const now = virtualNow(this._convexGlobal);
        const jobs = this._pendingJobs.toArray();
        for (let i = 0; i < jobs.length; i++) {
          const job = jobs[i]!;
          if (this._launchedSeqs.has(job.seq)) continue;
          if (job.immediate === true || job.scheduledTime - now <= 1) {
            this._trackDueJob(job);
          }
        }
      }
      this.rearmWakeupTimer();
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
      const db = comp.db;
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
    this._launchedSeqs.clear();
    this._pendingJobs.clear();
    this.disarmWakeupTimer();
  }

  dispose(): void {
    this._purgeOwnDueJobs();
    for (const job of runningJobs.keys()) {
      if (job.scheduler === this) {
        job.abandoned = true;
        runningJobs.delete(job);
      }
    }
    this.disarmWakeupTimer();
    activeSchedulers.delete(this);
  }
}
