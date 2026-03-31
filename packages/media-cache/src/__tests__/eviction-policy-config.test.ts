import { describe, it, expect } from "vitest";
import type { EvictionPolicy } from "../eviction-policy.js";
import type { CacheEntryMetadata } from "../types.js";

// ─── EvictionPolicyConfig shape (mirrors capacitor/RN native config) ─

interface EvictionPolicyConfig {
  type: string;
  [param: string]: number | string | boolean;
}

// ─── Object-form config ──────────────────────────────────────

describe("EvictionPolicyConfig (object form)", () => {
  it("accepts a plain object with type and numeric params", () => {
    const config: EvictionPolicyConfig = {
      type: "priority",
      threshold: 0.5,
      maxEntries: 100,
    };
    expect(config.type).toBe("priority");
    expect(config.threshold).toBe(0.5);
    expect(config.maxEntries).toBe(100);
  });

  it("accepts string params", () => {
    const config: EvictionPolicyConfig = {
      type: "custom",
      mode: "strict",
      region: "us-east-1",
    };
    expect(config.type).toBe("custom");
    expect(config.mode).toBe("strict");
    expect(config.region).toBe("us-east-1");
  });

  it("accepts boolean params", () => {
    const config: EvictionPolicyConfig = {
      type: "custom",
      verbose: true,
      dryRun: false,
    };
    expect(config.type).toBe("custom");
    expect(config.verbose).toBe(true);
    expect(config.dryRun).toBe(false);
  });

  it("accepts mixed param types", () => {
    const config: EvictionPolicyConfig = {
      type: "priority",
      threshold: 0.75,
      mode: "relaxed",
      verbose: true,
      maxAge: 86400000,
    };
    expect(config.type).toBe("priority");
    expect(typeof config.threshold).toBe("number");
    expect(typeof config.mode).toBe("string");
    expect(typeof config.verbose).toBe("boolean");
    expect(typeof config.maxAge).toBe("number");
  });

  it("type is the only required field", () => {
    const config: EvictionPolicyConfig = { type: "minimal" };
    expect(config.type).toBe("minimal");
    expect(Object.keys(config)).toEqual(["type"]);
  });
});

// ─── Class-form config ───────────────────────────────────────

class PriorityEvictionPolicy implements EvictionPolicyConfig {
  readonly type = "priority";
  threshold: number;
  mode: string;
  verbose: boolean;

  constructor(
    config: { threshold?: number; mode?: string; verbose?: boolean } = {}
  ) {
    this.threshold = config.threshold ?? 100;
    this.mode = config.mode ?? "fifo";
    this.verbose = config.verbose ?? false;
  }

  [param: string]: number | string | boolean;
}

describe("EvictionPolicyConfig (class form)", () => {
  it("class instance satisfies EvictionPolicyConfig interface", () => {
    const policy = new PriorityEvictionPolicy();
    const config: EvictionPolicyConfig = policy;
    expect(config.type).toBe("priority");
  });

  it("class provides typed defaults", () => {
    const policy = new PriorityEvictionPolicy();
    expect(policy.type).toBe("priority");
    expect(policy.threshold).toBe(100);
    expect(policy.mode).toBe("fifo");
    expect(policy.verbose).toBe(false);
  });

  it("class accepts constructor overrides", () => {
    const policy = new PriorityEvictionPolicy({
      threshold: 0.5,
      mode: "strict",
      verbose: true,
    });
    expect(policy.threshold).toBe(0.5);
    expect(policy.mode).toBe("strict");
    expect(policy.verbose).toBe(true);
  });

  it("class instances serialize like plain objects for bridge transport", () => {
    const policy = new PriorityEvictionPolicy({
      threshold: 0.5,
      mode: "strict",
      verbose: true,
    });
    const serialized = JSON.parse(JSON.stringify(policy));
    expect(serialized).toEqual({
      type: "priority",
      threshold: 0.5,
      mode: "strict",
      verbose: true,
    });
  });

  it("class instances enumerate all config properties", () => {
    const policy = new PriorityEvictionPolicy({ threshold: 10 });
    const keys = Object.keys(policy).sort();
    expect(keys).toEqual(["mode", "threshold", "type", "verbose"]);
  });
});

// ─── Bridge serialization shape ──────────────────────────────

describe("Bridge config serialization", () => {
  function extractBridgeConfig(
    config: EvictionPolicyConfig
  ): { type: string; params: Record<string, unknown> } {
    const { type, ...params } = config;
    return { type, params };
  }

  it("extracts type and params from object form", () => {
    const { type, params } = extractBridgeConfig({
      type: "custom",
      threshold: 0.5,
      mode: "strict",
    });
    expect(type).toBe("custom");
    expect(params).toEqual({ threshold: 0.5, mode: "strict" });
  });

  it("extracts type and params from class instance", () => {
    const policy = new PriorityEvictionPolicy({
      threshold: 0.75,
      verbose: true,
    });
    const { type, params } = extractBridgeConfig(policy);
    expect(type).toBe("priority");
    expect(params.threshold).toBe(0.75);
    expect(params.mode).toBe("fifo");
    expect(params.verbose).toBe(true);
  });

  it("handles config with no extra params", () => {
    const { type, params } = extractBridgeConfig({ type: "lru" });
    expect(type).toBe("lru");
    expect(params).toEqual({});
  });

  it("preserves all value types through JSON round-trip", () => {
    const original: EvictionPolicyConfig = {
      type: "test",
      intParam: 42,
      floatParam: 3.14,
      strParam: "hello",
      boolParam: true,
      boolFalse: false,
    };
    const roundTripped = JSON.parse(JSON.stringify(original));
    expect(roundTripped.type).toBe("test");
    expect(roundTripped.intParam).toBe(42);
    expect(roundTripped.floatParam).toBeCloseTo(3.14);
    expect(roundTripped.strParam).toBe("hello");
    expect(roundTripped.boolParam).toBe(true);
    expect(roundTripped.boolFalse).toBe(false);
  });
});

// ─── Union type: string | object ─────────────────────────────

type EvictionPolicySetting =
  | "lru"
  | "lfu"
  | "decay"
  | (string & {})
  | EvictionPolicyConfig;

describe("EvictionPolicy union (string | object | class)", () => {
  function resolvePolicy(input: EvictionPolicySetting): {
    type: string;
    config: Record<string, unknown>;
  } {
    if (typeof input === "string") {
      return { type: input, config: {} };
    }
    const { type, ...config } = input;
    return { type, config };
  }

  it("resolves string shorthand", () => {
    const result = resolvePolicy("lru");
    expect(result.type).toBe("lru");
    expect(result.config).toEqual({});
  });

  it("resolves custom string shorthand", () => {
    const result = resolvePolicy("priority");
    expect(result.type).toBe("priority");
    expect(result.config).toEqual({});
  });

  it("resolves object form", () => {
    const result = resolvePolicy({
      type: "priority",
      threshold: 0.5,
    });
    expect(result.type).toBe("priority");
    expect(result.config).toEqual({ threshold: 0.5 });
  });

  it("resolves class instance", () => {
    const result = resolvePolicy(
      new PriorityEvictionPolicy({ threshold: 10, verbose: true })
    );
    expect(result.type).toBe("priority");
    expect(result.config.threshold).toBe(10);
    expect(result.config.verbose).toBe(true);
  });
});

// ─── Custom web EvictionPolicy with class-style ──────────────

class FIFOEvictionPolicy implements EvictionPolicy {
  readonly type = "fifo";
  onAccess(entry: CacheEntryMetadata, now: number): void {
    entry.accessCount++;
    entry.lastAccessedAt = now;
  }
  getEvictionCandidates(entries: CacheEntryMetadata[]): CacheEntryMetadata[] {
    return entries.slice().sort((a, b) => a.createdAt - b.createdAt);
  }
}

describe("Custom web EvictionPolicy (class-style)", () => {
  const policy = new FIFOEvictionPolicy();

  it("has correct type", () => {
    expect(policy.type).toBe("fifo");
  });

  it("satisfies EvictionPolicy interface", () => {
    const p: EvictionPolicy = policy;
    expect(typeof p.onAccess).toBe("function");
    expect(typeof p.getEvictionCandidates).toBe("function");
  });

  it("updates entry metadata on access", () => {
    const entry: CacheEntryMetadata = {
      key: "test",
      url: "https://example.com/test",
      filename: "test",
      size: 1000,
      contentType: null,
      etag: null,
      lastModified: null,
      createdAt: 1000,
      lastAccessedAt: 1000,
      expiresAt: null,
      ttl: null,
      strategy: "cache-first",
      tags: [],
      version: null,
      integrity: null,
      storedHash: null,
      headers: {},
      bytesReceived: 1000,
      totalBytes: 1000,
      complete: true,
      stale: false,
      signedUrlExpiresAt: null,
      score: 0,
      accessCount: 0,
      pinned: false,
    };
    policy.onAccess(entry, 5000);
    expect(entry.accessCount).toBe(1);
    expect(entry.lastAccessedAt).toBe(5000);
  });

  it("sorts by createdAt ascending (oldest first)", () => {
    const mkEntry = (key: string, createdAt: number): CacheEntryMetadata => ({
      key,
      url: `https://example.com/${key}`,
      filename: key,
      size: 100,
      contentType: null,
      etag: null,
      lastModified: null,
      createdAt,
      lastAccessedAt: createdAt,
      expiresAt: null,
      ttl: null,
      strategy: "cache-first",
      tags: [],
      version: null,
      integrity: null,
      storedHash: null,
      headers: {},
      bytesReceived: 100,
      totalBytes: 100,
      complete: true,
      stale: false,
      signedUrlExpiresAt: null,
      score: 0,
      accessCount: 0,
      pinned: false,
    });

    const entries = [
      mkEntry("new", 300),
      mkEntry("old", 100),
      mkEntry("mid", 200),
    ];
    const sorted = policy.getEvictionCandidates(entries);
    expect(sorted.map((e) => e.key)).toEqual(["old", "mid", "new"]);
  });
});
