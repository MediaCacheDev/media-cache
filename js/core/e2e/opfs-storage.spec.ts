import { test, expect, type Page } from "@playwright/test";

const DIR_PREFIX = "e2e-opfs";
let counter = 0;

function freshDir() {
  return `${DIR_PREFIX}-${Date.now()}-${counter++}`;
}

async function waitForHarness(page: Page) {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).HARNESS_READY === true);
}

test.describe("OPFSStorageAdapter - real browser", () => {
  test.beforeEach(async ({ page }) => {
    await waitForHarness(page);
  });

  test("OPFS API is available", async ({ page }) => {
    const available = await page.evaluate(() =>
      typeof navigator.storage?.getDirectory === "function"
    );
    expect(available).toBe(true);
  });

  test("read returns null for missing key", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const adapter = (window as any).createAdapter();
      return adapter.read("nonexistent");
    });
    expect(result).toBeNull();
  });

  test("write + read round-trips data", async ({ page }) => {
    const decoded = await page.evaluate(async () => {
      const adapter = (window as any).createAdapter();
      const data = new TextEncoder().encode("hello OPFS").buffer;
      await adapter.write("greeting", data);
      const result = await adapter.read("greeting");
      return new TextDecoder().decode(result);
    });
    expect(decoded).toBe("hello OPFS");
  });

  test("exists returns false then true", async ({ page }) => {
    const results = await page.evaluate(async () => {
      const adapter = (window as any).createAdapter();
      const before = await adapter.exists("k");
      await adapter.write("k", new ArrayBuffer(4));
      const after = await adapter.exists("k");
      return { before, after };
    });
    expect(results.before).toBe(false);
    expect(results.after).toBe(true);
  });

  test("delete removes entry", async ({ page }) => {
    const results = await page.evaluate(async () => {
      const adapter = (window as any).createAdapter();
      await adapter.write("k", new ArrayBuffer(4));
      const existsBefore = await adapter.exists("k");
      await adapter.delete("k");
      const existsAfter = await adapter.exists("k");
      const readAfter = await adapter.read("k");
      return { existsBefore, existsAfter, readAfterNull: readAfter === null };
    });
    expect(results.existsBefore).toBe(true);
    expect(results.existsAfter).toBe(false);
    expect(results.readAfterNull).toBe(true);
  });

  test("delete on missing key is a no-op", async ({ page }) => {
    const threw = await page.evaluate(async () => {
      const adapter = (window as any).createAdapter();
      try {
        await adapter.delete("nonexistent");
        return false;
      } catch {
        return true;
      }
    });
    expect(threw).toBe(false);
  });

  test("getSize returns byte length", async ({ page }) => {
    const results = await page.evaluate(async () => {
      const adapter = (window as any).createAdapter();
      const sizeMissing = await adapter.getSize("nope");
      await adapter.write("sized", new ArrayBuffer(42));
      const sizeFound = await adapter.getSize("sized");
      return { sizeMissing, sizeFound };
    });
    expect(results.sizeMissing).toBeNull();
    expect(results.sizeFound).toBe(42);
  });

  test("listCacheKeys returns all keys", async ({ page }) => {
    const cacheKeys = await page.evaluate(async () => {
      const adapter = (window as any).createAdapter();
      await adapter.write("alpha", new ArrayBuffer(1));
      await adapter.write("beta", new ArrayBuffer(1));
      await adapter.write("gamma", new ArrayBuffer(1));
      return adapter.listCacheKeys();
    });
    expect(cacheKeys).toHaveLength(3);
    expect(cacheKeys).toContain("alpha");
    expect(cacheKeys).toContain("beta");
    expect(cacheKeys).toContain("gamma");
  });

  test("listCacheKeys with prefix filters results", async ({ page }) => {
    const imageCacheKeys = await page.evaluate(async () => {
      const adapter = (window as any).createAdapter();
      await adapter.write("images/a.jpg", new ArrayBuffer(1));
      await adapter.write("images/b.jpg", new ArrayBuffer(1));
      await adapter.write("videos/c.mp4", new ArrayBuffer(1));
      return adapter.listCacheKeys("images/");
    });
    expect(imageCacheKeys).toHaveLength(2);
    expect(imageCacheKeys).toContain("images/a.jpg");
    expect(imageCacheKeys).toContain("images/b.jpg");
  });

  test("getTotalSize sums all entries", async ({ page }) => {
    const total = await page.evaluate(async () => {
      const adapter = (window as any).createAdapter();
      await adapter.write("a", new ArrayBuffer(100));
      await adapter.write("b", new ArrayBuffer(200));
      await adapter.write("c", new ArrayBuffer(300));
      return adapter.getTotalSize();
    });
    expect(total).toBe(600);
  });

  test("clear removes all entries", async ({ page }) => {
    const results = await page.evaluate(async () => {
      const adapter = (window as any).createAdapter();
      await adapter.write("a", new ArrayBuffer(1));
      await adapter.write("b", new ArrayBuffer(1));
      await adapter.clear();
      const cacheKeys = await adapter.listCacheKeys();
      const existsA = await adapter.exists("a");
      return { keyCount: cacheKeys.length, existsA };
    });
    expect(results.keyCount).toBe(0);
    expect(results.existsA).toBe(false);
  });

  test("overwrite replaces existing data", async ({ page }) => {
    const decoded = await page.evaluate(async () => {
      const adapter = (window as any).createAdapter();
      await adapter.write("k", new TextEncoder().encode("old").buffer);
      await adapter.write("k", new TextEncoder().encode("new").buffer);
      const result = await adapter.read("k");
      return new TextDecoder().decode(result);
    });
    expect(decoded).toBe("new");
  });

  test("handles binary data correctly", async ({ page }) => {
    const bytes = await page.evaluate(async () => {
      const adapter = (window as any).createAdapter();
      const input = new Uint8Array([0, 1, 2, 255, 254, 253]);
      await adapter.write("bin", input.buffer);
      const result = await adapter.read("bin");
      return Array.from(new Uint8Array(result));
    });
    expect(bytes).toEqual([0, 1, 2, 255, 254, 253]);
  });

  test("handles keys with special characters", async ({ page }) => {
    const results = await page.evaluate(async () => {
      const adapter = (window as any).createAdapter();
      const cacheKeys = [
        "https://example.com/video.mp4",
        "cache:key:with:colons",
        "path/to/file?query=1&other=2",
        "range:0-65536",
      ];

      for (const cacheKey of cacheKeys) {
        await adapter.write(cacheKey, new TextEncoder().encode(cacheKey).buffer);
      }

      const roundTripped: Record<string, string> = {};
      for (const cacheKey of cacheKeys) {
        const data = await adapter.read(cacheKey);
        roundTripped[cacheKey] = new TextDecoder().decode(data);
      }

      const allCacheKeys = await adapter.listCacheKeys();
      return { roundTripped, keyCount: allCacheKeys.length, expectedCount: cacheKeys.length };
    });

    expect(results.keyCount).toBe(results.expectedCount);
    for (const [cacheKey, val] of Object.entries(results.roundTripped)) {
      expect(val).toBe(cacheKey);
    }
  });

  test("handles empty ArrayBuffer", async ({ page }) => {
    const size = await page.evaluate(async () => {
      const adapter = (window as any).createAdapter();
      await adapter.write("empty", new ArrayBuffer(0));
      const result = await adapter.read("empty");
      return result?.byteLength ?? -1;
    });
    expect(size).toBe(0);
  });

  test("handles 1 MB data", async ({ page }) => {
    const results = await page.evaluate(async () => {
      const adapter = (window as any).createAdapter();
      const size = 1024 * 1024;
      const data = new Uint8Array(size);
      data.fill(0xab);
      await adapter.write("large", data.buffer);
      const result = await adapter.read("large");
      const view = new Uint8Array(result!);
      return {
        byteLength: result!.byteLength,
        firstByte: view[0],
        lastByte: view[size - 1],
      };
    });
    expect(results.byteLength).toBe(1024 * 1024);
    expect(results.firstByte).toBe(0xab);
    expect(results.lastByte).toBe(0xab);
  });

  test("data persists across adapter instances (same dir)", async ({ page }) => {
    const decoded = await page.evaluate(async () => {
      const dirName = `persist-test-${Date.now()}`;
      const a1 = (window as any).createAdapter(dirName);
      await a1.write("persistent", new TextEncoder().encode("still here").buffer);

      const a2 = (window as any).createAdapter(dirName);
      const result = await a2.read("persistent");
      return result ? new TextDecoder().decode(result) : null;
    });
    expect(decoded).toBe("still here");
  });
});
