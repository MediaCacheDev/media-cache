import { describe, it, expect, vi } from "vitest";
import type { Fetcher } from "../types.js";

describe("Fetcher adapter patterns", () => {
  it("default fetch works as a Fetcher", async () => {
    const mockFetch = vi.fn<Fetcher>().mockResolvedValue(
      new Response("ok", { status: 200 })
    );

    const result = await mockFetch("https://cdn.example.com/file.jpg");
    expect(result.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledWith("https://cdn.example.com/file.jpg");
  });

  it("axios-style wrapper returns a valid Response", async () => {
    const axiosGet = vi.fn().mockResolvedValue({
      data: new ArrayBuffer(100),
      status: 200,
      statusText: "OK",
      headers: { "content-type": "image/jpeg", "content-length": "100" },
    });

    const axiosFetcher: Fetcher = async (url, init) => {
      const response = await axiosGet(url, {
        headers: init?.headers,
        signal: init?.signal,
        responseType: "arraybuffer",
      });
      return new Response(response.data, {
        status: response.status,
        statusText: response.statusText,
        headers: new Headers(response.headers),
      });
    };

    const result = await axiosFetcher("https://cdn.example.com/img.jpg");
    expect(result.status).toBe(200);
    expect(result.headers.get("content-type")).toBe("image/jpeg");
    const body = await result.arrayBuffer();
    expect(body.byteLength).toBe(100);
  });

  it("ky-style wrapper returns the Response directly", async () => {
    const kyGet = vi.fn().mockResolvedValue(
      new Response("data", { status: 200, headers: { "x-custom": "yes" } })
    );

    const kyFetcher: Fetcher = async (url, init) => {
      return kyGet(url, { headers: init?.headers, signal: init?.signal });
    };

    const result = await kyFetcher("https://cdn.example.com/vid.mp4");
    expect(result.status).toBe(200);
    expect(result.headers.get("x-custom")).toBe("yes");
  });

  it("dynamic auth header wrapper injects fresh tokens", async () => {
    let tokenCounter = 0;
    const getLatestToken = () => `token-${++tokenCounter}`;

    const innerFetch = vi.fn<Fetcher>().mockResolvedValue(
      new Response("ok", { status: 200 })
    );

    const authFetcher: Fetcher = async (url, init) => {
      const token = getLatestToken();
      return innerFetch(url, {
        ...init,
        headers: {
          ...Object.fromEntries(new Headers(init?.headers).entries()),
          Authorization: `Bearer ${token}`,
        },
      });
    };

    await authFetcher("https://cdn.example.com/a.jpg");
    await authFetcher("https://cdn.example.com/b.jpg");

    const call1Headers = innerFetch.mock.calls[0][1]?.headers as Record<string, string>;
    const call2Headers = innerFetch.mock.calls[1][1]?.headers as Record<string, string>;
    expect(call1Headers.Authorization).toBe("Bearer token-1");
    expect(call2Headers.Authorization).toBe("Bearer token-2");
  });

  it("adapter passes abort signal through", async () => {
    const controller = new AbortController();
    const innerFetch = vi.fn<Fetcher>().mockImplementation(async (_url, init) => {
      if (init?.signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      return new Response("ok");
    });

    const adapterFetcher: Fetcher = async (url, init) => {
      return innerFetch(url, { ...init, signal: init?.signal });
    };

    controller.abort();
    await expect(
      adapterFetcher("https://cdn.example.com/x.jpg", { signal: controller.signal })
    ).rejects.toThrow("Aborted");
  });

  it("adapter passes Range header for resumable downloads", async () => {
    const innerFetch = vi.fn<Fetcher>().mockResolvedValue(
      new Response("partial", {
        status: 206,
        headers: { "content-range": "bytes 500-999/1000" },
      })
    );

    const result = await innerFetch("https://cdn.example.com/file.bin", {
      headers: { Range: "bytes=500-" },
    });

    expect(result.status).toBe(206);
    expect(innerFetch.mock.calls[0][1]?.headers).toEqual({ Range: "bytes=500-" });
  });
});
