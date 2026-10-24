// An example cache plugin written in plain C against the extension API in
// <mediacache/mediacache_ext.h>.
//
//   Type name      | Hooks
//   ---------------+-------------------------------------------------------
//   "c-gatekeeper" | refuses requests to one host, namespaces cache keys,
//                  | checks stored bodies start with a magic prefix,
//                  | protects keys from eviction, and answers failed gets
//                  | with a placeholder entry
//
// Every setting is optional, and an unset one leaves its hook doing nothing,
// so the plugin shows each hook in isolation. The body check reads through
// mc_plugin_ctx_read_range rather than the file path, so it works with any
// storage adapter - including one that keeps no files.

#ifndef MEDIACACHE_CACHE_PLUGIN_EXAMPLE_H
#define MEDIACACHE_CACHE_PLUGIN_EXAMPLE_H

#include <mediacache/mediacache_ext.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Each field may be NULL. The strings are copied. */
typedef struct {
    const char* blocked_host;  /* request_will_start refuses URLs containing it */
    const char* key_prefix;    /* cache_key_will_resolve prepends it */
    const char* magic;         /* cache_will_write / cache_will_read require bodies to start with it */
    const char* keep_prefix;   /* cache_will_evict keeps keys starting with it */
    const char* fallback_key;  /* handler_did_error answers with the entry stored under it */
} mc_gatekeeper_example_settings_t;

/* Registers "c-gatekeeper" with these settings for every instance. 0 on success. */
int mc_gatekeeper_example_register(const mc_gatekeeper_example_settings_t* settings);

/* A `self` for wrapping a one-off instance with mc_cache_plugin_wrap; the
 * vtable's destroy frees it. NULL when out of memory. */
void* mc_gatekeeper_example_new(const mc_gatekeeper_example_settings_t* settings);
const mc_cache_plugin_vtable_t* mc_gatekeeper_example_vtable(void);

#ifdef __cplusplus
}
#endif

#endif /* MEDIACACHE_CACHE_PLUGIN_EXAMPLE_H */
