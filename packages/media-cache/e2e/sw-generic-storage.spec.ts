import { test, expect, type Page } from "@playwright/test";

async function waitForHarness(page: Page) {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).HARNESS_READY === true);
}

async function registerGenericStorageSW(page: Page) {
  await page.evaluate(async () => {
    await (window as any).registerSW("/test-sw-generic-storage.ts");
  });
  const controlling = await page.evaluate(() =>
    (window as any).isServiceWorkerControlling(),
  );
  expect(controlling).toBe(true);
}

/**
 * Write directly to the same IndexedDB store the generic-storage SW uses,
 * so that `storage.read(key)` finds it from the SW context.
 */
async function writeToGenericStore(
  page: Page,
  key: string,
  data: string,
): Promise<void> {
  await page.evaluate(
    async ({ key, data }) => {
      const DB_NAME = "e2e-generic-sw-store";
      const STORE_NAME = "blobs";
      const db: IDBDatabase = await new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE_NAME);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const buf = new TextEncoder().encode(data).buffer;
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const req = tx.objectStore(STORE_NAME).put(buf, key);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
    },
    { key, data },
  );
}

async function readFromGenericStore(
  page: Page,
  key: string,
): Promise<string | null> {
  return page.evaluate(async (key) => {
    const DB_NAME = "e2e-generic-sw-store";
    const STORE_NAME = "blobs";
    const db: IDBDatabase = await new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE_NAME);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const buf: ArrayBuffer | undefined = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (!buf) return null;
    return new TextDecoder().decode(buf);
  }, key);
}

// ── Tests ───────────────────────────────────────────────────────────────

test.describe("SW with generic SWStorageAdapter (IndexedDB)", () => {
  test.beforeEach(async ({ page }) => {
    await waitForHarness(page);
    await registerGenericStorageSW(page);
  });

  test("serves data from IndexedDB via generic storage adapter", async ({
    page,
  }) => {
    await writeToGenericStore(page, "/generic-test.txt", "hello from IDB");

    const result = await page.evaluate(async () => {
      const response = await fetch("/generic-test.txt");
      return { ok: response.ok, text: await response.text() };
    });

    expect(result.ok).toBe(true);
    expect(result.text).toBe("hello from IDB");
  });

  test("falls through to network on cache miss", async ({ page }) => {
    const status = await page.evaluate(async () => {
      const response = await fetch("/generic-miss-" + Date.now());
      return response.status;
    });
    expect([200, 404]).toContain(status);
  });

  test("serves binary data correctly", async ({ page }) => {
    const bytes = await page.evaluate(async () => {
      const DB_NAME = "e2e-generic-sw-store";
      const STORE_NAME = "blobs";
      const db: IDBDatabase = await new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE_NAME);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const input = new Uint8Array([10, 20, 30, 40, 50]);
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const req = tx.objectStore(STORE_NAME).put(input.buffer, "/generic-binary.bin");
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });

      const response = await fetch("/generic-binary.bin");
      const buffer = await response.arrayBuffer();
      return Array.from(new Uint8Array(buffer));
    });

    expect(bytes).toEqual([10, 20, 30, 40, 50]);
  });

  test("write-through: caches network response in IndexedDB on miss", async ({
    page,
  }) => {
    const url = `/generic-wt-${Date.now()}.txt`;

    // Fetch a URL not in store — SW fetches from network and write-through stores it
    await page.evaluate(async (url) => {
      await fetch(url);
    }, url);

    // Verify the data was written to IndexedDB by the SW
    const cached = await readFromGenericStore(page, url);
    // The Vite dev server returns HTML for unknown paths, so we just check it's non-null
    expect(cached).not.toBeNull();
    expect(cached!.length).toBeGreaterThan(0);
  });

  test("delete from store and SW no longer serves it", async ({ page }) => {
    await writeToGenericStore(page, "/generic-delete.txt", "will be deleted");

    const before = await page.evaluate(async () => {
      const r = await fetch("/generic-delete.txt");
      return r.ok ? await r.text() : null;
    });
    expect(before).toBe("will be deleted");

    // Delete from IndexedDB
    await page.evaluate(async () => {
      const DB_NAME = "e2e-generic-sw-store";
      const STORE_NAME = "blobs";
      const db: IDBDatabase = await new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const req = tx.objectStore(STORE_NAME).delete("/generic-delete.txt");
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
    });

    const after = await page.evaluate(async () => {
      const r = await fetch("/generic-delete.txt");
      return await r.text();
    });
    // After delete, SW falls through to network — won't match our original string
    expect(after).not.toBe("will be deleted");
  });

  test("correct content-length header from generic storage", async ({
    page,
  }) => {
    await writeToGenericStore(page, "/generic-sized.dat", "a]".repeat(100));

    const results = await page.evaluate(async () => {
      const response = await fetch("/generic-sized.dat");
      return {
        contentLength: response.headers.get("content-length"),
        size: (await response.arrayBuffer()).byteLength,
      };
    });

    expect(results.contentLength).toBe(String(results.size));
  });

  test("SW ignores non-GET requests with generic storage", async ({ page }) => {
    await writeToGenericStore(page, "/generic-post", "cached");

    const result = await page.evaluate(async () => {
      try {
        const response = await fetch("/generic-post", { method: "POST" });
        return { intercepted: (await response.text()) === "cached" };
      } catch {
        return { intercepted: false };
      }
    });
    expect(result.intercepted).toBe(false);
  });
});
