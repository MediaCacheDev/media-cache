#ifndef CMEDIACACHE_H
#define CMEDIACACHE_H

#include <stdint.h>
#include <stddef.h>

#ifdef __OBJC__
#import "MCNativeCache.h"
#import "MCPaths.h"
#endif

/* The extension surface - C storage/index adapters and eviction policies, and
   the registry of every eviction policy name (mc_eviction_policy_create). It
   is the portable header itself, so its layouts are the ones the core reads. */
#include "mediacache/mediacache_ext.h"

/*
 * The C declarations MediaCacheKit's Swift layer calls, plus the Apple-only
 * factory-handle wrappers it hands to MCNativeCache.
 *
 * This is not the C ABI. C and Objective-C++ callers that want it include
 * <CMediaCache/mediacache/mediacache.h>, the core's own header. It is not
 * redeclared here: a hand-kept copy of its structs drifted from the layout the
 * core reads, and a caller filling that copy passed the core garbage.
 */

#ifdef __cplusplus
extern "C" {
#endif

#if defined(__clang__)
#pragma clang assume_nonnull begin
#endif

/* TTL, in seconds. Three states:
     MC_TTL_UNSET (-1)  not specified - cache default, then Cache-Control /
                        Expires, then no expiry. Any other negative reads the
                        same way.
     0                  expire immediately: written, servable while stale, but
                        every read revalidates. Not a way to avoid caching -
                        use MC_NETWORK_ONLY for that.
     > 0                an explicit lifetime; server headers are ignored. */
#define MC_TTL_UNSET (-1)

/* 1 if `type` is a built-in strategy or has a registered C++ factory, else 0. */
int mc_is_known_strategy_type(const char* _Nullable type);

/* ───────────────────────── Cache Plugins ─────────────────────────────

   Hybrid SDKs register plugins by NAME (string identifier + scalar config
   map) to
   keep data-heavy bytes off the language bridge. Users drop a C++ file
   into their native target that calls:

       #include <mediacache/cache_plugin.h>
       mediacache::registerCachePluginFactory("my-plugin", createMyPlugin);

   Then from Swift / Obj-C / RN JS / Capacitor TS / Flutter Dart they
   pass the type name + optional scalar config. The C wrappers below
   return an opaque handle that must be fed into mc_config_t.plugins[]
   (ownership transfers to the cache on mc_create). */
void* _Nullable mc_create_cache_plugin_from_factory(const char* type_name);
/** With typed config dictionary (NSDictionary* / Map<String, Any>). Values
    may be NSNumber (Int/Double/Bool) or NSString. NULL is empty-map. */
void* _Nullable mc_create_cache_plugin_from_factory_with_dict(
    const char* type_name, const void* _Nullable config_dict);
int   mc_has_cache_plugin_factory(const char* type_name);
/** Dispose a handle that was never consumed by mc_create (leaks otherwise). */
void  mc_destroy_cache_plugin_handle(void* _Nullable handle);

#if defined(__clang__)
#pragma clang assume_nonnull end
#endif

#ifdef __cplusplus
}
#endif

#endif /* CMEDIACACHE_H */
