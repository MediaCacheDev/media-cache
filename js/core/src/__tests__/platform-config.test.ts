import { describe, it, expect } from "vitest";
import {
  resolvePlatformValue,
  resolveNativePlatformConfig,
  type NativeStorageConfig,
  type NativeNetworkingConfig,
  type NativePlatformConfig,
  type PlatformSpecific,
} from "../platform-config.js";

describe("resolvePlatformValue", () => {
  it("returns the value directly when not a platform-overrides object", () => {
    const config: NativeStorageConfig = { adapter: "rnfs", location: "cache" };
    expect(resolvePlatformValue(config, "ios")).toEqual(config);
    expect(resolvePlatformValue(config, "android")).toEqual(config);
  });

  it("returns defaultValue when config is undefined", () => {
    const fallback: NativeStorageConfig = { adapter: "default" };
    expect(resolvePlatformValue(undefined, "ios", fallback)).toEqual(fallback);
    expect(resolvePlatformValue(undefined, "android")).toBeUndefined();
  });

  it("resolves iOS override when available", () => {
    const config: PlatformSpecific<NativeStorageConfig> = {
      native: { adapter: "rnfs", location: "cache" },
      ios: { adapter: "rnfs", location: "documents" },
    };
    expect(resolvePlatformValue(config, "ios")).toEqual({
      adapter: "rnfs",
      location: "documents",
    });
  });

  it("resolves Android override when available", () => {
    const config: PlatformSpecific<NativeNetworkingConfig> = {
      native: { adapter: "fetch" },
      android: { adapter: "okhttp" },
    };
    expect(resolvePlatformValue(config, "android")).toEqual({
      adapter: "okhttp",
    });
  });

  it("falls back to native when platform-specific key is absent", () => {
    const config: PlatformSpecific<NativeStorageConfig> = {
      native: { adapter: "rnfs", location: "cache" },
      ios: { adapter: "rnfs", location: "documents" },
    };
    // Android has no override → falls back to `native`
    expect(resolvePlatformValue(config, "android")).toEqual({
      adapter: "rnfs",
      location: "cache",
    });
  });

  it("falls back to defaultValue when neither platform nor native key exists", () => {
    const config: PlatformSpecific<NativeStorageConfig> = {
      ios: { adapter: "rnfs", location: "documents" },
    };
    const fallback: NativeStorageConfig = { adapter: "memory" };
    expect(resolvePlatformValue(config, "android", fallback)).toEqual(fallback);
  });

  it("returns undefined when no match and no default", () => {
    const config: PlatformSpecific<NativeStorageConfig> = {
      ios: { adapter: "rnfs" },
    };
    expect(resolvePlatformValue(config, "android")).toBeUndefined();
  });

  it("handles string values", () => {
    const config: PlatformSpecific<string> = {
      native: "default-path",
      ios: "ios-path",
    };
    expect(resolvePlatformValue(config, "ios")).toBe("ios-path");
    expect(resolvePlatformValue(config, "android")).toBe("default-path");
  });
});

describe("resolveNativePlatformConfig", () => {
  it("resolves storage and networking independently", () => {
    const config: NativePlatformConfig = {
      storage: {
        native: { adapter: "rnfs", location: "cache" },
        ios: { adapter: "rnfs", location: "documents" },
      },
      networking: {
        native: { adapter: "fetch" },
        android: { adapter: "okhttp" },
      },
    };

    const ios = resolveNativePlatformConfig(config, "ios");
    expect(ios.storage).toEqual({ adapter: "rnfs", location: "documents" });
    expect(ios.networking).toEqual({ adapter: "fetch" });

    const android = resolveNativePlatformConfig(config, "android");
    expect(android.storage).toEqual({ adapter: "rnfs", location: "cache" });
    expect(android.networking).toEqual({ adapter: "okhttp" });
  });

  it("returns undefined for missing config fields", () => {
    const config: NativePlatformConfig = {
      storage: { native: { adapter: "rnfs" } },
    };

    const result = resolveNativePlatformConfig(config, "ios");
    expect(result.storage).toEqual({ adapter: "rnfs" });
    expect(result.networking).toBeUndefined();
  });

  it("handles direct (non-overrides) values", () => {
    const config: NativePlatformConfig = {
      storage: { adapter: "rnfs", location: "cache" },
      networking: { adapter: "fetch" },
    };

    const ios = resolveNativePlatformConfig(config, "ios");
    expect(ios.storage).toEqual({ adapter: "rnfs", location: "cache" });
    expect(ios.networking).toEqual({ adapter: "fetch" });

    const android = resolveNativePlatformConfig(config, "android");
    expect(android.storage).toEqual({ adapter: "rnfs", location: "cache" });
    expect(android.networking).toEqual({ adapter: "fetch" });
  });

  it("handles empty config", () => {
    const result = resolveNativePlatformConfig({}, "ios");
    expect(result.storage).toBeUndefined();
    expect(result.networking).toBeUndefined();
  });
});
