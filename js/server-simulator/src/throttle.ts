import type { ThrottleConfig } from "./types.js";

const DEFAULT_CHUNK_SIZE = 16384;

/**
 * Creates a ReadableStream that delivers `data` at a throttled rate.
 * Chunking and inter-chunk delays simulate real bandwidth limits.
 */
export function throttledStream(
  data: ArrayBuffer,
  config: ThrottleConfig
): ReadableStream<Uint8Array> {
  const chunkSize = config.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const bps = config.bytesPerSecond;
  const bytes = new Uint8Array(data);
  let offset = 0;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }

      const end = Math.min(offset + chunkSize, bytes.byteLength);
      const chunk = bytes.slice(offset, end);
      const delayMs = (chunk.byteLength / bps) * 1000;

      if (delayMs > 0) {
        await new Promise<void>((r) => setTimeout(r, delayMs));
      }

      controller.enqueue(chunk);
      offset = end;
    },
  });
}

/** Compute total expected delivery time in ms for a given size and throttle config. */
export function estimateDeliveryMs(
  sizeBytes: number,
  config: ThrottleConfig
): number {
  return (sizeBytes / config.bytesPerSecond) * 1000;
}
