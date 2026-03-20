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
