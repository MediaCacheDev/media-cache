// ─── Types ───────────────────────────────────────────────

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug?: (...args: unknown[]) => void;
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
}

export interface NamespacedLogger {
  debug: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

// ─── Global Logger ───────────────────────────────────────

const defaultLogger: Logger = {
  debug(...args: unknown[]) {
    (console.debug ?? console.log).apply(console, args);
  },
  info(...args: unknown[]) {
    console.log.apply(console, args);
  },
  warn(...args: unknown[]) {
    console.warn.apply(console, args);
  },
  error(...args: unknown[]) {
    console.error.apply(console, args);
  },
};

let activeLogger: Logger = defaultLogger;

/**
 * Replace the global logger with a custom implementation.
 * Partial — only the provided methods are replaced.
 */
export function setLogger(custom: Logger): void {
  activeLogger = { ...activeLogger, ...custom };
}

/**
 * Reset to the default console-based logger.
 */
export function resetLogger(): void {
  activeLogger = defaultLogger;
}

/**
 * Get the currently active logger.
 */
export function getLogger(): Logger {
  return activeLogger;
}

// ─── Namespace Filtering ─────────────────────────────────

let enabledNamespaces: string[] | null = null;

function loadDebugSetting(): void {
  if (enabledNamespaces !== null) return;

  let value: string | undefined;

  try {
    if (typeof globalThis !== "undefined" && (globalThis as any).process?.env?.CACHE_DEBUG) {
      value = (globalThis as any).process.env.CACHE_DEBUG;
    }
  } catch {
    // process.env not available
  }

  if (!value) {
    try {
      if (typeof localStorage !== "undefined") {
        value = localStorage.getItem("CACHE_DEBUG") ?? undefined;
      }
    } catch {
      // localStorage not available (SSR, RN, etc.)
    }
  }

  enabledNamespaces = value
    ? value.split(",").map((s) => s.trim()).filter(Boolean)
    : [];
}

/**
 * Check whether debug output is enabled for a given namespace.
 */
export function isDebugEnabled(namespace: string): boolean {
  loadDebugSetting();
  return (
    enabledNamespaces!.includes("*") ||
    enabledNamespaces!.includes(namespace)
  );
}

/**
 * Programmatically set enabled debug namespaces (overrides env/localStorage).
 */
export function setDebugNamespaces(namespaces: string | string[]): void {
  enabledNamespaces = Array.isArray(namespaces) ? namespaces : namespaces.split(",").map(s => s.trim());
}

/**
 * Reset debug namespace configuration (re-reads from env/localStorage on next check).
 */
export function resetDebugNamespaces(): void {
  enabledNamespaces = null;
}

// ─── Namespaced Logger Factory ───────────────────────────

/**
 * Creates a logger scoped to a namespace.
 *
 * - `debug()` only outputs when the namespace is enabled via CACHE_DEBUG
 * - `info()`, `warn()`, `error()` always output
 *
 * Usage:
 * ```ts
 * const log = createNamespacedLogger("strategy");
 * log.debug("cache-first resolved", key);    // only if CACHE_DEBUG=strategy or *
 * log.warn("Content-Length mismatch", url);   // always
 * ```
 */
export function createNamespacedLogger(namespace: string): NamespacedLogger {
  const prefix = `[cache:${namespace}]`;

  return {
    debug(...args: unknown[]) {
      if (!isDebugEnabled(namespace)) return;
      activeLogger.debug?.(prefix, ...args);
    },
    info(...args: unknown[]) {
      activeLogger.info?.(prefix, ...args);
    },
    warn(...args: unknown[]) {
      activeLogger.warn?.(prefix, ...args);
    },
    error(...args: unknown[]) {
      activeLogger.error?.(prefix, ...args);
    },
  };
}

// ─── Formatting Helpers ──────────────────────────────────

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)}GB`;
}

export function shortKey(key: string): string {
  try {
    const url = new URL(key);
    return url.pathname.split("/").pop() || key;
  } catch {
    return key.split("/").pop() || key;
  }
}
