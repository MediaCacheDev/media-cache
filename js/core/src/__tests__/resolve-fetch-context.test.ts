import { describe, it, expect } from "vitest";
import { resolveFetchContext } from "../strategies.js";
import type {
  CacheEntry,
  CacheRequestOptions,
  MediaCacheConfig,
  StorageAdapter,
} from "../types.js";

const dummyStorage: StorageAdapter = {
  async read() {
    return null;
  },
  async write() {},
  async delete() {},
  async exists() {
    return false;
  },
  async getSize() {
    return null;
  },
  async listKeys() {
    return [];
  },
  async getTotalSize() {
    return 0;
  },
};

function makeEntry(overrides: Partial<CacheEntry> = {}): CacheEntry {
  return {
    key: "k",
    url: "https://example.com/a.bin",
    filename: "a.bin",
    size: 0,
    contentType: null,
    etag: null,
    lastModified: null,
    createdAt: 0,
    lastAccessedAt: 0,
    expiresAt: null,
    ttl: null,
    strategy: "cache-first",
    tags: [],
    version: null,
    storedHash: null,
    headers: {},
    bytesReceived: 0,
    totalBytes: null,
    complete: true,
    stale: false,
    swrExpiresAt: null,
    signedUrlExpiresAt: null,
    score: 0,
    accessCount: 0,
    pinned: false,
    ...overrides,
  };
}

function makeConfig(overrides: Partial<MediaCacheConfig> = {}): MediaCacheConfig {
  return {
    storage: dummyStorage,
    ...overrides,
  };
}

describe("resolveFetchContext (3-tier fetch context resolver)", () => {
  describe("scalar precedence (call > entry > config)", () => {
    it("returns cache-config defaults when entry+call are absent", () => {
      const cfg = makeConfig({
        defaultStrategy: "network-first",
        credentials: "include",
        ignoreServerHeaders: true,
        includeQueryString: false,
      });
      const out = resolveFetchContext({}, null, cfg);
      expect(out.strategy).toBe("network-first");
      expect(out.credentials).toBe("include");
      expect(out.ignoreServerHeaders).toBe(true);
      expect(out.includeQueryString).toBe(false);
    });

    it("entry overrides config", () => {
      const cfg = makeConfig({ defaultStrategy: "cache-first", credentials: "omit" });
      const entry = makeEntry({ strategy: "stale-while-revalidate", credentials: "include" });
      const out = resolveFetchContext({}, entry, cfg);
      expect(out.strategy).toBe("stale-while-revalidate");
      expect(out.credentials).toBe("include");
    });

    it("call overrides entry and config", () => {
      const cfg = makeConfig({ defaultStrategy: "cache-first", credentials: "omit" });
      const entry = makeEntry({ strategy: "stale-while-revalidate", credentials: "include" });
      const opts: CacheRequestOptions = {
        strategy: "network-only",
        credentials: "same-origin",
      };
      const out = resolveFetchContext(opts, entry, cfg);
      expect(out.strategy).toBe("network-only");
      expect(out.credentials).toBe("same-origin");
    });

    it("falls back through layers per-field independently", () => {
      const cfg = makeConfig({ credentials: "omit" });
      const entry = makeEntry({ strategy: "network-first" });
      const opts: CacheRequestOptions = { ignoreServerHeaders: true };
      const out = resolveFetchContext(opts, entry, cfg);
      expect(out.strategy).toBe("network-first"); // from entry
      expect(out.credentials).toBe("omit"); // from config
      expect(out.ignoreServerHeaders).toBe(true); // from call
    });

    it("strategy ultimately defaults to cache-first when nothing is set", () => {
      const out = resolveFetchContext({}, null, makeConfig());
      expect(out.strategy).toBe("cache-first");
    });

    it("priority defaults to normal", () => {
      const out = resolveFetchContext({}, null, makeConfig());
      expect(out.priority).toBe("normal");
    });

    it("priority uses entry then call wins", () => {
      const entry = makeEntry({ priority: "high" });
      expect(resolveFetchContext({}, entry, makeConfig()).priority).toBe("high");
      expect(
        resolveFetchContext({ priority: "background" }, entry, makeConfig()).priority,
      ).toBe("background");
    });
  });

  describe("headers (deep per-key merge: config → entry → call)", () => {
    it("config headers survive when entry+call are empty", () => {
      const cfg = makeConfig({ headers: { Authorization: "Bearer cfg", "X-Trace": "cfg" } });
      const out = resolveFetchContext({}, null, cfg);
      expect(out.headers).toEqual({ Authorization: "Bearer cfg", "X-Trace": "cfg" });
    });

    it("entry headers shadow config keys, fresh entry keys are appended", () => {
      const cfg = makeConfig({ headers: { Authorization: "Bearer cfg", "X-Cfg": "1" } });
      const entry = makeEntry({ headers: { Authorization: "Bearer entry", "X-Entry": "1" } });
      const out = resolveFetchContext({}, entry, cfg);
      expect(out.headers).toEqual({
        Authorization: "Bearer entry",
        "X-Cfg": "1",
        "X-Entry": "1",
      });
    });

    it("call headers shadow entry+config keys", () => {
      const cfg = makeConfig({ headers: { Authorization: "Bearer cfg" } });
      const entry = makeEntry({ headers: { Authorization: "Bearer entry", "X-Entry": "1" } });
      const out = resolveFetchContext(
        { headers: { Authorization: "Bearer call", "X-Call": "1" } },
        entry,
        cfg,
      );
      expect(out.headers).toEqual({
        Authorization: "Bearer call",
        "X-Entry": "1",
        "X-Call": "1",
      });
    });

    it("call header set to undefined removes inherited entry/config key", () => {
      const cfg = makeConfig({ headers: { "X-Cfg": "cfg" } });
      const entry = makeEntry({ headers: { "X-Entry": "entry" } });
      const out = resolveFetchContext(
        { headers: { "X-Cfg": undefined as unknown as string, "X-Entry": undefined as unknown as string } },
        entry,
        cfg,
      );
      expect(out.headers["X-Cfg"]).toBeUndefined();
      expect(out.headers["X-Entry"]).toBeUndefined();
    });
  });

  describe("retry (per-lane, per-field merge with nested perStatusCode)", () => {
    it("config retry survives when entry+call are absent", () => {
      const cfg = makeConfig({ retry: { http: { enabled: true, maxRetries: 3, backoff: "linear" } } });
      const out = resolveFetchContext({}, null, cfg);
      expect(out.retry).toEqual({ http: { enabled: true, maxRetries: 3, backoff: "linear" } });
    });

    it("entry retry overrides config per field within a lane", () => {
      const cfg = makeConfig({
        retry: { http: { maxRetries: 3, backoff: "linear", backoffDelayMs: 100 } },
      });
      const entry = makeEntry({ retry: { http: { maxRetries: 5 } } });
      const out = resolveFetchContext({}, entry, cfg);
      expect(out.retry).toEqual({
        http: { maxRetries: 5, backoff: "linear", backoffDelayMs: 100 },
      });
    });

    it("call retry overrides entry+config per field within a lane", () => {
      const cfg = makeConfig({ retry: { http: { maxRetries: 1, backoffDelayMs: 100 } } });
      const entry = makeEntry({ retry: { http: { maxRetries: 5, backoff: "linear" } } });
      const out = resolveFetchContext({ retry: { http: { maxRetries: 10 } } }, entry, cfg);
      expect(out.retry).toEqual({
        http: { maxRetries: 10, backoff: "linear", backoffDelayMs: 100 },
      });
    });

    it("lanes merge independently — one layer's http never touches another's transport", () => {
      const cfg = makeConfig({
        retry: { transport: { maxRetries: 7, waitForReconnect: false } },
      });
      const entry = makeEntry({ retry: { http: { enabled: true, maxRetries: 2 } } });
      const out = resolveFetchContext(
        { retry: { transport: { maxRetries: 9 } } },
        entry,
        cfg,
      );
      expect(out.retry).toEqual({
        http: { enabled: true, maxRetries: 2 },
        transport: { maxRetries: 9, waitForReconnect: false },
      });
    });

    it("perStatusCode merges across all 3 layers per status entry", () => {
      const cfg = makeConfig({
        retry: { http: { perStatusCode: { 503: { retry: true, maxRetries: 1 } } } },
      });
      const entry = makeEntry({
        retry: { http: { perStatusCode: { 429: { retry: true, backoffMs: 250 } } } },
      });
      const out = resolveFetchContext(
        { retry: { http: { perStatusCode: { 500: { retry: true, maxRetries: 3 } } } } },
        entry,
        cfg,
      );
      expect(out.retry?.http?.perStatusCode).toEqual({
        503: { retry: true, maxRetries: 1 },
        429: { retry: true, backoffMs: 250 },
        500: { retry: true, maxRetries: 3 },
      });
    });

    it("returns undefined when no layer specifies retry", () => {
      const out = resolveFetchContext({}, null, makeConfig());
      expect(out.retry).toBeUndefined();
    });
  });

  describe("null entry parity with prior 2-tier behaviour", () => {
    it("when entry is null behaves identically to call → config", () => {
      const cfg = makeConfig({
        headers: { "X-A": "cfg", "X-B": "cfg" },
        defaultStrategy: "network-first",
        retry: { http: { maxRetries: 1 } },
      });
      const out = resolveFetchContext(
        { headers: { "X-B": "call" }, retry: { http: { backoffDelayMs: 50 } } },
        null,
        cfg,
      );
      expect(out.headers).toEqual({ "X-A": "cfg", "X-B": "call" });
      expect(out.strategy).toBe("network-first");
      expect(out.retry).toEqual({ http: { maxRetries: 1, backoffDelayMs: 50 } });
    });
  });
});
