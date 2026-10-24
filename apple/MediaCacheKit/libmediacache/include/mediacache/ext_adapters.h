#ifndef MEDIACACHE_EXT_ADAPTERS_H
#define MEDIACACHE_EXT_ADAPTERS_H

#include "index_adapter.h"
#include "mediacache_ext.h"
#include "storage_adapter.h"

#include <memory>

/**
 * Storage and index adapters implemented in C (mediacache_ext.h).
 *
 * A C vtable is wrapped in a shim implementing the C++ interface, so the core
 * cannot tell it from a C++ adapter. Registered types go through the same
 * factory registries as C++ ones; these turn a one-off instance handle into
 * the adapter the cache will hold.
 */
namespace mediacache::ext {

/** Consumes the handle: it is freed here, and null afterwards is the caller's
    business. Null in, null out. */
std::shared_ptr<IStorageAdapter> takeStorageAdapter(mc_storage_adapter_t handle);
std::shared_ptr<IIndexAdapter> takeIndexAdapter(mc_index_adapter_t handle);

}  // namespace mediacache::ext

#endif  // MEDIACACHE_EXT_ADAPTERS_H
