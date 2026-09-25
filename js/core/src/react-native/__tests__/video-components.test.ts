/**
 * The video components that render under react-native-web ship from here, not
 * from `media-cache-react-native` - a `<video>` element runs on this engine, and
 * a web-only app should not have to install the C++ engine's package to get one
 * (docs/react-native-core-peer-dependency.md §11).
 *
 * The binding's web entry re-exports these by name, so a missing export here
 * breaks that app at bundle time rather than here. Hence the export check.
 * Behaviour is covered on a real browser by the RN tester app's Playwright run
 * (`examples/rn/e2e/web-runtime.spec.ts`).
 */
import { describe, it, expect } from "vitest";

import * as rn from "../index.js";
import { applyWebPlaybackProps } from "../video-playback.js";

describe("react-native entry", () => {
  it("exports the video components the binding's web entry forwards", () => {
    expect(rn.CachedVideo).toBeDefined();
    expect(rn.StreamingVideo).toBeDefined();
  });

  it("leaves Service Worker registration to media-cache/sw-register", () => {
    const surface = rn as Record<string, unknown>;
    expect(surface.setupWebServiceWorker).toBeUndefined();
    expect(surface.isWebServiceWorkerActive).toBeUndefined();
  });

  it("exports the engine-free buffer bar, generated from the binding's copy", () => {
    expect(rn.CacheBufferBar).toBeDefined();
    expect(typeof rn.mapBytesToTimeline).toBe("function");
    expect(typeof rn.computeBufferedDurationPercent).toBe("function");
  });
});

describe("applyWebPlaybackProps", () => {
  /** Enough of an `HTMLVideoElement` to record what got assigned. */
  function fakeVideo() {
    return {
      muted: false,
      loop: false,
      volume: 1,
      playbackRate: 1,
      poster: "",
      preload: "metadata",
      playsInline: true,
      removeAttribute: () => {},
    } as unknown as HTMLVideoElement;
  }

  it("leaves unset fields alone, so it composes with the element's defaults", () => {
    const video = fakeVideo();
    applyWebPlaybackProps(video, {});
    expect(video.muted).toBe(false);
    expect(video.volume).toBe(1);
    expect(video.playbackRate).toBe(1);
  });

  it("applies the cross-platform fields", () => {
    const video = fakeVideo();
    applyWebPlaybackProps(video, { muted: true, loop: true, rate: 1.5, poster: "p.jpg" });
    expect(video.muted).toBe(true);
    expect(video.loop).toBe(true);
    expect(video.playbackRate).toBe(1.5);
    expect(video.poster).toBe("p.jpg");
  });

  it("clamps volume to 0..1 rather than letting the element throw", () => {
    const loud = fakeVideo();
    applyWebPlaybackProps(loud, { volume: 4 });
    expect(loud.volume).toBe(1);

    const quiet = fakeVideo();
    applyWebPlaybackProps(quiet, { volume: -2 });
    expect(quiet.volume).toBe(0);
  });

  it("ignores a read-only property in videoProps instead of failing the setup", () => {
    const video = fakeVideo();
    Object.defineProperty(video, "duration", { value: 10, writable: false });
    expect(() =>
      applyWebPlaybackProps(video, { videoProps: { duration: 99, crossOrigin: "anonymous" } }),
    ).not.toThrow();
    expect((video as unknown as Record<string, unknown>).crossOrigin).toBe("anonymous");
  });
});
