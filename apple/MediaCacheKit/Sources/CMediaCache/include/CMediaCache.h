#ifndef CMEDIACACHE_H
#define CMEDIACACHE_H

#include <stdint.h>
#include <stddef.h>

#ifdef __OBJC__
#import "MCNativeCache.h"
#import "MCPaths.h"
#endif

/* The extension surface - C storage/index adapters, eviction policies and
   cache plugins, and the registries every policy and plugin name resolves
   through (mc_eviction_policy_create, mc_cache_plugin_create). It is the
   portable header itself, so its layouts are the ones the core reads. */
#include "mediacache/mediacache_ext.h"

/*
 * The C declarations MediaCacheKit's Swift layer calls.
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

#if defined(__clang__)
#pragma clang assume_nonnull end
#endif

#ifdef __cplusplus
}
#endif

#endif /* CMEDIACACHE_H */
