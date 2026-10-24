#ifndef CMEDIACACHE_TEST_SUPPORT_H
#define CMEDIACACHE_TEST_SUPPORT_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Idempotent. Registers the `mc-test-marker` and `mc-test-key-rewriter`
 * factories with the shared `CachePlugin` factory registry. Call once from
 * an XCTestCase `setUp()` before constructing any `MediaCache` that
 * references these plugin types.
 *
 *   - `mc-test-marker`: on each hook firing, increments a counter whose
 *     name is taken from the plugin config key `"id"` (defaults to
 *     `"default"`). Also records the last `url` seen in
 *     `requestWillStart`. Exposed via
 *     `mc_test_marker_get_request_count()` / `mc_test_marker_last_url()`.
 *
 *   - `mc-test-key-rewriter`: rewrites `cacheKey` inside
 *     `cacheKeyWillResolve` by prepending the config string `"prefix"`
 *     (default `"t:"`).
 */
void mc_test_register_test_plugins(void);

/* Returns the `requestWillStart` firing count for the given marker id.
 * Returns 0 for unknown ids. Thread-safe. */
int mc_test_marker_get_request_count(const char* id);

/* Returns a C string of the last URL observed by `mc-test-marker` plugins
 * with the given id. Returns `NULL` if no URL has been observed. The
 * returned pointer is owned by the support module and lives until
 * `mc_test_marker_reset()` is called. Thread-safe for reads only. */
const char* mc_test_marker_last_url(const char* id);

/* Clears all marker state. Safe to call between test cases. */
void mc_test_marker_reset(void);

/* Registers the C "c-gatekeeper" example (tester-plugins/cache_plugin_example.h,
 * symlinked) with only these two settings; either may be NULL. Returns 0 on
 * success. Registering again replaces the previous settings. */
int mc_test_register_gatekeeper(const char* blockedHost, const char* fallbackKey);

/* Registers the C "c-stale-fallback" strategy example
 * (tester-plugins/strategy_example.h, symlinked) with this default deadline;
 * -1 for none. Returns 0 on success. */
int mc_test_register_stale_fallback(int64_t deadlineMs);

/* ── Example SQLite adapter counters ─────────────────────────────────────
 * Re-declarations of the TEST-ONLY counter API from
 * tester-plugins/sqlite_adapters_example.h (compiled into this target via
 * symlinks) so Swift tests can assert the "sqlite" factories were exercised.
 */
int mc_sqlite_example_loaded(void);
int mc_sqlite_example_index_created_count(void);
int mc_sqlite_example_storage_created_count(void);
void mc_sqlite_example_reset_counters(void);

/* ── Example "xor-fs" encrypting storage adapter counters ────────────────
 * Re-declarations from tester-plugins/xor_fs_adapter_example.h (symlinked).
 */
int mc_xor_fs_example_loaded(void);
int mc_xor_fs_example_created_count(void);
void mc_xor_fs_example_reset_counters(void);

/* ── mc_http_transport_urlsession ────────────────────────────────────────
 * Creates a cache with a URLSession transport handle, releasing the handle
 * before the cache. Returns 1 if a cache was created (and destroys it), 0
 * otherwise - read why with mc_test_last_error.
 */
int mc_test_create_with_urlsession_transport(const char* basePath, int cookies);

/* mc_last_error, for tests: CMediaCache.h does not declare it. */
const char* mc_test_last_error(void);

#ifdef __cplusplus
}
#endif

#endif /* CMEDIACACHE_TEST_SUPPORT_H */
