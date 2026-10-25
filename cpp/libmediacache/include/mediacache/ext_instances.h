#ifndef MEDIACACHE_EXT_INSTANCES_H
#define MEDIACACHE_EXT_INSTANCES_H

#include "cache_plugin.h"
#include "eviction_policy.h"
#include "mediacache_ext.h"
#include "platform_http.h"

#include <memory>

/**
 * The handles of mediacache_ext.h, as the C++ objects the core holds.
 */
namespace mediacache::ext {

/** Consumes the handle: it is freed here, and null afterwards is the caller's
    business. Null in, null out. */
std::shared_ptr<IEvictionPolicy> takeEvictionPolicy(mc_eviction_policy_t handle);
std::shared_ptr<CachePlugin> takeCachePlugin(mc_cache_plugin_t handle);

/** Transports are shared rather than consumed: a handle holding a reference
    to `http`, and the transport behind one. Null in, null out. */
mc_http_transport_t wrapHttp(std::shared_ptr<PlatformHttp> http);
std::shared_ptr<PlatformHttp> httpOf(mc_http_transport_t handle);

}  // namespace mediacache::ext

#endif  // MEDIACACHE_EXT_INSTANCES_H
