/**
 * Contract tests for the Node adapter that the original suite missed because
 * it only ever used keys whose text happens to equal their on-disk path
 * (`a.jpg`, `images/a.jpg`). Every real cache key is a URL, and every layout is
 * lossy, so key-vs-path is exactly where this adapter breaks.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FilesystemStorageAdapter } from "../filesystem-storage.js";
import { createNamespacedStorageAdapter } from "../../namespaced-storage.js";
import type { StorageLayout } from "../../types.js";

const URL_KEY = "https://cdn.example.com/images/hero.jpg";
const bytes = (n: number) => new ArrayBuffer(n);

describe("FilesystemStorageAdapter - logical keys", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mc-fs-contract-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  for (const layout of ["mirror", "hashed", "flat"] as StorageLayout[]) {
    it(`listCacheKeys returns the exact cache key, not the on-disk path (${layout})`, async () => {
      const storage = new FilesystemStorageAdapter({ directory: dir, layout });
      await storage.write(URL_KEY, bytes(10));

      expect(await storage.listCacheKeys()).toEqual([URL_KEY]);
    });

    it(`a key listed by listCacheKeys can be read back (${layout})`, async () => {
      const storage = new FilesystemStorageAdapter({ directory: dir, layout });
      await storage.write(URL_KEY, bytes(10));

      const [listed] = await storage.listCacheKeys();
      expect(await storage.read(listed)).not.toBeNull();
    });
  }

  it("round-trips keys containing the namespace separator", async () => {
    const storage = new FilesystemStorageAdapter({ directory: dir });
    const cacheKey = `mediacache::${URL_KEY}`;
    await storage.write(cacheKey, bytes(10));

    expect(await storage.listCacheKeys()).toEqual([cacheKey]);
  });
});

describe("FilesystemStorageAdapter - namespaced (how the cache actually uses it)", () => {
  let dir: string;
  let storage: FilesystemStorageAdapter;
  let ns: ReturnType<typeof createNamespacedStorageAdapter>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mc-fs-ns-"));
    storage = new FilesystemStorageAdapter({ directory: dir });
    ns = createNamespacedStorageAdapter(storage, "default");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("getTotalSize sees the bytes it stored - the eviction budget depends on it", async () => {
    await ns.write(URL_KEY, bytes(300));

    // A zero here means enforceSizeLimit() never evicts and the cache grows
    // without bound.
    expect(await ns.getTotalSize()).toBe(300);
  });

  it("listCacheKeys surfaces the logical key so clear() and sync() can act on it", async () => {
    await ns.write(URL_KEY, bytes(10));

    expect(await ns.listCacheKeys()).toEqual([URL_KEY]);
  });

  it("keys listed through the namespace are deletable", async () => {
    await ns.write(URL_KEY, bytes(10));

    for (const cacheKey of await ns.listCacheKeys()) await ns.delete(cacheKey);

    expect(await ns.exists(URL_KEY)).toBe(false);
    expect(await ns.getTotalSize()).toBe(0);
  });

  it("does not leak another namespace's keys into this one's budget", async () => {
    const other = createNamespacedStorageAdapter(storage, "other");
    await ns.write(URL_KEY, bytes(100));
    await other.write(URL_KEY, bytes(500));

    expect(await ns.getTotalSize()).toBe(100);
    expect(await other.getTotalSize()).toBe(500);
  });
});

describe("FilesystemStorageAdapter - flat layout collisions", () => {
  let dir: string;
  let storage: FilesystemStorageAdapter;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mc-fs-flat-"));
    storage = new FilesystemStorageAdapter({ directory: dir, layout: "flat" });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("keeps two distinct keys that share a basename", async () => {
    // The class doc promises a `-<8-hex>` suffix on collision.
    const a = "https://cdn.example.com/a/logo.png";
    const b = "https://cdn.example.com/b/logo.png";
    await storage.write(a, new TextEncoder().encode("AAA").buffer as ArrayBuffer);
    await storage.write(b, new TextEncoder().encode("BBB").buffer as ArrayBuffer);

    expect(new TextDecoder().decode((await storage.read(a))!)).toBe("AAA");
    expect(new TextDecoder().decode((await storage.read(b))!)).toBe("BBB");
  });

  it("deleting one colliding key leaves the other intact", async () => {
    const a = "https://cdn.example.com/a/logo.png";
    const b = "https://cdn.example.com/b/logo.png";
    await storage.write(a, bytes(3));
    await storage.write(b, bytes(3));

    await storage.delete(a);

    expect(await storage.exists(a)).toBe(false);
    expect(await storage.exists(b)).toBe(true);
  });
});

describe("FilesystemStorageAdapter - content type", () => {
  let dir: string;
  let storage: FilesystemStorageAdapter;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mc-fs-ct-"));
    storage = new FilesystemStorageAdapter({ directory: dir });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("persists the content type so a Service Worker can serve it back", async () => {
    await storage.write(URL_KEY, bytes(4), { contentType: "image/jpeg" });

    expect(await storage.readContentType(URL_KEY)).toBe("image/jpeg");
  });

  it("reports null rather than guessing when nothing was stored", async () => {
    await storage.write(URL_KEY, bytes(4));

    expect(await storage.readContentType(URL_KEY)).toBeNull();
  });

  it("removes sidecars with their entry, leaving no orphans on disk", async () => {
    await storage.write(URL_KEY, bytes(4), { contentType: "image/jpeg" });
    await storage.delete(URL_KEY);

    expect(await storage.listCacheKeys()).toEqual([]);
    expect(await storage.getTotalSize()).toBe(0);
    expect(await readdir(dir, { recursive: true })).not.toContain(
      expect.stringContaining("hero.jpg"),
    );
  });

  it("does not count sidecar bytes towards the cache budget", async () => {
    await storage.write(URL_KEY, bytes(100), { contentType: "image/jpeg" });

    expect(await storage.getTotalSize()).toBe(100);
  });
});
