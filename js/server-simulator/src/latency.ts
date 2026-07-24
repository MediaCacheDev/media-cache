import type { LatencyConfig } from "./types.js";

/** Compute a delay in ms based on the latency config. */
export function computeLatency(config?: LatencyConfig): number {
  if (!config) return 0;
  if (config.fixedMs != null) return config.fixedMs;
  const min = config.minMs ?? 0;
  const max = config.maxMs ?? 0;
  if (min >= max) return min;
  return min + Math.random() * (max - min);
}

/** Returns a promise that resolves after the configured delay. */
export function delay(config?: LatencyConfig): Promise<void> {
  const ms = computeLatency(config);
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}
