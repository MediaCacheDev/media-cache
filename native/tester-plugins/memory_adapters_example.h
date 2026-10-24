// Example storage and index adapters written in plain C against the extension
// API in <mediacache/mediacache_ext.h>: the shape any language that can export
// a C function - Rust, Zig, Go, Dart FFI - follows to implement a backend.
//
//   Type name  | Surface         | Backing store
//   -----------+-----------------+-----------------------------------------
//   "c-memory" | storage + index | heap, one instance per cache; nothing persists
//
// Storage keeps each physical key's bytes in a growable buffer. The index
// stores records and the meta doc as opaque strings, and implements the
// granular-chunks tier (MC_INDEX_CAP_GRANULAR_CHUNKS) so composite entries get
// a row per chunk. Lookups are linear scans: clarity over speed, since the
// point is the protocol, not the data structure.
//
// The core's conformance suite runs these alongside the built-in filesystem
// adapters, so they double as a test that the C ABI behaves like C++.

#ifndef MEDIACACHE_MEMORY_ADAPTERS_EXAMPLE_H
#define MEDIACACHE_MEMORY_ADAPTERS_EXAMPLE_H

#include <mediacache/mediacache_ext.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Registers "c-memory" for both storage and index. 0 on success. */
int mc_memory_example_register(void);

/* The vtables and instance constructors, for wrapping one-off instances with
 * mc_storage_adapter_wrap / mc_index_adapter_wrap. NULL on allocation failure. */
const mc_storage_adapter_vtable_t* mc_memory_example_storage_vtable(void);
const mc_index_adapter_vtable_t* mc_memory_example_index_vtable(void);
void* mc_memory_example_storage_new(void);
void* mc_memory_example_index_new(void);

/* Instances alive across both kinds, so tests can prove destroy ran. */
int mc_memory_example_live_instances(void);

#ifdef __cplusplus
}
#endif

#endif /* MEDIACACHE_MEMORY_ADAPTERS_EXAMPLE_H */
