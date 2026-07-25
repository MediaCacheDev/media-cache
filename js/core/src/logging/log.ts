/**
 * The internal log facade — one per cache, with a `child()` per subsystem.
 *
 * The level lives here rather than on the app's sink (design doc §4): we are the
 * ones who would waste work building context, we already hold the configured
 * level, and keeping the check on our side means the sink contract stays a single
 * method that five languages can mirror.
 */
import { LOG_LEVELS, type EmittableLevel, type LogEventName, type LogLevel } from "../log-vocabulary.js";
import { resolveLogLevel } from "./level.js";
import { createRedactor, type Redactor } from "./redact.js";
import { consoleLogger } from "./sinks.js";
import type { Log, LogContext, Logger } from "./types.js";

export interface CreateLogOptions {
  /** Where records go. Defaults to the console sink. */
  sink?: Logger;
  /**
   * Configured level. An environment override, if present and valid, wins over
   * this — see §7 and `resolveLogLevel`.
   */
  level?: LogLevel;
  /** Strip credentials and query strings from URL fields. Default true. */
  redactUrls?: boolean;
  /** Fields merged into every record, e.g. `{ cacheId }`. */
  defaults?: LogContext;
}

/** State shared by a root log and all of its children. */
interface Shared {
  sink: Logger;
  threshold: number;
  redact: Redactor;
  /**
   * A sink that throws is reported once, then treated as ordinary. Held in a
   * box because `at()` makes a sibling with its own threshold — the "once" has
   * to mean once per cache, not once per level.
   */
  failure: { reported: boolean };
}

export function createLog(options: CreateLogOptions = {}): Log {
  const shared: Shared = {
    sink: options.sink ?? consoleLogger,
    threshold: LOG_LEVELS[resolveLogLevel(options.level)],
    redact: createRedactor(options.redactUrls ?? true),
    failure: { reported: false },
  };
  return build(shared, options.defaults);
}

function build(shared: Shared, defaults?: LogContext): Log {
  const hasDefaults = defaults !== undefined && Object.keys(defaults).length > 0;

  const emit = (level: EmittableLevel, event: string, context?: LogContext): void => {
    // Integer compare against our own level. This is the whole gate; at `warn`,
    // a `trace` call gets no redaction, no formatting and no sink dispatch.
    if (LOG_LEVELS[level] < shared.threshold) return;

    const merged = hasDefaults ? { ...defaults, ...context } : context;
    try {
      shared.sink.log(level, event, shared.redact(merged));
    } catch (error) {
      reportSinkFailure(shared, error);
    }
  };

  return {
    enabled: (level: EmittableLevel) => LOG_LEVELS[level] >= shared.threshold,
    trace: (event: LogEventName, context?: LogContext) => emit("trace", event, context),
    debug: (event: LogEventName, context?: LogContext) => emit("debug", event, context),
    info: (event: LogEventName, context?: LogContext) => emit("info", event, context),
    warn: (event: LogEventName, context?: LogContext) => emit("warn", event, context),
    error: (event: LogEventName, context?: LogContext) => emit("error", event, context),
    child: (childDefaults: LogContext) => build(shared, hasDefaults ? { ...defaults, ...childDefaults } : childDefaults),
    at: (level: LogLevel) => {
      const threshold = LOG_LEVELS[resolveLogLevel(level)];
      if (threshold === shared.threshold) return build(shared, defaults);
      return build({ ...shared, threshold }, defaults);
    },
  };
}

/**
 * A throwing sink is an app bug, and it must not take the cache with it. We
 * cannot report it through the sink — that is the broken component — so this is
 * the one place a direct console write is correct. Reported once per cache, then
 * we keep calling the sink in case the failure was transient.
 */
function reportSinkFailure(shared: Shared, error: unknown): void {
  if (shared.failure.reported) return;
  shared.failure.reported = true;
  try {
    // eslint-disable-next-line no-console -- the sink is what failed; see above
    console.error("[MediaCache] the configured logger threw; logging continues but records may be lost", error);
  } catch {
    // A console that throws is beyond our help.
  }
}

/**
 * A log that emits nothing.
 *
 * For helpers with no access to a cache instance, so they can take
 * `log: Log = silentLog` instead of reaching for module-level global state —
 * which is what the previous logging layer did, and defect D1.
 */
export const silentLog: Log = Object.freeze({
  enabled: () => false,
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLog,
  at: () => silentLog,
});

/**
 * The log belonging to a cache instance.
 *
 * Every real cache has one, but tests and adapters routinely stand up partial
 * cache objects, and a missing log should make those silent rather than make
 * them crash. Callers therefore go through this instead of reading `_log`
 * directly.
 */
export function logOf(cache: { _log?: Log } | null | undefined): Log {
  return cache?._log ?? silentLog;
}

/**
 * Hand a component the log of the cache that is about to use it.
 *
 * Storage adapters are built by the app and passed in, so they cannot ask a
 * cache for its log — the cache gives them one instead, and their records then
 * carry its `cacheId` and obey its level. Adapters used standalone simply never
 * receive it and stay silent. Duck-typed so a custom adapter that has never
 * heard of this is unaffected.
 */
export function attachLog(target: unknown, log: Log): void {
  const attachable = target as { _attachLog?: (log: Log) => void } | null | undefined;
  attachable?._attachLog?.(log);
}
