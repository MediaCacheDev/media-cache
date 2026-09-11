/**
 * The hls.js / dash.js instances the web player should use.
 *
 * Neither library is bundled, and neither can be loaded on your behalf. The
 * two together roughly double a web bundle, so shipping them to every consumer
 * would be rude; and the lazy fallback inside the core is a runtime `import()`
 * of a bare specifier, which a browser has no way to resolve. So on web the
 * app hands them in, once, at bootstrap.
 *
 * Only the **web** player reads this. On Capacitor iOS / Android the plugin
 * routes `createPlayer` to AVPlayer / ExoPlayer, which parse these formats
 * themselves — calling the setter there is harmless but pointless, so guard
 * the import if you care about the size of the native WebView bundle:
 *
 * ```ts
 * import { Capacitor } from '@capacitor/core';
 * import { setAdaptiveLibs } from 'media-cache-capacitor';
 *
 * if (Capacitor.getPlatform() === 'web') {
 *   const [{ default: Hls }, dashjs] = await Promise.all([
 *     import('hls.js'),
 *     import('dashjs'),
 *   ]);
 *   setAdaptiveLibs({ hls: Hls, dash: dashjs });
 * }
 * ```
 *
 * Supply only what you need: an app that serves HLS and no DASH can pass
 * `{ hls }` alone, and a DASH source will then fail with a message saying so
 * rather than failing silently.
 */
export interface AdaptiveLibs {
  /** The `hls.js` default export (the `Hls` class). */
  hls?: unknown;
  /** The `dashjs` module namespace (`import * as dashjs from 'dashjs'`). */
  dash?: unknown;
}

let registered: AdaptiveLibs = {};

/**
 * Register the adaptive player libraries for the web player.
 *
 * Call once before creating a player. Calling again replaces the previous
 * registration, which is what a hot-reloading dev server does on every edit.
 */
export function setAdaptiveLibs(libs: AdaptiveLibs): void {
  registered = { ...libs };
}

/** What {@link setAdaptiveLibs} last registered. Empty when never called. */
export function getAdaptiveLibs(): AdaptiveLibs {
  return registered;
}
