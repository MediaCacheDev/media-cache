import type { PluginListenerHandle } from '@capacitor/core';

import type {
  CachedMedia,
  CacheEvent,
  EventType,
  GetOptions,
  HandleState,
  HandleStatus,
  MediaCachePlugin,
  SubscribeOptions,
} from './definitions';
import { asError, silentLog, type Log } from './logging';
import { LogEvent } from './log-vocabulary';

// `GetOptions` is referenced via `HandleInit.options` for callers that
// need to re-read the original request options off the handle, but the
// Handle implementation itself never inspects them - keep the type
// import so the public `HandleInit` shape stays inferrable.

// ─── Handle for media-cache-capacitor ──────────────────────────────────────
//
// Mirrors the canonical `Handle` from `js/core` and
// its Swift / Kotlin / RN / Flutter twins. Same throttling semantics
// (leading/trailing, ORed time/percent/byte gates), same terminal-event
// teardown rules - Configurator snippets and cross-platform tests
// compare without translation.
//
// Two design notes specific to Capacitor:
//
//   1. `cache.getLive(...)` returns a Handle (NOT `cache.get(...)` like
//      RN / Swift / Kotlin). The Capacitor binding follows the
//      Promise-based plugin convention; making `cache.get(...)` return
//      a Handle would break every existing caller. `getLive` is the
//      additive opt-in.
//   2. Per-key event filtering is JS-side. The Capacitor event channel
//      delivers cache-level events, and the Handle filters them by
//      `key`. Once the C++ engine's per-key index is wired through the
//      Capacitor bridge (parity with `eventEmitter().onForKey` on
//      Swift/Kotlin), this can upgrade to an O(1) native dispatch
//      without changing the JS API.

const TERMINAL_EVENTS: ReadonlySet<string> = new Set<string>([
  'downloadCompleted',
  'downloadFailed',
  'downloadCancelled',
]);

const PRIORITY_MAP: Record<string, number> = {
  high: 0,
  normal: 1,
  low: 2,
  background: 3,
};

function makeThrottled(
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

export interface HandleInit {
  plugin: MediaCachePlugin;
  cacheId: string;
  /** The owning cache's logger. Optional so test doubles can omit it. */
  log?: Log;
  url: string;
  key: string;
  options: GetOptions;
  promise: Promise<CachedMedia | null>;
  /**
   * Identity of this handle's fetch, used by `cancel()` so that withdrawing one
   * handle does not abort a download that sibling handles on the same key are
   * still waiting for. Omitted (0) for handles with no fetch of their own.
   */
  requestId?: number;
  /**
   * Cache-level event subscription used to drive per-handle listeners
   * on the JS side. Capacitor's plugin event API is async (each
   * subscription is a Promise<PluginListenerHandle>), so we accept it
   * pre-bound to keep the Handle synchronous.
   */
  subscribe: (
    eventType: EventType,
    cb: (event: CacheEvent) => void,
  ) => Promise<PluginListenerHandle>;
  /**
   * Retune the native producer cadence for this handle's key when a
   * `handle.on(type, …, { everyMs })` subscription asks for a specific rate
   * (progress events only; a no-op otherwise). Returns a disposer that relaxes
   * the producer on unsubscribe. Implemented by `getLive` so the ref-count / min
   * aggregation is shared across every handle + cache-level subscriber of the
   * same cache (design §10).
   */
  registerCadence: (eventType: EventType, everyMs: number | undefined) => () => void;
}

/**
 * Awaitable + observable handle returned by `cache.getLive(url)` on
 * Capacitor. Implements `PromiseLike<CachedMedia | null>` so callers
 * can `await cache.getLive(url)` directly; richer consumers use
 * `.on(...)`, `.onChange(...)`, `.cancel()`, `.setPriority(...)`,
 * `.state`, etc.
 *
 * See the file header for the Capacitor-specific design notes.
 */
export class Handle implements PromiseLike<CachedMedia | null> {
  readonly url: string;
  readonly key: string;

  private _plugin: MediaCachePlugin;
  private _cacheId: string;
  /**
   * The promise actually exposed via {@link then} - a race between the
   * native plugin's `get()` promise and a cancellation deferred that is
   * resolved by {@link cancel}. Mirrors the RN Handle: `cancelDownload`
   * is best-effort on both Capacitor backends (Android can finish the
   * underlying socket anyway, iOS can take a few hundred ms to surface
   * URLSession cancellation), so without the race `await handle` after
   * `handle.cancel()` could block until the native side caught up. The
   * deferred always wins on cancel and resolves to `null`, mirroring
   * the cache-only-miss shape so callers branch on `handle.status ===
   * 'cancelled'` rather than the resolved value.
   */
  private _promise: Promise<CachedMedia | null>;
  private _resolveCancelled: (() => void) | null = null;
  private _subscribe: HandleInit['subscribe'];
  private _registerCadence: HandleInit['registerCadence'];

  private _state: HandleState = {
    status: 'idle',
    entry: null,
    src: null,
    error: null,
    version: 0,
  };
  private _changeListeners = new Set<(state: HandleState) => void>();
  private _cancelled = false;
  /** See {@link HandleInit.requestId}. */
  private _requestId: number;
  /** Silent under a partial test double that supplied no logger. */
  private _log: Log = silentLog;

  constructor(init: HandleInit) {
    // Callers pass these around detached - `cancelRef.current = handle.cancel`,
    // `onClick={handle.cancel}` - which the JS core's handle, built from
    // closures, allows. Unbound, `this` is lost and the call throws.
    this.cancel = this.cancel.bind(this);
    this.setPriority = this.setPriority.bind(this);
    this.onChange = this.onChange.bind(this);
    this.on = this.on.bind(this);
    this.once = this.once.bind(this);
    this.src = this.src.bind(this);
    this.entry = this.entry.bind(this);

    this._plugin = init.plugin;
    this._cacheId = init.cacheId;
    if (init.log) this._log = init.log;
    this.url = init.url;
    this.key = init.key;
    this._requestId = init.requestId ?? 0;
    // `init.options` is captured by the caller (`getLive`) for the
    // underlying fetch; the Handle itself doesn't re-read it.
    this._subscribe = init.subscribe;
    this._registerCadence = init.registerCadence;

    const cancelDeferred = new Promise<CachedMedia | null>((resolve) => {
      this._resolveCancelled = () => resolve(null);
    });
    this._promise = Promise.race([init.promise, cancelDeferred]);
    // Swallow the native promise's unhandled-rejection if cancel() wins
    // the race - consumers observe failures via handle.error / state.
    init.promise.catch(() => {});

    this._setState({ status: 'loading' });

    // No event subscription here. `status` is already `loading` and every
    // later transition comes off `init.promise` settling, so holding a handle
    // costs nothing on the event channel. This used to subscribe to
    // `downloadProgress` for every handle purely to keep `bytesReceived` on
    // the state fresh, which satisfied the core's subscriber gate for a
    // high-frequency event the caller had not asked for. The byte counts are
    // gone from `HandleState` (as on the JS core and Swift); progress is an
    // explicit `on()` subscription now.
    void init.promise.then(
      (entry) => {
        if (this._cancelled) return;
        if (entry) {
          this._setState({
            status: 'cached',
            entry: entry as CachedMedia,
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

  // ─── Awaitable ──────────────────────────────────────────────────────────

  then<T1 = CachedMedia | null, T2 = never>(
    onFulfilled?:
      | ((value: CachedMedia | null) => T1 | PromiseLike<T1>)
      | null,
    onRejected?: ((reason: Error) => T2 | PromiseLike<T2>) | null,
  ): PromiseLike<T1 | T2> {
    return this._promise.then(onFulfilled, onRejected);
  }

  /** Convenience alias for `(await this)?.src ?? null`. */
  async src(): Promise<string | null> {
    const e = await this._promise;
    return e?.src ?? null;
  }

  /** Convenience alias for the resolved entry; rejects on failure (including cache-only miss). */
  async entry(): Promise<CachedMedia | null> {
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
   * then again on every transition. Returns an unsubscribe.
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
   * `getLive()` calls for one key share a single transfer, so closing one screen
   * must not abandon the same asset for the rest of the UI. Use
   * `MediaCache.cancelDownload` to stop a download regardless of who is waiting.
   */
  cancel(): void {
    if (this._cancelled) return;
    this._cancelled = true;
    void this._plugin
      .cancelDownload({
        cacheId: this._cacheId,
        key: this.key,
        ...(this._requestId !== 0 ? { requestId: this._requestId } : {}),
      })
      .catch((error: unknown) => {
        // The handle is cancelled from the caller's point of view either way -
        // most of these are a download that finalised first. Worth a line for
        // the case where it is not, and bytes keep arriving after a cancel.
        this._log.debug(LogEvent.bridgeCallFailed, {
          method: 'cancelDownload',
          cacheKey: this.key,
          error: asError(error),
        });
      });
    this._settleCancelled();
  }

  /**
   * Settle a still-loading handle as cancelled without touching the download.
   * For the cache's `cancelDownload({ key })`, which stops the download itself
   * and would otherwise leave this handle to report the engine's abort as a
   * failure.
   *
   * @internal
   */
  _markCancelled(): void {
    if (this._cancelled || this._state.status !== 'loading') return;
    this._cancelled = true;
    this._settleCancelled();
  }

  private _settleCancelled(): void {
    this._setState({
      status: 'cancelled',
      error: new Error('cancelled'),
    });
    // Unblock any `await handle` callers - see _promise comment.
    this._resolveCancelled?.();
    this._resolveCancelled = null;
  }

  /**
   * Reprioritise an in-flight download. No-op when the bridge is too
   * old to expose `setPriority` - calls fall through silently to keep
   * app code forward-compatible.
   */
  setPriority(priority: 'high' | 'normal' | 'low' | 'background'): void {
    const fn = this._plugin.setPriority;
    if (typeof fn !== 'function') {
      this._log.debug(LogEvent.configOptionDowngraded, {
        field: 'priority',
        reason: 'plugin-too-old',
      });
      return;
    }
    void fn({
      cacheId: this._cacheId,
      key: this.key,
      priority: PRIORITY_MAP[priority] ?? 1,
    }).catch((error: unknown) => {
      // Priority is advisory, so the download continues at its old one. The
      // symptom - a "high" request that never overtakes anything - is
      // otherwise invisible.
      this._log.debug(LogEvent.bridgeCallFailed, {
        method: 'setPriority',
        cacheKey: this.key,
        error: asError(error),
      });
    });
  }

  // ─── Per-handle event subscription ──────────────────────────────────────

  /**
   * Per-key event subscription with throttling. Filters cache-level
   * events down to this handle's `key`. Listeners registered for
   * terminal events (`downloadCompleted` / `downloadFailed` /
   * `downloadCancelled`) are torn down right after they fire so
   * short-lived handles don't accumulate dead subscribers on the
   * cache-level event channel.
   *
   * Returns a synchronous unsubscribe - the underlying Capacitor
   * `PluginListenerHandle.remove` is async and runs in the
   * background.
   */
  on(
    eventType: EventType,
    listener: (event: CacheEvent) => void,
    options?: SubscribeOptions,
  ): () => void {
    const throttled = makeThrottled(listener, options);

    let removed = false;
    let listenerHandle: PluginListenerHandle | null = null;
    const wrapped = (event: CacheEvent) => {
      if (event.key !== this.key) return;
      throttled(event);
      if (TERMINAL_EVENTS.has(event.type) && listenerHandle && !removed) {
        removed = true;
        void listenerHandle.remove();
      }
    };

    const handlePromise = this._subscribe(eventType, wrapped);
    void handlePromise.then((h) => {
      if (removed) {
        // Caller already unsubscribed before the listener installed.
        void h.remove();
        return;
      }
      listenerHandle = h;
    });

    // Retune the per-key native producer to this subscriber's requested rate
    // (progress events only; no-op otherwise). `throttled` still filters this
    // view on top - the producer just emits at the finest rate any live
    // observer of the key wants, and relaxes when they leave (design §10).
    const offCadence = this._registerCadence(eventType, options?.everyMs);

    return () => {
      if (removed) return;
      removed = true;
      offCadence();
      if (listenerHandle) {
        void listenerHandle.remove();
        listenerHandle = null;
        return;
      }
      // Listener still attaching - race the install: the `then`
      // above will see `removed === true` and tear it down.
      void handlePromise.then((h) => h.remove()).catch(() => {});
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
    for (const l of [...this._changeListeners]) {
      try {
        l(this._state);
      } catch (error) {
        // Containing the throw keeps one bad subscriber from stopping delivery
        // to the others, but the app still needs to hear about its own bug.
        this._log.error(LogEvent.listenerThrew, {
          event: 'onChange',
          cacheKey: this.key,
          error: asError(error),
        });
      }
    }
  }
}
