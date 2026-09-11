/**
 * Sniffing an adaptive manifest from its URL.
 *
 * Its own module, away from `adaptive-player.ts`, because the question "is
 * this a manifest?" is asked by code that then wants nothing to do with
 * adaptive playback — `<CachedVideo>` asks only so it can refuse the URL.
 * Importing the sniffer from the player would pull the hls.js loader and the
 * dash.js interceptor in behind it, which tree-shaking may or may not remove
 * (Metro, notably, may not).
 */

/** The two adaptive streaming formats with a cached playback path. */
export type AdaptiveFormat = "hls" | "dash";

// Anchored on the extension, allowing a query string or fragment after it, so
// `master.m3u8?token=…` still reads as HLS. A signed or extensionless manifest
// URL cannot be sniffed at all — those callers pass an explicit `format`.
const HLS_RE = /\.m3u8(\?|#|$)/i;
const DASH_RE = /\.mpd(\?|#|$)/i;

/** Sniff `"hls"` / `"dash"` from a URL extension, else `null`. */
export function detectAdaptiveFormat(url: string): AdaptiveFormat | null {
  if (HLS_RE.test(url)) return "hls";
  if (DASH_RE.test(url)) return "dash";
  return null;
}
