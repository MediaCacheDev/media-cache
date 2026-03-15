import type { ErrorConfig, SimResponse } from "./types.js";

/**
 * Determine whether this request should be intercepted by an error simulation.
 * Returns null if the request should proceed normally, or a SimResponse for the error.
 */
export function maybeSimulateError(
  config?: ErrorConfig
): SimResponse | "timeout" | null {
  if (!config) return null;

  if (config.forceStatus) {
    return {
      status: config.forceStatus,
      headers: { "Content-Type": "text/plain" },
      body: encode(`Simulated error: ${config.forceStatus}`),
    };
  }

  if (config.rate503 && Math.random() < config.rate503) {
    return {
      status: 503,
      headers: {
        "Content-Type": "text/plain",
        "Retry-After": "5",
      },
      body: encode("Service Unavailable (simulated)"),
    };
  }

  if (config.timeoutRate && Math.random() < config.timeoutRate) {
    return "timeout";
  }

  return null;
}

/**
 * Determine whether to simulate a mid-stream drop.
 */
export function shouldDropConnection(config?: ErrorConfig): boolean {
  if (!config?.dropRate) return false;
  return Math.random() < config.dropRate;
}

function encode(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}
