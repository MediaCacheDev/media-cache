import { asError } from "./errors.js";
import { silentLog, type Log } from "./logging/index.js";
import type { CacheEvent, CacheEventListener, CacheEventType } from "./types.js";

/**
 * Typed event emitter for cache lifecycle events.
 *
 * Two listener tiers, indexed differently:
 *
 *   • Cache-level   `on(type, fn)`         → `Map<type, Set<fn>>`
 *   • Per-key       `onForCacheKey(type, cacheKey, fn)` → `Map<type, Map<cacheKey, Set<fn>>>`
 *
 * On `emit()` we look up both tiers by hash - no key comparison or filter
 * predicate runs anywhere on the hot path. `hasListenersFor(type, cacheKey)`
 * is the gate producers use to skip event-object allocation when nobody
 * is listening (the common case for high-frequency progress emits).
 *
 * The emitter is synchronous and dependency-free; per-key buckets are
 * eagerly torn down when their last listener unsubscribes so a cache
 * with millions of short-lived handles doesn't accumulate empty `Map`s.
 */
/**
 * Event types whose producer cadence can be retuned by subscriptions (design
 * §10.9). Only the high-frequency, producer-gated progress events qualify;
 * discrete events have no source-side gate to retune and stay JS-filter-only.
 *
 * On this emitter that is `downloadProgress` alone - `cacheProgress` is a
 * StreamHandle event (`StreamEventMap`), retuned in the MSE/stream layer (web)
 * and via the native `cacheProgress` gate (RN), not through `CacheEventEmitter`.
 *
 * That is a real constraint, not an oversight, and it has been tried the other
 * way: `cacheProgress` was briefly added to `CacheEventType` for symmetry with
 * the native `EventType::CacheProgress`. The cadence gate that throttles it
 * lives in `video/stream.ts` and is fed by *handle* subscriptions, so a bus-only
 * subscriber resolved to "emit on every write" - one buffered-range walk per
 * range write, where a handle subscriber asking for 1 Hz paid none. Native can
 * carry it on the bus because its gate and coalescing sit in the C++ core.
 * Before adding a high-frequency type here, give it a gate here.
 */
const CADENCE_TYPES: ReadonlySet<CacheEventType> = new Set<CacheEventType>([
  "downloadProgress",
]);

export class CacheEventEmitter {
  /**
   * Where listener faults are reported. Defaults to silence so the emitter can
   * still be constructed standalone (tests, the stream/MSE emitters) without
   * threading a log through.
   */
  constructor(private readonly log: Log = silentLog) {}

  private cacheLevel = new Map<CacheEventType, Set<CacheEventListener>>();
  private perCacheKey = new Map<CacheEventType, Map<string, Set<CacheEventListener>>>();

  /**
   * Subscription-driven producer cadence (design §10). For each progress
   * event type we track the positive `everyMs` requested by live subscribers,
   * split into a global bucket (keyless `cache.on`) and per-key buckets
   * (`handle.on` / per-key `cache.on`). `minProgressInterval(type, cacheKey)`
   * returns the finest (min) request across both, letting the producer emit
   * at exactly the fastest rate anyone is watching - and relax as observers
   * leave. Each subscriber still filters its own view via `makeThrottled`;
   * this only governs how often the *source* emits.
   *
   * Multisets (arrays) so duplicate rates and one-at-a-time removal both work.
   */
  private cadence = new Map<
    CacheEventType,
    { global: number[]; perCacheKey: Map<string, number[]> }
  >();

  /**
   * Subscribe to all events of the given type, regardless of cache key.
   * Use for analytics / logging / metrics that aggregate across keys.
   */
  on<T extends CacheEvent = CacheEvent>(
    type: CacheEventType,
    listener: CacheEventListener<T>,
  ): () => void {
    let set = this.cacheLevel.get(type);
    if (!set) {
      set = new Set();
      this.cacheLevel.set(type, set);
    }
    set.add(listener as CacheEventListener);
    return () => {
      const s = this.cacheLevel.get(type);
      if (!s) return;
      s.delete(listener as CacheEventListener);
      if (s.size === 0) this.cacheLevel.delete(type);
    };
  }

  /**
   * Subscribe to events of the given type **scoped to a specific cache key**.
   * Backed by an indexed `Map<type, Map<cacheKey, Set<fn>>>` - emit fan-out is
   * O(1) by key, with no key comparison. Used by `Handle.on()`.
   */
  onForCacheKey<T extends CacheEvent = CacheEvent>(
    type: CacheEventType,
    cacheKey: string,
    listener: CacheEventListener<T>,
  ): () => void {
    let byCacheKey = this.perCacheKey.get(type);
    if (!byCacheKey) {
      byCacheKey = new Map();
      this.perCacheKey.set(type, byCacheKey);
    }
    let set = byCacheKey.get(cacheKey);
    if (!set) {
      set = new Set();
      byCacheKey.set(cacheKey, set);
    }
    set.add(listener as CacheEventListener);
    return () => {
      const m = this.perCacheKey.get(type);
      if (!m) return;
      const s = m.get(cacheKey);
      if (!s) return;
      s.delete(listener as CacheEventListener);
      if (s.size === 0) {
        m.delete(cacheKey);
        if (m.size === 0) this.perCacheKey.delete(type);
      }
    };
  }

  /**
   * Promise-based companion to `on()`. Resolves with the next event of the
   * given type, or rejects if the provided `AbortSignal` aborts or the
   * timeout elapses. When `cacheKey` is supplied, only events matching that key
   * resolve (uses the per-key index - no filtering).
   */
  once<T extends CacheEvent = CacheEvent>(
    type: CacheEventType,
    options?: { timeoutMs?: number; signal?: AbortSignal; cacheKey?: string },
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        options?.signal?.removeEventListener("abort", onAbort);
        unsub();
      };

      const onAbort = () => {
        cleanup();
        reject(new Error("once() aborted"));
      };

      if (options?.signal?.aborted) {
        reject(new Error("once() aborted"));
        return;
      }

      const handler = (event: CacheEvent) => {
        cleanup();
        resolve(event as T);
      };

      const unsub = options?.cacheKey !== undefined
        ? this.onForCacheKey<T>(type, options.cacheKey, handler)
        : this.on<T>(type, handler);

      if (options?.timeoutMs && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          cleanup();
          reject(new Error(`once("${type}") timed out after ${options.timeoutMs}ms`));
        }, options.timeoutMs);
      }

      options?.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Fan an event out to both tiers - cache-level subscribers for the type
   * and per-key subscribers for `(type, event.cacheKey)`. No filtering; both
   * sets are direct hash lookups. Listener exceptions are logged and
   * swallowed so one bad listener can't poison the rest.
   */
  emit<T extends CacheEvent>(event: T): void {
    const cacheSet = this.cacheLevel.get(event.type);
    if (cacheSet) this.dispatch(cacheSet, event);
    const keySet = this.perCacheKey.get(event.type)?.get(event.cacheKey);
    if (keySet) this.dispatch(keySet, event);
  }

  /**
   * Calls each listener, containing its exceptions.
   *
   * A throwing listener is a defect in the *host app*, not in the cache, and it
   * is invisible from the app's side - the throw happens inside our emit, so
   * nothing the app wrote will catch it. Reporting it at `error` is the only way
   * the author finds out, and the record names the event so they know which of
   * their handlers to look at. Swallowing is still correct: one bad handler must
   * not stop the others, or the cache's own bookkeeping.
   */
  private dispatch<T extends CacheEvent>(listeners: Set<CacheEventListener>, event: T): void {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch (err) {
        this.log.error("listener.threw", { event: event.type, error: asError(err) });
      }
    }
  }

  /**
   * Producer-side fast gate. Returns `true` if at least one listener is
   * registered for `type` - either cache-level or, when `cacheKey` is supplied,
   * for `(type, cacheKey)` specifically. Lets producers skip building event
   * payloads for types nobody is observing.
   *
   *     if (events.hasListenersFor("downloadProgress", key)) {
   *       events.emit({ type: "downloadProgress", key, ... });
   *     }
   */
  hasListenersFor(type: CacheEventType, cacheKey?: string): boolean {
    const cacheSize = this.cacheLevel.get(type)?.size ?? 0;
    if (cacheSize > 0) return true;
    if (cacheKey === undefined) return (this.perCacheKey.get(type)?.size ?? 0) > 0;
    return (this.perCacheKey.get(type)?.get(cacheKey)?.size ?? 0) > 0;
  }

  /**
   * Register a subscriber's requested producer cadence for a progress event.
   * `cacheKey === null` registers a global (cross-key) floor from a keyless
   * `cache.on`; a string registers a per-key request. No-ops (returns an inert
   * disposer) for non-progress types or a non-positive `everyMs` - i.e. a
   * subscriber that didn't ask for a specific rate leaves the producer at its
   * configured default. The returned disposer removes exactly this request,
   * so the producer relaxes when the finest observer unsubscribes.
   */
  registerProgressCadence(
    type: CacheEventType,
    cacheKey: string | null,
    everyMs: number | undefined,
  ): () => void {
    if (!CADENCE_TYPES.has(type) || !everyMs || everyMs <= 0) return () => {};
    let bucket = this.cadence.get(type);
    if (!bucket) {
      bucket = { global: [], perCacheKey: new Map() };
      this.cadence.set(type, bucket);
    }
    let arr: number[];
    if (cacheKey === null) {
      arr = bucket.global;
    } else {
      arr = bucket.perCacheKey.get(cacheKey) ?? [];
      if (arr.length === 0) bucket.perCacheKey.set(cacheKey, arr);
    }
    arr.push(everyMs);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const i = arr.indexOf(everyMs);
      if (i >= 0) arr.splice(i, 1);
      if (cacheKey !== null && arr.length === 0) {
        const b = this.cadence.get(type);
        b?.perCacheKey.delete(cacheKey);
        if (b && b.global.length === 0 && b.perCacheKey.size === 0) this.cadence.delete(type);
      } else if (cacheKey === null && arr.length === 0) {
        const b = this.cadence.get(type);
        if (b && b.global.length === 0 && b.perCacheKey.size === 0) this.cadence.delete(type);
      }
    };
  }

  /**
   * Finest (minimum) subscriber-requested `everyMs` for `(type, cacheKey)`,
   * combining the per-key requests with the global (keyless) floor. Returns
   * `null` when no subscriber has requested a specific rate - the producer
   * then falls back to its configured default. The producer resolves its
   * effective interval as `min(configDefault, minProgressInterval ?? ∞)`.
   */
  minProgressInterval(type: CacheEventType, cacheKey: string): number | null {
    const bucket = this.cadence.get(type);
    if (!bucket) return null;
    let min = Infinity;
    for (const v of bucket.global) if (v < min) min = v;
    const arr = bucket.perCacheKey.get(cacheKey);
    if (arr) for (const v of arr) if (v < min) min = v;
    return min === Infinity ? null : min;
  }

  removeAllListeners(type?: CacheEventType): void {
    if (type) {
      this.cacheLevel.delete(type);
      this.perCacheKey.delete(type);
      this.cadence.delete(type);
    } else {
      this.cacheLevel.clear();
      this.perCacheKey.clear();
      this.cadence.clear();
    }
  }

  /**
   * Total listener count for `type` across both tiers, optionally narrowed
   * to a specific key (in which case only the per-key bucket counts).
   */
  listenerCount(type: CacheEventType, cacheKey?: string): number {
    if (cacheKey !== undefined) {
      return this.perCacheKey.get(type)?.get(cacheKey)?.size ?? 0;
    }
    let total = this.cacheLevel.get(type)?.size ?? 0;
    const byCacheKey = this.perCacheKey.get(type);
    if (byCacheKey) {
      for (const set of byCacheKey.values()) total += set.size;
    }
    return total;
  }
}
