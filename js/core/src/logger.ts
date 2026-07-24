/**
 * Cache lifecycle logger. Wraps the underlying namespaced logger with
 * cache-specific helpers (`hit`, `miss`, `evict`, `revalidate`, …) so
 * call sites read like a sequence of cache events rather than free-form
 * log messages.
 */
import { createNamespacedLogger, formatBytes, shortKey, setDebugNamespaces } from "./log.js";

export type { Logger, LogLevel, NamespacedLogger } from "./log.js";
export {
  setLogger,
  resetLogger,
  getLogger,
  createNamespacedLogger,
  isDebugEnabled,
  setDebugNamespaces,
  resetDebugNamespaces,
  formatBytes,
  shortKey,
} from "./log.js";

export interface CacheLogger {
  hit(key: string, latencyMs: number, sizeBytes: number): void;
  miss(key: string): void;
  done(key: string, latencyMs: number, sizeBytes: number): void;
  evict(key: string, reason: string, freedBytes: number): void;
  store(key: string, sizeBytes: number): void;
  revalidate(key: string): void;
  retry(url: string, attempt: number, maxRetries: number, delayMs: number, reason: string): void;
  warn(message: string): void;
}

/**
 * Creates a CacheLogger that uses the namespaced logging system.
 *
 * When `debug` is true, enables the "cache" namespace so all cache
 * lifecycle messages (HIT, MISS, STORE, etc.) appear in the console.
 * When false, lifecycle messages are silenced (but warn/error still work).
 */
export function createLogger(debug: boolean): CacheLogger {
  if (debug) {
    setDebugNamespaces(["*"]);
  }

  const log = createNamespacedLogger("cache");

  return {
    hit(key, latencyMs, sizeBytes) {
      log.debug(`HIT  ${shortKey(key)} (${latencyMs}ms, ${formatBytes(sizeBytes)} from disk)`);
    },
    miss(key) {
      log.debug(`MISS ${shortKey(key)} → downloading`);
    },
    done(key, latencyMs, sizeBytes) {
      log.debug(`DONE ${shortKey(key)} (${latencyMs}ms, ${formatBytes(sizeBytes)} downloaded)`);
    },
    evict(key, reason, freedBytes) {
      log.debug(`EVICT ${shortKey(key)} (${reason}, freed ${formatBytes(freedBytes)})`);
    },
    store(key, sizeBytes) {
      log.debug(`STORE ${shortKey(key)} (${formatBytes(sizeBytes)})`);
    },
    revalidate(key) {
      log.debug(`REVALIDATE ${shortKey(key)} (304 Not Modified)`);
    },
    retry(url, attempt, maxRetries, delayMs, reason) {
      log.debug(`RETRY ${shortKey(url)} attempt ${attempt + 1}/${maxRetries} in ${delayMs}ms (${reason})`);
    },
    warn(message) {
      log.warn(message);
    },
  };
}
