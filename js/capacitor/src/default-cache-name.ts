/**
 * The name a cache logs under when its config does not set one.
 *
 * Identical to the JS core's `DEFAULT_CACHE_NAME` and to the native
 * `MCDefaultCacheName` / `CacheLocation.DEFAULT_NAME`, and declared here
 * rather than imported because this module is reachable from the plugin's
 * native entry point: importing from `media-cache` would pull the whole web
 * engine into a native app's bundle, which is why the web shim is loaded
 * lazily in the first place. `scripts/check-default-cache-name.sh` holds this
 * copy to the same value as the other four.
 */
export const DEFAULT_CACHE_NAME = 'mediacache';
