import { describe, it, expect, vi } from "vitest";
import {
  AdapterEventEmitter,
} from "../video/adapter-events.js";
import type {
  AdapterBufferProgressEvent,
  AdapterSeekReadyEvent,
  AdapterStreamReadyEvent,
  AdapterDownloadCompleteEvent,
  AdapterStalledEvent,
  AdapterErrorEvent,
} from "../video/adapter-events.js";

describe("AdapterEventEmitter", () => {
  it("emits bufferProgress to subscribers", () => {
    const emitter = new AdapterEventEmitter();
    const handler = vi.fn();

    emitter.on("bufferProgress", handler);

    const event: AdapterBufferProgressEvent = {
      type: "bufferProgress",
      bufferedRanges: [{ fromBytes: 0, toBytes: 1024 }],
      bufferedPercent: 0.5,
      totalSize: 2048,
      newRange: { fromBytes: 0, toBytes: 1024 },
      bufferedTimeline: [{ fromSeconds: 0, toSeconds: 5, percent: 0.5, complete: true }],
    };
    emitter.emit(event);

    expect(handler).toHaveBeenCalledWith(event);
  });

  it("emits seekReady", () => {
    const emitter = new AdapterEventEmitter();
    const handler = vi.fn();
    emitter.on("seekReady", handler);

    const event: AdapterSeekReadyEvent = {
      type: "seekReady",
      timeMs: 5000,
      byteOffset: 131072,
    };
    emitter.emit(event);

    expect(handler).toHaveBeenCalledWith(event);
  });

  it("emits streamReady", () => {
    const emitter = new AdapterEventEmitter();
    const handler = vi.fn();
    emitter.on("streamReady", handler);

    const event: AdapterStreamReadyEvent = {
      type: "streamReady",
      uri: "file:///cache/video.mp4",
      initialBufferedPercent: 0.12,
    };
    emitter.emit(event);

    expect(handler).toHaveBeenCalledWith(event);
  });

  it("emits downloadComplete", () => {
    const emitter = new AdapterEventEmitter();
    const handler = vi.fn();
    emitter.on("downloadComplete", handler);

    const event: AdapterDownloadCompleteEvent = {
      type: "downloadComplete",
      totalSize: 5_000_000,
      uri: "file:///cache/video.mp4",
    };
    emitter.emit(event);

    expect(handler).toHaveBeenCalledWith(event);
  });

  it("emits stalled", () => {
    const emitter = new AdapterEventEmitter();
    const handler = vi.fn();
    emitter.on("stalled", handler);

    const event: AdapterStalledEvent = {
      type: "stalled",
      timeMs: 10_000,
      missingRange: { fromBytes: 500_000, toBytes: 600_000 },
    };
    emitter.emit(event);

    expect(handler).toHaveBeenCalledWith(event);
  });

  it("emits error", () => {
    const emitter = new AdapterEventEmitter();
    const handler = vi.fn();
    emitter.on("error", handler);

    const event: AdapterErrorEvent = {
      type: "error",
      error: new Error("network timeout"),
      recoverable: true,
    };
    emitter.emit(event);

    expect(handler).toHaveBeenCalledWith(event);
  });

  it("returns an unsubscribe function", () => {
    const emitter = new AdapterEventEmitter();
    const handler = vi.fn();

    const unsub = emitter.on("bufferProgress", handler);
    unsub();

    emitter.emit({
      type: "bufferProgress",
      bufferedRanges: [],
      bufferedPercent: 0,
      totalSize: null,
      newRange: { fromBytes: 0, toBytes: 0 },
      bufferedTimeline: [],
    });

    expect(handler).not.toHaveBeenCalled();
  });

  it("does not route events to wrong type", () => {
    const emitter = new AdapterEventEmitter();
    const bufferHandler = vi.fn();
    const seekHandler = vi.fn();

    emitter.on("bufferProgress", bufferHandler);
    emitter.on("seekReady", seekHandler);

    emitter.emit({
      type: "bufferProgress",
      bufferedRanges: [{ fromBytes: 0, toBytes: 100 }],
      bufferedPercent: 0.1,
      totalSize: 1000,
      newRange: { fromBytes: 0, toBytes: 100 },
      bufferedTimeline: [],
    });

    expect(bufferHandler).toHaveBeenCalledTimes(1);
    expect(seekHandler).not.toHaveBeenCalled();
  });

  it("swallows listener errors", () => {
    const emitter = new AdapterEventEmitter();
    const thrower = vi.fn(() => { throw new Error("boom"); });
    const calm = vi.fn();

    emitter.on("error", thrower);
    emitter.on("error", calm);

    emitter.emit({
      type: "error",
      error: new Error("test"),
      recoverable: false,
    });

    expect(thrower).toHaveBeenCalled();
    expect(calm).toHaveBeenCalled();
  });

  it("removeAllListeners clears everything", () => {
    const emitter = new AdapterEventEmitter();
    const handler = vi.fn();

    emitter.on("bufferProgress", handler);
    emitter.on("seekReady", handler);
    emitter.removeAllListeners();

    emitter.emit({
      type: "bufferProgress",
      bufferedRanges: [],
      bufferedPercent: 0,
      totalSize: null,
      newRange: { fromBytes: 0, toBytes: 0 },
      bufferedTimeline: [],
    });
    emitter.emit({
      type: "seekReady",
      timeMs: 0,
      byteOffset: 0,
    });

    expect(handler).not.toHaveBeenCalled();
  });

  it("supports multiple subscribers on the same event", () => {
    const emitter = new AdapterEventEmitter();
    const a = vi.fn();
    const b = vi.fn();
    const c = vi.fn();

    emitter.on("downloadComplete", a);
    emitter.on("downloadComplete", b);
    emitter.on("downloadComplete", c);

    const event: AdapterDownloadCompleteEvent = {
      type: "downloadComplete",
      totalSize: 999,
      uri: "file:///cache/x.mp4",
    };
    emitter.emit(event);

    expect(a).toHaveBeenCalledWith(event);
    expect(b).toHaveBeenCalledWith(event);
    expect(c).toHaveBeenCalledWith(event);
  });
});
