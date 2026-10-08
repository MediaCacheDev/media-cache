/**
 * Level resolution, including the environment override.
 *
 * See docs/logging-and-error-handling-design.md §7. The override exists to turn
 * on logging in a deployed app you cannot rebuild, so it **wins over config** -
 * but it moves the level only, never the sink. An environment variable must not
 * be able to redirect an app's logs somewhere new.
 */
import { LOG_LEVELS, type EmittableLevel, type LogLevel } from "../log-vocabulary.js";

/** Quiet by default: real problems surface, normal operation says nothing. */
export const DEFAULT_LOG_LEVEL: LogLevel = "warn";

export const LOG_LEVEL_ENV_VAR = "MEDIACACHE_LOG_LEVEL";

/** Parses a level name, case-insensitively. Returns undefined for anything unrecognised. */
export function parseLogLevel(value: unknown): LogLevel | undefined {
  if (typeof value !== "string") return undefined;
  const cacheKey = value.trim().toLowerCase();
  return cacheKey in LOG_LEVELS ? (cacheKey as LogLevel) : undefined;
}

/**
 * Reads `MEDIACACHE_LOG_LEVEL` from the environment, then from `localStorage`.
 *
 * Deliberately not memoised. The previous implementation cached the equivalent
 * lookup in module state on first use, which made it unsettable from tests and
 * dependent on which module happened to load first (design doc D2). This runs
 * once per cache construction, so there is nothing to save.
 */
export function readLogLevelOverride(): LogLevel | undefined {
  let raw: string | undefined;

  try {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
    raw = env?.[LOG_LEVEL_ENV_VAR];
  } catch {
    // No `process` in this runtime (browser, some RN configurations).
  }

  if (!raw) {
    try {
      raw = localStorage.getItem(LOG_LEVEL_ENV_VAR) ?? undefined;
    } catch {
      // No `localStorage` (Node, SSR, RN) or access denied by a strict CSP.
    }
  }

  return parseLogLevel(raw);
}

/**
 * The effective level for a cache: the override if one is set and valid,
 * otherwise the configured level, otherwise the default.
 *
 * An unparseable override is ignored rather than treated as `silent`, so a typo
 * in a debugging session cannot accidentally turn all logging off.
 */
export function resolveLogLevel(configured?: LogLevel): LogLevel {
  return readLogLevelOverride() ?? configured ?? DEFAULT_LOG_LEVEL;
}

/** Numeric threshold for a level. `silent` is 100, so no record can clear it. */
export function thresholdOf(level: LogLevel): number {
  return LOG_LEVELS[level];
}

export function isEmittable(level: LogLevel, threshold: number): level is EmittableLevel {
  return LOG_LEVELS[level] >= threshold;
}
