import type { CacheEvent, CacheEventListener, CacheEventType } from "./types.js";
import { createNamespacedLogger } from "./log.js";

const log = createNamespacedLogger("events");

/**
 * Typed event emitter for cache lifecycle events.
 *
 * Two listener tiers, indexed differently:
 *
 *   • Cache-level   `on(type, fn)`         → `Map<type, Set<fn>>`
 *   • Per-key       `onForKey(type, key, fn)` → `Map<type, Map<key, Set<fn>>>`
 *
 * On `emit()` we look up both tiers by hash — no key comparison or filter
 * predicate runs anywhere on the hot path. `hasListenersFor(type, key)`
 * is the gate producers use to skip event-object allocation when nobody
 * is listening (the common case for high-frequency progress emits).
 *
 * The emitter is synchronous and dependency-free; per-key buckets are
 * eagerly torn down when their last listener unsubscribes so a cache
 * with millions of short-lived handles doesn't accumulate empty `Map`s.
 */
export class CacheEventEmitter {
  private cacheLevel = new Map<CacheEventType, Set<CacheEventListener>>();
  private perKey = new Map<CacheEventType, Map<string, Set<CacheEventListener>>>();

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
   * Backed by an indexed `Map<type, Map<key, Set<fn>>>` — emit fan-out is
   * O(1) by key, with no key comparison. Used by `DownloadHandle.on()`.
   */
  onForKey<T extends CacheEvent = CacheEvent>(
    type: CacheEventType,
    key: string,
    listener: CacheEventListener<T>,
  ): () => void {
    let byKey = this.perKey.get(type);
    if (!byKey) {
      byKey = new Map();
      this.perKey.set(type, byKey);
    }
    let set = byKey.get(key);
    if (!set) {
      set = new Set();
      byKey.set(key, set);
    }
    set.add(listener as CacheEventListener);
    return () => {
      const m = this.perKey.get(type);
      if (!m) return;
      const s = m.get(key);
      if (!s) return;
      s.delete(listener as CacheEventListener);
      if (s.size === 0) {
        m.delete(key);
        if (m.size === 0) this.perKey.delete(type);
      }
    };
  }

  /**
   * Promise-based companion to `on()`. Resolves with the next event of the
   * given type, or rejects if the provided `AbortSignal` aborts or the
   * timeout elapses. When `key` is supplied, only events matching that key
   * resolve (uses the per-key index — no filtering).
   */
  once<T extends CacheEvent = CacheEvent>(
    type: CacheEventType,
    options?: { timeoutMs?: number; signal?: AbortSignal; key?: string },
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

      const unsub = options?.key !== undefined
        ? this.onForKey<T>(type, options.key, handler)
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
   * Fan an event out to both tiers — cache-level subscribers for the type
   * and per-key subscribers for `(type, event.key)`. No filtering; both
   * sets are direct hash lookups. Listener exceptions are logged and
   * swallowed so one bad listener can't poison the rest.
   */
  emit<T extends CacheEvent>(event: T): void {
    const cacheSet = this.cacheLevel.get(event.type);
    if (cacheSet) {
      for (const listener of cacheSet) {
        try {
          listener(event);
        } catch (err) {
          log.warn(`Listener error on "${event.type}":`, String(err));
        }
      }
    }
    const byKey = this.perKey.get(event.type);
    if (byKey) {
      const keySet = byKey.get(event.key);
      if (keySet) {
        for (const listener of keySet) {
          try {
            listener(event);
          } catch (err) {
            log.warn(`Listener error on "${event.type}":`, String(err));
          }
        }
      }
    }
  }

  /**
   * Producer-side fast gate. Returns `true` if at least one listener is
   * registered for `type` — either cache-level or, when `key` is supplied,
   * for `(type, key)` specifically. Lets producers skip building event
   * payloads for types nobody is observing.
   *
   *     if (events.hasListenersFor("downloadProgress", key)) {
   *       events.emit({ type: "downloadProgress", key, ... });
   *     }
   */
  hasListenersFor(type: CacheEventType, key?: string): boolean {
    const cacheSize = this.cacheLevel.get(type)?.size ?? 0;
    if (cacheSize > 0) return true;
    if (key === undefined) return (this.perKey.get(type)?.size ?? 0) > 0;
    return (this.perKey.get(type)?.get(key)?.size ?? 0) > 0;
  }

  removeAllListeners(type?: CacheEventType): void {
    if (type) {
      this.cacheLevel.delete(type);
      this.perKey.delete(type);
    } else {
      this.cacheLevel.clear();
      this.perKey.clear();
    }
  }

  /**
   * Total listener count for `type` across both tiers, optionally narrowed
   * to a specific key (in which case only the per-key bucket counts).
   */
  listenerCount(type: CacheEventType, key?: string): number {
    if (key !== undefined) {
      return this.perKey.get(type)?.get(key)?.size ?? 0;
    }
    let total = this.cacheLevel.get(type)?.size ?? 0;
    const byKey = this.perKey.get(type);
    if (byKey) {
      for (const set of byKey.values()) total += set.size;
    }
    return total;
  }
}
