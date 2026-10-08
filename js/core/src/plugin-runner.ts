import { asError } from "./errors.js";
import { silentLog, type Log } from "./logging/index.js";
import type {
  CachedMedia,
  CacheRequestOptions,
  MediaCachePlugin,
  PluginContext,
} from "./types.js";

/**
 * Runs plugin lifecycle hooks in registration order.
 *
 * All hooks here are **blocking / synchronous-semantic** - the cache waits
 * for each plugin's promise to settle before continuing. They exist to
 * **transform** (key, read data, write data), **decide** (block eviction,
 * recover from error), or **early-inspect** a request (`requestWillStart`).
 *
 * For fire-and-forget observation (progress, completion, eviction notice,
 * etc.) subscribe to the async event system instead: `cache.events.on(...)`.
 * Observational hooks (`downloadDid*`, `cacheDid*`) are intentionally NOT
 * part of this surface - they duplicated the event bus without adding
 * cancel/transform power, and doubled the work on every request.
 */
export class PluginRunner {
  constructor(
    private plugins: MediaCachePlugin[],
    private readonly log: Log = silentLog,
  ) {}

  /**
   * Name the plugin behind a thrown hook.
   *
   * A hook that throws reaches the app as a bare error from `get()`, with
   * nothing to say which of its plugins produced it - this record supplies the
   * plugin and the hook. Whether the throw is then fatal is the caller's
   * decision, taken per hook below and stated in each one.
   */
  private reportHookError(hook: string, plugin: MediaCachePlugin, cacheKey: string, err: unknown): void {
    this.log.error("plugin.hook_failed", {
      hook,
      plugin: plugin.type,
      cacheKey: cacheKey,
      error: asError(err),
    });
  }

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
    cacheKey: string,
    options: CacheRequestOptions,
    metadata: PluginContext["metadata"] = null
  ): PluginContext {
    return { url, cacheKey, options, metadata };
  }

  /**
   * Fires once per `cache.get()` call, before cache lookup or network fetch.
   * Plugins cannot reject the request here (return type is `void`); use
   * `handlerDidError` for recovery or throw from a later hook.
   */
  async runRequestWillStart(
    url: string,
    cacheKey: string,
    options: CacheRequestOptions
  ): Promise<void> {
    const ctx = this.createContext(url, cacheKey, options);
    for (const plugin of this.plugins) {
      if (plugin.requestWillStart) {
        // Inspection only: a broken observer has no business failing the
        // request it was merely watching.
        try {
          await plugin.requestWillStart(ctx);
        } catch (err) {
          this.reportHookError("requestWillStart", plugin, cacheKey, err);
        }
      }
    }
  }

  /**
   * Transforms the cache key before it hits storage/metadata. Each plugin
   * sees the previous plugin's output. Typical use: namespacing, versioning.
   */
  async runCacheKeyWillResolve(
    url: string,
    cacheKey: string,
    options: CacheRequestOptions
  ): Promise<string> {
    const ctx = this.createContext(url, cacheKey, options);
    let resolved = cacheKey;
    for (const plugin of this.plugins) {
      if (plugin.cacheKeyWillResolve) {
        // Fatal by design: continuing with an untransformed key would read and
        // write the wrong entry.
        try {
          resolved = await plugin.cacheKeyWillResolve(ctx, resolved);
        } catch (err) {
          this.reportHookError("cacheKeyWillResolve", plugin, cacheKey, err);
          throw err;
        }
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
    cacheKey: string,
    options: CacheRequestOptions,
    data: ArrayBuffer
  ): Promise<ArrayBuffer> {
    const ctx = this.createContext(url, cacheKey, options);
    let result = data;
    for (const plugin of this.plugins) {
      if (plugin.cacheWillRead) {
        // Fatal by design: if decryption or verification threw, the untouched
        // bytes must not be served as if they had passed.
        try {
          result = await plugin.cacheWillRead(ctx, result);
        } catch (err) {
          this.reportHookError("cacheWillRead", plugin, cacheKey, err);
          throw err;
        }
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
    cacheKey: string,
    options: CacheRequestOptions,
    data: ArrayBuffer
  ): Promise<ArrayBuffer> {
    const ctx = this.createContext(url, cacheKey, options);
    let result = data;
    for (const plugin of this.plugins) {
      if (plugin.cacheWillWrite) {
        // Fatal by design: storing plaintext because the encrypting plugin
        // threw would be worse than not caching at all.
        try {
          result = await plugin.cacheWillWrite(ctx, result);
        } catch (err) {
          this.reportHookError("cacheWillWrite", plugin, cacheKey, err);
          throw err;
        }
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
    cacheKey: string,
    options: CacheRequestOptions
  ): Promise<boolean> {
    const ctx = this.createContext(url, cacheKey, options);
    for (const plugin of this.plugins) {
      if (plugin.cacheWillEvict) {
        // A hook that failed to express an opinion is not consent to delete the
        // entry, so a throw counts as a veto. The caller reports the cache being
        // left above its budget.
        let allow: boolean;
        try {
          allow = await plugin.cacheWillEvict(ctx, cacheKey);
        } catch (err) {
          this.reportHookError("cacheWillEvict", plugin, cacheKey, err);
          return false;
        }
        if (!allow) return false;
      }
    }
    return true;
  }

  /**
   * Recovery hook - fired when a handler throws. The first plugin that
   * returns a non-null `CachedMedia` short-circuits the error and that
   * result is returned to the caller.
   */
  async runHandlerDidError(
    url: string,
    cacheKey: string,
    options: CacheRequestOptions,
    error: Error
  ): Promise<CachedMedia | null> {
    const ctx = this.createContext(url, cacheKey, options);
    for (const plugin of this.plugins) {
      if (plugin.handlerDidError) {
        // This hook exists to recover from an error; letting it throw a second
        // one would hide the first. Move on and let the original propagate.
        try {
          const result = await plugin.handlerDidError(ctx, error);
          if (result) return result;
        } catch (err) {
          this.reportHookError("handlerDidError", plugin, cacheKey, err);
        }
      }
    }
    return null;
  }
}
