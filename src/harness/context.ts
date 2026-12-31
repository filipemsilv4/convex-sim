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
 * Portions (auth fake, request metadata defaults, and global execution-frame
 * isolation contracts) adapted from convex/convex-test (Apache-2.0).
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { PersistentDatabase } from "../engine/database.js";
import { RawMath } from "../engine/intrinsics.js";
import type { TransactionMetrics } from "../engine/transactionMetrics.js";
import type {
  ComponentDbSnapshot,
  QueryProfileEntry,
  SharedCounters,
} from "../engine/types.js";

export const ROOT_COMPONENT_PATH = "";

export type FunctionPath = {
  componentPath: string;
  udfPath: string;
};

export type UdfType = "query" | "mutation" | "action" | "http";

export type ExecutionContext = {
  componentPath: string;
  udfPath: string;
  udfType: UdfType;
  depth: number;
  pagination?: { calls: number };
};

export type RequestMetadataFake = {
  ip: string | null;
  userAgent: string | null;
  requestId: string;
  scheduledFunctionId: string | null;
  authToken: string | null;
};

export type RequestOptions = {
  ip: string | null;
  userAgent: string | null;
};

export const DEFAULT_REQUEST_OPTIONS: RequestOptions = {
  ip: null,
  userAgent: null,
};

export type DeploymentJwk = {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
  kid: string;
  alg: "ES256";
  use: "sig";
};

export type DeploymentJwks = {
  keys: DeploymentJwk[];
};

export type DeploymentJwtKey = {
  privateKey: CryptoKey;
  kid: string;
  publicJwk: DeploymentJwk;
};

export class AuthFake {
  constructor(
    private readonly _userIdentity: Record<string, unknown> | null = null,
    private readonly _token: string | null = null,
  ) {}

  getUserIdentity(): Promise<Record<string, unknown> | null> {
    return Promise.resolve(
      this._userIdentity === null ? null : { ...this._userIdentity },
    );
  }

  get token(): string | null {
    return this._token;
  }
}

interface WaiterNode {
  resolve: () => void;
  next: WaiterNode | null;
}

export interface TransactionLayer {
  readonly epoch: number;
  readonly depth: number;
  readonly parent: TransactionLayer | null;
  readonly lock: NestedLock;
  active: boolean;
  readonly readOnly: boolean;
  dirtyDb0: PersistentDatabase | null;
  dirtyDbsExtra: Set<PersistentDatabase> | null;
}

export class NestedLock {
  private _locked = false;
  private _head: WaiterNode | null = null;
  private _tail: WaiterNode | null = null;
  transactionActive = true;
  layer: TransactionLayer | undefined;

  constructor(
    readonly transactionManager: unknown,
    readonly parent: NestedLock | undefined,
    readonly txEpoch = 0,
  ) {}

  get held(): boolean {
    return this._locked;
  }

  acquire(): Promise<void> | void {
    if (!this._locked) {
      this._locked = true;
      return;
    }
    return new Promise<void>((resolve) => {
      const node: WaiterNode = { resolve, next: null };
      if (this._tail !== null) {
        this._tail.next = node;
      } else {
        this._head = node;
      }
      this._tail = node;
    });
  }

  release(): void {
    const next = this._head;
    if (next !== null) {
      this._head = next.next;
      if (this._head === null) {
        this._tail = null;
      }
      next.resolve();
    } else {
      this._locked = false;
    }
  }
}

export type ComponentInfo = {
  db: PersistentDatabase | null;
  snapshot: ComponentDbSnapshot | null;
  modules: (path: string) => Promise<any>;
};

export function ensureComponentDb(comp: ComponentInfo): PersistentDatabase {
  if (comp.db === null) {
    comp.db = PersistentDatabase.fromSnapshot(comp.snapshot!);
    comp.snapshot = null;
  }
  return comp.db;
}

export interface ProfileSession {
  queries: QueryProfileEntry[];
  metrics: TransactionMetrics | null;
}

export interface ConvexGlobal {
  components: Map<string, ComponentInfo>;
  transactionManager: any;
  readonly schedulerOrNull: any;
  ensureScheduler(): any;
  syscall: (op: string, args: string) => string;
  asyncSyscall: (op: string, args: string) => Promise<string>;
  jsSyscall: (op: string, args: Record<string, unknown>) => Promise<unknown>;
  deploymentJwtKey: Promise<DeploymentJwtKey> | null;
  sharedCounters: SharedCounters;
  _clockOffsetMs: number;
  _disposed: boolean;
  _failureListeners: Set<(job: any) => void> | null;
}

export interface ConvexFrame {
  convexGlobal: ConvexGlobal;
  nestedTx: NestedLock | undefined;
  execCtx: ExecutionContext | undefined;
  reqMeta: RequestMetadataFake | undefined;
  auth: AuthFake | undefined;
  globalOverrides: Record<string, unknown> | undefined;
  overridesShared: boolean;
  overrideOwner: ConvexFrame | undefined;
  overriddenBits: number;
  txTime: number | undefined;
  profileSession: ProfileSession | undefined;
  scheduledJobEpoch: number | undefined;
}

export const PATCHABLE_GLOBALS = [
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "fetch",
  "Date",
  "Math",
  "console",
  "process",
  "crypto",
  "Crypto",
  "CryptoKey",
  "SubtleCrypto",
  "atob",
  "btoa",
  "Request",
  "Response",
  "Headers",
  "URL",
  "URLSearchParams",
  "AbortController",
  "TextEncoder",
  "TextDecoder",
  "structuredClone",
  "queueMicrotask",
  "performance",
] as const;

const PATCHABLE_GLOBAL_INDEX = new Map<string, number>(
  PATCHABLE_GLOBALS.map((key, idx) => [key, idx]),
);

const DATE_GLOBAL_IDX = PATCHABLE_GLOBAL_INDEX.get("Date")!;
const SET_TIMEOUT_GLOBAL_IDX = PATCHABLE_GLOBAL_INDEX.get("setTimeout")!;
const CLEAR_TIMEOUT_GLOBAL_IDX = PATCHABLE_GLOBAL_INDEX.get("clearTimeout")!;

export const ACTION_OVERRIDE_BITS = 1 << DATE_GLOBAL_IDX;
export const TX_OVERRIDE_BITS =
  ACTION_OVERRIDE_BITS |
  (1 << PATCHABLE_GLOBAL_INDEX.get("fetch")!) |
  (1 << SET_TIMEOUT_GLOBAL_IDX) |
  (1 << CLEAR_TIMEOUT_GLOBAL_IDX) |
  (1 << PATCHABLE_GLOBAL_INDEX.get("setInterval")!) |
  (1 << PATCHABLE_GLOBAL_INDEX.get("clearInterval")!);

const GLOBAL_ISOLATION_SYMBOL = Symbol.for("convex-sim.globalIsolation.v1");
const PROXY_BASE_READER_SYMBOL = Symbol.for("convex-sim.proxyBaseReader.v1");

const lookupGetter = (
  Object.prototype as {
    __lookupGetter__?: (prop: string) => (() => unknown) | undefined;
  }
).__lookupGetter__;
const lookupSetter = (
  Object.prototype as {
    __lookupSetter__?: (
      prop: string,
    ) => ((value: unknown) => void) | undefined;
  }
).__lookupSetter__;

type ForeignConvexGlobal = {
  syscall?: (op: string, args: string) => string;
  asyncSyscall?: (op: string, args: string) => Promise<string>;
  jsSyscall?: (op: string, args: Record<string, unknown>) => Promise<unknown>;
};

interface ConvexProxySingleton {
  syscall: (op: string, args: string) => string;
  asyncSyscall: (op: string, args: string) => Promise<string>;
  jsSyscall: (op: string, args: Record<string, unknown>) => Promise<unknown>;
}

interface GlobalIsolationState {
  frameStorage: AsyncLocalStorage<ConvexFrame>;
  overriddenGlobalRefCounts: Int32Array;
  overriddenGlobalsMask: number;
  globalProxySetters: WeakMap<() => unknown, (value: unknown) => void>;
  installedGetters: Array<(() => unknown) | undefined>;
  installedSetters: Array<((value: unknown) => void) | undefined>;
  baseGlobalReaders: Array<(() => unknown) | undefined>;
  nonConfigurableMask: number;
  previousConvexGlobal: ForeignConvexGlobal | null;
  proxyInstalled: boolean;
  dispatchSyscall: (op: string, args: string) => string;
  dispatchAsyncSyscall: (op: string, args: string) => Promise<string>;
  dispatchJsSyscall: (
    op: string,
    args: Record<string, unknown>,
  ) => Promise<unknown>;
  convexProxySingleton: ConvexProxySingleton;
  originalGlobalSetTimeout: typeof globalThis.setTimeout;
  realSetTimeout: typeof globalThis.setTimeout;
  realClearTimeout: typeof globalThis.clearTimeout;
  realDateNow: () => number;
}

const NO_CONTEXT_ERROR =
  "No active convexTest context. " +
  "Make sure you are calling methods on the object returned by convexTest().";

const isolationState: GlobalIsolationState = (() => {
  const g = globalThis as Record<symbol, GlobalIsolationState | undefined>;
  let state = g[GLOBAL_ISOLATION_SYMBOL];
  if (state === undefined) {
    const frameStorage = new AsyncLocalStorage<ConvexFrame>();
    const dispatchSyscall = (op: string, args: string): string => {
      const frame = frameStorage.getStore();
      if (!frame) {
        if (state!.previousConvexGlobal?.syscall) {
          return state!.previousConvexGlobal.syscall(op, args);
        }
        throw new Error(NO_CONTEXT_ERROR);
      }
      return frame.convexGlobal.syscall(op, args);
    };

    const dispatchAsyncSyscall = (
      op: string,
      args: string,
    ): Promise<string> => {
      const frame = frameStorage.getStore();
      if (!frame) {
        if (state!.previousConvexGlobal?.asyncSyscall) {
          return state!.previousConvexGlobal.asyncSyscall(op, args);
        }
        return Promise.reject(new Error(NO_CONTEXT_ERROR));
      }
      return frame.convexGlobal.asyncSyscall(op, args);
    };

    const dispatchJsSyscall = (
      op: string,
      args: Record<string, unknown>,
    ): Promise<unknown> => {
      const frame = frameStorage.getStore();
      if (!frame) {
        if (state!.previousConvexGlobal?.jsSyscall) {
          return state!.previousConvexGlobal.jsSyscall(op, args);
        }
        return Promise.reject(new Error(NO_CONTEXT_ERROR));
      }
      return frame.convexGlobal.jsSyscall(op, args);
    };

    const convexProxySingleton: ConvexProxySingleton = {
      syscall: dispatchSyscall,
      asyncSyscall: dispatchAsyncSyscall,
      jsSyscall: dispatchJsSyscall,
    };

    state = {
      frameStorage,
      overriddenGlobalRefCounts: new Int32Array(PATCHABLE_GLOBALS.length),
      overriddenGlobalsMask: 0,
      globalProxySetters: new WeakMap(),
      installedGetters: new Array(PATCHABLE_GLOBALS.length),
      installedSetters: new Array(PATCHABLE_GLOBALS.length),
      baseGlobalReaders: new Array(PATCHABLE_GLOBALS.length),
      nonConfigurableMask: 0,
      previousConvexGlobal: null,
      proxyInstalled: false,
      dispatchSyscall,
      dispatchAsyncSyscall,
      dispatchJsSyscall,
      convexProxySingleton,
      originalGlobalSetTimeout: globalThis.setTimeout,
      realSetTimeout: globalThis.setTimeout.bind(globalThis),
      realClearTimeout: globalThis.clearTimeout.bind(globalThis),
      realDateNow: globalThis.Date.now.bind(globalThis.Date),
    };
    g[GLOBAL_ISOLATION_SYMBOL] = state;
  } else {
    state.baseGlobalReaders ??= new Array(PATCHABLE_GLOBALS.length);
    state.nonConfigurableMask ??= 0;
    state.originalGlobalSetTimeout ??= globalThis.setTimeout;
    state.realSetTimeout ??= globalThis.setTimeout.bind(globalThis);
    state.realClearTimeout ??= globalThis.clearTimeout.bind(globalThis);
    state.realDateNow ??= globalThis.Date.now.bind(globalThis.Date);
  }
  return state;
})();

export const convexFrameStorage = isolationState.frameStorage;

export const originalGlobalSetTimeout = isolationState.originalGlobalSetTimeout;
export const realSetTimeout = isolationState.realSetTimeout;
export const realClearTimeout = isolationState.realClearTimeout;
export const realDateNow = isolationState.realDateNow;

export function getCurrentFrame(): ConvexFrame | undefined {
  return convexFrameStorage.getStore();
}

export function getCurrentComponentPath(): string {
  return (
    convexFrameStorage.getStore()?.execCtx?.componentPath ?? ROOT_COMPONENT_PATH
  );
}

export function findNestedLock(
  transactionManager: unknown,
  activeOnly = false,
): NestedLock | null {
  const start = convexFrameStorage.getStore()?.nestedTx;
  for (let lock = start; lock !== undefined; lock = lock.parent) {
    if (lock.transactionManager === transactionManager) {
      if (activeOnly && !lock.transactionActive) {
        return null;
      }
      return lock;
    }
  }
  return null;
}

export function findActiveNestedLock(
  transactionManager: unknown,
): NestedLock | null {
  return findNestedLock(transactionManager, true);
}

const readGlobalDate = (): DateConstructor => globalThis.Date;
const readGlobalSetTimeout = (): typeof globalThis.setTimeout =>
  globalThis.setTimeout;
const readGlobalClearTimeout = (): typeof globalThis.clearTimeout =>
  globalThis.clearTimeout;

function readBaseGlobal<T>(idx: number, fallback: () => T): T {
  const reader = isolationState.baseGlobalReaders[idx];
  const expectedGet = isolationState.installedGetters[idx];
  if (
    reader !== undefined &&
    expectedGet !== undefined &&
    lookupGetter !== undefined &&
    lookupGetter.call(globalThis, PATCHABLE_GLOBALS[idx]!) === expectedGet
  ) {
    return reader() as T;
  }
  return convexFrameStorage.exit(fallback);
}

export function virtualNow(convexGlobal: { _clockOffsetMs: number }): number {
  const offset = convexGlobal._clockOffsetMs;
  const BaseDate = readBaseGlobal(DATE_GLOBAL_IDX, readGlobalDate);
  return RawMath.trunc(BaseDate.now() + offset);
}

export function frameworkGetSetTimeout(): typeof globalThis.setTimeout {
  return readBaseGlobal(SET_TIMEOUT_GLOBAL_IDX, readGlobalSetTimeout);
}

export function frameworkGetClearTimeout(): typeof globalThis.clearTimeout {
  return readBaseGlobal(CLEAR_TIMEOUT_GLOBAL_IDX, readGlobalClearTimeout);
}

export function frameworkBaseDate(): DateConstructor {
  return readBaseGlobal(DATE_GLOBAL_IDX, readGlobalDate);
}

function createDisallowedInTransaction(
  name: string,
): (...args: unknown[]) => never {
  return () => {
    throw new Error(
      `\`${name}\` is not supported in Convex queries or mutations. ` +
        `Move this code to an action; a mutation can start one with ` +
        `\`ctx.scheduler.runAfter(0, ...)\`.`,
    );
  };
}

const DISALLOWED_FETCH = createDisallowedInTransaction("fetch");
const DISALLOWED_SET_TIMEOUT = createDisallowedInTransaction("setTimeout");
const DISALLOWED_CLEAR_TIMEOUT = createDisallowedInTransaction("clearTimeout");
const DISALLOWED_SET_INTERVAL = createDisallowedInTransaction("setInterval");
const DISALLOWED_CLEAR_INTERVAL =
  createDisallowedInTransaction("clearInterval");

export const EMPTY_GLOBAL_OVERRIDES: Record<string, unknown> = Object.freeze(
  {},
);

const virtualDateCache = new WeakMap<DateConstructor, DateConstructor>();
const virtualDateProxies = new WeakSet<object>();
let lastBaseDate: DateConstructor | null = null;
let lastVirtualDate: DateConstructor | null = null;
let lastTxOverrides: Record<string, unknown> | null = null;
let lastActionOverrides: Record<string, unknown> | null = null;

function resolveVirtualTime(BaseDate: DateConstructor): number | null {
  const frame = convexFrameStorage.getStore();
  if (frame?.txTime !== undefined) {
    return frame.txTime;
  }
  if (frame !== undefined && frame.convexGlobal._clockOffsetMs !== 0) {
    return RawMath.trunc(BaseDate.now() + frame.convexGlobal._clockOffsetMs);
  }
  return null;
}

export function getVirtualDate(BaseDate: DateConstructor): DateConstructor {
  if (BaseDate === lastBaseDate) {
    return lastVirtualDate!;
  }
  if (virtualDateProxies.has(BaseDate)) {
    return BaseDate;
  }
  let proxy = virtualDateCache.get(BaseDate);
  if (proxy === undefined) {
    const virtualNowFn = (): number =>
      resolveVirtualTime(BaseDate) ?? BaseDate.now();

    proxy = new Proxy(BaseDate, {
      get(target, property, receiver) {
        if (property === "now") {
          return virtualNowFn;
        }
        return Reflect.get(target, property, receiver);
      },
      construct(target, args, newTarget) {
        if (args.length === 0) {
          const ts = resolveVirtualTime(BaseDate);
          if (ts !== null) {
            return Reflect.construct(target, [ts], newTarget);
          }
        }
        return Reflect.construct(target, args, newTarget);
      },
      apply(target, thisArg, args) {
        const ts = resolveVirtualTime(BaseDate);
        if (ts !== null) {
          return new BaseDate(ts).toString();
        }
        return Reflect.apply(target, thisArg, args);
      },
    });

    virtualDateProxies.add(proxy);
    virtualDateCache.set(BaseDate, proxy);
  }
  lastBaseDate = BaseDate;
  lastVirtualDate = proxy;
  lastTxOverrides = {
    Date: proxy,
    fetch: DISALLOWED_FETCH,
    setTimeout: DISALLOWED_SET_TIMEOUT,
    clearTimeout: DISALLOWED_CLEAR_TIMEOUT,
    setInterval: DISALLOWED_SET_INTERVAL,
    clearInterval: DISALLOWED_CLEAR_INTERVAL,
  };
  lastActionOverrides = {
    Date: proxy,
  };
  return proxy;
}

export function createTransactionGlobalOverrides(): Record<string, unknown> {
  const BaseDate = frameworkBaseDate();
  if (BaseDate === lastBaseDate && lastTxOverrides !== null) {
    return lastTxOverrides;
  }
  const vDate = getVirtualDate(BaseDate);
  if (BaseDate === lastBaseDate && lastTxOverrides !== null) {
    return lastTxOverrides;
  }
  return {
    Date: vDate,
    fetch: DISALLOWED_FETCH,
    setTimeout: DISALLOWED_SET_TIMEOUT,
    clearTimeout: DISALLOWED_CLEAR_TIMEOUT,
    setInterval: DISALLOWED_SET_INTERVAL,
    clearInterval: DISALLOWED_CLEAR_INTERVAL,
  };
}

export function createActionGlobalOverrides(): Record<string, unknown> {
  const BaseDate = frameworkBaseDate();
  if (BaseDate === lastBaseDate && lastActionOverrides !== null) {
    return lastActionOverrides;
  }
  const vDate = getVirtualDate(BaseDate);
  if (BaseDate === lastBaseDate && lastActionOverrides !== null) {
    return lastActionOverrides;
  }
  return {
    Date: vDate,
  };
}

export function installGlobalProxies(): void {
  const g = globalThis as Record<string, unknown>;
  const {
    installedGetters,
    installedSetters,
    baseGlobalReaders,
    globalProxySetters,
    overriddenGlobalRefCounts,
  } = isolationState;

  for (let idx = 0; idx < PATCHABLE_GLOBALS.length; idx++) {
    const bit = 1 << idx;
    if ((isolationState.nonConfigurableMask & bit) !== 0) {
      continue;
    }
    const key = PATCHABLE_GLOBALS[idx]!;
    const expectedGet = installedGetters[idx];
    if (
      expectedGet !== undefined &&
      lookupGetter !== undefined &&
      lookupSetter !== undefined &&
      lookupGetter.call(g, key) === expectedGet &&
      lookupSetter.call(g, key) === installedSetters[idx]
    ) {
      continue;
    }

    const descriptor = Object.getOwnPropertyDescriptor(g, key);
    if (
      expectedGet !== undefined &&
      descriptor !== undefined &&
      descriptor.get === expectedGet &&
      descriptor.set === installedSetters[idx]
    ) {
      continue;
    }
    if (descriptor === undefined) {
      if (!(key in g)) {
        installedGetters[idx] = undefined;
        installedSetters[idx] = undefined;
        baseGlobalReaders[idx] = undefined;
        continue;
      }
    } else {
      const installedSetter =
        descriptor.get !== undefined
          ? globalProxySetters.get(descriptor.get)
          : undefined;
      if (installedSetter !== undefined && installedSetter === descriptor.set) {
        installedGetters[idx] = descriptor.get;
        installedSetters[idx] = installedSetter;
        baseGlobalReaders[idx] = (
          descriptor.get as unknown as Record<
            symbol,
            (() => unknown) | undefined
          >
        )[PROXY_BASE_READER_SYMBOL];
        continue;
      }
      if (descriptor.configurable === false) {
        isolationState.nonConfigurableMask |= bit;
        installedGetters[idx] = undefined;
        installedSetters[idx] = undefined;
        baseGlobalReaders[idx] = undefined;
        continue;
      }
    }

    let originalDescriptor = descriptor;
    for (
      let prototype = Object.getPrototypeOf(g);
      !originalDescriptor && prototype;
      prototype = Object.getPrototypeOf(prototype)
    ) {
      originalDescriptor = Object.getOwnPropertyDescriptor(prototype, key);
    }
    if (!originalDescriptor) continue;

    let defaultDescriptor = originalDescriptor;
    let hasValue = "value" in defaultDescriptor;
    const readBase = hasValue ? () => defaultDescriptor.value : undefined;

    const get = () => {
      if ((isolationState.overriddenGlobalsMask & bit) !== 0) {
        const frame = convexFrameStorage.getStore();
        if (frame !== undefined) {
          const owner = frame.overrideOwner ?? frame;
          const overrides = owner.globalOverrides;
          if (overrides !== undefined && key in overrides) {
            return overrides[key];
          }
        }
      }
      if (hasValue) {
        return defaultDescriptor.value;
      }
      const value = defaultDescriptor.get?.call(g);
      const currentDesc = Object.getOwnPropertyDescriptor(g, key);
      if (currentDesc !== undefined && "value" in currentDesc) {
        defaultDescriptor = currentDesc;
        hasValue = true;
        if (currentDesc.configurable !== false) {
          try {
            Object.defineProperty(g, key, {
              get,
              set,
              configurable: true,
              enumerable: currentDesc.enumerable ?? false,
            });
          } catch {}
        }
      }
      return value;
    };

    const set = (value: unknown) => {
      const frame = convexFrameStorage.getStore();
      const owner =
        frame !== undefined ? (frame.overrideOwner ?? frame) : undefined;
      if (owner !== undefined && owner.globalOverrides !== undefined) {
        if (owner.overridesShared) {
          const copy = { ...owner.globalOverrides };
          owner.globalOverrides = copy;
          owner.overridesShared = false;
        }
        owner.globalOverrides[key] = value;
        if ((owner.overriddenBits & bit) === 0) {
          owner.overriddenBits |= bit;
          if (overriddenGlobalRefCounts[idx] === 0) {
            isolationState.overriddenGlobalsMask |= bit;
          }
          overriddenGlobalRefCounts[idx] = overriddenGlobalRefCounts[idx]! + 1;
        }
      } else if (hasValue && defaultDescriptor.writable) {
        defaultDescriptor.value = value;
      } else if (defaultDescriptor.set) {
        defaultDescriptor.set.call(g, value);
      } else {
        throw new TypeError(`Cannot assign to read only global '${key}'`);
      }
    };

    try {
      Object.defineProperty(g, key, {
        get,
        set,
        configurable: true,
        enumerable: descriptor?.enumerable ?? false,
      });
      globalProxySetters.set(get, set);
      if (readBase !== undefined) {
        (
          get as unknown as Record<symbol, (() => unknown) | undefined>
        )[PROXY_BASE_READER_SYMBOL] = readBase;
      }
      installedGetters[idx] = get;
      installedSetters[idx] = set;
      baseGlobalReaders[idx] = readBase;
    } catch {
      installedGetters[idx] = undefined;
      installedSetters[idx] = undefined;
      baseGlobalReaders[idx] = undefined;
    }
  }
}

function retainKnownOverrideBits(bits: number): number {
  if (bits === 0) return 0;
  const refCounts = isolationState.overriddenGlobalRefCounts;
  if (bits === TX_OVERRIDE_BITS) {
    isolationState.overriddenGlobalsMask |= TX_OVERRIDE_BITS;
    refCounts[0] = refCounts[0]! + 1;
    refCounts[1] = refCounts[1]! + 1;
    refCounts[2] = refCounts[2]! + 1;
    refCounts[3] = refCounts[3]! + 1;
    refCounts[4] = refCounts[4]! + 1;
    refCounts[5] = refCounts[5]! + 1;
    return bits;
  }
  if (bits === ACTION_OVERRIDE_BITS) {
    isolationState.overriddenGlobalsMask |= ACTION_OVERRIDE_BITS;
    refCounts[5] = refCounts[5]! + 1;
    return bits;
  }
  let remaining = bits;
  for (let idx = 0; remaining !== 0; idx++, remaining >>>= 1) {
    if ((remaining & 1) !== 0) {
      if (refCounts[idx] === 0) {
        isolationState.overriddenGlobalsMask |= 1 << idx;
      }
      refCounts[idx] = refCounts[idx]! + 1;
    }
  }
  return bits;
}

function releaseFrameOverrides(frame: ConvexFrame): void {
  frame.globalOverrides = undefined;
  frame.overridesShared = false;
  let bits = frame.overriddenBits;
  if (bits === 0) return;
  frame.overriddenBits = 0;
  const refCounts = isolationState.overriddenGlobalRefCounts;
  if (bits === TX_OVERRIDE_BITS) {
    let clearMask = 0;
    for (let idx = 0; idx < 6; idx++) {
      const next = refCounts[idx]! - 1;
      refCounts[idx] = next;
      if (next === 0) {
        clearMask |= 1 << idx;
      }
    }
    if (clearMask !== 0) {
      isolationState.overriddenGlobalsMask &= ~clearMask;
    }
    return;
  }
  if (bits === ACTION_OVERRIDE_BITS) {
    const next = refCounts[5]! - 1;
    refCounts[5] = next;
    if (next === 0) {
      isolationState.overriddenGlobalsMask &= ~ACTION_OVERRIDE_BITS;
    }
    return;
  }
  for (let idx = 0; bits !== 0; idx++, bits >>>= 1) {
    if ((bits & 1) !== 0) {
      const next = refCounts[idx]! - 1;
      refCounts[idx] = next;
      if (next === 0) {
        isolationState.overriddenGlobalsMask &= ~(1 << idx);
      }
    }
  }
}

export async function runInUdfFrame<T>(
  options: {
    convexGlobal: ConvexGlobal;
    nestedTx: NestedLock | undefined;
    execCtx: ExecutionContext;
    reqMeta: RequestMetadataFake;
    auth: AuthFake;
    globalOverrides: Record<string, unknown>;
    overridesShared?: boolean;
    knownOverrideBits: number;
    txTime: number | undefined;
    isNested: boolean;
    scheduledJobEpoch?: number;
  },
  fn: () => Promise<T> | T,
): Promise<T> {
  if (options.execCtx.depth === 0 || !options.isNested) {
    installGlobalProxies();
  }
  const current = convexFrameStorage.getStore();
  const sameGlobal = current?.convexGlobal === options.convexGlobal;
  const initialBits = retainKnownOverrideBits(options.knownOverrideBits);
  const frame: ConvexFrame = {
    convexGlobal: options.convexGlobal,
    nestedTx: options.nestedTx,
    execCtx: options.execCtx,
    reqMeta: options.reqMeta,
    auth: options.auth,
    globalOverrides: options.globalOverrides,
    overridesShared: options.overridesShared === true,
    overrideOwner: undefined,
    overriddenBits: initialBits,
    txTime: options.txTime,
    profileSession: sameGlobal ? current?.profileSession : undefined,
    scheduledJobEpoch:
      options.scheduledJobEpoch !== undefined
        ? options.scheduledJobEpoch
        : sameGlobal
          ? current?.scheduledJobEpoch
          : undefined,
  };
  try {
    return await convexFrameStorage.run(frame, fn);
  } finally {
    releaseFrameOverrides(frame);
  }
}

export function runWithConvexGlobal<T>(
  convexGlobal: ConvexGlobal,
  fn: () => T,
): T {
  const current = convexFrameStorage.getStore();
  if (current !== undefined && current.convexGlobal === convexGlobal) {
    return fn();
  }
  const frame: ConvexFrame = {
    convexGlobal,
    nestedTx: current?.nestedTx,
    execCtx: undefined,
    reqMeta: undefined,
    auth: undefined,
    globalOverrides: undefined,
    overridesShared: false,
    overrideOwner: undefined,
    overriddenBits: 0,
    txTime: undefined,
    profileSession: undefined,
    scheduledJobEpoch: undefined,
  };
  return convexFrameStorage.run(frame, fn);
}

export function runWithProfileSession<T>(
  convexGlobal: ConvexGlobal,
  session: ProfileSession,
  fn: () => Promise<T>,
): Promise<T> {
  const current = convexFrameStorage.getStore();
  const sameGlobal = current?.convexGlobal === convexGlobal;
  const overrideOwner =
    sameGlobal && current !== undefined
      ? (current.overrideOwner ?? current)
      : undefined;
  const frame: ConvexFrame = {
    convexGlobal,
    nestedTx: current?.nestedTx,
    execCtx: sameGlobal ? current?.execCtx : undefined,
    reqMeta: sameGlobal ? current?.reqMeta : undefined,
    auth: sameGlobal ? current?.auth : undefined,
    globalOverrides: undefined,
    overridesShared: false,
    overrideOwner,
    overriddenBits: 0,
    txTime: sameGlobal ? current?.txTime : undefined,
    profileSession: session,
    scheduledJobEpoch: sameGlobal ? current?.scheduledJobEpoch : undefined,
  };
  return convexFrameStorage.run(frame, fn);
}

function isStockConvexTestProxy(candidate: object): boolean {
  const desc = Object.getOwnPropertyDescriptor(candidate, "syscall");
  if (
    desc !== undefined &&
    typeof desc.get === "function" &&
    desc.set === undefined
  ) {
    try {
      const src = Function.prototype.toString.call(desc.get);
      if (src.includes("getConvexGlobal().syscall")) {
        return true;
      }
    } catch {}
  }
  return false;
}

function isUserWrappedConvex(candidate: unknown): boolean {
  if (candidate === null || typeof candidate !== "object") {
    return false;
  }
  if (isStockConvexTestProxy(candidate)) {
    return false;
  }
  const obj = candidate as {
    jsSyscall?: unknown;
    syscall?: unknown;
    asyncSyscall?: unknown;
  };
  let sc: unknown;
  let asc: unknown;
  let jsc: unknown;
  try {
    sc = obj.syscall;
    asc = obj.asyncSyscall;
    jsc = obj.jsSyscall;
  } catch {
    return false;
  }
  if (
    jsc === isolationState.dispatchJsSyscall ||
    sc === isolationState.dispatchSyscall ||
    asc === isolationState.dispatchAsyncSyscall
  ) {
    return true;
  }
  return (
    isolationState.proxyInstalled &&
    (typeof sc === "function" ||
      typeof asc === "function" ||
      typeof jsc === "function")
  );
}

function reconcileConvexProxy(checkMutations: boolean): boolean {
  const g = globalThis as { Convex?: unknown };
  const current = g.Convex;
  const singleton = isolationState.convexProxySingleton;
  if (current === singleton) {
    isolationState.proxyInstalled = true;
    if (!checkMutations) return false;
    return (
      singleton.syscall !== isolationState.dispatchSyscall ||
      singleton.asyncSyscall !== isolationState.dispatchAsyncSyscall ||
      singleton.jsSyscall !== isolationState.dispatchJsSyscall
    );
  }
  if (current !== undefined && current !== null && typeof current === "object") {
    if (isUserWrappedConvex(current)) {
      if (!checkMutations) {
        installGlobalProxies();
      }
      return true;
    }
    isolationState.previousConvexGlobal = current as ForeignConvexGlobal;
  }
  installGlobalProxies();
  g.Convex = singleton;
  isolationState.proxyInstalled = true;
  return false;
}

export function checkConvexProxyForUdf(): boolean {
  return reconcileConvexProxy(true);
}

export function ensureGlobalProxy(): void {
  reconcileConvexProxy(false);
}
