import type {
  CachedMedia,
  CacheRequestOptions,
  MediaCachePlugin,
  PluginContext,
} from "./types.js";

/**
 * Runs plugin lifecycle hooks in registration order.
 *
 * All hooks here are **blocking / synchronous-semantic** — the cache waits
 * for each plugin's promise to settle before continuing. They exist to
 * **transform** (key, read data, write data), **decide** (block eviction,
 * recover from error), or **early-inspect** a request (`requestWillStart`).
 *
 * For fire-and-forget observation (progress, completion, eviction notice,
 * etc.) subscribe to the async event system instead: `cache.events.on(...)`.
 * Observational hooks (`downloadDid*`, `cacheDid*`) are intentionally NOT
 * part of this surface — they duplicated the event bus without adding
 * cancel/transform power, and doubled the work on every request.
 */
export class PluginRunner {
  constructor(private plugins: MediaCachePlugin[]) {}

  /**
   * Whether any registered plugin transforms bytes on the write path
   * (`cacheWillWrite`). Used by the engine to decide whether a download may
   * bypass the JS heap (native direct-to-disk): when a write-transform is
   * present the bytes MUST land in JS so the plugin can rewrite them.
   */
  hasWriteTransform(): boolean {
    return this.plugins.some((p) => typeof p.cacheWillWrite === "function");
  }

  private createContext(
    url: string,
    key: string,
    options: CacheRequestOptions,
    metadata: PluginContext["metadata"] = null
  ): PluginContext {
    return { url, key, options, metadata };
  }

  /**
   * Fires once per `cache.get()` call, before cache lookup or network fetch.
   * Plugins cannot reject the request here (return type is `void`); use
   * `handlerDidError` for recovery or throw from a later hook.
   */
  async runRequestWillStart(
    url: string,
    key: string,
    options: CacheRequestOptions
  ): Promise<void> {
    const ctx = this.createContext(url, key, options);
    for (const plugin of this.plugins) {
      if (plugin.requestWillStart) {
        await plugin.requestWillStart(ctx);
      }
    }
  }

  /**
   * Transforms the cache key before it hits storage/metadata. Each plugin
   * sees the previous plugin's output. Typical use: namespacing, versioning.
   */
  async runCacheKeyWillResolve(
    url: string,
    key: string,
    options: CacheRequestOptions
  ): Promise<string> {
    const ctx = this.createContext(url, key, options);
    let resolved = key;
    for (const plugin of this.plugins) {
      if (plugin.cacheKeyWillResolve) {
        resolved = await plugin.cacheKeyWillResolve(ctx, resolved);
      }
    }
    return resolved;
  }

  /**
   * Transforms cached bytes on the way out (cache-hit path only). Typical
   * uses: decryption, signature verification, bundle-hash check.
   * Each plugin receives the previous plugin's output.
   */
  async runCacheWillRead(
    url: string,
    key: string,
    options: CacheRequestOptions,
    data: ArrayBuffer
  ): Promise<ArrayBuffer> {
    const ctx = this.createContext(url, key, options);
    let result = data;
    for (const plugin of this.plugins) {
      if (plugin.cacheWillRead) {
        result = await plugin.cacheWillRead(ctx, result);
      }
    }
    return result;
  }

  /**
   * Transforms bytes before they're written to the cache (post-download).
   * Typical uses: encryption, compression, hash stamping.
   * Each plugin receives the previous plugin's output.
   */
  async runCacheWillWrite(
    url: string,
    key: string,
    options: CacheRequestOptions,
    data: ArrayBuffer
  ): Promise<ArrayBuffer> {
    const ctx = this.createContext(url, key, options);
    let result = data;
    for (const plugin of this.plugins) {
      if (plugin.cacheWillWrite) {
        result = await plugin.cacheWillWrite(ctx, result);
      }
    }
    return result;
  }

  /**
   * Veto eviction. Any plugin returning `false` blocks the eviction.
   * Short-circuits on the first veto.
   */
  async runCacheWillEvict(
    url: string,
    key: string,
    options: CacheRequestOptions
  ): Promise<boolean> {
    const ctx = this.createContext(url, key, options);
    for (const plugin of this.plugins) {
      if (plugin.cacheWillEvict) {
        const allow = await plugin.cacheWillEvict(ctx, key);
        if (!allow) return false;
      }
    }
    return true;
  }

  /**
   * Recovery hook — fired when a handler throws. The first plugin that
   * returns a non-null `CachedMedia` short-circuits the error and that
   * result is returned to the caller.
   */
  async runHandlerDidError(
    url: string,
    key: string,
    options: CacheRequestOptions,
    error: Error
  ): Promise<CachedMedia | null> {
    const ctx = this.createContext(url, key, options);
    for (const plugin of this.plugins) {
      if (plugin.handlerDidError) {
        const result = await plugin.handlerDidError(ctx, error);
        if (result) return result;
      }
    }
    return null;
  }
}
