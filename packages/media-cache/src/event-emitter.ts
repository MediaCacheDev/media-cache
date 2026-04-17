import type { CacheEvent, CacheEventListener, CacheEventType } from "./types.js";
import { createNamespacedLogger } from "./log.js";

const log = createNamespacedLogger("events");

/**
 * Typed event emitter for cache lifecycle events.
 * Lightweight, synchronous, and without external dependencies.
 */
export class CacheEventEmitter {
  private listeners = new Map<CacheEventType, Set<CacheEventListener>>();

  on<T extends CacheEvent = CacheEvent>(
    type: CacheEventType,
    listener: CacheEventListener<T>
  ): () => void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener as CacheEventListener);
    return () => set!.delete(listener as CacheEventListener);
  }

  /**
   * Promise-based companion to `on()`. Resolves with the next event of the given
   * type, or rejects if the provided `AbortSignal` aborts or the timeout elapses.
   */
  once<T extends CacheEvent = CacheEvent>(
    type: CacheEventType,
    options?: { timeoutMs?: number; signal?: AbortSignal }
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

      const unsub = this.on<T>(type, (event) => {
        cleanup();
        resolve(event);
      });

      if (options?.timeoutMs && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          cleanup();
          reject(new Error(`once("${type}") timed out after ${options.timeoutMs}ms`));
        }, options.timeoutMs);
      }

      options?.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  emit<T extends CacheEvent>(event: T): void {
    const set = this.listeners.get(event.type);
    if (!set) return;
    for (const listener of set) {
      try {
        listener(event);
      } catch (err) {
        log.warn(`Listener error on "${event.type}":`, String(err));
      }
    }
  }

  removeAllListeners(type?: CacheEventType): void {
    if (type) {
      this.listeners.delete(type);
    } else {
      this.listeners.clear();
    }
  }

  listenerCount(type: CacheEventType): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}
