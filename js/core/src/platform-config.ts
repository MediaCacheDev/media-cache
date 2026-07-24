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
 * Returns undefined outside of React Native environments.
 */
// CommonJS `require` shim so the React Native detection below typechecks
// without depending on `@types/node`. We deliberately do NOT add @types/node
// to this package — it would leak Node globals (`process`, `Buffer`, …) into
// every consumer's TS build. The `try/catch` keeps it safe to call in any env.
declare const require: (id: string) => { Platform?: { OS?: string } } | undefined;

export function detectNativePlatform(): NativePlatform | undefined {
  try {
    const mod = require("react-native");
    const Platform = mod?.Platform;
    if (Platform?.OS === "ios" || Platform?.OS === "android") {
      return Platform.OS;
    }
  } catch {
    // Not in React Native environment
  }
  return undefined;
}
