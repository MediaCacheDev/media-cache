/**
 * A custom C++ eviction policy reaches native as a type string or as
 * `{ type, ...params }` - from an object literal or from a class that
 * `implements EvictionPolicyConfig`, which has to compile as the README shows.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
// Vitest aliases `react-native` to `__mocks__/react-native.ts`.
import * as RN from "react-native";
const __mockNm = (RN as unknown as { __mockNm: Record<string, ReturnType<typeof vi.fn>> })
  .__mockNm;

import { NativeMediaCache } from "../native-media-cache";
import type { EvictionPolicyConfig } from "../types";

class PriorityEvictionPolicy implements EvictionPolicyConfig {
  readonly type = "priority";
  threshold: number;
  mode: string;
  verbose: boolean;

  constructor(config: { threshold?: number; mode?: string; verbose?: boolean } = {}) {
    this.threshold = config.threshold ?? 100;
    this.mode = config.mode ?? "fifo";
    this.verbose = config.verbose ?? false;
  }
}

function nativeEvictionPolicy(): unknown {
  const createMock = __mockNm.create as ReturnType<typeof vi.fn>;
  return (createMock.mock.calls[0][0] as Record<string, unknown>).evictionPolicy;
}

describe("evictionPolicy on the wire", () => {
  beforeEach(() => {
    for (const fn of Object.values(__mockNm)) {
      if (typeof fn === "function" && "mockClear" in fn) {
        (fn as { mockClear: () => void }).mockClear();
      }
    }
  });

  it("defaults to decay", async () => {
    await NativeMediaCache.create({ name: "eviction-default" });
    expect(nativeEvictionPolicy()).toBe("decay");
  });

  it("sends a type string as is", async () => {
    await NativeMediaCache.create({ name: "eviction-string", evictionPolicy: "priority" });
    expect(nativeEvictionPolicy()).toBe("priority");
  });

  it("sends an object literal as its type and params", async () => {
    await NativeMediaCache.create({
      name: "eviction-object",
      evictionPolicy: { type: "priority", threshold: 0.5, mode: "strict" },
    });
    expect(nativeEvictionPolicy()).toEqual({ type: "priority", threshold: 0.5, mode: "strict" });
  });

  it("sends a class instance as a plain object of its fields", async () => {
    await NativeMediaCache.create({
      name: "eviction-class",
      evictionPolicy: new PriorityEvictionPolicy({ threshold: 0.5, mode: "strict" }),
    });
    const wire = nativeEvictionPolicy();
    expect(wire).toEqual({ type: "priority", threshold: 0.5, mode: "strict", verbose: false });
    expect(Object.getPrototypeOf(wire)).toBe(Object.prototype);
  });

  it("rejects a param that is not a scalar", async () => {
    await expect(
      NativeMediaCache.create({
        name: "eviction-bad",
        evictionPolicy: { type: "priority", nested: { a: 1 } } as unknown as EvictionPolicyConfig,
      }),
    ).rejects.toThrow(/eviction policy "priority" param "nested"/);
  });
});
