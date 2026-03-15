import type { StorageAdapter } from "media-cache-core";
import { PlatformError } from "media-cache-core";

/**
 * Per-platform storage configuration for React Native.
 *
 * Usage:
 * ```ts
 * import { resolvePlatformStorage } from "media-cache-react-native";
 * import RNFS from "react-native-fs";
 * import { Platform } from "react-native";
 *
 * const storage = resolvePlatformStorage({
 *   native: new RNFSStorageAdapter({ fs: RNFS, location: "cache" }),
 *   web: new IndexedDBStorageAdapter(),
 * });
 * ```
 */
export interface PlatformStorageConfig {
  /** Storage adapter for Android and iOS. */
  native?: StorageAdapter;
  /** Storage adapter for react-native-web. */
  web?: StorageAdapter;
  /** Storage adapter for macOS (react-native-macos). */
  macos?: StorageAdapter;
  /** Storage adapter for Windows (react-native-windows). */
  windows?: StorageAdapter;
  /** Fallback adapter if no platform match is found. */
  default?: StorageAdapter;
}

/**
 * Detect the current platform.
 * Works with React Native's Platform module or falls back to heuristics.
 */
export function detectPlatform(): "ios" | "android" | "web" | "macos" | "windows" | "unknown" {
  try {
    // Try React Native's Platform module
    const Platform = require("react-native").Platform;
    if (Platform?.OS) return Platform.OS as any;
  } catch {
    // Not in React Native context
  }

  // Browser heuristic
  if (typeof window !== "undefined" && typeof document !== "undefined") {
    return "web";
  }

  return "unknown";
}

/**
 * Resolve the correct StorageAdapter for the current platform.
 *
 * Throws if no adapter is configured for the detected platform
 * and no default is provided.
 */
export function resolvePlatformStorage(config: PlatformStorageConfig): StorageAdapter {
  const platform = detectPlatform();

  switch (platform) {
    case "ios":
    case "android":
      if (config.native) return config.native;
      break;
    case "web":
      if (config.web) return config.web;
      break;
    case "macos":
      if (config.macos) return config.macos;
      if (config.native) return config.native;
      break;
    case "windows":
      if (config.windows) return config.windows;
      if (config.native) return config.native;
      break;
  }

  if (config.default) return config.default;

  throw new PlatformError(
    `No storage adapter configured for platform "${platform}". ` +
    `Provide a "${platform === "ios" || platform === "android" ? "native" : platform}" or "default" adapter.`,
    platform
  );
}
