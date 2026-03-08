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

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)}GB`;
}

function shortKey(key: string): string {
  try {
    const url = new URL(key);
    return url.pathname.split("/").pop() || key;
  } catch {
    return key.split("/").pop() || key;
  }
}

export function createLogger(debug: boolean): CacheLogger {
  if (!debug) {
    return {
      hit: noop,
      miss: noop,
      done: noop,
      evict: noop,
      store: noop,
      revalidate: noop,
      retry: noop,
      warn: noop,
    };
  }

  return {
    hit(key, latencyMs, sizeBytes) {
      console.log(
        `[MediaCache] HIT  ${shortKey(key)} (${latencyMs}ms, ${formatBytes(sizeBytes)} from disk)`
      );
    },
    miss(key) {
      console.log(
        `[MediaCache] MISS ${shortKey(key)} → downloading`
      );
    },
    done(key, latencyMs, sizeBytes) {
      console.log(
        `[MediaCache] DONE ${shortKey(key)} (${latencyMs}ms, ${formatBytes(sizeBytes)} downloaded)`
      );
    },
    evict(key, reason, freedBytes) {
      console.log(
        `[MediaCache] EVICT ${shortKey(key)} (${reason}, freed ${formatBytes(freedBytes)})`
      );
    },
    store(key, sizeBytes) {
      console.log(
        `[MediaCache] STORE ${shortKey(key)} (${formatBytes(sizeBytes)})`
      );
    },
    revalidate(key) {
      console.log(
        `[MediaCache] REVALIDATE ${shortKey(key)} (304 Not Modified)`
      );
    },
    retry(url, attempt, maxRetries, delayMs, reason) {
      console.log(
        `[MediaCache] RETRY ${shortKey(url)} attempt ${attempt + 1}/${maxRetries} in ${delayMs}ms (${reason})`
      );
    },
    warn(message) {
      console.warn(`[MediaCache] ${message}`);
    },
  };
}

function noop(): void {}
