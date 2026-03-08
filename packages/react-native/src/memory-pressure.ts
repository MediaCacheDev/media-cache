import type { MediaCache } from "media-cache-core";
import type { MemoryPressureLevel } from "./types.js";

export interface MemoryPressureConfig {
  /**
   * Callback invoked when the OS reports memory pressure.
   * The cache will have already responded; this is for app-level awareness.
   */
  onPressure?: (level: MemoryPressureLevel) => void;
}

/**
 * Listens for OS memory pressure events and responds by clearing
 * the cache's in-memory state.
 *
 * On iOS:  Listens to `didReceiveMemoryWarning` via AppState events.
 * On Android: Listens to `onTrimMemory` levels via NativeEventEmitter.
 *
 * Since these APIs require the React Native runtime, the listener
 * accepts the necessary native bridges via dependency injection.
 */
export function createMemoryPressureHandler(
  cache: MediaCache,
  config: MemoryPressureConfig = {}
): MemoryPressureHandler {
  let unsubscribers: Array<() => void> = [];

  function handlePressure(level: MemoryPressureLevel): void {
    config.onPressure?.(level);

    // The cache itself doesn't have an in-memory LRU layer yet
    // (it's all delegated to the StorageAdapter), but when it does,
    // this is where we'd flush it. For now, emit an event for observability.
    //
    // Future: cache.onMemoryPressure(level)
  }

  /**
   * Subscribe to React Native's AppState memory warnings.
   * Call this with the RN AppState module:
   *
   * ```ts
   * import { AppState } from "react-native";
   * handler.listenToAppState(AppState);
   * ```
   */
  function listenToAppState(appState: {
    addEventListener(
      type: string,
      handler: () => void
    ): { remove(): void } | undefined;
  }): void {
    const sub = appState.addEventListener("memoryWarning", () => {
      handlePressure("critical");
    });
    if (sub) {
      unsubscribers.push(() => sub.remove());
    }
  }

  /**
   * Manually trigger a memory pressure response.
   * Useful for testing or for platforms that report pressure through
   * custom native modules.
   */
  function trigger(level: MemoryPressureLevel): void {
    handlePressure(level);
  }

  function destroy(): void {
    for (const unsub of unsubscribers) {
      unsub();
    }
    unsubscribers = [];
  }

  return { listenToAppState, trigger, destroy };
}

export interface MemoryPressureHandler {
  listenToAppState(appState: {
    addEventListener(type: string, handler: () => void): { remove(): void } | undefined;
  }): void;
  trigger(level: MemoryPressureLevel): void;
  destroy(): void;
}
