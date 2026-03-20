import { describe, it, expect, vi } from "vitest";
import {
  withRetry,
  computeDelay,
  resolveRetryOptions,
} from "../retry.js";
import { HttpError, SignedUrlExpiredError, AbortedError } from "../errors.js";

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

  it("uses per-status-code backoffMs when provided", () => {
    const opts = {
      maxRetries: 3,
      backoff: "exponential" as const,
      backoffDelay: 100,
      perStatusCode: { 429: { retry: true, backoffMs: 5000 } },
    };
    expect(computeDelay(0, opts, 429)).toBe(5000);
    expect(computeDelay(2, opts, 429)).toBe(5000);
    expect(computeDelay(0, opts, 500)).toBe(100);
  });
});

describe("resolveRetryOptions", () => {
  it("returns null when retry is false", () => {
    expect(resolveRetryOptions(false, undefined)).toBeNull();
  });

  it("returns defaults when retry is true with global config", () => {
    const result = resolveRetryOptions(true, { maxRetries: 5, backoff: "linear" });
    expect(result).toEqual({
      maxRetries: 5,
      backoff: "linear",
      backoffDelay: 1000,
    });
  });

  it("returns non-null when retry is true even without global config", () => {
    const result = resolveRetryOptions(true, undefined);
    expect(result).toEqual({
      maxRetries: 3,
      backoff: "exponential",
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

  it("returns null when global config has enabled: false and perRequest is undefined", () => {
    expect(resolveRetryOptions(undefined, { enabled: false })).toBeNull();
  });

  it("returns config when global config has enabled: true", () => {
    const result = resolveRetryOptions(undefined, { enabled: true, maxRetries: 2 });
    expect(result).not.toBeNull();
    expect(result!.maxRetries).toBe(2);
  });

  it("per-request true overrides global enabled: false", () => {
    const result = resolveRetryOptions(true, { enabled: false, maxRetries: 2 });
    expect(result).not.toBeNull();
  });

  it("passes through perStatusCode from global config", () => {
    const result = resolveRetryOptions(undefined, {
      enabled: true,
      maxRetries: 3,
      perStatusCode: { 429: { retry: true, backoffMs: 2000 } },
    });
    expect(result!.perStatusCode).toEqual({ 429: { retry: true, backoffMs: 2000 } });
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

    setTimeout(() => controller.abort(), 50);

    await expect(promise).rejects.toThrow();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("does not retry 4xx-style errors by default", async () => {
    const fn = vi.fn().mockRejectedValue(new HttpError(404, "test.jpg"));

    await expect(
      withRetry(fn, { maxRetries: 3, backoff: "fixed", backoffDelay: 10 })
    ).rejects.toThrow("HTTP 404");

    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries signed URL expired errors (403 re-resolve)", async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new SignedUrlExpiredError("key"))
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
    const fn = vi.fn().mockRejectedValue(new HttpError(403, "secret.jpg"));

    await expect(
      withRetry(fn, { maxRetries: 3, backoff: "fixed", backoffDelay: 10 })
    ).rejects.toThrow("HTTP 403");

    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("respects perStatusCode.retry=true overriding default non-retryable", async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new HttpError(403, "file.jpg"))
      .mockResolvedValue("ok");

    const result = await withRetry(fn, {
      maxRetries: 3,
      backoff: "fixed",
      backoffDelay: 10,
      perStatusCode: { 403: { retry: true } },
    });

    expect(result).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("respects perStatusCode.retry=false overriding default retryable", async () => {
    const fn = vi.fn().mockRejectedValue(new HttpError(500, "file.jpg"));

    await expect(
      withRetry(fn, {
        maxRetries: 3,
        backoff: "fixed",
        backoffDelay: 10,
        perStatusCode: { 500: { retry: false } },
      })
    ).rejects.toThrow("HTTP 500");

    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("respects perStatusCode.maxRetries", async () => {
    const fn = vi.fn().mockRejectedValue(new HttpError(429, "file.jpg"));

    await expect(
      withRetry(fn, {
        maxRetries: 10,
        backoff: "fixed",
        backoffDelay: 10,
        perStatusCode: { 429: { retry: true, maxRetries: 1 } },
      })
    ).rejects.toThrow("HTTP 429");

    expect(fn).toHaveBeenCalledTimes(2); // 1 initial + 1 retry
  });

  it("does not retry AbortedError", async () => {
    const fn = vi.fn().mockRejectedValue(new AbortedError());

    await expect(
      withRetry(fn, { maxRetries: 3, backoff: "fixed", backoffDelay: 10 })
    ).rejects.toThrow("Operation aborted");

    expect(fn).toHaveBeenCalledTimes(1);
  });
});
