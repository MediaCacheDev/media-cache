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

  const settled = init.promise.then(
    async (result) => {
      let resolvedUri = state.uri ?? result.uri;

      // No SW and we have storage: create a blob URL so img.src works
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

      updateState({
        uri: resolvedUri,
        status: "cached",
        loading: false,
        error: null,
        result,
      });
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

  const handle: DownloadHandle = {
    // Promise protocol — makes the handle thenable and awaitable
    then: settled.then.bind(settled),
    catch: settled.catch.bind(settled),
    finally: settled.finally.bind(settled),
    [Symbol.toStringTag]: "DownloadHandle",

    cancel: init.cancel,
    setPriority: init.setPriority,

    get uri() { return state.uri; },
    get status() { return state.status; },
    get loading() { return state.loading; },
    get error() { return state.error; },
    get result() { return state.result; },

    onChange(listener: HandleChangeListener): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };

  return handle;
}
