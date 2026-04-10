import type {
  CacheResult,
  DownloadHandle,
  HandleChangeListener,
  HandleState,
  HandleStatus,
  StorageAdapter,
} from "./types.js";

interface HandleInit {
  promise: Promise<CacheResult>;
  cancel: () => void;
  setPriority: (priority: import("./types.js").Priority) => void;
  /** When SW is controlling, set to the original URL for immediate use. */
  immediateUri: string | null;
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
  revalidation?: { promise?: Promise<CacheResult | null> };
}

/**
 * Build an enriched DownloadHandle from a raw promise.
 *
 * The handle is a real thenable/awaitable (delegates to the inner promise)
 * AND exposes live `.uri`, `.loading`, `.status`, `.error`, `.result`
 * properties that update as the operation progresses.
 *
 * **With SW**: `uri` is set to the original URL immediately.
 * **Without SW**: `uri` starts null, then is set to a blob URL once cached.
 */
export function createDownloadHandle(init: HandleInit): DownloadHandle {
  const listeners = new Set<HandleChangeListener>();

  const state: HandleState = {
    uri: init.immediateUri,
    status: "downloading",
    loading: true,
    error: null,
    result: null,
  };

  function notify(): void {
    const snapshot = { ...state };
    for (const fn of listeners) fn(snapshot);
  }

  function updateState(patch: Partial<HandleState>): void {
    Object.assign(state, patch);
    notify();
  }

  async function resolveUri(result: CacheResult): Promise<string> {
    let resolvedUri = state.uri ?? result.uri;
    if (!init.immediateUri && init.storage) {
      try {
        const data = await init.storage.read(result.metadata.key);
        if (data) {
          const contentType = result.metadata.contentType ?? "application/octet-stream";
          const blob = new Blob([data], { type: contentType });
          resolvedUri = URL.createObjectURL(blob);
        }
      } catch {
        // Fall back to the cache key if blob creation fails
      }
    }
    return resolvedUri;
  }

  async function monitorRevalidation(revalPromise: Promise<CacheResult | null>): Promise<void> {
    updateState({ status: "revalidating" });
    try {
      const freshResult = await revalPromise;
      if (!freshResult || freshResult.status !== "downloaded") {
        // 304 or error: data unchanged, revert to "cached"
        updateState({ status: "cached" });
        return;
      }

      // 200: new data available — resolve fresh URI (don't fall back to stale state.uri)
      let newUri: string = freshResult.uri;
      if (!init.immediateUri && init.storage) {
        try {
          const data = await init.storage.read(freshResult.metadata.key);
          if (data) {
            const contentType = freshResult.metadata.contentType ?? "application/octet-stream";
            const blob = new Blob([data], { type: contentType });
            newUri = URL.createObjectURL(blob);
          }
        } catch {
          // fall back to freshResult.uri
        }
      }

      const oldUri = state.uri;
      if (oldUri && oldUri.startsWith("blob:") && newUri !== oldUri) {
        URL.revokeObjectURL(oldUri);
      }

      updateState({
        uri: newUri,
        status: "revalidated",
        loading: false,
        error: null,
        result: freshResult,
      });
    } catch {
      // Background revalidation failure is silent — keep showing stale data
    }
  }

  const settled = init.promise.then(
    async (result) => {
      if (result == null) {
        updateState({ uri: null, status: "idle", loading: false, error: null, result: null });
        return null;
      }

      const resolvedUri = await resolveUri(result);

      updateState({
        uri: resolvedUri,
        status: "cached",
        loading: false,
        error: null,
        result,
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
    uri:     { get() { return state.uri; },     configurable: true },
    status:  { get() { return state.status; },  configurable: true },
    loading: { get() { return state.loading; }, configurable: true },
    error:   { get() { return state.error; },   configurable: true },
    result:  { get() { return state.result; },  configurable: true },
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
        if (state.uri) target[attribute] = state.uri;
        const unsub = (settled as unknown as import("./types.js").DownloadHandle).onChange(
          ({ uri }) => { if (uri) target[attribute] = uri; },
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
