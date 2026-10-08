/**
 * Every filesystem path React Native hands to JS carries the `file://` scheme.
 *
 * The C++ core reports a bare `std::filesystem::path`, which is right for the
 * Kotlin and Swift SDKs - `BitmapFactory.decodeFile`, `File` and
 * `URL(fileURLWithPath:)` all take one - and unusable from React Native.
 * `Uri.parse` leaves the scheme null, `ImageSource` reads that as the name of a
 * bundled drawable, and `<Image>` renders a transparent bitmap after logging
 * `Image source "…" doesn't exist`. Nothing throws.
 *
 * Two surfaces cross that boundary, and these pin both. Everything a consumer
 * touches derives from them: the hooks and the backend store read the `get()`
 * result, as do `handle.src` and `<CachedVideo>`. `<StreamingVideo>` is not
 * here because it hands the native view a remote URL and never sees a path.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
// Vitest aliases `react-native` to `__mocks__/react-native.ts`.
import * as RN from "react-native";
const __mockNm = (
  RN as unknown as { __mockNm: Record<string, ReturnType<typeof vi.fn>> }
).__mockNm;

import { NativeMediaCache } from "../native-media-cache";

/** What the native side actually reports: no scheme. */
const NATIVE_PATH = "/data/user/0/com.app/files/media/data/logo.png";

describe("file:// scheme on everything native returns", () => {
  let cache: NativeMediaCache;

  beforeEach(async () => {
    for (const fn of Object.values(__mockNm)) {
      if (typeof fn === "function" && "mockClear" in fn) {
        (fn as { mockClear: () => void }).mockClear();
      }
    }
    delete (globalThis as { __mc_readBytes?: unknown }).__mc_readBytes;
    const { __resetJSIInstallStateForTests } = await import("../jsi-bridge");
    __resetJSIInstallStateForTests();
    cache = await NativeMediaCache.create({ name: "src-scheme" });
  });

  it("get() resolves a src <Image> can parse", async () => {
    __mockNm.get.mockResolvedValueOnce({
      src: NATIVE_PATH,
      fromCache: true,
      sizeBytes: 186463,
      cacheKey: "logo",
    });

    const media = await cache.get("https://cdn.example.com/logo.png");

    expect(media!.src).toBe(`file://${NATIVE_PATH}`);
  });

  it("createVideoSource() resolves a uri AVPlayer can open", async () => {
    const nativeVideo = "/data/user/0/com.app/files/media/data/clip.mp4";
    __mockNm.createVideoSource.mockResolvedValueOnce({
      uri: nativeVideo,
      type: "video/mp4",
    });

    const source = await cache.createVideoSource(
      "clip",
      "https://cdn.example.com/clip.mp4",
    );

    expect(source.uri).toBe(`file://${nativeVideo}`);
    // Everything else the native side sent is passed through untouched.
    expect(source.type).toBe("video/mp4");
  });

  // A streaming session serves over a local HTTP proxy, and a `cacheWillRead`
  // plugin can substitute a URI of its own. Rewriting either would break it.
  it("leaves a value that already has a scheme alone", async () => {
    __mockNm.get.mockResolvedValueOnce({
      src: "http://127.0.0.1:8080/stream/abc.m3u8",
      fromCache: false,
      sizeBytes: 0,
      cacheKey: "stream",
    });

    const media = await cache.get("https://cdn.example.com/abc.m3u8");

    expect(media!.src).toBe("http://127.0.0.1:8080/stream/abc.m3u8");
  });
});
