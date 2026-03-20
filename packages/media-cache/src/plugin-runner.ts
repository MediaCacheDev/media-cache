import type {
  CacheResult,
  CacheRequestOptions,
  DownloadProgressEvent,
  MediaCachePlugin,
  PluginContext,
} from "./types.js";

/**
 * Runs plugin lifecycle hooks in registration order.
 * Each hook is awaited sequentially — plugins see the effects of prior plugins.
 */
export class PluginRunner {
  constructor(private plugins: MediaCachePlugin[]) {}

  private createContext(
    url: string,
    key: string,
    options: CacheRequestOptions,
    metadata: PluginContext["metadata"] = null
  ): PluginContext {
    return { url, key, options, metadata };
  }

  async runDownloadWillStart(
    url: string,
    key: string,
    options: CacheRequestOptions
  ): Promise<void> {
    const ctx = this.createContext(url, key, options);
    for (const plugin of this.plugins) {
      if (plugin.downloadWillStart) {
        await plugin.downloadWillStart(ctx);
      }
    }
  }

  async runDownloadDidProgress(
    url: string,
    key: string,
    options: CacheRequestOptions,
    event: DownloadProgressEvent
  ): Promise<void> {
    const ctx = this.createContext(url, key, options);
    for (const plugin of this.plugins) {
      if (plugin.downloadDidProgress) {
        await plugin.downloadDidProgress(ctx, event);
      }
    }
  }

  async runDownloadDidComplete(
    url: string,
    key: string,
    options: CacheRequestOptions
  ): Promise<void> {
    const ctx = this.createContext(url, key, options);
    for (const plugin of this.plugins) {
      if (plugin.downloadDidComplete) {
        await plugin.downloadDidComplete(ctx);
      }
    }
  }

  async runDownloadDidFail(
    url: string,
    key: string,
    options: CacheRequestOptions,
    error: Error
  ): Promise<void> {
    const ctx = this.createContext(url, key, options);
    for (const plugin of this.plugins) {
      if (plugin.downloadDidFail) {
        await plugin.downloadDidFail(ctx, error);
      }
    }
  }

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

  async runCacheDidWrite(
    url: string,
    key: string,
    options: CacheRequestOptions
  ): Promise<void> {
    const ctx = this.createContext(url, key, options);
    for (const plugin of this.plugins) {
      if (plugin.cacheDidWrite) {
        await plugin.cacheDidWrite(ctx);
      }
    }
  }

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

  async runCacheDidEvict(
    url: string,
    key: string,
    options: CacheRequestOptions
  ): Promise<void> {
    const ctx = this.createContext(url, key, options);
    for (const plugin of this.plugins) {
      if (plugin.cacheDidEvict) {
        await plugin.cacheDidEvict(ctx, key);
      }
    }
  }

  async runHandlerDidError(
    url: string,
    key: string,
    options: CacheRequestOptions,
    error: Error
  ): Promise<CacheResult | null> {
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
