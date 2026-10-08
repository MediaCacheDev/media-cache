import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile, stat, readFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MediaCache, MemoryStorageAdapter, isPutFilePath } from "../index.js";
import { FilesystemStorageAdapter } from "../node/filesystem-storage.js";
import type { Fetcher } from "../types.js";

const fetcher404: Fetcher = async () => new Response(null, { status: 404 });

async function makeSourceFile(dir: string, contents: string, name = "src.bin"): Promise<string> {
  const p = join(dir, name);
  await writeFile(p, Buffer.from(contents, "utf-8"));
  return p;
}

describe("MediaCache.put({ path }) - file-path input", () => {
  let workspace: string;
  let cacheDir: string;
  let scratch: string;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "mc-put-path-"));
    cacheDir = join(workspace, "cache");
    scratch = join(workspace, "scratch");
    await mkdir(cacheDir, { recursive: true });
    await mkdir(scratch, { recursive: true });
  });

  afterEach(async () => {
    // No retries: every cache that writes under `workspace` is destroyed (and
    // awaited) by the block that made it, so nothing is still writing here.
    await rm(workspace, { recursive: true, force: true });
  });

  describe("isPutFilePath()", () => {
    it("narrows file-path objects", () => {
      expect(isPutFilePath({ path: "/tmp/x.bin" })).toBe(true);
      expect(isPutFilePath({ path: "/tmp/x.bin", move: true })).toBe(true);
    });

    it("rejects bytes / strings / nullish", () => {
      expect(isPutFilePath("base64=")).toBe(false);
      expect(isPutFilePath(new Uint8Array(4))).toBe(false);
      expect(isPutFilePath(new ArrayBuffer(4))).toBe(false);
      // @ts-expect-error - guard against ambient `null`
      expect(isPutFilePath(null)).toBe(false);
    });
  });

  describe("FilesystemStorageAdapter (zero-copy via writeFromPath)", () => {
    let cache: MediaCache;

    beforeEach(() => {
      const storage = new FilesystemStorageAdapter({ directory: cacheDir });
      cache = new MediaCache({ storage, request: fetcher404 });
    });

    // Without this the cache keeps writing into `cacheDir` while the outer
    // hook removes it. That used to be papered over with `rm(..., maxRetries)`.
    afterEach(async () => {
      await cache.destroy();
    });

    it("copy mode leaves source in place", async () => {
      const src = await makeSourceFile(scratch, "payload-bytes-here");

      const cacheKey = await cache.put("https://cdn.example.com/file-copy.bin", { path: src });
      expect(cacheKey).toBe("https://cdn.example.com/file-copy.bin");

      // Source untouched.
      const srcStat = await stat(src);
      expect(srcStat.isFile()).toBe(true);

      const entries = await cache.listAll();
      expect(entries.length).toBe(1);
      expect(entries[0].size).toBe(18);
    });

    it("move mode unlinks source", async () => {
      const src = await makeSourceFile(scratch, "moved-payload", "to-move.bin");

      const cacheKey = await cache.put("https://cdn.example.com/file-move.bin", {
        path: src,
        move: true,
      });
      expect(cacheKey).toBeTruthy();

      // Source must be gone.
      await expect(stat(src)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("filename override wins over basename", async () => {
      const src = await makeSourceFile(scratch, "abc", "actual-name.bin");

      const cacheKey = await cache.put("https://cdn.example.com/named.bin", { path: src }, {
        filename: "override.bin",
      });
      const entries = await cache.listAll();
      const entry = entries.find((e) => e.cacheKey === cacheKey)!;
      expect(entry.filename).toBe("override.bin");
    });

    it("falls back to basename when filename omitted", async () => {
      const src = await makeSourceFile(scratch, "xyz", "auto-name.bin");

      const cacheKey = await cache.put("https://cdn.example.com/auto.bin", { path: src });
      const entries = await cache.listAll();
      const entry = entries.find((e) => e.cacheKey === cacheKey)!;
      expect(entry.filename).toBe("auto-name.bin");
    });

    it("rejects sources that live inside the cache tree", async () => {
      const intruder = join(cacheDir, "intruder.bin");
      await writeFile(intruder, "nope");

      await expect(
        cache.put("https://cdn.example.com/inside.bin", { path: intruder }),
      ).rejects.toThrow(/inside the cache storage tree/);
    });

    it("URL-less put requires cacheKey", async () => {
      const src = await makeSourceFile(scratch, "k");
      await expect(cache.put(null, { path: src })).rejects.toThrow(/cacheKey required/);
    });

    it("URL-less put with cacheKey serves from cache", async () => {
      const src = await makeSourceFile(scratch, "key-only-payload");
      const cacheKey = await cache.put(null, { path: src }, { cacheKey: "local:asset/1" });
      expect(cacheKey).toBe("local:asset/1");

      const entry = (await cache.listAll()).find((e) => e.cacheKey === cacheKey)!;
      expect(entry).toBeTruthy();
      expect(entry.size).toBe(16);
    });
  });

  describe("MemoryStorageAdapter (fs.readFile fallback)", () => {
    it("reads the source via Node fs and persists into memory storage", async () => {
      const storage = new MemoryStorageAdapter();
      const cache = new MediaCache({ storage, request: fetcher404 });

      const src = await makeSourceFile(scratch, "hello-from-disk", "fallback.bin");
      const cacheKey = await cache.put("https://cdn.example.com/fallback.bin", { path: src });

      const stored = await storage.read("mediacache::" + cacheKey);
      expect(stored).not.toBeNull();
      expect(new TextDecoder().decode(stored!)).toBe("hello-from-disk");

      // Source untouched (default copy semantics).
      const srcContents = await readFile(src, "utf-8");
      expect(srcContents).toBe("hello-from-disk");
    });

    it("move=true unlinks the source after readFile fallback", async () => {
      const storage = new MemoryStorageAdapter();
      const cache = new MediaCache({ storage, request: fetcher404 });

      const src = await makeSourceFile(scratch, "bye-disk", "fallback-move.bin");
      await cache.put("https://cdn.example.com/fb-move.bin", { path: src, move: true });

      await expect(stat(src)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  describe("file:// URI prefix stripping", () => {
    it("accepts file:/// URIs (zero-copy adapter path)", async () => {
      const storage = new FilesystemStorageAdapter({ directory: cacheDir });
      const cache = new MediaCache({ storage, request: fetcher404 });

      const src = await makeSourceFile(scratch, "uri-payload", "with-uri.bin");
      const uri = `file://${src}`;

      try {
        const cacheKey = await cache.put("https://cdn.example.com/uri.bin", { path: uri });
        const entries = await cache.listAll();
        const entry = entries.find((e) => e.cacheKey === cacheKey)!;
        expect(entry.size).toBe(11);
        // Filename derives from basename of the *clean* path, not the URI.
        expect(entry.filename).toBe("with-uri.bin");
      } finally {
        await cache.destroy();
      }
    });

    it("accepts file:/// URIs (fs.readFile fallback path)", async () => {
      const storage = new MemoryStorageAdapter();
      const cache = new MediaCache({ storage, request: fetcher404 });

      const src = await makeSourceFile(scratch, "fb-uri", "fb-with-uri.bin");
      const uri = `file://${src}`;

      const cacheKey = await cache.put("https://cdn.example.com/fb-uri.bin", { path: uri });
      const stored = await storage.read("mediacache::" + cacheKey);
      expect(new TextDecoder().decode(stored!)).toBe("fb-uri");
    });
  });

  describe("base64 string put", () => {
    it("decodes base64 and stores raw bytes", async () => {
      const storage = new MemoryStorageAdapter();
      const cache = new MediaCache({ storage, request: fetcher404 });

      const text = "hello base64";
      const b64 = Buffer.from(text, "utf-8").toString("base64");

      const cacheKey = await cache.put("https://cdn.example.com/b64.bin", b64);
      const stored = await storage.read("mediacache::" + cacheKey);
      expect(new TextDecoder().decode(stored!)).toBe(text);
    });
  });
});
