/**
 * A recording sink, for asserting on what was logged.
 *
 * Tests should assert on `(level, event, fields)` and never on message text, so
 * wording stays free to change without breaking a test suite - the same reason
 * the second positional argument is an event name rather than prose (§4).
 */
import type { EmittableLevel, LogContext, Logger } from "./types.js";

export interface RecordedLog {
  level: EmittableLevel;
  event: string;
  context?: LogContext;
}

export interface RecordingLogger extends Logger {
  readonly records: readonly RecordedLog[];
  /** Event names in emission order - the usual shape for a sequence assertion. */
  events(): string[];
  /** Every record for an event, in order. */
  ofEvent(event: string): RecordedLog[];
  /** The first record for an event, or undefined. */
  first(event: string): RecordedLog | undefined;
  clear(): void;
}

export function createRecordingLogger(): RecordingLogger {
  const records: RecordedLog[] = [];

  return {
    records,
    log(level, event, context) {
      records.push({ level, event, context });
    },
    events() {
      return records.map((r) => r.event);
    },
    ofEvent(event) {
      return records.filter((r) => r.event === event);
    },
    first(event) {
      return records.find((r) => r.event === event);
    },
    clear() {
      records.length = 0;
    },
  };
}
