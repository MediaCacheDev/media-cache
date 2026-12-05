import type {
  CachedMedia,
  CacheEntry,
  CacheEvent,
  DownloadPriority,
  EventType,
  GetOptions,
  MediaCacheNativeModule,
  RevalidateResult,
} from './types';
import { asError, silentLog, type Log } from './logging';
import { LogEvent } from './log-vocabulary';
import { heldBodyTokenOf } from './jsi-bridge';

// ─── Public Handle types ───────────────────────────────────────────────────
//
// Mirrors the canonical `Handle` shape from
// `js/core/src/types.ts` - RN gets the same JS surface
// (awaitable + `on`/`once`/`onChange`/`cancel`/`setPriority` + live state)
// on top of the existing native bridge. Native parity matrix lives in
// `MediaCacheKit/Sources/MediaCacheKit/Handle.swift` (Swift) and
// `media-cache-android/src/main/java/dev/mediacache/Handle.kt` (Kotlin).

/**
 * Lifecycle status for a {@link Handle}. Mirrors `HandleStatus` on
 * every other binding - same five states, same meaning, so Configurator
 * snippets and cross-platform tests can compare without translation.
 */
export type HandleStatus =
  | 'idle'
  | 'loading'
  | 'cached'
  | 'failed'
  | 'cancelled';

/** Live, observable snapshot of a {@link Handle}. */
export interface HandleState {
  status: HandleStatus;
  /** The handle's resolved cache key - the same as {@link Handle.cacheKey}. */
  cacheKey: string;
  /** Final entry once `status === 'cached'`; otherwise `null`. */
  entry: CachedMedia | null;
  /** Convenience alias for `entry?.src`. */
  src: string | null;
  /** Last error if the request failed; cleared on success / retry. */
  error: Error | null;
  /**
   * Monotonic counter incremented on every observable transition.
   * Lets consumers (e.g. React `useSyncExternalStore`) skip stale
   * snapshots without comparing field-by-field.
   */
  version: number;
}

/**
 * Throttling rules for `Handle.on(...)`. ORed gates - any single rule
 * advancing is enough to deliver. Terminal events
 * (`downloadCompleted` / `downloadFailed` / `downloadCancelled`)
 * bypass throttling so consumers never miss the final signal.
 */
export interface SubscribeOptions {
  /** Minimum milliseconds between deliveries. `0` = unthrottled. */
  everyMs?: number;
  /** Minimum percent advance between deliveries. `0` = unthrottled. */
  deltaPercent?: number;
  /** Minimum byte advance between deliveries. `0` = unthrottled. */
  deltaBytes?: number;
  /** Deliver the first event for free (default `true`). */
  leading?: boolean;
  /** Always deliver the final terminal event (default `true`). */
  trailing?: boolean;
}

const TERMINAL_EVENTS: ReadonlySet<EventType> = new Set<EventType>([
  'downloadCompleted',
  'downloadFailed',
  'downloadCancelled',
]);

const PRIORITY_MAP: Record<DownloadPriority, number> = {
  high: 0,
  normal: 1,
  low: 2,
  background: 3,
};

/**
 * Wrap a user listener with throttling rules. Mirrors the canonical
 * implementation in `js/core/src/handle.ts` so
 * RN's behaviour (leading/trailing semantics, byte/percent/time gates,
 * terminal-event bypass) is identical bit-for-bit.
 */
export function makeThrottled(
  listener: (event: CacheEvent) => void,
  opts: SubscribeOptions | undefined,
): (event: CacheEvent) => void {
  const everyMs = opts?.everyMs ?? 0;
  const deltaPercent = opts?.deltaPercent ?? 0;
  const deltaBytes = opts?.deltaBytes ?? 0;
  const leading = opts?.leading !== false;
  const trailing = opts?.trailing !== false;

  if (everyMs <= 0 && deltaPercent <= 0 && deltaBytes <= 0) return listener;

  let lastAt = 0;
  let lastPercent = -Infinity;
  let lastBytes = -Infinity;
  let firstSeen = false;

  return (event: CacheEvent) => {
    if (trailing && TERMINAL_EVENTS.has(event.type)) {
      listener(event);
      return;
    }

    const now = Date.now();
    if (!firstSeen) {
      firstSeen = true;
      if (leading) {
        lastAt = now;
        if (event.type === 'downloadProgress') {
          lastPercent = event.percent ?? lastPercent;
          lastBytes = event.bytesReceived ?? lastBytes;
        }
        listener(event);
        return;
      }
    }

    let allow = false;
    if (everyMs > 0 && now - lastAt >= everyMs) allow = true;
    if (!allow && event.type === 'downloadProgress') {
      const pct = event.percent;
      const bytes = event.bytesReceived ?? 0;
      if (deltaPercent > 0 && pct - lastPercent >= deltaPercent) allow = true;
      if (deltaBytes > 0 && bytes - lastBytes >= deltaBytes) allow = true;
    }
    if (!allow) return;

    lastAt = now;
    if (event.type === 'downloadProgress') {
      lastPercent = event.percent ?? lastPercent;
      lastBytes = event.bytesReceived ?? lastBytes;
    }
    listener(event);
  };
}

interface HandleInit {
  cache: {
    instanceId: number;
    nm: MediaCacheNativeModule;
    /**
     * Subscribe to one event type on this handle's key. Returns an
     * unsubscribe function. Implemented by `MediaCache.onForCacheKey` so we don't
     * reach into the native module directly from here - and so the fallback
     * for native binaries without a keyed bridge method lives in one place.
     *
     * The callback still only ever sees this key's events: `MediaCacheEvent`
     * is one shared emitter, so `MediaCache` filters the payload regardless of
     * how narrowly the native subscription registered.
     */
    subscribe: (
      type: EventType,
      cb: (event: CacheEvent) => void,
    ) => () => void;
    /**
     * Retune the native producer cadence for this handle's key when a
     * `handle.on(type, …, { everyMs })` subscription asks for a specific rate
     * (progress events only; a no-op otherwise). Returns a disposer that
     * relaxes the producer on unsubscribe. Implemented by `MediaCache` so the
     * ref-count / min aggregation is shared across all handles + `cache.on`.
     */
    registerCadence: (type: EventType, everyMs: number | undefined) => () => void;
    /** `cache.revalidate()` for this handle's key. */
    revalidate: (options?: { force?: boolean }) => Promise<RevalidateResult>;
    /** The owning cache's logger. Optional so test doubles can omit it. */
    log?: Log;
  };
  url: string;
  cacheKey: string;
  options: GetOptions;
  /** Resolves with the `CachedMedia` when the underlying `get()` finishes. */
  promise: Promise<CachedMedia | null>;
  /**
   * Identity of this handle's `get()`, used by `cancel()` so that withdrawing one
   * handle does not abort a download that sibling handles on the same key are
   * still waiting for. Omitted (0) for handles with no fetch of their own.
   */
  requestId?: number;
}

/**
 * The error a cancelled handle rejects with. Named `AbortError`, as the JS
 * core's is, so one `err.name === 'AbortError'` check serves both engines.
 */
function cancelledError(url: string): Error {
  const error = new Error(`get("${url}") was cancelled`);
  error.name = 'AbortError';
  return error;
}

/**
 * Awaitable + observable handle returned by `NativeMediaCache.get(url)`.
 * A `Promise<CachedMedia>` in everything but `instanceof`: it resolves with the
 * entry and rejects when there is none - a failure, a `cache-only` miss, a
 * cancel (an `AbortError`), or a soft miss such as an unresolvable
 * seconds-range window - which is the shared `MediaCache` contract and the JS
 * core's behaviour. The reason is also on {@link status} and {@link error}.
 * Richer consumers use `.on(...)`, `.onChange(...)`, `.cancel()`,
 * `.setPriority(...)`, `.state` etc.
 *
 * Handle-scoped listeners register against the C++ core's per-key listener
 * index via `MediaCache.onForCacheKey`, so the core's `hasListenersFor(type, cacheKey)`
 * gate stays precise: subscribing here does not make sibling downloads
 * produce events. Payloads are still key-filtered on this side because
 * `MediaCacheEvent` is a single shared emitter.
 */
export class Handle implements Promise<CachedMedia> {
  readonly url: string;
  readonly cacheKey: string;
  readonly [Symbol.toStringTag] = 'Promise';

  private _cache: HandleInit['cache'];
  private _options: GetOptions;
  /**
   * The promise actually exposed via {@link then} - a race between the
   * native `cache.get()` promise and a cancellation deferred that is
   * rejected by {@link cancel}. We need this wrapper because the
   * native bridge's `cancelDownload` is best-effort: on Android the
   * underlying socket may finish the download anyway, in which case
   * the native promise still settles successfully, while iOS can take
   * a few hundred ms to surface the URLSession cancellation. Without
   * the race, `await handle` after `handle.cancel()` would block on
   * whichever side is slower - sometimes indefinitely on a paused
   * download. The deferred always wins on cancel.
   */
  private _promise: Promise<CachedMedia>;
  private _rejectCancelled: (() => void) | null = null;

  // Live state. `_state` is the source of truth; `_listeners` get fresh
  // copies on every transition so consumers don't see torn writes.
  private _state: HandleState;
  private _changeListeners = new Set<(state: HandleState) => void>();
  private _cancelled = false;
  private _released = false;
  /** See {@link HandleInit.requestId}. */
  private _requestId: number;

  /** The owning cache's logger, or a silent one under a partial test double. */
  private get log(): Log {
    return this._cache.log ?? silentLog;
  }

  /** @internal Built by the cache; apps receive a handle rather than constructing one. */
  constructor(init: HandleInit) {
    // Callers pass these around detached - `cancelRef.current = handle.cancel`,
    // `onPress={handle.cancel}` - which the JS core's handle, built from
    // closures, allows. Unbound, `this` is lost and the call throws.
    this.cancel = this.cancel.bind(this);
    this.setPriority = this.setPriority.bind(this);
    this.revalidate = this.revalidate.bind(this);
    this.onChange = this.onChange.bind(this);
    this.on = this.on.bind(this);
    this.once = this.once.bind(this);
    this.src = this.src.bind(this);
    this.entry = this.entry.bind(this);
    this.release = this.release.bind(this);

    this._cache = init.cache;
    this.url = init.url;
    this.cacheKey = init.cacheKey;
    this._options = init.options;
    this._requestId = init.requestId ?? 0;
    this._state = {
      status: 'idle',
      cacheKey: init.cacheKey,
      entry: null,
      src: null,
      error: null,
      version: 0,
    };

    const cancelDeferred = new Promise<never>((_, reject) => {
      this._rejectCancelled = () => reject(this._state.error ?? cancelledError(this.url));
    });
    const resolved = init.promise.then((entry) => {
      if (entry) return entry;
      throw new Error(`get("${init.url}") did not resolve to an entry`);
    });
    this._promise = Promise.race([resolved, cancelDeferred]);
    // Nobody has to await a handle - a hook may only use `onChange` - so the
    // rejections are swallowed here, as the JS core does; failures reach
    // everyone else through `status` / `error` and the awaitable itself.
    this._promise.catch(() => {});
    resolved.catch(() => {});

    this._setState({ status: 'loading' });

    void init.promise.then(
      (entry) => {
        if (this._released) this._releaseBody(entry);
        if (this._cancelled) return;
        if (entry) {
          this._setState({
            status: 'cached',
            entry,
            src: entry.src,
          });
        } else {
          // `null` from `cache.get` is a SOFT miss only (e.g. an
          // unresolvable seconds-range window) - hard failures, including
          // cache-only misses, reject with the real native error and land
          // in the rejection branch below. Mirrors the web core's
          // handle null path (settles idle, no synthetic error).
          this._setState({ status: 'idle' });
        }
      },
      (err: Error) => {
        if (this._cancelled) return;
        this._setState({ status: 'failed', error: err });
      },
    );
  }

  // ─── Awaitable ───────────────────────────────────────────────────────────

  then<T1 = CachedMedia, T2 = never>(
    onFulfilled?: ((value: CachedMedia) => T1 | PromiseLike<T1>) | null,
    onRejected?: ((reason: any) => T2 | PromiseLike<T2>) | null,
  ): Promise<T1 | T2> {
    return this._promise.then(onFulfilled, onRejected);
  }

  catch<T = never>(
    onRejected?: ((reason: any) => T | PromiseLike<T>) | null,
  ): Promise<CachedMedia | T> {
    return this._promise.catch(onRejected);
  }

  finally(onFinally?: (() => void) | null): Promise<CachedMedia> {
    return this._promise.finally(onFinally);
  }

  /** Convenience alias for `(await this).src`. */
  async src(): Promise<string> {
    return (await this._promise).src;
  }

  /** Convenience alias for the resolved entry; rejects as the handle does. */
  async entry(): Promise<CachedMedia> {
    return this._promise;
  }

  // ─── Live state ─────────────────────────────────────────────────────────

  get state(): HandleState {
    return this._state;
  }

  get status(): HandleStatus {
    return this._state.status;
  }

  get loading(): boolean {
    return this._state.status === 'loading';
  }

  get error(): Error | null {
    return this._state.error;
  }

  /**
   * Subscribe to state transitions. Fires *immediately* with the
   * current state so consumers don't need to bootstrap separately,
   * then again on every `version` bump. Returns an unsubscribe.
   */
  onChange(listener: (state: HandleState) => void): () => void {
    this._changeListeners.add(listener);
    listener(this._state);
    return () => {
      this._changeListeners.delete(listener);
    };
  }

  // ─── Lifecycle control ──────────────────────────────────────────────────

  /**
   * Cancel this caller's fetch. The handle reports `cancelled` immediately; the
   * *download* stops only if no other caller is still waiting on it - several
   * `get()` calls for one key share a single transfer, so closing one screen must
   * not abandon the same asset for the rest of the UI. Use
   * `cache.cancelDownload(cacheKey)` to stop a download regardless of who is waiting.
   */
  cancel(): void {
    if (this._cancelled) return;
    this._cancelled = true;
    // Subscriber-aware when the native module is new enough to know about
    // request ids; an older one falls back to stopping the whole download, which
    // is what it did before this existed.
    const withdraw = this._cache.nm.cancelDownloadRequest;
    const call = withdraw && this._requestId !== 0
      ? withdraw.call(this._cache.nm, this._cache.instanceId, this.cacheKey, this._requestId)
      : this._cache.nm.cancelDownload(this._cache.instanceId, this.cacheKey);
    // `Promise.resolve` because the rest of this method - the state transition and
    // unblocking `await handle` - must happen even if the bridge hands back
    // something that isn't a promise.
    void Promise.resolve(call)
      .catch((error: unknown) => {
        // The handle is cancelled from the caller's point of view either way -
        // most of these are just a download that finalised first. Worth a line
        // for the case where it isn't, and bytes keep arriving after a cancel.
        this.log.debug(LogEvent.bridgeCallFailed, {
          method: 'cancelDownload',
          cacheKey: this.cacheKey,
          error: asError(error),
        });
      });
    this._settleCancelled();
  }

  /**
   * Settle a still-loading handle as cancelled without touching the download.
   * For the cache's `cancelDownload(cacheKey)`, which stops the download itself and
   * would otherwise leave this handle to report the engine's abort as a failure.
   *
   * @internal
   */
  _markCancelled(): void {
    if (this._cancelled || this._state.status !== 'loading') return;
    this._cancelled = true;
    this._settleCancelled();
  }

  /**
   * Free this handle's body when no file holds it (network-only, or stored by
   * an adapter that keeps no files): its `src` stops loading and its `data()`
   * rejects. Other handles on the key keep theirs. A no-op when `src` is a
   * file. Before the fetch settles, the body is freed as it arrives.
   */
  release(): void {
    this._released = true;
    this._releaseBody(this._state.entry);
  }

  private _releaseBody(entry: CachedMedia | null): void {
    const token = heldBodyTokenOf(entry);
    if (token !== undefined) this._cache.nm.releaseHeldBody?.(token);
  }

  private _settleCancelled(): void {
    this._setState({
      status: 'cancelled',
      error: cancelledError(this.url),
    });
    // Unblock any `await handle` callers - see _promise comment.
    this._rejectCancelled?.();
    this._rejectCancelled = null;
  }

  /**
   * Reprioritise an in-flight download. No-op when the bridge is too
   * old to expose `setPriority` (older builds without the unified
   * Handle API) - calls fall through silently to keep app code
   * forward-compatible.
   */
  setPriority(priority: DownloadPriority): void {
    const fn = this._cache.nm.setPriority;
    if (typeof fn !== 'function') {
      this.log.debug(LogEvent.configOptionDowngraded, {
        field: 'priority',
        reason: 'bridge-too-old',
      });
      return;
    }
    void fn(this._cache.instanceId, this.cacheKey, PRIORITY_MAP[priority])
      .catch((error: unknown) => {
        // Priority is advisory, so the download continues at its old one. The
        // symptom - a "high" request that never overtakes anything - is
        // otherwise invisible.
        this.log.debug(LogEvent.bridgeCallFailed, {
          method: 'setPriority',
          cacheKey: this.cacheKey,
          error: asError(error),
        });
      });
  }

  /**
   * Fetch the latest version of this handle's entry now, once its own request
   * has settled - see {@link MediaCache.revalidate}. Native rewrites the file
   * in place, so `src` stays the same path.
   */
  async revalidate(options?: { force?: boolean }): Promise<RevalidateResult> {
    await this._promise.catch(() => {});
    return this._cache.revalidate(options);
  }

  // ─── Per-handle event subscription ──────────────────────────────────────

  /**
   * Per-key event subscription with throttling. Filters cache-level
   * events down to this handle's `cacheKey`. Listeners registered for
   * terminal events (`downloadCompleted` / `downloadFailed` /
   * `downloadCancelled`) are torn down right after they fire so
   * short-lived handles don't leak listeners.
   */
  on(
    eventType: EventType,
    listener: (event: CacheEvent) => void,
    options?: SubscribeOptions,
  ): () => void {
    const throttled = makeThrottled(listener, options);

    let off: (() => void) | null = null;
    const wrapped = (event: CacheEvent) => {
      if (event.cacheKey !== this.cacheKey) return;
      throttled(event);
      if (TERMINAL_EVENTS.has(event.type) && off) {
        const f = off;
        off = null;
        f();
      }
    };

    off = this._cache.subscribe(eventType, wrapped);
    // Retune the per-key native producer to this subscriber's requested rate
    // (progress events only; no-op otherwise). `throttled` still filters this
    // view on top - the producer just emits at the finest rate any live
    // observer of the key wants, and relaxes when they leave (design §10).
    const offCadence = this._cache.registerCadence(eventType, options?.everyMs);
    return () => {
      const f = off;
      off = null;
      offCadence();
      if (f) f();
    };
  }

  /**
   * Promise-based companion to `on(...)`. Resolves with the next event
   * of the given type for this handle's key, or rejects if `signal`
   * aborts or `timeoutMs` elapses.
   */
  once(
    eventType: EventType,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<CacheEvent> {
    return new Promise<CacheEvent>((resolve, reject) => {
      if (options?.signal?.aborted) {
        reject(new Error('once() aborted'));
        return;
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      const off = this.on(eventType, (event) => {
        cleanup();
        resolve(event);
      });

      const onAbort = () => {
        cleanup();
        reject(new Error('once() aborted'));
      };
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onAbort);
        off();
      };

      options?.signal?.addEventListener('abort', onAbort, { once: true });
      if (options?.timeoutMs && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          cleanup();
          reject(new Error(`once("${eventType}") timed out after ${options.timeoutMs}ms`));
        }, options.timeoutMs);
      }
    });
  }

  // ─── Internal ───────────────────────────────────────────────────────────

  private _setState(patch: Partial<HandleState>): void {
    this._state = {
      ...this._state,
      ...patch,
      version: this._state.version + 1,
    };
    if (this._changeListeners.size === 0) return;
    // Snapshot listeners so a listener that mutates the set
    // (e.g. unsubscribes itself) doesn't reorder the iteration.
    for (const l of [...this._changeListeners]) {
      try {
        l(this._state);
      } catch (error) {
        // Containing the throw keeps one bad subscriber from stopping delivery
        // to the others, but the app still needs to hear about its own bug.
        this.log.error(LogEvent.listenerThrew, {
          event: 'onChange',
          cacheKey: this.cacheKey,
          error: asError(error),
        });
      }
    }
  }
}

/** @internal Used by `MediaCache.get` to construct a Handle. */
export function createHandle(init: HandleInit): Handle {
  return new Handle(init);
}

/** @internal Re-exported for tests so we don't have to expose CacheEntry. */
export type { CacheEntry };
