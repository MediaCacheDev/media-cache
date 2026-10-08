import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, stat, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FilesystemStorageAdapter } from "../filesystem-storage.js";

// On-disk integration tests for the Node FS adapter - they assert the
// *actual* paths each layout writes to so a future regression in the path
// dispatcher (mirror/flat/hashed) can't quietly slip past the
// path-derivation unit tests in `cache-key.test.ts`.

/** Drop the `.meta` key/content-type sidecars - these tests are about payload paths. */
const payloadsOnly = (names: string[]) => names.filter((n) => !n.endsWith(".meta")).sort();

describe("FilesystemStorageAdapter - layout=mirror (default)", () => {
  let dir: string;
  let storage: FilesystemStorageAdapter;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mc-mirror-"));
    storage = new FilesystemStorageAdapter({ directory: dir });
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("preserves URL hierarchy as nested folders", async () => {
    const cacheKey = "https://cdn.example.com/team1/img.png";
    await storage.write(cacheKey, new TextEncoder().encode("payload").buffer as ArrayBuffer);

    const expected = join(dir, "cdn.example.com", "team1", "img.png");
    const s = await stat(expected);
    expect(s.isFile()).toBe(true);
    expect(s.size).toBe(7);
  });

  it("clusters sibling URL paths under a shared parent dir", async () => {
    const a = "https://cdn.com/team/img1.png";
    const b = "https://cdn.com/team/img2.png";
    await storage.write(a, new ArrayBuffer(1));
    await storage.write(b, new ArrayBuffer(1));

    // Both files land in the same `cdn.com/team/` folder - the user-facing
    // benefit of mirror layout (vs hashed). DevTools / Finder browsing the
    // cache root naturally groups by URL hierarchy.
    const teamDir = join(dir, "cdn.com", "team");
    const entries = await readdir(teamDir);
    expect(payloadsOnly(entries)).toEqual(["img1.png", "img2.png"]);
  });

  it("read/write/delete round-trips for the same key", async () => {
    const cacheKey = "https://cdn.com/x/y/z.bin";
    const payload = new TextEncoder().encode("hello").buffer as ArrayBuffer;
    await storage.write(cacheKey, payload);
    expect(new TextDecoder().decode((await storage.read(cacheKey))!)).toBe("hello");
    await storage.delete(cacheKey);
    expect(await storage.read(cacheKey)).toBeNull();
  });

  // Custom (non-URL) cacheKeys with slashes must produce real folders just
  // like URL-derived keys do - this is the user-facing contract that lets
  // callers shape their on-disk cache however they like via
  // `options.cacheKey` (e.g. `assets/images/hero.jpg`).
  it("creates real folders for slash-separated custom cacheKeys", async () => {
    await storage.write(
      "assets/images/hero.jpg",
      new TextEncoder().encode("jpeg-bytes").buffer as ArrayBuffer
    );

    const expected = join(dir, "assets", "images", "hero.jpg");
    const s = await stat(expected);
    expect(s.isFile()).toBe(true);
    expect(s.size).toBe(10);
  });
});

describe("FilesystemStorageAdapter - layout=flat", () => {
  let dir: string;
  let storage: FilesystemStorageAdapter;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mc-flat-"));
    storage = new FilesystemStorageAdapter({ directory: dir, layout: "flat" });
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("writes every entry into the cache root using the URL basename", async () => {
    await storage.write("https://cdn.com/team/img.png", new ArrayBuffer(1));
    const entries = await readdir(dir);
    expect(entries).toContain("img.png");
  });

  it("read/write round-trips for the same key", async () => {
    const cacheKey = "https://cdn.com/team/x.bin";
    const payload = new TextEncoder().encode("flat").buffer as ArrayBuffer;
    await storage.write(cacheKey, payload);
    expect(new TextDecoder().decode((await storage.read(cacheKey))!)).toBe("flat");
  });
});

describe("FilesystemStorageAdapter - layout=hashed", () => {
  let dir: string;
  let storage: FilesystemStorageAdapter;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mc-hashed-"));
    storage = new FilesystemStorageAdapter({ directory: dir, layout: "hashed" });
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("writes inside a per-key opaque <fnv1a64-hex> dir", async () => {
    await storage.write("https://cdn.com/img.png", new ArrayBuffer(1));
    const entries = await readdir(dir);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatch(/^[0-9a-f]{16}$/);

    const inner = await readdir(join(dir, entries[0]));
    expect(payloadsOnly(inner)).toEqual(["img.png"]);
  });

  it("isolates two distinct keys into different hashed dirs", async () => {
    await storage.write("k1", new ArrayBuffer(1));
    await storage.write("k2", new ArrayBuffer(1));
    const entries = await readdir(dir);
    // k1 and k2 each get their own opaque directory.
    expect(entries).toHaveLength(2);
    for (const e of entries) {
      expect(e).toMatch(/^[0-9a-f]{16}$/);
    }
  });
});
