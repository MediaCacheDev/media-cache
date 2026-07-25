/**
 * The logging contract. See docs/logging-and-error-handling-design.md §4.
 *
 * Two distinct objects live here and only one is user-facing:
 *
 * - `Logger` is the **sink**. Apps implement it, or use one of ours. It has a
 *   single method, which is what makes it portable to Kotlin/Swift/C, and it
 *   knows nothing about levels — filtering happens before it is called.
 * - `Log` is our **internal facade**. It holds the configured level, gates on it
 *   with an integer compare, redacts, and dispatches to the sink. Call sites in
 *   this package use `Log`; apps never see it.
 */
import type { EmittableLevel, LogContextFields, LogEventName, LogLevel } from "../log-vocabulary.js";

export type { EmittableLevel, LogEventName, LogLevel };

/**
 * Structured fields attached to a record. Known fields come from the shared
 * registry (`logging/vocabulary.json`), so `bytes` means the same thing on every
 * platform; extra keys are permitted but are not part of the cross-SDK contract.
 *
 * Pass fields, never pre-formatted strings — an app forwarding these to pino,
 * Timber or OSLog wants to filter and query on them.
 */
export interface LogContext extends LogContextFields {
  [key: string]: unknown;
}

/**
 * The sink. One method, so an implementer writes one adapter rather than five.
 *
 * Implementations must not throw; if one does, we contain it and keep the cache
 * running. They may be called from any async continuation, so they should be
 * cheap and must not re-enter the cache.
 */
export interface Logger {
  log(level: EmittableLevel, event: LogEventName | string, context?: LogContext): void;
}

/**
 * Our side of the boundary. `event` is typed against the registry, so a typo or
 * an unregistered name is a compile error rather than a dashboard that silently
 * stops matching.
 */
export interface Log {
  /**
   * True when a record at this level would be emitted. Guard with this only when
   * *producing* the context costs something — a plain call already skips the
   * sink, redaction and formatting on its own.
   */
  enabled(level: EmittableLevel): boolean;
  trace(event: LogEventName, context?: LogContext): void;
  debug(event: LogEventName, context?: LogContext): void;
  info(event: LogEventName, context?: LogContext): void;
  warn(event: LogEventName, context?: LogContext): void;
  error(event: LogEventName, context?: LogContext): void;
  /**
   * A log that merges `defaults` into every record — `log.child({ cacheId })`
   * or `log.child({ sessionId })`. Shares the parent's sink, level and redactor.
   *
   * Note this binds context rather than prefixing event names: events stay
   * spelled out in full at the call site, which keeps them greppable and keeps
   * them checkable against `LogEventName`.
   */
  child(defaults: LogContext): Log;
  /**
   * The same log gated at a different level, for one request rather than the
   * whole cache — `cache.get(url, { logLevel: "trace" })`. Sink, redactor and
   * bound context are shared; only the threshold differs.
   *
   * The environment override still wins (§7), so a per-call `"silent"` cannot
   * hide records from someone debugging a live app.
   */
  at(level: LogLevel): Log;
}
