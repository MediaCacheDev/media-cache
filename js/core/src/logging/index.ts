/**
 * The logging facility. Design: docs/logging-and-error-handling-design.md.
 *
 * Public surface for apps: the `Logger` sink interface, `LogContext`, the level
 * type, and the two reference sinks. `Log`, `createLog` and the redactor are
 * ours - an app configures logging through `createCache({ logLevel, logger })`
 * and never constructs a log itself.
 */
export type { EmittableLevel, Log, LogContext, LogEventName, Logger, LogLevel } from "./types.js";
export { LOG_LEVELS, LogEvent, LOG_EVENT_LEVELS, ERROR_CODES } from "../log-vocabulary.js";
export type { ErrorCode, LogFieldName } from "../log-vocabulary.js";

export { attachLog, createLog, logOf, silentLog, type CreateLogOptions } from "./log.js";
export {
  DEFAULT_LOG_LEVEL,
  LOG_LEVEL_ENV_VAR,
  parseLogLevel,
  readLogLevelOverride,
  resolveLogLevel,
} from "./level.js";
export { consoleLogger, createConsoleLogger, noopLogger, type ConsoleLoggerOptions } from "./sinks.js";
export { logBusEvents, type BusLog, type BusLogOptions } from "./bus-log.js";
export { createRetryLog, type RetryLogTarget } from "./retry-log.js";
export { createRedactor, redactHeaders, redactUrl, relativizePath, REDACTED_HEADERS, type Redactor } from "./redact.js";
export { createRecordingLogger, type RecordedLog, type RecordingLogger } from "./testing.js";
