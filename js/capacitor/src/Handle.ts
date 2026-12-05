import type {
  CachedMedia,
  CacheEvent,
  DownloadPriority,
  EventType,
  HandleState,
  HandleStatus,
  RevalidateResult,
  SubscribeOptions,
} from './definitions';
import { asError, silentLog, type Log } from './logging';
import { LogEvent } from './log-vocabulary';

// ─── Handle for media-cache-capacitor ──────────────────────────────────────
//
// Mirrors the canonical `Handle` from `js/core` and
// its Swift / Kotlin / RN / Flutter twins. Same throttling semantics
// (leading/trailing, ORed time/percent/byte gates), same terminal-event
// teardown rules - Configurator snippets and cross-platform tests
// compare without translation.
//
// Both engines return this class from `cache.get(...)`. What differs between
// them - how a fetch is cancelled, reprioritised, and how cache events arrive -
// comes in through `HandleInit`. Per-key filtering happens here: both event
// channels deliver cache-level events, and the handle keeps its own key's.

const TERMINAL_EVENTS: ReadonlySet<string> = new Set<string>([
  'downloadCompleted',
  'downloadFailed',
  'downloadCancelled',
]);

/** @internal */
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

/** What an engine hands a {@link Handle}. @internal */
export interface HandleInit {
  /** The owning cache's logger. Optional so test doubles can omit it. */
  log?: Log;
  url: string;
  cacheKey: string;
  promise: Promise<CachedMedia | null>;
  /**
   * Withdraw this handle's caller from its fetch. A download that other
   * handles on the same key are still waiting for must keep going.
   */
  cancelFetch: () => Promise<void>;
  /** Reprioritise the in-flight download. */
  setPriority: (priority: DownloadPriority) => Promise<void>;
  /**
   * Subscribe to one cache-level event type. Resolves once the subscription is
   * live - on the native engine that takes a bridge round-trip - with its
   * remover.
   */
  subscribe: (
    eventType: EventType,
    cb: (event: CacheEvent) => void,
  ) => Promise<{ remove: () => Promise<void> }>;
  /**
   * Retune the producer cadence for this handle's key when a
   * `handle.on(type, …, { everyMs })` subscription asks for a specific rate
   * (progress events only; a no-op otherwise). Returns a disposer that relaxes
   * the producer on unsubscribe. Owned by the cache so the ref-count / min
   * aggregation is shared across every handle + cache-level subscriber of the
   * same cache (design §10).
   */
  registerCadence: (eventType: EventType, everyMs: number | undefined) => () => void;
  /** `cache.revalidate()` for this handle's key. */
  revalidate: (options?: { force?: boolean }) => Promise<RevalidateResult>;
}

/**
 * Awaitable + observable handle returned by `cache.get(url)`. Implements
 * `PromiseLike<CachedMedia | null>` so callers can `await cache.get(url)`
 * directly; richer consumers use `.on(...)`, `.onChange(...)`, `.cancel()`,
 * `.setPriority(...)`, `.state`, etc.
 */
export class Handle implements PromiseLike<CachedMedia | null> {
  readonly url: string;
  readonly cacheKey: string;

  /**
   * The promise actually exposed via {@link then} - a race between the
   * engine's fetch and a cancellation deferred that is resolved by
   * {@link cancel}. Cancelling a download is best-effort on every engine
   * (Android can finish the underlying socket anyway, iOS can take a few
   * hundred ms to surface URLSession cancellation), so without the race
   * `await handle` after `handle.cancel()` could block until the engine
   * caught up. The deferred always wins on cancel and resolves to `null`,
   * mirroring the soft-miss shape so callers branch on
   * `handle.status === 'cancelled'` rather than the resolved value.
   */
  private _promise: Promise<CachedMedia | null>;
  private _resolveCancelled: (() => void) | null = null;
  private _cancelFetch: HandleInit['cancelFetch'];
  private _setPriority: HandleInit['setPriority'];
  private _subscribe: HandleInit['subscribe'];
  private _registerCadence: HandleInit['registerCadence'];
  private _revalidate: HandleInit['revalidate'];

  private _state: HandleState = {
    status: 'idle',
    entry: null,
    src: null,
    error: null,
    version: 0,
  };
  private _changeListeners = new Set<(state: HandleState) => void>();
  private _cancelled = false;
  /** Silent under a partial test double that supplied no logger. */
  private _log: Log = silentLog;

  /** @internal Built by the cache; apps receive a handle rather than constructing one. */
  constructor(init: HandleInit) {
    // Callers pass these around detached - `cancelRef.current = handle.cancel`,
    // `onClick={handle.cancel}` - which the JS core's handle, built from
    // closures, allows. Unbound, `this` is lost and the call throws.
    this.cancel = this.cancel.bind(this);
    this.setPriority = this.setPriority.bind(this);
    this.revalidate = this.revalidate.bind(this);
    this.onChange = this.onChange.bind(this);
    this.on = this.on.bind(this);
    this.once = this.once.bind(this);
    this.src = this.src.bind(this);
    this.entry = this.entry.bind(this);

    if (init.log) this._log = init.log;
    this.url = init.url;
    this.cacheKey = init.cacheKey;
    this._cancelFetch = init.cancelFetch;
    this._setPriority = init.setPriority;
    this._subscribe = init.subscribe;
    this._registerCadence = init.registerCadence;
    this._revalidate = init.revalidate;

    const cancelDeferred = new Promise<CachedMedia | null>((resolve) => {
      this._resolveCancelled = () => resolve(null);
    });
    this._promise = Promise.race([init.promise, cancelDeferred]);
    // Swallow the fetch's unhandled-rejection if cancel() wins the race -
    // consumers observe failures via handle.error / state.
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
          // cache-only misses, reject with the engine's error and land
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
   * `get()` calls for one key share a single transfer, so closing one screen
   * must not abandon the same asset for the rest of the UI. Use
   * `cache.cancelDownload(cacheKey)` to stop a download regardless of who is waiting.
   */
  cancel(): void {
    if (this._cancelled) return;
    this._cancelled = true;
    void this._cancelFetch()
      .catch((error: unknown) => {
        // The handle is cancelled from the caller's point of view either way -
        // most of these are a download that finalised first. Worth a line for
        // the case where it is not, and bytes keep arriving after a cancel.
        this._log.debug(LogEvent.bridgeCallFailed, {
          method: 'cancelDownload',
          cacheKey: this.cacheKey,
          error: asError(error),
        });
      });
    this._settleCancelled();
  }

  /**
   * Settle a still-loading handle as cancelled without touching the download.
   * For the cache's `cancelDownload(cacheKey)`, which stops the download itself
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

  /** Reprioritise an in-flight download. No-op once it has finished. */
  setPriority(priority: DownloadPriority): void {
    void this._setPriority(priority).catch((error: unknown) => {
      // Priority is advisory, so the download continues at its old one. The
      // symptom - a "high" request that never overtakes anything - is
      // otherwise invisible.
      this._log.debug(LogEvent.bridgeCallFailed, {
        method: 'setPriority',
        cacheKey: this.cacheKey,
        error: asError(error),
      });
    });
  }

  /**
   * Fetch the latest version of this handle's entry now, once its own request
   * has settled - see `MediaCache.revalidate`. `src` is not swapped: it keeps
   * pointing at what this handle resolved.
   */
  async revalidate(options?: { force?: boolean }): Promise<RevalidateResult> {
    await this._promise.then(
      () => {},
      () => {},
    );
    return this._revalidate(options);
  }

  // ─── Per-handle event subscription ──────────────────────────────────────

  /**
   * Per-key event subscription with throttling. Filters cache-level
   * events down to this handle's `cacheKey`. Listeners registered for
   * terminal events (`downloadCompleted` / `downloadFailed` /
   * `downloadCancelled`) are torn down right after they fire so
   * short-lived handles don't accumulate dead subscribers on the
   * cache-level event channel.
   *
   * Returns a synchronous unsubscribe - the underlying removal is async
   * and runs in the background.
   */
  on(
    eventType: EventType,
    listener: (event: CacheEvent) => void,
    options?: SubscribeOptions,
  ): () => void {
    const throttled = makeThrottled(listener, options);

    let removed = false;
    let listenerHandle: { remove: () => Promise<void> } | null = null;
    const wrapped = (event: CacheEvent) => {
      if (event.cacheKey !== this.cacheKey) return;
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
          cacheKey: this.cacheKey,
          error: asError(error),
        });
      }
    }
  }
}
