import { describe, it, expect, vi } from "vitest";
import {
  withRetry,
  computeDelay,
  resolveRetryOptions,
} from "../retry.js";

describe("computeDelay", () => {
  it("fixed backoff returns constant delay", () => {
    const opts = { maxRetries: 3, backoff: "fixed" as const, backoffDelay: 1000 };
    expect(computeDelay(0, opts)).toBe(1000);
    expect(computeDelay(1, opts)).toBe(1000);
    expect(computeDelay(2, opts)).toBe(1000);
  });

  it("linear backoff scales linearly", () => {
    const opts = { maxRetries: 3, backoff: "linear" as const, backoffDelay: 500 };
    expect(computeDelay(0, opts)).toBe(500);
    expect(computeDelay(1, opts)).toBe(1000);
    expect(computeDelay(2, opts)).toBe(1500);
  });

  it("exponential backoff doubles each attempt", () => {
    const opts = { maxRetries: 3, backoff: "exponential" as const, backoffDelay: 100 };
    expect(computeDelay(0, opts)).toBe(100);
    expect(computeDelay(1, opts)).toBe(200);
    expect(computeDelay(2, opts)).toBe(400);
    expect(computeDelay(3, opts)).toBe(800);
  });
});

describe("resolveRetryOptions", () => {
  it("returns null when retry is false", () => {
    expect(resolveRetryOptions(false, undefined)).toBeNull();
  });

  it("returns null when no global config and retry is true", () => {
    expect(resolveRetryOptions(true, undefined)).toBeNull();
  });

  it("uses global config when retry is true", () => {
    const result = resolveRetryOptions(true, { maxRetries: 5, backoff: "linear" });
    expect(result).toEqual({
      maxRetries: 5,
      backoff: "linear",
      backoffDelay: 1000,
    });
  });

  it("uses per-request config overriding defaults", () => {
    const result = resolveRetryOptions(
      { maxRetries: 10, backoffDelay: 2000 },
      { maxRetries: 3 }
    );
    expect(result).toEqual({
      maxRetries: 10,
      backoff: "exponential",
      backoffDelay: 2000,
    });
  });
});

describe("withRetry", () => {
  it("succeeds on first attempt", async () => {
    const fn = vi.fn().mockResolvedValue("ok");
    const result = await withRetry(fn, {
      maxRetries: 3,
      backoff: "fixed",
      backoffDelay: 10,
    });
    expect(result).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries on failure and eventually succeeds", async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new Error("fail-1"))
      .mockRejectedValueOnce(new Error("fail-2"))
      .mockResolvedValue("success");

    const onRetry = vi.fn();
    const result = await withRetry(
      fn,
      { maxRetries: 3, backoff: "fixed", backoffDelay: 10 },
      undefined,
      onRetry
    );

    expect(result).toBe("success");
    expect(fn).toHaveBeenCalledTimes(3);
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it("throws after exhausting retries", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("always fails"));

    await expect(
      withRetry(fn, { maxRetries: 2, backoff: "fixed", backoffDelay: 10 })
    ).rejects.toThrow("always fails");

    expect(fn).toHaveBeenCalledTimes(3); // 1 initial + 2 retries
  });

  it("does not retry AbortError", async () => {
    const abortError = new Error("Aborted");
    abortError.name = "AbortError";
    const fn = vi.fn().mockRejectedValue(abortError);

    await expect(
      withRetry(fn, { maxRetries: 3, backoff: "fixed", backoffDelay: 10 })
    ).rejects.toThrow("Aborted");

    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("respects abort signal during delay", async () => {
    const controller = new AbortController();
    const fn = vi.fn().mockRejectedValue(new Error("network error"));

    const promise = withRetry(
      fn,
      { maxRetries: 5, backoff: "fixed", backoffDelay: 5000 },
      controller.signal
    );

    // Abort quickly
    setTimeout(() => controller.abort(), 50);

    await expect(promise).rejects.toThrow();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("does not retry 4xx-style errors", async () => {
    const err = new Error("[MediaCache] HTTP 404 for test.jpg");
    const fn = vi.fn().mockRejectedValue(err);

    await expect(
      withRetry(fn, { maxRetries: 3, backoff: "fixed", backoffDelay: 10 })
    ).rejects.toThrow("HTTP 404");

    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries signed URL expired errors (403 re-resolve)", async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(
        new Error('[MediaCache] HTTP 403 (signed URL expired) for "key" — re-resolving')
      )
      .mockResolvedValue("fresh-response");

    const onRetry = vi.fn();
    const result = await withRetry(
      fn,
      { maxRetries: 3, backoff: "fixed", backoffDelay: 10 },
      undefined,
      onRetry
    );

    expect(result).toBe("fresh-response");
    expect(fn).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("does not retry plain 403 errors (no signed URL context)", async () => {
    const err = new Error("[MediaCache] HTTP 403 for secret.jpg");
    const fn = vi.fn().mockRejectedValue(err);

    await expect(
      withRetry(fn, { maxRetries: 3, backoff: "fixed", backoffDelay: 10 })
    ).rejects.toThrow("HTTP 403");

    expect(fn).toHaveBeenCalledTimes(1);
  });
});
