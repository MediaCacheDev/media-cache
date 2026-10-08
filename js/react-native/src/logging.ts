/**
 * The bridge's logging facade. Design: docs/logging-and-error-handling-design.md.
 *
 * A deliberate near-copy of the core's `createLog` rather than an import of it:
 * `media-cache` is an *optional* peer here, and a native-only app should not
 * have to install the JavaScript engine to get a log line. The contract is
 * identical in both, so a sink written for one works with the other.
 */
import { LOG_LEVELS, type EmittableLevel, type LogEventName, type LogLevel } from './log-vocabulary';

/** Structured fields keyed by `LogFieldName`; extra keys are allowed. */
export type LogContext = Record<string, unknown>;

/**
 * Where records go. One method, so an adapter for pino, Sentry or console is a
 * one-liner and the shape matches the Kotlin, Swift and Dart sinks.
 *
 * `level` is already filtered against the configured level. `event` is a stable
 * name such as `bridge.call_failed` - safe to group and alert on. URLs in
 * `context` are already redacted unless the cache was configured otherwise.
 */
export interface Logger {
  log(level: EmittableLevel, event: string, context?: LogContext): void;
}

/** The SDK's own view: a cheap gate plus context that is only built if used. */
export interface Log {
  enabled(level: EmittableLevel): boolean;
  trace(event: LogEventName, context?: LogContext): void;
  debug(event: LogEventName, context?: LogContext): void;
  info(event: LogEventName, context?: LogContext): void;
  warn(event: LogEventName, context?: LogContext): void;
  error(event: LogEventName, context?: LogContext): void;
  /**
   * Hands a record to the sink without consulting the level.
   *
   * For records forwarded from native, which were already levelled by the side
   * that emitted them. Re-gating here would drop exactly the records a host
   * deliberately asked native for - `forwardTrace` being the clearest case.
   * Bound fields and sink-failure handling still apply, so a forwarded record
   * is indistinguishable from a local one once it reaches the sink.
   */
  deliver(level: EmittableLevel, event: string, context?: LogContext): void;
  child(defaults: LogContext): Log;
}

export interface CreateLogOptions {
  sink?: Logger;
  level?: LogLevel;
  redactUrls?: boolean;
  defaults?: LogContext;
}

const STRIPPED = '?…';

/**
 * Keeps scheme, host and path - enough to identify what was fetched - and drops
 * everything that authorises fetching it.
 */
export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.username = '';
    u.password = '';
    const hadQuery = u.search.length > 0;
    return `${u.protocol}//${u.host}${u.pathname}${hadQuery ? STRIPPED : ''}`;
  } catch {
    const q = raw.indexOf('?');
    return q === -1 ? raw : `${raw.slice(0, q)}${STRIPPED}`;
  }
}

function isUrlField(cacheKey: string): boolean {
  return cacheKey.length >= 3 && cacheKey.slice(-3).toLowerCase() === 'url';
}

/**
 * A signature does not only travel in fields called "url": the default cache
 * key *is* the request URL, so a name-based rule alone leaks it in `cacheKey` on
 * the first signed request. An app-authored key like `video?id=7` has no scheme
 * and is left alone.
 */
function needsRedaction(cacheKey: string, value: string): boolean {
  if (!value.includes('?') && !value.includes('@')) return false;
  return isUrlField(cacheKey) || value.includes('://');
}

function redactContext(context: LogContext | undefined): LogContext | undefined {
  if (!context) return context;
  let copy: LogContext | undefined;
  for (const cacheKey of Object.keys(context)) {
    const value = context[cacheKey];
    if (typeof value === 'string' && needsRedaction(cacheKey, value)) {
      const redacted = redactUrl(value);
      if (redacted !== value) (copy ??= { ...context })[cacheKey] = redacted;
    }
  }
  return copy ?? context;
}

/**
 * Anything can be thrown; a log record wants an Error. Preserves the original
 * when it already is one, so the stack survives.
 */
export function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/** Discards everything. What a cache with no configured level gets. */
export const noopLogger: Logger = { log: () => {} };

/** Writes one line per record, which is what `logLevel` alone should give you. */
export const consoleLogger: Logger = {
  log(level, event, context) {
    const line = context && Object.keys(context).length > 0 ? [event, context] : [event];
    // eslint-disable-next-line no-console
    const write = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
    write('[media-cache]', ...line);
  },
};

export function createLog(options: CreateLogOptions = {}): Log {
  const sink = options.sink ?? consoleLogger;
  const threshold = LOG_LEVELS[options.level ?? 'warn'];
  const redact = options.redactUrls === false ? (c?: LogContext) => c : redactContext;
  let sinkFailureReported = false;

  const build = (defaults?: LogContext): Log => {
    const hasDefaults = defaults !== undefined && Object.keys(defaults).length > 0;

    const deliver = (level: EmittableLevel, event: string, context?: LogContext): void => {
      try {
        sink.log(level, event, redact(hasDefaults ? { ...defaults, ...context } : context));
      } catch (error) {
        // A throwing sink is an app bug and must not take the bridge with it.
        // It cannot be reported through the sink, so this is the one place a
        // direct console write is correct - once, then we keep trying in case
        // the failure was transient.
        if (!sinkFailureReported) {
          sinkFailureReported = true;
          // eslint-disable-next-line no-console
          console.error('[media-cache] logger threw; records may be lost', error);
        }
      }
    };

    const emit = (level: EmittableLevel, event: string, context?: LogContext): void => {
      if (LOG_LEVELS[level] < threshold) return;
      deliver(level, event, context);
    };

    return {
      enabled: (level) => LOG_LEVELS[level] >= threshold,
      trace: (event, context) => emit('trace', event, context),
      debug: (event, context) => emit('debug', event, context),
      info: (event, context) => emit('info', event, context),
      warn: (event, context) => emit('warn', event, context),
      error: (event, context) => emit('error', event, context),
      deliver,
      child: (childDefaults) => build(hasDefaults ? { ...defaults, ...childDefaults } : childDefaults),
    };
  };

  return build(options.defaults);
}

/** For code paths that run before or without a configured cache. */
export const silentLog: Log = createLog({ sink: noopLogger, level: 'silent' });
