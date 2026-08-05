/**
 * Platform-specific configuration resolution for React Native.
 *
 * Allows users to specify per-platform overrides for storage and networking:
 *   - `native` — fallback for both iOS and Android
 *   - `ios` — iOS-specific override
 *   - `android` — Android-specific override
 *
 * Resolution order: platform-specific → native → default (undefined).
 */

import { taggedPlatform } from "./platform-tag.js";

export type NativePlatform = "ios" | "android";

/**
 * A config value that may vary per platform.
 *
 * If T is provided directly, it applies to all platforms.
 * If an object with `native`/`ios`/`android` keys is provided,
 * the resolution logic picks the right one at init time.
 */
export type PlatformSpecific<T> = T | PlatformOverrides<T>;

export interface PlatformOverrides<T> {
  native?: T;
  ios?: T;
  android?: T;
}

export interface NativeStorageConfig {
  adapter: string;
  location?: string;
  [key: string]: unknown;
}

export interface NativeNetworkingConfig {
  adapter: string;
  instance?: unknown;
  [key: string]: unknown;
}

export interface NativePlatformConfig {
  storage?: PlatformSpecific<NativeStorageConfig>;
  networking?: PlatformSpecific<NativeNetworkingConfig>;
}

function isPlatformOverrides<T>(value: T | PlatformOverrides<T>): value is PlatformOverrides<T> {
  if (value == null || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return "native" in obj || "ios" in obj || "android" in obj;
}

/**
 * Resolve a platform-specific config value for the given platform.
 *
 * Resolution: platform key → `native` → `defaultValue`.
 */
export function resolvePlatformValue<T>(
  config: PlatformSpecific<T> | undefined,
  platform: NativePlatform,
  defaultValue?: T,
): T | undefined {
  if (config === undefined) return defaultValue;

  if (!isPlatformOverrides(config)) {
    return config;
  }

  const overrides = config;
  const platformValue = platform === "ios" ? overrides.ios : overrides.android;
  if (platformValue !== undefined) return platformValue;
  if (overrides.native !== undefined) return overrides.native;
  return defaultValue;
}

/**
 * Resolve the full native platform config for a given platform.
 * Resolves each field (storage, networking) independently.
 */
export function resolveNativePlatformConfig(
  config: NativePlatformConfig,
  platform: NativePlatform,
): {
  storage: NativeStorageConfig | undefined;
  networking: NativeNetworkingConfig | undefined;
} {
  return {
    storage: resolvePlatformValue(config.storage, platform),
    networking: resolvePlatformValue(config.networking, platform),
  };
}

/**
 * Detect the current React Native platform at runtime.
 *
 * Reads the platform `media-cache-react-native` publishes when it loads, so
 * this answers on a device once the binding is in the graph — which it is
 * wherever a native cache exists — and `undefined` everywhere else. It does
 * not ask `react-native` itself: doing so by name is fatal under Metro in
 * release builds, and survivably wrong elsewhere (in Node the package resolves
 * to its iOS build and reports `"ios"` off a server). See `./platform-tag.ts`.
 *
 * `createReactNativeCache` needs an answer before the binding has necessarily
 * loaded, and uses the async detection in `./react-native/platform-storage.ts`
 * for it.
 */
export function detectNativePlatform(): NativePlatform | undefined {
  const tagged = taggedPlatform();
  return tagged === "ios" || tagged === "android" ? tagged : undefined;
}
