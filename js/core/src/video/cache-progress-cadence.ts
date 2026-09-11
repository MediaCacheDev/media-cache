/**
 * Shared `cacheProgress` cadence helpers for the `StreamHandle` family (design
 * §10). Both handles retune their producer from live subscriptions — the
 * progressive/MSE one off its buffered-range walk (`stream.ts`), the adaptive
 * one off composite coverage as members land (`adaptive-player.ts`) — and both
 * apply the per-subscription consumer throttle below on delivery. Keeping the
 * two in one place is what guarantees they honour `everyMs` identically.
 */
import type { StreamEventMap, StreamSubscribeOptions } from "../types.js";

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

/**
 * Subscription bookkeeping for a `cacheProgress` *producer*: whether to do the
 * work at all, how often, and whether to build the range array.
 *
 * None of the three is a plain counter. The rate is the minimum over live
 * throttled subscribers, and one unthrottled subscriber means "as fast as the
 * source produces" however many throttled ones sit beside it — so it cannot be
 * folded into the minimum. Both handles need exactly this, and computing
 * progress is the expensive part on either (a buffered-range walk on the
 * progressive path, a coverage read on the adaptive one), so the gate has to
 * sit in front of the work rather than filter the result.
 */
export interface CacheProgressCadence {
  /** Record a subscription. Returns its removal, which is idempotent. */
  add(opts?: StreamSubscribeOptions): () => void;
  /** Is anyone listening? The cheapest gate — no work at all when false. */
  hasSubscribers(): boolean;
  /**
   * Finest interval any live subscriber asked for. `0` means emit on every
   * write, which is what an unthrottled subscriber is asking for and the
   * historical default when nobody states a rate.
   */
  gateMs(): number;
  /** Did any live subscriber opt into the merged range array? */
  wantsRanges(): boolean;
  /**
   * True when {@link gateMs} has elapsed since the last emit, recording this
   * one when it has. Call it immediately before producing, not before
   * deciding to: it moves the anchor.
   *
   * The leading frame always passes, as it does on the consumer throttle —
   * otherwise a buffer bar sits at zero until the second write, and how long
   * that took would depend on the epoch rather than on the interval.
   */
  shouldEmitNow(now?: number): boolean;
}

export function createCacheProgressCadence(): CacheProgressCadence {
  const throttled: number[] = [];
  let unthrottled = 0;
  let rangeWanters = 0;
  let subscribers = 0;
  let lastEmitMs = 0;
  let emitted = false;

  function gateMs(): number {
    if (unthrottled > 0) return 0;
    let min = Infinity;
    for (const v of throttled) if (v < min) min = v;
    return min === Infinity ? 0 : min;
  }

  return {
    add(opts) {
      const everyMs = opts?.everyMs ?? 0;
      // Default-on, unlike the native SDKs' `wantsRanges` — the web buffer-bar
      // helpers are the common consumer here.
      const wantsRanges = opts?.includeRanges !== false;
      subscribers++;
      if (everyMs > 0) throttled.push(everyMs);
      else unthrottled++;
      if (wantsRanges) rangeWanters++;
      let removed = false;
      return () => {
        // Guarded because an unsubscribe handed to a framework effect can run
        // twice, and decrementing twice would leave the producer gated off for
        // subscribers that are still live.
        if (removed) return;
        removed = true;
        subscribers--;
        if (everyMs > 0) {
          const i = throttled.indexOf(everyMs);
          if (i >= 0) throttled.splice(i, 1);
        } else if (unthrottled > 0) {
          unthrottled--;
        }
        if (wantsRanges && rangeWanters > 0) rangeWanters--;
      };
    },
    hasSubscribers: () => subscribers > 0,
    gateMs,
    wantsRanges: () => rangeWanters > 0,
    shouldEmitNow(now = Date.now()) {
      const gate = gateMs();
      if (gate <= 0) return true;
      if (emitted && now - lastEmitMs < gate) return false;
      emitted = true;
      lastEmitMs = now;
      return true;
    },
  };
}
