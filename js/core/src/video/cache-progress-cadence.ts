/**
 * Shared `cacheProgress` cadence helpers for the `StreamHandle` family (design
 * §10). The progressive/MSE handle (`stream.ts`) also retunes its *producer* via
 * a stream-scoped gate; the adaptive handle (`adaptive-stream-handle.ts`) has no
 * byte-level producer to retune (hls.js / dash.js own their buffers), so it uses
 * only the per-subscription consumer throttle below. Keeping the throttle in one
 * place guarantees both handles honour `everyMs` identically.
 */
import type { StreamEventMap } from "../types.js";

/**
 * Per-subscription consumer throttle for `cacheProgress`. Delivers the leading
 * frame for free, then at most one frame per `everyMs`; the terminal 100% frame
 * always passes so a coarse subscriber still lands the final buffer state.
 * Mirrors the `everyMs` gate of `makeThrottled` on `DownloadHandle.on`.
 */
export function makeCacheProgressThrottle(
  listener: (event: StreamEventMap["cacheProgress"]) => void,
  everyMs: number,
): (event: StreamEventMap["cacheProgress"]) => void {
  let last = 0;
  let seen = false;
  return (event) => {
    const now = Date.now();
    if (!seen || event.percent >= 100 || now - last >= everyMs) {
      seen = true;
      last = now;
      listener(event);
    }
  };
}
