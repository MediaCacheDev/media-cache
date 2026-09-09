// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import React from "react";
import { renderHook } from "@testing-library/react";
import { CacheProvider, useCacheBackend, CacheBackendContext } from "../context.js";
import type { MediaCacheBackend } from "../backend.js";

function createMockBackend(): MediaCacheBackend {
  return {
    get: vi.fn() as any,
    has: vi.fn().mockResolvedValue(false),
    invalidate: vi.fn().mockResolvedValue(undefined),
    clear: vi.fn().mockResolvedValue(undefined),
    stats: vi.fn().mockResolvedValue({
      totalSizeBytes: 0, maxSizeBytes: 0, entryCount: 0,
      activeDownloads: 0, queuedDownloads: 0,
    }),
    metrics: vi.fn().mockResolvedValue({} as any),
    list: vi.fn().mockResolvedValue([]),
    getEntry: vi.fn().mockResolvedValue(null),
    getFailure: vi.fn(async () => null),
    clearFailure: vi.fn(async () => false),
    clearFailures: vi.fn(async () => 0),
    on: vi.fn().mockReturnValue(() => {}),
    destroy: vi.fn(),
  } as unknown as MediaCacheBackend;
}

describe("CacheProvider + useCacheBackend", () => {
  it("provides backend to child components", () => {
    const backend = createMockBackend();
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <CacheProvider value={backend}>{children}</CacheProvider>
    );
    const { result } = renderHook(() => useCacheBackend(), { wrapper });
    expect(result.current).toBe(backend);
  });

  it("throws when no CacheProvider is found", () => {
    expect(() => {
      renderHook(() => useCacheBackend());
    }).toThrow(/No CacheProvider found/);
  });

  it("allows updating the backend by re-rendering with a new value", () => {
    const backend1 = createMockBackend();
    const backend2 = createMockBackend();

    let current = backend1;
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <CacheProvider value={current}>{children}</CacheProvider>
    );

    const { result, rerender } = renderHook(() => useCacheBackend(), { wrapper });
    expect(result.current).toBe(backend1);

    current = backend2;
    rerender();
    expect(result.current).toBe(backend2);
  });

  it("CacheBackendContext is exported and usable directly", () => {
    expect(CacheBackendContext).toBeDefined();
    expect(CacheBackendContext.Provider).toBe(CacheProvider);
  });

  it("provides null when CacheProvider value is explicitly null", () => {
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <CacheProvider value={null as any}>{children}</CacheProvider>
    );
    expect(() => renderHook(() => useCacheBackend(), { wrapper })).toThrow(
      /No CacheProvider found/,
    );
  });
});
