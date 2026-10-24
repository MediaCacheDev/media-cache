#ifndef MEDIACACHE_EXT_INSTANCES_H
#define MEDIACACHE_EXT_INSTANCES_H

#include "cache_plugin.h"
#include "eviction_policy.h"
#include "index_adapter.h"
#include "mediacache_ext.h"
#include "platform_http.h"
#include "storage_adapter.h"

#include <memory>

/**
 * Extensions implemented in C (mediacache_ext.h), as the C++ objects the core
 * holds.
 *
 * A C vtable is wrapped in a shim implementing the C++ interface, so the core
 * cannot tell it from a C++ implementation. Registered types go through the
 * same factory registries as C++ ones; these turn a one-off instance handle
 * into the object the cache will hold.
 */
namespace mediacache::ext {

/** Consumes the handle: it is freed here, and null afterwards is the caller's
    business. Null in, null out. */
std::shared_ptr<IStorageAdapter> takeStorageAdapter(mc_storage_adapter_t handle);
std::shared_ptr<IIndexAdapter> takeIndexAdapter(mc_index_adapter_t handle);
std::shared_ptr<IEvictionPolicy> takeEvictionPolicy(mc_eviction_policy_t handle);
std::shared_ptr<CachePlugin> takeCachePlugin(mc_cache_plugin_t handle);

/** Transports are shared rather than consumed: a handle holding a reference
    to `http`, and the transport behind one. Null in, null out. */
mc_http_transport_t wrapHttp(std::shared_ptr<PlatformHttp> http);
std::shared_ptr<PlatformHttp> httpOf(mc_http_transport_t handle);

}  // namespace mediacache::ext

#endif  // MEDIACACHE_EXT_INSTANCES_H
