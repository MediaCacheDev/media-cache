import { deriveVersion, stampSrc } from "./derive-version.js";
import { asError, isCancellation } from "./errors.js";
import { silentLog, type Log } from "./logging/index.js";
import type {
  CacheEvent,
  CacheEventListener,
  CacheEventType,
  CachedMedia,
  CacheDownloadProgressEvent,
  Handle,
  HandleChangeListener,
  HandleState,
  HandleStatus,
  HandleSubscribeOptions,
  RevalidateOptions,
  RevalidateResult,
  StorageAdapter,
} from "./types.js";
import type { CacheEventEmitter } from "./event-emitter.js";
import {
  filePathFor,
  isWebRuntime,
  mintedObjectUrlFor,
  resolveWholeEntrySrc,
  toFileUri,
} from "./src-resolution.js";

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
  /**
   * Soft-reject error. When the promise resolves to `null` AND this is set,
   * the handle settles in an **error state** (`status: "error"`, `error` set,
   * `loading: false`) without the promise rejecting - so `await handle` returns
   * `null` rather than throwing. Used by the ranged `get()` path for
   * non-resolvable requests (e.g. a `{ fromSeconds, toSeconds }` window on a
   * non-time-addressable asset): warn + `handle.error`, no network, no throw.
   */
  softError?: Error;
  /**
   * Cache key for this resource. Used to scope `handle.on()` subscriptions
   * via the emitter's per-key index - no key comparison runs on the
   * emit hot path. Optional only because internal tests construct handles
   * without a backing cache; `MediaCache` always supplies it.
   */
  cacheKey?: string;
  /**
   * The owning cache's log. Optional only because internal tests construct
   * handles without a backing cache.
   */
  log?: Log;
  /**
   * Shared cache emitter; per-handle listeners register through `onForCacheKey`.
   * Optional for the same reason as `cacheKey` - when absent, `handle.on(...)`
   * is a no-op that returns an inert unsubscribe.
   */
  emitter?: CacheEventEmitter;
  /**
   * `cache.revalidate()` for this handle's key, with the refetched result the
   * handle moves its `src` onto. Absent for handles without a backing cache.
   */
  revalidate?: (
    options?: RevalidateOptions,
  ) => Promise<{ result: RevalidateResult; media: CachedMedia | null }>;
}

// ─── Per-handle event subscription ──────────────────────────────────────────
//
// Terminal events conclude the handle's request lifecycle - listeners
// registered through `handle.on(...)` are torn down after these fire so the
// per-key bucket on the emitter never accumulates dead subscribers from
// short-lived handles. Long-lived observation (e.g. waiting for a future
// `cacheEvicted`) belongs on `cache.on()` / `cache.events.onForCacheKey()`.
const TERMINAL_EVENTS: ReadonlySet<CacheEventType> = new Set<CacheEventType>([
  "downloadCompleted",
  "downloadFailed",
  "downloadCancelled",
]);

function isProgressEvent(e: CacheEvent): e is CacheDownloadProgressEvent {
  return e.type === "downloadProgress";
}

/**
 * Wrap a user listener with throttling rules. Returns a CacheEventListener
 * that decides whether the underlying handler should fire based on time,
 * percent, and byte deltas. Terminal events bypass throttling so consumers
 * never miss the final completed/failed/cancelled signal.
 *
 * `leading: true` (default) delivers the first event for free; `trailing:
 * true` (default) ensures the final terminal event is always delivered.
 */
export function makeThrottled<T extends CacheEvent>(
  listener: CacheEventListener<T>,
  opts: HandleSubscribeOptions | undefined,
): CacheEventListener<T> {
  const everyMs = opts?.everyMs ?? 0;
  const deltaPercent = opts?.deltaPercent ?? 0;
  const deltaBytes = opts?.deltaBytes ?? 0;
  const leading = opts?.leading !== false;
  const trailing = opts?.trailing !== false;

  // Fast path: no throttling configured.
  if (everyMs <= 0 && deltaPercent <= 0 && deltaBytes <= 0) return listener;

  let lastAt = 0;
  let lastPercent = -Infinity;
  let lastBytes = -Infinity;
  let firstSeen = false;

  return (event: T) => {
    if (trailing && TERMINAL_EVENTS.has(event.type)) {
      listener(event);
      return;
    }

    const now = Date.now();
    if (!firstSeen) {
      firstSeen = true;
      if (leading) {
        lastAt = now;
        if (isProgressEvent(event)) {
          lastPercent = event.percent ?? lastPercent;
          lastBytes = event.bytesReceived ?? lastBytes;
        }
        listener(event);
        return;
      }
    }

    // The deltas are ORed with the time gate - any single rule advancing
    // is enough to deliver. This matches what UI consumers want: smooth
    // progress at the requested cadence, plus immediate updates when the
    // download advances by more than `deltaPercent`/`deltaBytes`.
    let allow = false;
    if (everyMs > 0 && now - lastAt >= everyMs) allow = true;
    if (!allow && isProgressEvent(event)) {
      const pct = event.percent;
      const by = event.bytesReceived;
      // 1e-9 tolerance absorbs the IEEE-754 jitter in fractions like
      // `0.7 - 0.4 → 0.2999999…` which would otherwise drop legitimate
      // step boundaries on chunk-aligned downloads.
      if (deltaPercent > 0 && pct !== null && pct - lastPercent >= deltaPercent / 100 - 1e-9) allow = true;
      if (!allow && deltaBytes > 0 && by - lastBytes >= deltaBytes) allow = true;
    }
    if (!allow) return;

    lastAt = now;
    if (isProgressEvent(event)) {
      lastPercent = event.percent ?? lastPercent;
      lastBytes = event.bytesReceived ?? lastBytes;
    }
    listener(event);
  };
}

/**
 * Build an enriched Handle from a raw promise.
 *
 * The handle is a real thenable/awaitable (delegates to the inner promise)
 * AND exposes live `.src`, `.loading`, `.status`, `.error`, `.entry`
 * properties that update as the operation progresses.
 *
 * **With SW**: `src` is set to the original URL immediately.
 * **Without SW**: `src` starts null, then is set to a blob URL once cached.
 */
export function createHandle(init: HandleInit): Handle {
  const log = (init.log ?? silentLog).child(init.cacheKey ? { cacheKey: init.cacheKey } : {});
  const listeners = new Set<HandleChangeListener>();
  // Active per-handle event subscriptions - torn down on settle so we don't
  // accumulate dead listeners on the emitter's per-key index.
  const eventUnsubs = new Set<() => void>();
  let disposed = false;

  function disposeEventSubscriptions(): void {
    if (disposed) return;
    disposed = true;
    for (const off of eventUnsubs) {
      try {
        off();
      } catch (err) {
        // Teardown continues regardless; an unsubscribe that throws leaves a
        // listener attached, which shows up later as a leak, not as a failure.
        log.warn("listener.threw", { reason: "handle-unsubscribe", error: asError(err) });
      }
    }
    eventUnsubs.clear();
  }

  const state: HandleState = {
    src: init.immediateSrc,
    version: null,
    status: "downloading",
    loading: true,
    error: null,
    entry: null,
  };

  // ─── Blob URL ownership (non-SW web mode) ─────────────────────────────
  //
  // Every blob URL that becomes this handle's `src` - whether created here
  // in `resolveSrc()` / `monitorRevalidation()` or built inline by the
  // ranged-get / manifest paths and flowing in via `result.src` - is
  // registered so `release()` can revoke it. Unrevoked blob URLs pin their
  // full payload in the browser's blob store for the lifetime of the page.
  let released = false;
  const ownedBlobUrls = new Set<string>();

  function isBlobUrl(u: string | null | undefined): u is string {
    return typeof u === "string" && u.startsWith("blob:");
  }

  // try/catch: React Native's `URL.revokeObjectURL` throws ("not
  // implemented") and some server runtimes lack it - release must stay a
  // safe no-op anywhere the JS core runs.
  function safeRevoke(u: string): void {
    try {
      URL.revokeObjectURL(u);
    } catch {
      /* non-browser runtime - nothing to free */
    }
  }

  /**
   * Register a blob URL this handle owns. When the handle has already been
   * released (component unmounted while resolution / SWR revalidation was
   * still in flight) the URL is revoked immediately instead of stored.
   */
  function adoptBlobUrl(u: string): void {
    if (released) {
      safeRevoke(u);
      return;
    }
    ownedBlobUrls.add(u);
  }

  /** Revoke every owned blob URL except `keep` (the just-swapped-in src). */
  function revokeOwnedExcept(keep: string | null): void {
    for (const u of ownedBlobUrls) {
      if (u !== keep) {
        safeRevoke(u);
        ownedBlobUrls.delete(u);
      }
    }
  }

  function release(): void {
    if (released) return;
    released = true;
    revokeOwnedExcept(null);
    // A blob URL the caller asked for with `entry.objectUrl()`. It is not in
    // `ownedBlobUrls` because it was never `src` - nothing here handed it out,
    // so nothing here saw it minted.
    const minted = state.entry ? mintedObjectUrlFor(state.entry) : undefined;
    if (minted) void minted.then(safeRevoke, () => {});
  }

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
      const path = await filePathFor(init.storage, result.metadata.cacheKey);
      if (path) {
        // Already a file - a blob here would copy the whole asset into the heap
        // and pin it until `release()`.
        return adoptIfBlob(toFileUri(path));
      }
      if (!isWebRuntime()) {
        return adoptIfBlob(
          await resolveWholeEntrySrc({
            storage: init.storage,
            cacheKey: result.metadata.cacheKey,
            webFallback: resolvedSrc,
            log,
          }),
        );
      }
      try {
        const data = await init.storage.read(result.metadata.cacheKey);
        if (data) {
          const contentType = result.metadata.contentType ?? "application/octet-stream";
          const blob = new Blob([data], { type: contentType });
          resolvedSrc = URL.createObjectURL(blob);
        } else {
          // Same outcome as the `catch` below - `src` stays the cache key - but
          // it arrived without an exception, so nothing said so. An entry the
          // index believes is cached whose bytes the storage will not return is
          // worth hearing about either way.
          log.warn("storage.read_failed", {
            reason: "blob-src",
            cacheKey: result.metadata.cacheKey,
            message:
              "storage returned no bytes for a cached entry; falling back to " +
              "the cache key as `src`, which may not be loadable",
          });
        }
      } catch (err) {
        // `src` falls back to the cache key, which most players cannot load -
        // the caller gets a handle that looks successful and plays nothing.
        log.warn("storage.read_failed", {
          reason: "blob-src",
          cacheKey: result.metadata.cacheKey,
          error: asError(err),
          message: "falling back to the cache key as `src`, which may not be loadable",
        });
      }
    }
    return adoptIfBlob(resolvedSrc);
  }

  /**
   * Own whatever blob URL ends up as `src` - created above, or built inline by
   * the ranged-get / manifest paths (arrives via `result.src`). A `file://` src
   * passes through: there is nothing to revoke, so `release()` becomes a no-op.
   */
  function adoptIfBlob(src: string): string {
    if (isBlobUrl(src)) adoptBlobUrl(src);
    return src;
  }

  /**
   * The `CachedMedia` to hand back, carrying the `src` this handle resolved.
   *
   * `buildResult` fills `src` with the cache key on web, deliberately: minting
   * a blob there would read every entry on every `get()`, so `resolveSrc()`
   * upgrades it lazily instead. That upgrade used to land only in `state.src`,
   * so `await cache.get(url)` resolved an object whose `src` was a cache key -
   * loadable by accident whenever the key happened to equal the URL, and a
   * player that renders nothing whenever it did not.
   *
   * A copy rather than a write onto `result`, because K concurrent callers on
   * one key share a single `CachedMedia` (the download queue coalesces them
   * onto one `doFetchAndStoreLeader` promise) while each handle mints and owns
   * its *own* blob URL. Assigning would leave them fighting over one field,
   * and the first `release()` would revoke a URL the others are still showing.
   *
   * An upgrade only, never a downgrade. `resolveSrc` answers `""` when it has
   * nothing better to offer - off the web with memory storage, per the rule in
   * docs/node-src-contract.md - and `""` is the right *live* value there
   * (`objectUrl()` is the way to get bytes) but it is strictly worse than what
   * the result may already carry. Two cases where it is: a `network-only`
   * result, never stored, whose own `src` is the origin URL and the only thing
   * anyone could load; and a plugin-supplied `CachedMedia`, which authored its
   * `src` itself and did not ask us to have an opinion.
   *
   * Skipped when nothing changed - the file-backed and Service-Worker paths
   * already resolve to `result.src` - so identity is preserved everywhere the
   * placeholder was never in play.
   */
  function withResolvedSrc(result: CachedMedia, src: string): CachedMedia {
    if (!src || src === result.src) return result;
    return { ...result, src };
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
      await adoptFreshResult(freshResult);
    } catch (err) {
      // Continuing to show stale data is the point of the strategy, so this is
      // not a failure for the caller - but it is the only trace that the served
      // bytes are older than they appear.
      log.warn("revalidate.failed", { reason: "background", error: asError(err) });
    }
  }

  /** Move `src` onto the bytes a 200 just stored, letting go of the old blob URL. */
  async function adoptFreshResult(freshResult: CachedMedia): Promise<void> {
    // Resolve the fresh URL; don't fall back to the stale state.src.
    let newSrc: string = freshResult.src;
    const freshPath =
      !init.immediateSrc && init.storage
        ? await filePathFor(init.storage, freshResult.metadata.cacheKey)
        : null;
    if (freshPath) {
      newSrc = toFileUri(freshPath);
    } else if (!init.immediateSrc && init.storage && isWebRuntime()) {
      try {
        const data = await init.storage.read(freshResult.metadata.cacheKey);
        if (data) {
          const contentType = freshResult.metadata.contentType ?? "application/octet-stream";
          const blob = new Blob([data], { type: contentType });
          newSrc = URL.createObjectURL(blob);
        }
      } catch (err) {
        log.warn("storage.read_failed", {
          reason: "blob-src-revalidated",
          cacheKey: freshResult.metadata.cacheKey,
          error: asError(err),
        });
      }
    }

    // Swap ownership: adopt the fresh blob (revoked immediately if the
    // handle was released mid-revalidation) and revoke every previously
    // owned blob URL - the stale bytes have been replaced. This replaces
    // the old `state.entry.src` string comparison, which never matched on
    // the storage-backed path (`entry.src` is the cache key, the blob URL
    // only ever lived in `state.src`).
    if (isBlobUrl(newSrc)) adoptBlobUrl(newSrc);
    revokeOwnedExcept(released ? null : newSrc);
    if (released) return;

    const newVersion = deriveVersion(freshResult.metadata);

    updateState({
      src: stampSrc(newSrc, newVersion),
      version: newVersion,
      status: "revalidated",
      loading: false,
      error: null,
      entry: withResolvedSrc(freshResult, newSrc),
    });
  }

  async function revalidateNow(options?: RevalidateOptions): Promise<RevalidateResult> {
    if (!init.revalidate) {
      throw new Error("handle.revalidate() requires a cache-backed handle");
    }
    // Before the handle's own request settles there may be no entry yet, and
    // the download it would join is that request anyway.
    await settled.catch(() => {});
    const before = state.status;
    updateState({ status: "revalidating" });
    try {
      const outcome = await init.revalidate(options);
      if (outcome.result.status === "updated" && outcome.media) {
        await adoptFreshResult(outcome.media);
      }
      return outcome.result;
    } finally {
      if (state.status === "revalidating") updateState({ status: before });
    }
  }

  // Whether the request has reached an outcome. Read by `cancel()`, which must
  // not rewrite the status of a handle that already resolved - a cancel that
  // arrives after the bytes did changes nothing about them.
  let finished = false;
  // Set by `cancel()`. The shared transfer often finishes anyway (other callers
  // wanted it), and this handle's promise then resolves with the data. Without
  // this the state would jump cancelled → cached, undoing the caller's own
  // decision on their behalf.
  let cancelledLocally = false;

  const settled = init.promise.then(
    async (result) => {
      finished = true;
      if (cancelledLocally) {
        // Awaiting the handle still yields the result - the bytes are cached and
        // there is no reason to hide them - but the live state stays cancelled,
        // and no blob URL is minted for a consumer that has gone.
        disposeEventSubscriptions();
        return result;
      }
      if (result == null) {
        if (init.softError) {
          // Soft reject: settle in an error state without rejecting the promise
          // (await resolves to null; handle.error carries the reason).
          updateState({ src: null, version: null, status: "error", loading: false, error: init.softError, entry: null });
        } else {
          updateState({ src: null, version: null, status: "idle", loading: false, error: null, entry: null });
        }
        // No SWR revalidation possible on null result - safe to dispose now.
        disposeEventSubscriptions();
        return null;
      }

      const resolvedSrc = await resolveSrc(result);
      const version = deriveVersion(result.metadata);
      const resolved = withResolvedSrc(result, resolvedSrc);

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
        entry: resolved,
      });

      // SWR: monitor background revalidation and push updates to subscribers.
      // Subscriptions stay alive across revalidation so handlers see
      // entryRevalidated; the chained .finally() below disposes once the
      // SWR promise also settles.
      if (init.revalidation?.promise) {
        monitorRevalidation(init.revalidation.promise)
          .catch(() => {})
          .finally(disposeEventSubscriptions);
      } else {
        disposeEventSubscriptions();
      }

      return resolved;
    },
    (err: unknown) => {
      finished = true;
      if (isCancellation(err)) {
        // Withdrawn, not failed and not empty. `cancel()` below usually got
        // here first; this is the `options.signal` route to the same state.
        updateState({ loading: false, status: "cancelled" });
      } else {
        const error = err instanceof Error ? err : new Error(String(err));
        updateState({ status: "error", loading: false, error });
      }
      disposeEventSubscriptions();
      throw err;
    },
  );

  // Prevent unhandled-rejection warnings when no consumer awaits or
  // .catch()-es the handle (e.g. React hooks that only use onChange).
  // Errors are already surfaced through the onChange listeners above.
  settled.catch(() => {});

  // Decorate the real Promise with Handle properties.
  // This makes `handle instanceof Promise === true` while keeping
  // all the live-state getters and control methods.
  Object.defineProperties(settled, {
    src:     { get() { return state.src; },     configurable: true },
    version: { get() { return state.version; }, configurable: true },
    status:  { get() { return state.status; },  configurable: true },
    loading: { get() { return state.loading; }, configurable: true },
    error:   { get() { return state.error; },   configurable: true },
    entry:   { get() { return state.entry; },   configurable: true },
    cancel: {
      // Answer the caller locally and at once, rather than waiting on a
      // `downloadCancelled` event that may never come: `get()` calls for one key
      // are deduplicated onto a single transfer, and one caller withdrawing does
      // not stop it while others still want those bytes (see `DownloadQueue`'s
      // subscriber count in queue.ts, and the native equivalent in
      // docs/refcounted-cancellation-design.md). Waiting for the bus would leave
      // the handle stuck at `downloading` in exactly the case where the caller is
      // the only one who knows what happened.
      value: () => {
        if (!finished) {
          cancelledLocally = true;
          updateState({ status: "cancelled", loading: false });
        }
        init.cancel();
      },
      writable: false,
      configurable: true,
    },
    release: { value: release, writable: false, configurable: true },
    revalidate: { value: revalidateNow, writable: false, configurable: true },
    setPriority: { value: init.setPriority, writable: false, configurable: true },
    cacheKey: { value: init.cacheKey ?? "", writable: false, configurable: true, enumerable: true },
    onChange: {
      value(listener: HandleChangeListener): () => void {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      writable: false,
      configurable: true,
    },
    on: {
      value<T extends CacheEvent = CacheEvent>(
        type: CacheEventType,
        listener: CacheEventListener<T>,
        opts?: HandleSubscribeOptions,
      ): () => void {
        // No emitter (test fixture) or settled handle → inert unsubscribe.
        // Late subscriptions on a settled handle are no-ops - emit no
        // longer reaches us, and we'd be leaving a permanent listener on
        // the emitter otherwise.
        if (disposed || !init.emitter || init.cacheKey === undefined) {
          return () => {};
        }

        const wrapped = makeThrottled<T>(listener, opts) as CacheEventListener;
        const off = init.emitter.onForCacheKey(type, init.cacheKey, wrapped);
        // Retune the per-key native/source producer cadence to this
        // subscriber's requested rate (progress events only; no-op otherwise).
        // The source emits at the finest rate any live observer wants and
        // relaxes when they leave; `wrapped` still filters this view. See §10.
        const offCadence = init.emitter.registerProgressCadence(type, init.cacheKey, opts?.everyMs);
        const cleanup = () => {
          off();
          offCadence();
          eventUnsubs.delete(cleanup);
        };
        eventUnsubs.add(cleanup);
        return cleanup;
      },
      writable: false,
      configurable: true,
    },
    once: {
      value<T extends CacheEvent = CacheEvent>(
        type: CacheEventType,
        opts?: { timeoutMs?: number; signal?: AbortSignal },
      ): Promise<T> {
        if (!init.emitter || init.cacheKey === undefined) {
          return Promise.reject(new Error("handle.once() requires a cache-backed handle"));
        }
        return init.emitter.once<T>(type, { ...opts, cacheKey: init.cacheKey });
      },
      writable: false,
      configurable: true,
    },
    bind: {
      value(target: Record<string, any>, attribute = "src"): () => void {
        if (state.src) target[attribute] = state.src;
        const unsub = (settled as unknown as import("./types.js").Handle).onChange(
          ({ src }) => { if (src) target[attribute] = src; },
        );
        return unsub;
      },
      writable: false,
      configurable: true,
    },
    [Symbol.toStringTag]: { value: "Handle", configurable: true },
  });

  return settled as unknown as Handle;
}
