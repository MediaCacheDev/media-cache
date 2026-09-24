/**
 * The platform, for the binding's copy of `MediaCache.create`.
 *
 * Both entries publish it before exporting anything - `./index.ts` as
 * `Platform.OS`, `./index.web.ts` as `"web"` - so reading the tag is enough
 * here, and keeps this module free of a `react-native` import the web entry
 * does not make. The core's detector of the same name has more to do, since
 * the core cannot count on either entry having run.
 */
type DetectedPlatform = 'ios' | 'android' | 'web' | 'macos' | 'windows' | 'unknown';

const KNOWN: ReadonlySet<string> = new Set(['ios', 'android', 'web', 'macos', 'windows']);

export async function detectPlatformAsync(): Promise<DetectedPlatform> {
  const tagged = (globalThis as { __MEDIA_CACHE_PLATFORM__?: string }).__MEDIA_CACHE_PLATFORM__;
  return tagged !== undefined && KNOWN.has(tagged) ? (tagged as DetectedPlatform) : 'unknown';
}
