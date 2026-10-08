/**
 * Translates the public event bus into log records.
 *
 * The bus already carries the whole request lifecycle - requested, started,
 * progressed, completed, failed, hit, missed, stored, evicted - so one
 * translation point covers most of the vocabulary with fields that are already
 * computed. Logging at each producer instead would scatter the same records
 * across a dozen modules and risk emitting them twice (design doc §10).
 *
 * What is *not* here: anything the bus doesn't carry, i.e. internal
 * degradations, recovered failures and hot-path detail. Those are logged where
 * they happen, by the module that knows why.
 *
 * Two rules this file exists to keep:
 *
 * 1. **Subscribe only at levels that would emit.** A subscription is not free:
 *    producers gate progress emission on `hasListenersFor("downloadProgress")`,
 *    so a logging listener would make them build and dispatch progress events
 *    even when the app is listening to nothing. Subscribing per level means a
 *    cache at the default `warn` attaches one listener, not twelve, and the
 *    producer gate stays exactly as the app left it.
 * 2. **One record per bus event.** No fan-out, no derived events.
 */
import type { CacheEventEmitter } from "../event-emitter.js";
import type {
  CacheEvent,
  CacheDownloadCompletedEvent,
  CacheDownloadProgressEvent,
  CacheEventType,
  CacheEvictedEvent,
  CacheHitEvent,
  CacheInvalidatedEvent,
} from "../types.js";
import type { EmittableLevel, Log, LogContext, LogEventName, LogLevel } from "./types.js";

export interface BusLogOptions {
  /**
   * Resolves the stored size for a key. `cacheStored` doesn't carry it, and
   * "we stored something, of unspecified size" is not worth logging.
   */
  sizeOf?: (cacheKey: string) => number | undefined;
  /**
   * The level a single key is being traced at, when a caller passed
   * `logLevel` for one request. Most of the request lifecycle reaches the log
   * through this file, so without this a per-call level would miss the very
   * records - `cache.miss`, `download.start`, `download.complete` - the caller
   * asked for.
   */
  levelFor?: (cacheKey: string) => LogLevel | undefined;
}

/** A cache's lifecycle logging, and the two ways it is turned off and up. */
export interface BusLog {
  detach(): void;
  /**
   * Attach the mappings the cache's own level does not enable, for as long as at
   * least one request is being traced above it. Ref-counted; the returned
   * function releases this caller's claim.
   *
   * Subscribing is not free (rule 1 above), so this stays off until somebody
   * actually asks for it, and goes off again when the last of them is done.
   */
  retainVerbose(): () => void;
}

interface Mapping {
  type: CacheEventType;
  level: EmittableLevel;
  event: LogEventName;
  /** Builds the record's fields. Runs only when the level is enabled. */
  context: (event: CacheEvent, options: BusLogOptions) => LogContext;
}

const base = (event: CacheEvent): LogContext =>
  event.url === undefined ? { cacheKey: event.cacheKey } : { cacheKey: event.cacheKey, url: event.url };

const MAPPINGS: readonly Mapping[] = [
  {
    type: "downloadStarted",
    level: "debug",
    event: "download.start",
    context: base,
  },
  {
    // Chunk frequency. Only ever attached at `trace`, which is also what keeps
    // the producer's own progress gate untouched at every other level.
    type: "downloadProgress",
    level: "trace",
    event: "download.progress",
    context: (e) => {
      const p = e as CacheDownloadProgressEvent;
      return p.totalBytes === null
        ? { cacheKey: p.cacheKey, bytes: p.bytesReceived }
        : { cacheKey: p.cacheKey, bytes: p.bytesReceived, totalBytes: p.totalBytes };
    },
  },
  {
    type: "downloadCompleted",
    level: "debug",
    event: "download.complete",
    context: (e) => {
      const d = e as CacheDownloadCompletedEvent;
      return { cacheKey: d.cacheKey, bytes: d.size, durationMs: d.latencyMs };
    },
  },
  {
    // Deliberately not a failure: the caller asked for this.
    type: "downloadCancelled",
    level: "debug",
    event: "download.cancelled",
    context: base,
  },
  {
    type: "cacheHit",
    level: "debug",
    event: "cache.hit",
    context: (e) => {
      const h = e as CacheHitEvent;
      return { cacheKey: h.cacheKey, bytes: h.size, durationMs: h.latencyMs };
    },
  },
  {
    type: "cacheMiss",
    level: "debug",
    event: "cache.miss",
    context: (e) => ({ cacheKey: e.cacheKey }),
  },
  {
    type: "cacheStored",
    level: "debug",
    event: "cache.stored",
    context: (e, options) => {
      const bytes = options.sizeOf?.(e.cacheKey);
      return bytes === undefined ? { cacheKey: e.cacheKey } : { cacheKey: e.cacheKey, bytes };
    },
  },
  {
    type: "cacheEvicted",
    level: "debug",
    event: "cache.evicted",
    context: (e) => {
      const v = e as CacheEvictedEvent;
      return { cacheKey: v.cacheKey, reason: v.reason, freedBytes: v.freedBytes };
    },
  },
  {
    type: "cacheExpired",
    level: "debug",
    event: "cache.expired",
    context: (e) => ({ cacheKey: e.cacheKey }),
  },
  {
    type: "cacheInvalidated",
    level: "debug",
    event: "cache.invalidated",
    context: (e) => {
      const i = e as CacheInvalidatedEvent;
      const context: LogContext = { mode: i.mode };
      if (i.cacheKey !== "*") context.cacheKey = i.cacheKey;
      if (i.tags?.length) context.tag = i.tags.join(",");
      return context;
    },
  },
  {
    type: "entryRevalidated",
    level: "debug",
    event: "revalidate.not_modified",
    context: (e) => ({ cacheKey: e.cacheKey }),
  },
  {
    type: "cacheSyncOrphaned",
    level: "debug",
    event: "index.orphan_detected",
    context: base,
  },
];

/**
 * Attaches the lifecycle logging for a cache. Returns a detach function.
 *
 * Three bus events are absent on purpose. `cacheCleared` and
 * `cacheSyncCompleted` carry their useful fields (entry counts, duration) in the
 * operation rather than on the event, so they are logged there. `downloadFailed`
 * fires once per *attempt* - subscribers count attempts - whereas the
 * `download.failed` record means "we gave up", so it is emitted from the catch
 * that surfaces the error, which is the only place that knows the difference.
 */
export function logBusEvents(emitter: CacheEventEmitter, log: Log, options: BusLogOptions = {}): BusLog {
  const always: Array<() => void> = [];
  let verbose: Array<() => void> = [];
  let verboseClaims = 0;

  const emit = (mapping: Mapping, event: CacheEvent): void => {
    // A key being traced uses the level its caller asked for, in either
    // direction: `logLevel: "trace"` to follow one request through, or
    // `"silent"` to keep one noisy poller out of an otherwise verbose log.
    const traced = options.levelFor?.(event.cacheKey);
    const effective = traced === undefined ? log : log.at(traced);
    if (!effective.enabled(mapping.level)) return;
    effective[mapping.level](mapping.event, mapping.context(event, options));
  };

  const subscribe = (mapping: Mapping): (() => void) =>
    emitter.on(mapping.type, (event) => emit(mapping, event));

  for (const mapping of MAPPINGS) {
    if (log.enabled(mapping.level)) always.push(subscribe(mapping));
  }

  return {
    detach(): void {
      for (const unsubscribe of always) unsubscribe();
      always.length = 0;
      for (const unsubscribe of verbose) unsubscribe();
      verbose = [];
      verboseClaims = 0;
    },
    retainVerbose(): () => void {
      if (++verboseClaims === 1) {
        verbose = MAPPINGS.filter((m) => !log.enabled(m.level)).map(subscribe);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (--verboseClaims === 0) {
          for (const unsubscribe of verbose) unsubscribe();
          verbose = [];
        }
      };
    },
  };
}
