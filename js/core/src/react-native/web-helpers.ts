/**
 * Service Worker registration for React Native Web projects.
 *
 * Lives with the JS engine because that is the only engine a Service Worker can
 * front. `media-cache-react-native` exports the same two functions as no-ops so
 * a device build resolves the symbols without dragging the registration code -
 * or the core - into a native bundle.
 */

export interface WebServiceWorkerOptions {
  /** URL of the compiled SW script (e.g. '/media-cache-sw.js'). */
  scriptUrl: string;
  /** SW registration scope. Default: '/' */
  scope?: string;
  /** Block until the SW controls the page. Default: true */
  waitForControl?: boolean;
}

/**
 * Register a media-cache Service Worker for React Native Web.
 *
 * Call this once at app startup (e.g. in your root `App.tsx` or `index.web.ts`)
 * **before** rendering any `<CachedVideo>` or cache operations.
 *
 * The SW intercepts fetch requests and serves cached responses directly from
 * the Cache API, avoiding blob URL overhead for images and enabling efficient
 * video range serving from OPFS.
 *
 * ```ts
 * import { setupWebServiceWorker } from 'media-cache/react-native';
 *
 * if (Platform.OS === 'web') {
 *   await setupWebServiceWorker({ scriptUrl: '/media-cache-sw.js' });
 * }
 * ```
 */
export async function setupWebServiceWorker(
  options: WebServiceWorkerOptions,
): Promise<boolean> {
  try {
    const { registerMediaCacheSW } = await import('../sw-register.js');
    await registerMediaCacheSW(options.scriptUrl, {
      scope: options.scope,
      waitForControl: options.waitForControl,
    });
    return true;
  } catch (err) {
    console.warn('[media-cache] Service Worker registration failed:', err);
    return false;
  }
}

/**
 * Check if a Service Worker is currently controlling this page.
 * Useful for deciding whether to use direct URLs (SW serves from cache)
 * or blob URLs (fallback).
 */
export async function isWebServiceWorkerActive(): Promise<boolean> {
  const { isServiceWorkerControlling } = await import('../sw-register.js');
  return isServiceWorkerControlling();
}
