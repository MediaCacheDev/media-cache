import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetJSIInstallStateForTests,
  isJSIBindingInstalled,
  readCachedBytes,
  tryInstallJSI,
} from "../jsi-bridge";

type ReadBytesJSI = (path: string) => ArrayBuffer;
type GlobalWithReadBytes = typeof globalThis & {
  __mc_readBytes?: ReadBytesJSI;
};

const setReadBytes = (fn: ReadBytesJSI | undefined): void => {
  if (fn) (globalThis as GlobalWithReadBytes).__mc_readBytes = fn;
  else delete (globalThis as GlobalWithReadBytes).__mc_readBytes;
};

describe("tryInstallJSI", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    __resetJSIInstallStateForTests();
    setReadBytes(undefined);
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    setReadBytes(undefined);
    globalThis.fetch = originalFetch;
  });

  it("returns false when the native module has no installJSI method (old arch)", () => {
    expect(tryInstallJSI({})).toBe(false);
    expect(isJSIBindingInstalled()).toBe(false);
  });

  it("returns false if installJSI returns false (e.g. JSC, runtime not Hermes)", () => {
    const installJSI = vi.fn(() => false);
    expect(tryInstallJSI({ installJSI })).toBe(false);
    expect(installJSI).toHaveBeenCalledTimes(1);
  });

  it("returns true when native install succeeds AND host fn is on globalThis", () => {
    const installJSI = vi.fn(() => {
      setReadBytes(() => new ArrayBuffer(0));
      return true;
    });
    expect(tryInstallJSI({ installJSI })).toBe(true);
    expect(isJSIBindingInstalled()).toBe(true);
  });

  it("returns false when installJSI claims success but no host fn was installed", () => {
    // Defensive: we only trust the installer if the global is actually live.
    const installJSI = vi.fn(() => true);
    expect(tryInstallJSI({ installJSI })).toBe(false);
  });

  it("is idempotent - repeat calls don't reinvoke the native installer", () => {
    const installJSI = vi.fn(() => {
      setReadBytes(() => new ArrayBuffer(0));
      return true;
    });
    const nm = { installJSI };
    expect(tryInstallJSI(nm)).toBe(true);
    expect(tryInstallJSI(nm)).toBe(true);
    expect(tryInstallJSI(nm)).toBe(true);
    expect(installJSI).toHaveBeenCalledTimes(1);
  });

  it("swallows install errors and falls back to false", () => {
    const installJSI = vi.fn(() => {
      throw new Error("RCTBridge runtime unavailable");
    });
    expect(tryInstallJSI({ installJSI })).toBe(false);
    expect(isJSIBindingInstalled()).toBe(false);
  });
});

describe("readCachedBytes", () => {
  let originalFetch: typeof fetch;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setReadBytes(undefined);
    originalFetch = globalThis.fetch;
    fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    setReadBytes(undefined);
    globalThis.fetch = originalFetch;
  });

  it("uses the JSI host fn when installed and strips the file:// prefix", async () => {
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    const readBytes = vi.fn(() => bytes);
    setReadBytes(readBytes);

    const got = await readCachedBytes("file:///var/cache/foo.bin", "key-1");
    expect(got).toBe(bytes);
    expect(readBytes).toHaveBeenCalledWith("/var/cache/foo.bin");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("passes non-file URLs (e.g. blob:) through unchanged", async () => {
    const bytes = new Uint8Array([1]).buffer;
    const readBytes = vi.fn(() => bytes);
    setReadBytes(readBytes);

    await readCachedBytes("blob:abcd-1234", "key-1");
    expect(readBytes).toHaveBeenCalledWith("blob:abcd-1234");
  });

  it("falls back to fetch when no host fn is installed", async () => {
    const buf = new Uint8Array([4, 5]).buffer;
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      arrayBuffer: () => Promise.resolve(buf),
    });

    const got = await readCachedBytes("file:///x/y.bin", "k");
    expect(got).toBe(buf);
    expect(fetchMock).toHaveBeenCalledWith("file:///x/y.bin");
  });

  it("includes key + status in the fetch-fallback error", async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404 });
    await expect(readCachedBytes("file:///gone", "key-x")).rejects.toThrow(
      /key "key-x".*src=file:\/\/\/gone.*404/,
    );
  });

  it("reads a body with no file through the bridge even when the host fn is installed", async () => {
    const readBytes = vi.fn();
    setReadBytes(readBytes);
    const bridge = vi.fn().mockResolvedValue(btoa("hi"));

    const got = await readCachedBytes("", "sqlite-key", bridge);
    expect(new TextDecoder().decode(got)).toBe("hi");
    expect(bridge).toHaveBeenCalledWith("sqlite-key");
    expect(readBytes).not.toHaveBeenCalled();
  });

  it("does NOT silently fall back to fetch when the JSI host fn throws", async () => {
    setReadBytes(() => {
      throw new Error("EACCES");
    });
    await expect(readCachedBytes("file:///x", "k")).rejects.toThrow(/EACCES/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
