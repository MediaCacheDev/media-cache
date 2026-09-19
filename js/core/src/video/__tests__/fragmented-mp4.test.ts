import { describe, it, expect, vi, beforeEach } from "vitest";
import { MemoryStorageAdapter } from "../../storage/memory-storage.js";
import { CacheEventEmitter } from "../../event-emitter.js";
import { RangeStore } from "../../range-store.js";
import { TeeBuffer } from "../../tee-buffer.js";
import { createStreamingSession } from "../streaming-cache.js";
import { createVideoSession } from "../mse-session.js";
import { moovHasMvex } from "../mp4-parser.js";
import type { MediaCache } from "../../media-cache.js";

// ─── Minimal ISO-BMFF box builders ─────────────────────────────

function fourcc(type: string): Uint8Array {
  return new Uint8Array([
    type.charCodeAt(0),
    type.charCodeAt(1),
    type.charCodeAt(2),
    type.charCodeAt(3),
  ]);
}

function box(type: string, ...payloads: Uint8Array[]): Uint8Array {
  const bodyLen = payloads.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(8 + bodyLen);
  new DataView(out.buffer).setUint32(0, 8 + bodyLen);
  out.set(fourcc(type), 4);
  let off = 8;
  for (const p of payloads) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function concat(...arrs: Uint8Array[]): Uint8Array {
  const len = arrs.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(len);
  let off = 0;
  for (const a of arrs) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function bytes(len: number, fill: (i: number) => number = () => 0): Uint8Array {
  const a = new Uint8Array(len);
  for (let i = 0; i < len; i++) a[i] = fill(i);
  return a;
}

function setU32(a: Uint8Array, offset: number, value: number): Uint8Array {
  new DataView(a.buffer).setUint32(offset, value);
  return a;
}

// A minimal but parser-valid track: tkhd + mdia(mdhd, hdlr, minf(stbl(empty
// sample tables))). The empty sample tables are exactly what a fragmented-MP4
// moov carries (real samples live in the moof/mdat fragments).
function trak(): Uint8Array {
  const tkhd = box("tkhd", setU32(bytes(84), 12, 1)); // v0, track_id=1 @ off 12
  const mdhdPayload = bytes(24);
  setU32(mdhdPayload, 12, 1000); // timescale
  setU32(mdhdPayload, 16, 2000); // duration (2s @ 1000)
  const mdhd = box("mdhd", mdhdPayload);
  const hdlrPayload = bytes(24);
  hdlrPayload.set(fourcc("vide"), 8); // handler_type @ off 8
  const hdlr = box("hdlr", hdlrPayload);
  const stbl = box(
    "stbl",
    box("stts", bytes(8)), // version+flags + entry_count=0
    box("stsc", bytes(8)),
    box("stsz", bytes(12)), // version+flags + sample_size=0 + sample_count=0
    box("stco", bytes(8)),
  );
  const minf = box("minf", stbl);
  const mdia = box("mdia", mdhd, hdlr, minf);
  return box("trak", tkhd, mdia);
}

function ftyp(): Uint8Array {
  return box("ftyp", concat(fourcc("isom"), bytes(4), fourcc("iso5")));
}

/** Build a fragmented MP4: ftyp + moov(trak, mvex) + moof + mdat. */
function buildFragmentedMp4(): ArrayBuffer {
  const mvex = box("mvex", box("trex", bytes(24)));
  const moov = box("moov", trak(), mvex);
  const moof = box("moof", box("mfhd", bytes(8)));
  const mdat = box("mdat", bytes(4096, (i) => i & 0xff));
  const file = concat(ftyp(), moov, moof, mdat);
  return file.buffer.slice(0, file.length) as ArrayBuffer;
}

/** Build a plain (non-fragmented) MP4: ftyp + moov(trak) + mdat. */
function buildPlainMp4(): ArrayBuffer {
  const moov = box("moov", trak());
  const mdat = box("mdat", bytes(4096, (i) => i & 0xff));
  const file = concat(ftyp(), moov, mdat);
  return file.buffer.slice(0, file.length) as ArrayBuffer;
}

function createRangeFetcher(data: ArrayBuffer) {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    const rangeHeader = init?.headers
      ? (init.headers as Record<string, string>)["Range"]
      : undefined;
    if (rangeHeader) {
      const m = rangeHeader.match(/bytes=(\d+)-(\d*)/);
      if (m) {
        const start = parseInt(m[1], 10);
        const end = m[2] ? Math.min(parseInt(m[2], 10) + 1, data.byteLength) : data.byteLength;
        const slice = data.slice(start, end);
        return new Response(new Uint8Array(slice) as unknown as BodyInit, {
          status: 206,
          headers: {
            "Content-Range": `bytes ${start}-${end - 1}/${data.byteLength}`,
            "Content-Length": String(slice.byteLength),
            "Accept-Ranges": "bytes",
            "Content-Type": "video/mp4",
          },
        });
      }
    }
    return new Response(new Uint8Array(data) as unknown as BodyInit, {
      status: 200,
      headers: { "Content-Length": String(data.byteLength), "Accept-Ranges": "bytes" },
    });
  });
}

// ─── moovHasMvex (parser) ──────────────────────────────────────

describe("moovHasMvex", () => {
  it("returns true when moov contains an mvex box", () => {
    const moov = box("moov", trak(), box("mvex", box("trex", bytes(24))));
    expect(moovHasMvex(moov.buffer.slice(0, moov.length) as ArrayBuffer)).toBe(true);
  });

  it("returns false for a non-fragmented moov", () => {
    const moov = box("moov", trak());
    expect(moovHasMvex(moov.buffer.slice(0, moov.length) as ArrayBuffer)).toBe(false);
  });

  it("returns false for truncated/empty input", () => {
    expect(moovHasMvex(new ArrayBuffer(0))).toBe(false);
    expect(moovHasMvex(new ArrayBuffer(4))).toBe(false);
  });
});

// ─── StreamingSession.fragmented detection ─────────────────────

describe("StreamingSession.fragmented", () => {
  function makeSession(data: ArrayBuffer) {
    const storage = new MemoryStorageAdapter();
    const rangeStore = new RangeStore(storage, new TeeBuffer({ defaultCapacity: 1 << 20 }));
    const emitter = new CacheEventEmitter();
    return createStreamingSession("k", "https://cdn.example/v.mp4", rangeStore, createRangeFetcher(data), emitter, {});
  }

  it("is true for an already-fragmented MP4 once moov is parsed", async () => {
    const session = makeSession(buildFragmentedMp4());
    await session.requestRange(0, 1024); // probe
    await session.ensureMoov();
    expect(session.tracks.length).toBe(1);
    expect(session.fragmented).toBe(true);
  });

  it("is false for a plain (non-fragmented) MP4", async () => {
    const session = makeSession(buildPlainMp4());
    await session.requestRange(0, 1024);
    await session.ensureMoov();
    expect(session.tracks.length).toBe(1);
    expect(session.fragmented).toBe(false);
  });
});

// ─── MSE feed routing (fragmented → sequential passthrough) ────

function mockCache(storage: MemoryStorageAdapter, fetcher: ReturnType<typeof createRangeFetcher>): MediaCache {
  return {
    _storage: storage,
    _fetcher: fetcher,
    defaultStrategy: "cache-first",
    _registerVideoChunk() {},
  } as unknown as MediaCache;
}

function stubMediaSource(): void {
  (globalThis as any).MediaSource = class {
    readyState = "closed";
    static isTypeSupported() { return true; }
    addSourceBuffer() {
      return {
        updating: false,
        buffered: { length: 0, start: () => 0, end: () => 0 },
        appendBuffer() {},
        remove() {},
        addEventListener() {},
        removeEventListener() {},
      };
    }
    removeSourceBuffer() {}
    endOfStream() {}
    addEventListener(event: string, fn: () => void) {
      if (event === "sourceopen") setTimeout(() => fn(), 0);
    }
    removeEventListener() {}
  };
  if (typeof URL.createObjectURL === "undefined") {
    (URL as any).createObjectURL = () => "blob:mock";
    (URL as any).revokeObjectURL = () => {};
  }
}

function unstubMediaSource(): void {
  delete (globalThis as any).MediaSource;
}

describe("createVideoSession - fragmented MP4 passthrough", () => {
  let storage: MemoryStorageAdapter;
  let data: ArrayBuffer;
  let fetcher: ReturnType<typeof createRangeFetcher>;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    data = buildFragmentedMp4();
    fetcher = createRangeFetcher(data);
  });

  it("detects fragmentation and caches the file fully (no transmux)", async () => {
    stubMediaSource();
    const vs = createVideoSession("https://cdn.example/frag.mp4", {
      cache: mockCache(storage, fetcher),
      fetcher,
      mimeType: 'video/mp4; codecs="avc1.42E01E"',
      chunkSize: 1024,
      cacheInterval: 20,
    });

    // Caching-only (no attach) - the cache loop drives probe → ensureMoov,
    // which is where fragmentation is detected. Mirrors the mse-session suite,
    // which avoids attachTo() so it never touches URL.createObjectURL.
    vs.startCaching();

    await vi.waitFor(
      async () => {
        expect(await vs.session.getBufferedPercent()).toBeGreaterThanOrEqual(0.99);
      },
      { timeout: 3000, interval: 50 },
    );

    expect(vs.session.fragmented).toBe(true);
    expect(vs.session.tracks.length).toBe(1);

    vs.destroy();
    unstubMediaSource();
  });
});
