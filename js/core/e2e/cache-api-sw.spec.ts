import { test, expect, type Page } from "@playwright/test";

async function waitForHarness(page: Page) {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).HARNESS_READY === true);
}

// ── CacheApiStorageAdapter (no SW) ──────────────────────────────────────

test.describe("CacheApiStorageAdapter - real browser", () => {
  test.beforeEach(async ({ page }) => {
    await waitForHarness(page);
  });

  test("read returns null for missing key", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const adapter = (window as any).createCacheApiAdapter(`t-${Date.now()}`);
      return adapter.read("nonexistent");
    });
    expect(result).toBeNull();
  });

  test("write + read round-trips data", async ({ page }) => {
    const decoded = await page.evaluate(async () => {
      const adapter = (window as any).createCacheApiAdapter(`t-${Date.now()}`);
      const data = new TextEncoder().encode("hello Cache API").buffer;
      await adapter.write("greeting", data);
      const result = await adapter.read("greeting");
      return new TextDecoder().decode(result);
    });
    expect(decoded).toBe("hello Cache API");
  });

  test("exists returns false then true", async ({ page }) => {
    const results = await page.evaluate(async () => {
      const adapter = (window as any).createCacheApiAdapter(`t-${Date.now()}`);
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
      const adapter = (window as any).createCacheApiAdapter(`t-${Date.now()}`);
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

  test("getSize returns byte length", async ({ page }) => {
    const results = await page.evaluate(async () => {
      const adapter = (window as any).createCacheApiAdapter(`t-${Date.now()}`);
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
      const adapter = (window as any).createCacheApiAdapter(`t-${Date.now()}`);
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

  test("getTotalSize sums all entries", async ({ page }) => {
    const total = await page.evaluate(async () => {
      const adapter = (window as any).createCacheApiAdapter(`t-${Date.now()}`);
      await adapter.write("a", new ArrayBuffer(100));
      await adapter.write("b", new ArrayBuffer(200));
      await adapter.write("c", new ArrayBuffer(300));
      return adapter.getTotalSize();
    });
    expect(total).toBe(600);
  });

  test("overwrite replaces existing data", async ({ page }) => {
    const decoded = await page.evaluate(async () => {
      const adapter = (window as any).createCacheApiAdapter(`t-${Date.now()}`);
      await adapter.write("k", new TextEncoder().encode("old").buffer);
      await adapter.write("k", new TextEncoder().encode("new").buffer);
      const result = await adapter.read("k");
      return new TextDecoder().decode(result);
    });
    expect(decoded).toBe("new");
  });

  test("handles binary data correctly", async ({ page }) => {
    const bytes = await page.evaluate(async () => {
      const adapter = (window as any).createCacheApiAdapter(`t-${Date.now()}`);
      const input = new Uint8Array([0, 1, 2, 255, 254, 253]);
      await adapter.write("bin", input.buffer);
      const result = await adapter.read("bin");
      return Array.from(new Uint8Array(result));
    });
    expect(bytes).toEqual([0, 1, 2, 255, 254, 253]);
  });

  test("handles keys with special characters", async ({ page }) => {
    const results = await page.evaluate(async () => {
      const adapter = (window as any).createCacheApiAdapter(`t-${Date.now()}`);
      const cacheKeys = [
        "https://example.com/photo.jpg",
        "/api/media/nietzsche1.jpg",
        "cache:key:with:colons",
        "path/to/file?query=1&other=2",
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
      return { roundTripped, keyCount: allCacheKeys.length, expected: cacheKeys.length };
    });
    expect(results.keyCount).toBe(results.expected);
    for (const [cacheKey, val] of Object.entries(results.roundTripped)) {
      expect(val).toBe(cacheKey);
    }
  });

  test("handles 1 MB data", async ({ page }) => {
    const results = await page.evaluate(async () => {
      const adapter = (window as any).createCacheApiAdapter(`t-${Date.now()}`);
      const size = 1024 * 1024;
      const data = new Uint8Array(size);
      data.fill(0xcd);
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
    expect(results.firstByte).toBe(0xcd);
    expect(results.lastByte).toBe(0xcd);
  });

  test("data persists across adapter instances (same cacheName)", async ({
    page,
  }) => {
    const decoded = await page.evaluate(async () => {
      const name = `persist-${Date.now()}`;
      const a1 = (window as any).createCacheApiAdapter(name);
      await a1.write(
        "persistent",
        new TextEncoder().encode("still here").buffer,
      );
      const a2 = (window as any).createCacheApiAdapter(name);
      const result = await a2.read("persistent");
      return result ? new TextDecoder().decode(result) : null;
    });
    expect(decoded).toBe("still here");
  });
});

// ── Service Worker integration ──────────────────────────────────────────

test.describe("CacheApiStorageAdapter + Service Worker", () => {
  test.beforeEach(async ({ page }) => {
    await waitForHarness(page);
    // Register the test SW and wait for it to control the page
    await page.evaluate(async () => {
      await (window as any).registerTestSW();
    });
    // Verify SW is controlling
    const controlling = await page.evaluate(() =>
      (window as any).isServiceWorkerControlling(),
    );
    expect(controlling).toBe(true);
  });

  test("SW is active and controlling", async ({ page }) => {
    const controlling = await page.evaluate(() =>
      (window as any).isServiceWorkerControlling(),
    );
    expect(controlling).toBe(true);
  });

  test("SW serves cached data via fetch", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const adapter = (window as any).createCacheApiAdapter();
      const payload = "served by service worker";
      await adapter.write(
        "/test-resource.txt",
        new TextEncoder().encode(payload).buffer,
      );

      const response = await fetch("/test-resource.txt");
      const text = await response.text();
      return { ok: response.ok, text };
    });
    expect(result.ok).toBe(true);
    expect(result.text).toBe("served by service worker");
  });

  test("SW falls through to network on cache miss", async ({ page }) => {
    const status = await page.evaluate(async () => {
      // Fetch something that doesn't exist in cache - SW should fall through
      // to network, which returns 404 for unknown paths from Vite
      const response = await fetch("/nonexistent-resource-" + Date.now());
      return response.status;
    });
    // Vite returns 200 for the SPA index.html on unknown paths, or 404
    expect([200, 404]).toContain(status);
  });

  test("write then fetch: SW serves correct binary data", async ({ page }) => {
    const bytes = await page.evaluate(async () => {
      const adapter = (window as any).createCacheApiAdapter();
      const input = new Uint8Array([10, 20, 30, 40, 50]);
      await adapter.write("/binary-test.bin", input.buffer);

      const response = await fetch("/binary-test.bin");
      const buffer = await response.arrayBuffer();
      return Array.from(new Uint8Array(buffer));
    });
    expect(bytes).toEqual([10, 20, 30, 40, 50]);
  });

  test("delete removes entry and SW no longer serves it", async ({ page }) => {
    const results = await page.evaluate(async () => {
      const adapter = (window as any).createCacheApiAdapter();
      await adapter.write(
        "/deletable.txt",
        new TextEncoder().encode("exists").buffer,
      );

      const r1 = await fetch("/deletable.txt");
      const text1 = await r1.text();

      await adapter.delete("/deletable.txt");

      const r2 = await fetch("/deletable.txt");
      // After delete, SW falls through to network - Vite will serve
      // something other than our "exists" string
      const text2 = await r2.text();

      return {
        beforeDelete: text1,
        afterDeleteMatches: text2 === "exists",
      };
    });
    expect(results.beforeDelete).toBe("exists");
    expect(results.afterDeleteMatches).toBe(false);
  });

  test("overwrite updates what SW serves", async ({ page }) => {
    const results = await page.evaluate(async () => {
      const adapter = (window as any).createCacheApiAdapter();
      await adapter.write(
        "/mutable.txt",
        new TextEncoder().encode("version-1").buffer,
      );
      const r1 = await fetch("/mutable.txt");
      const v1 = await r1.text();

      await adapter.write(
        "/mutable.txt",
        new TextEncoder().encode("version-2").buffer,
      );
      const r2 = await fetch("/mutable.txt");
      const v2 = await r2.text();

      return { v1, v2 };
    });
    expect(results.v1).toBe("version-1");
    expect(results.v2).toBe("version-2");
  });

  test("SW serves image-like content with correct content-length", async ({
    page,
  }) => {
    const results = await page.evaluate(async () => {
      const adapter = (window as any).createCacheApiAdapter();
      const fakeImage = new Uint8Array(5000);
      fakeImage.fill(0xff);
      await adapter.write("/fake-image.jpg", fakeImage.buffer);

      const response = await fetch("/fake-image.jpg");
      const contentLength = response.headers.get("content-length");
      const buffer = await response.arrayBuffer();

      return {
        ok: response.ok,
        contentLength,
        size: buffer.byteLength,
      };
    });
    expect(results.ok).toBe(true);
    expect(results.contentLength).toBe("5000");
    expect(results.size).toBe(5000);
  });

  test("multiple cached resources served concurrently", async ({ page }) => {
    const results = await page.evaluate(async () => {
      const adapter = (window as any).createCacheApiAdapter();
      const items = [
        { cacheKey: "/img-1.jpg", data: "image-one" },
        { cacheKey: "/img-2.jpg", data: "image-two" },
        { cacheKey: "/img-3.jpg", data: "image-three" },
      ];

      for (const item of items) {
        await adapter.write(
          item.cacheKey,
          new TextEncoder().encode(item.data).buffer,
        );
      }

      const fetches = items.map((item) =>
        fetch(item.cacheKey).then((r) => r.text()),
      );
      return Promise.all(fetches);
    });
    expect(results).toEqual(["image-one", "image-two", "image-three"]);
  });

  test("adapter read and SW fetch return identical data", async ({ page }) => {
    const match = await page.evaluate(async () => {
      const adapter = (window as any).createCacheApiAdapter();
      const original = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
      await adapter.write("/consistency-check.bin", original.buffer);

      const adapterResult = await adapter.read("/consistency-check.bin");
      const adapterBytes = Array.from(new Uint8Array(adapterResult));

      const fetchResponse = await fetch("/consistency-check.bin");
      const fetchBuffer = await fetchResponse.arrayBuffer();
      const fetchBytes = Array.from(new Uint8Array(fetchBuffer));

      return {
        adapterBytes,
        fetchBytes,
        match:
          JSON.stringify(adapterBytes) === JSON.stringify(fetchBytes),
      };
    });
    expect(match.match).toBe(true);
    expect(match.adapterBytes).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test("SW ignores non-GET requests", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const adapter = (window as any).createCacheApiAdapter();
      await adapter.write(
        "/post-test",
        new TextEncoder().encode("cached").buffer,
      );

      // POST should not be intercepted by SW
      try {
        const response = await fetch("/post-test", { method: "POST" });
        return { intercepted: (await response.text()) === "cached" };
      } catch {
        return { intercepted: false };
      }
    });
    expect(result.intercepted).toBe(false);
  });

  test("full lifecycle: write, read, SW serve, delete, verify gone", async ({
    page,
  }) => {
    const results = await page.evaluate(async () => {
      const adapter = (window as any).createCacheApiAdapter();
      const cacheKey = "/lifecycle-test.dat";
      const payload = "lifecycle data";

      // Write
      await adapter.write(cacheKey, new TextEncoder().encode(payload).buffer);

      // Read via adapter
      const adapterData = new TextDecoder().decode(await adapter.read(cacheKey));

      // Serve via SW
      const swData = await fetch(cacheKey).then((r) => r.text());

      // Verify exists
      const exists = await adapter.exists(cacheKey);

      // Get size
      const size = await adapter.getSize(cacheKey);

      // Delete
      await adapter.delete(cacheKey);

      // Verify gone from adapter
      const readAfterDelete = await adapter.read(cacheKey);

      // Verify gone from SW (fetch falls through)
      const fetchAfterDelete = await fetch(cacheKey);
      const fetchTextAfter = await fetchAfterDelete.text();

      return {
        adapterData,
        swData,
        exists,
        size,
        readAfterDeleteNull: readAfterDelete === null,
        swStillServesOld: fetchTextAfter === payload,
      };
    });

    expect(results.adapterData).toBe("lifecycle data");
    expect(results.swData).toBe("lifecycle data");
    expect(results.exists).toBe(true);
    expect(results.size).toBe(14); // "lifecycle data".length
    expect(results.readAfterDeleteNull).toBe(true);
    expect(results.swStillServesOld).toBe(false);
  });
});
