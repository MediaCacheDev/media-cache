import { deriveVersion, stampSrc } from "./derive-version.js";
import type {
  CachedMedia,
  DownloadHandle,
  HandleChangeListener,
  HandleState,
  HandleStatus,
  StorageAdapter,
} from "./types.js";

interface HandleInit {
  promise: Promise<CachedMedia>;
  cancel: () => void;
  setPriority: (priority: import("./types.js").Priority) => void;
  /** When SW is controlling, set to the original URL for immediate use. */
  immediateSrc: string | null;
  /**
   * When no SW is controlling, the handle creates a blob URL from cached
   * data after the promise resolves. Requires the storage adapter.
   */
  storage?: StorageAdapter;
  /**
   * Mutable ref populated by the queue callback when the strategy is SWR.
   * The promise resolves when background revalidation completes.
   * Set before the main promise resolves, so it is safe to read in the .then() handler.
   */
  revalidation?: { promise?: Promise<CachedMedia | null> };
}

/**
 * Build an enriched DownloadHandle from a raw promise.
 *
 * The handle is a real thenable/awaitable (delegates to the inner promise)
 * AND exposes live `.src`, `.loading`, `.status`, `.error`, `.entry`
 * properties that update as the operation progresses.
 *
 * **With SW**: `src` is set to the original URL immediately.
 * **Without SW**: `src` starts null, then is set to a blob URL once cached.
 */
export function createDownloadHandle(init: HandleInit): DownloadHandle {
  const listeners = new Set<HandleChangeListener>();

  const state: HandleState = {
    src: init.immediateSrc,
    version: null,
    status: "downloading",
    loading: true,
    error: null,
    entry: null,
  };

  function notify(): void {
    const snapshot = { ...state };
    for (const fn of listeners) fn(snapshot);
  }

  function updateState(patch: Partial<HandleState>): void {
    Object.assign(state, patch);
    notify();
  }

  async function resolveSrc(result: CachedMedia): Promise<string> {
    let resolvedSrc = state.src ?? result.src;
    if (!init.immediateSrc && init.storage) {
      try {
        const data = await init.storage.read(result.metadata.key);
        if (data) {
          const contentType = result.metadata.contentType ?? "application/octet-stream";
          const blob = new Blob([data], { type: contentType });
          resolvedSrc = URL.createObjectURL(blob);
        }
      } catch {
        // Fall back to the cache key if blob creation fails
      }
    }
    return resolvedSrc;
  }

  async function monitorRevalidation(revalPromise: Promise<CachedMedia | null>): Promise<void> {
    updateState({ status: "revalidating" });
    try {
      const freshResult = await revalPromise;
      if (!freshResult || freshResult.status !== "downloaded") {
        // 304 or error: data unchanged, revert to "cached"
        updateState({ status: "cached" });
        return;
      }

      // 200: new data available — resolve fresh URL (don't fall back to stale state.src)
      let newSrc: string = freshResult.src;
      if (!init.immediateSrc && init.storage) {
        try {
          const data = await init.storage.read(freshResult.metadata.key);
          if (data) {
            const contentType = freshResult.metadata.contentType ?? "application/octet-stream";
            const blob = new Blob([data], { type: contentType });
            newSrc = URL.createObjectURL(blob);
          }
        } catch {
          // fall back to freshResult.src
        }
      }

      // Compare against the un-stamped `state.entry.src` (not `state.src`
      // which now carries `#v=<old>` from initial cached state). Without
      // this, the revoke heuristic would never match for SW-mode blob URLs
      // because the stamp differs even when the underlying blob is the same.
      const oldRawSrc = state.entry?.src ?? state.src;
      if (oldRawSrc && oldRawSrc.startsWith("blob:") && newSrc !== oldRawSrc) {
        URL.revokeObjectURL(oldRawSrc);
      }

      const newVersion = deriveVersion(freshResult.metadata);

      updateState({
        src: stampSrc(newSrc, newVersion),
        version: newVersion,
        status: "revalidated",
        loading: false,
        error: null,
        entry: freshResult,
      });
    } catch {
      // Background revalidation failure is silent — keep showing stale data
    }
  }

  const settled = init.promise.then(
    async (result) => {
      if (result == null) {
        updateState({ src: null, version: null, status: "idle", loading: false, error: null, entry: null });
        return null;
      }

      const resolvedSrc = await resolveSrc(result);
      const version = deriveVersion(result.metadata);

      updateState({
        // Stamp the consumer-visible `src` with `#v=<version>` so `<img>`
        // / decoded-bitmap caches re-decode after SWR revalidation. The
        // canonical un-stamped URL is still available via
        // `state.entry.src` for power-user direct binding (see
        // `useCachedVideo` for an example).
        src: stampSrc(resolvedSrc, version),
        version,
        status: "cached",
        loading: false,
        error: null,
        entry: result,
      });

      // SWR: monitor background revalidation and push updates to subscribers
      if (init.revalidation?.promise) {
        monitorRevalidation(init.revalidation.promise).catch(() => {});
      }

      return result;
    },
    (err: unknown) => {
      if (err instanceof DOMException && err.name === "AbortError") {
        updateState({ loading: false, status: "idle" });
      } else {
        const error = err instanceof Error ? err : new Error(String(err));
        updateState({ status: "error", loading: false, error });
      }
      throw err;
    },
  );

  // Prevent unhandled-rejection warnings when no consumer awaits or
  // .catch()-es the handle (e.g. React hooks that only use onChange).
  // Errors are already surfaced through the onChange listeners above.
  settled.catch(() => {});

  // Decorate the real Promise with DownloadHandle properties.
  // This makes `handle instanceof Promise === true` while keeping
  // all the live-state getters and control methods.
  Object.defineProperties(settled, {
    src:     { get() { return state.src; },     configurable: true },
    version: { get() { return state.version; }, configurable: true },
    status:  { get() { return state.status; },  configurable: true },
    loading: { get() { return state.loading; }, configurable: true },
    error:   { get() { return state.error; },   configurable: true },
    entry:   { get() { return state.entry; },   configurable: true },
    cancel:  { value: init.cancel, writable: false, configurable: true },
    setPriority: { value: init.setPriority, writable: false, configurable: true },
    onChange: {
      value(listener: HandleChangeListener): () => void {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      writable: false,
      configurable: true,
    },
    bind: {
      value(target: Record<string, any>, attribute = "src"): () => void {
        if (state.src) target[attribute] = state.src;
        const unsub = (settled as unknown as import("./types.js").DownloadHandle).onChange(
          ({ src }) => { if (src) target[attribute] = src; },
        );
        return unsub;
      },
      writable: false,
      configurable: true,
    },
    [Symbol.toStringTag]: { value: "DownloadHandle", configurable: true },
  });

  return settled as unknown as DownloadHandle;
}
