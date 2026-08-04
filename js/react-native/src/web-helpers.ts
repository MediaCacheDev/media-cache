/**
 * Native counterpart of the core's `setupWebServiceWorker`, which registers the
 * Service Worker under react-native-web.
 *
 * The real one lives in `media-cache/react-native` — a Service Worker only
 * fronts the JS engine — and `./index.web.ts` forwards to it. On a device there
 * is nothing to register, and the import would demand the core for a branch
 * that can never run (docs/react-native-core-peer-dependency.md §10), so the
 * native entry gets these no-ops instead. The surface is identical either way,
 * which is what lets `index.ts` skip the platform branch.
 */

export interface WebServiceWorkerOptions {
  /** URL of the compiled SW script (e.g. '/media-cache-sw.js'). */
  scriptUrl: string;
  /** SW registration scope. Default: '/' */
  scope?: string;
  /** Block until the SW controls the page. Default: true */
  waitForControl?: boolean;
}

/** No-op on iOS/Android: there is no Service Worker to register. */
export async function setupWebServiceWorker(
  _options: WebServiceWorkerOptions,
): Promise<boolean> {
  return false;
}

/** Always false on iOS/Android: no Service Worker can control a native app. */
export async function isWebServiceWorkerActive(): Promise<boolean> {
  return false;
}
