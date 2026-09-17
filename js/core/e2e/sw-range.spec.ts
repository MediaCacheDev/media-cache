import { test, expect, type Page } from "@playwright/test";

async function waitForHarness(page: Page) {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).HARNESS_READY === true);
}

async function registerSW(page: Page) {
  await page.evaluate(async () => {
    await (window as any).registerTestSW();
  });
  const controlling = await page.evaluate(() =>
    (window as any).isServiceWorkerControlling(),
  );
  expect(controlling).toBe(true);
}

function generateTestData(size: number, seed = 0): Uint8Array {
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    data[i] = (i + seed) & 0xff;
  }
  return data;
}

test.describe("SW OPFS Range Serving", () => {
  test.beforeEach(async ({ page }) => {
    await waitForHarness(page);
    await registerSW(page);
  });

  test("serves 206 with correct Content-Range for a byte range request", async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const data = new Uint8Array(1024);
      for (let i = 0; i < 1024; i++) data[i] = i & 0xff;

      await (window as any).writeOPFSVideoFile(
        "/range-video/test.mp4",
        data.buffer,
        { totalSize: 1024, contentType: "video/mp4" },
      );

      const response = await fetch("/range-video/test.mp4", {
        headers: { Range: "bytes=0-99" },
      });

      const body = await response.arrayBuffer();
      return {
        status: response.status,
        contentRange: response.headers.get("Content-Range"),
        contentLength: response.headers.get("Content-Length"),
        contentType: response.headers.get("Content-Type"),
        acceptRanges: response.headers.get("Accept-Ranges"),
        bodySize: body.byteLength,
        firstByte: new Uint8Array(body)[0],
        lastByte: new Uint8Array(body)[99],
      };
    });

    expect(result.status).toBe(206);
    expect(result.contentRange).toBe("bytes 0-99/1024");
    expect(result.contentLength).toBe("100");
    expect(result.contentType).toBe("video/mp4");
    expect(result.acceptRanges).toBe("bytes");
    expect(result.bodySize).toBe(100);
    expect(result.firstByte).toBe(0);
    expect(result.lastByte).toBe(99);
  });

  test("serves middle range from file", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const data = new Uint8Array(2048);
      for (let i = 0; i < 2048; i++) data[i] = i & 0xff;

      await (window as any).writeOPFSVideoFile(
        "/range-video/middle.mp4",
        data.buffer,
        { totalSize: 2048, contentType: "video/mp4" },
      );

      const response = await fetch("/range-video/middle.mp4", {
        headers: { Range: "bytes=500-999" },
      });

      const body = await response.arrayBuffer();
      const bytes = new Uint8Array(body);
      return {
        status: response.status,
        contentRange: response.headers.get("Content-Range"),
        bodySize: body.byteLength,
        firstByte: bytes[0],
        lastByte: bytes[499],
      };
    });

    expect(result.status).toBe(206);
    expect(result.contentRange).toBe("bytes 500-999/2048");
    expect(result.bodySize).toBe(500);
    expect(result.firstByte).toBe(500 & 0xff);
    expect(result.lastByte).toBe(999 & 0xff);
  });

  test("serves open-ended range (bytes=X-)", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const size = 512;
      const data = new Uint8Array(size);
      data.fill(0xab);

      await (window as any).writeOPFSVideoFile(
        "/range-video/open-end.mp4",
        data.buffer,
        { totalSize: size, contentType: "video/mp4" },
      );

      const response = await fetch("/range-video/open-end.mp4", {
        headers: { Range: "bytes=256-" },
      });

      const body = await response.arrayBuffer();
      return {
        status: response.status,
        contentRange: response.headers.get("Content-Range"),
        bodySize: body.byteLength,
      };
    });

    expect(result.status).toBe(206);
    expect(result.contentRange).toBe("bytes 256-511/512");
    expect(result.bodySize).toBe(256);
  });

  test("serves suffix range (bytes=-Y)", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const size = 1000;
      const data = new Uint8Array(size);
      for (let i = 0; i < size; i++) data[i] = i & 0xff;

      await (window as any).writeOPFSVideoFile(
        "/range-video/suffix.mp4",
        data.buffer,
        { totalSize: size, contentType: "video/mp4" },
      );

      const response = await fetch("/range-video/suffix.mp4", {
        headers: { Range: "bytes=-100" },
      });

      const body = await response.arrayBuffer();
      const bytes = new Uint8Array(body);
      return {
        status: response.status,
        contentRange: response.headers.get("Content-Range"),
        bodySize: body.byteLength,
        firstByte: bytes[0],
      };
    });

    expect(result.status).toBe(206);
    expect(result.contentRange).toBe("bytes 900-999/1000");
    expect(result.bodySize).toBe(100);
    expect(result.firstByte).toBe(900 & 0xff);
  });

  test("full file request (no Range header) returns 200 for complete file", async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const size = 256;
      const data = new Uint8Array(size);
      data.fill(0xcd);

      await (window as any).writeOPFSVideoFile(
        "/range-video/complete.mp4",
        data.buffer,
        { totalSize: size, contentType: "video/mp4" },
      );

      const response = await fetch("/range-video/complete.mp4");
      const body = await response.arrayBuffer();
      return {
        status: response.status,
        contentType: response.headers.get("Content-Type"),
        acceptRanges: response.headers.get("Accept-Ranges"),
        bodySize: body.byteLength,
        firstByte: new Uint8Array(body)[0],
      };
    });

    expect(result.status).toBe(200);
    expect(result.contentType).toBe("video/mp4");
    expect(result.acceptRanges).toBe("bytes");
    expect(result.bodySize).toBe(256);
    expect(result.firstByte).toBe(0xcd);
  });

  test("progressive: serves cached portion, falls through for uncached", async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      // Write only 100KB of a 200KB file
      const cachedSize = 100 * 1024;
      const totalSize = 200 * 1024;
      const data = new Uint8Array(cachedSize);
      for (let i = 0; i < cachedSize; i++) data[i] = i & 0xff;

      await (window as any).writeOPFSVideoFile(
        "/range-video/progressive.mp4",
        data.buffer,
        { totalSize, contentType: "video/mp4" },
      );

      // Request within cached portion - should return 206
      const r1 = await fetch("/range-video/progressive.mp4", {
        headers: { Range: "bytes=0-1023" },
      });
      const body1 = await r1.arrayBuffer();

      // Request beyond cached portion - should fall through to network
      // (which will 404 or return something else from Vite)
      const r2 = await fetch("/range-video/progressive.mp4", {
        headers: { Range: "bytes=150000-160000" },
      });

      return {
        cachedStatus: r1.status,
        cachedRange: r1.headers.get("Content-Range"),
        cachedSize: body1.byteLength,
        cachedFirstByte: new Uint8Array(body1)[0],
        uncachedStatus: r2.status,
        uncachedIsFromSW:
          r2.headers.get("Content-Range")?.includes("/204800") ?? false,
      };
    });

    expect(result.cachedStatus).toBe(206);
    expect(result.cachedRange).toBe("bytes 0-1023/204800");
    expect(result.cachedSize).toBe(1024);
    expect(result.cachedFirstByte).toBe(0);
    // The uncached request falls through to network (Vite returns 200 for SPA)
    expect(result.uncachedIsFromSW).toBe(false);
  });

  test("non-matching URL passes through unmodified", async ({ page }) => {
    const result = await page.evaluate(async () => {
      // This URL does NOT match /range-video/ pattern
      const response = await fetch("/some-other-path/video.mp4", {
        headers: { Range: "bytes=0-100" },
      });
      return {
        // Vite serves index.html for unknown paths → status 200
        status: response.status,
        hasContentRange: response.headers.has("Content-Range"),
      };
    });

    expect(result.hasContentRange).toBe(false);
  });

  test("missing .meta sidecar uses file.size as totalSize", async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const size = 500;
      const data = new Uint8Array(size);
      data.fill(0xee);

      // Write the video file via the harness helper (which writes .meta too),
      // then manually delete the .meta sidecar to test the fallback path.
      await (window as any).writeOPFSVideoFile(
        "/range-video/no-meta.mp4",
        data.buffer,
        { totalSize: size, contentType: "video/mp4" },
      );

      // Delete the .meta sidecar
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle("e2e-range-test");
      // Find the .meta entry and remove it
      const entries: string[] = [];
      for await (const name of (dir as any).keys()) {
        if (name.endsWith(".meta")) entries.push(name);
      }
      for (const name of entries) {
        if (name.includes("no-meta")) {
          await dir.removeEntry(name);
        }
      }

      const response = await fetch("/range-video/no-meta.mp4", {
        headers: { Range: "bytes=0-99" },
      });
      const body = await response.arrayBuffer();
      return {
        status: response.status,
        contentRange: response.headers.get("Content-Range"),
        bodySize: body.byteLength,
      };
    });

    expect(result.status).toBe(206);
    // Without .meta, totalSize falls back to file.size (500)
    expect(result.contentRange).toBe("bytes 0-99/500");
    expect(result.bodySize).toBe(100);
  });

  test("incomplete file without Range header falls through to network", async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      // Write 50 bytes but claim totalSize is 1000
      const data = new Uint8Array(50);
      data.fill(0x11);

      await (window as any).writeOPFSVideoFile(
        "/range-video/incomplete.mp4",
        data.buffer,
        { totalSize: 1000, contentType: "video/mp4" },
      );

      // No Range header - file is incomplete, should fall through
      const response = await fetch("/range-video/incomplete.mp4");
      return {
        // Falls through to Vite, which returns 200 for SPA
        status: response.status,
        hasAcceptRanges:
          response.headers.get("Accept-Ranges") === "bytes",
        contentType: response.headers.get("Content-Type"),
      };
    });

    // When the file is incomplete and no Range header, SW falls through
    // Vite serves index.html → content-type will be text/html, not video/mp4
    expect(result.contentType).not.toBe("video/mp4");
  });

  test("data integrity: sliced bytes match original", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const size = 4096;
      const data = new Uint8Array(size);
      for (let i = 0; i < size; i++) data[i] = (i * 7 + 13) & 0xff;

      await (window as any).writeOPFSVideoFile(
        "/range-video/integrity.mp4",
        data.buffer,
        { totalSize: size, contentType: "video/mp4" },
      );

      // Request a range in the middle
      const start = 1000;
      const end = 2999;
      const response = await fetch("/range-video/integrity.mp4", {
        headers: { Range: `bytes=${start}-${end}` },
      });

      const body = await response.arrayBuffer();
      const received = new Uint8Array(body);
      const expected = data.slice(start, end + 1);

      let matches = true;
      for (let i = 0; i < received.length; i++) {
        if (received[i] !== expected[i]) {
          matches = false;
          break;
        }
      }

      return {
        status: response.status,
        bodySize: body.byteLength,
        expectedSize: end - start + 1,
        matches,
      };
    });

    expect(result.status).toBe(206);
    expect(result.bodySize).toBe(result.expectedSize);
    expect(result.matches).toBe(true);
  });

  test("Content-Range uses totalSize from .meta, not file.size", async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      // File is 500 bytes on disk but meta says totalSize is 10000
      const data = new Uint8Array(500);
      data.fill(0x33);

      await (window as any).writeOPFSVideoFile(
        "/range-video/meta-size.mp4",
        data.buffer,
        { totalSize: 10000, contentType: "video/webm" },
      );

      const response = await fetch("/range-video/meta-size.mp4", {
        headers: { Range: "bytes=0-99" },
      });

      return {
        status: response.status,
        contentRange: response.headers.get("Content-Range"),
        contentType: response.headers.get("Content-Type"),
      };
    });

    expect(result.status).toBe(206);
    expect(result.contentRange).toBe("bytes 0-99/10000");
    expect(result.contentType).toBe("video/webm");
  });
});
