// Demo custom C++ index adapter used by the end-to-end tester apps
// (MediaCacheKit native iOS tests, media-cache-android instrumented tests,
// examples/rn Detox, examples/flutter integration_test, examples/ionic
// Maestro). Same shape as demo_plugins.{h,cpp} / demo_eviction_policies.{h,cpp}
// but for the host-swappable index-adapter factory registry (see
// `mediacache::registerIndexAdapterFactory` in `index_adapter.h`, design §11).
//
// One adapter exercises the full factory path end-to-end:
//
//   Type name        | Backing store        | Config
//   -----------------+----------------------+--------------------------------
//   "demo-counting"  | in-memory record map | (none; basePath injected, unused)
//
// It implements the six mandatory tier-1 `IIndexAdapter` methods over an
// in-memory `unordered_map<string,string>` of opaque record JSON - the core
// owns all serialization, so the adapter is a dumb record store. Every method
// bumps a counter so a host-language test can prove the index actually routed
// through the custom backend (not the filesystem default).
//
// The factory auto-registers at library-load time via
// __attribute__((constructor)) alongside the plugin + policy factories - same
// shared-library / Podspec / SwiftPM target, so a host test loads one target
// to exercise all three subsystems.
//
// Counter read-back C API mirrors `mc_demo_*` / `mc_demo_policy_*`: counts live
// entirely in C++, the bridge only carries the final int32_t back. Distinct
// `mc_demo_adapter_*` names so plugin / policy / adapter counters reset
// independently in a single test method.

#pragma once

#ifdef __cplusplus
extern "C" {
#endif

// Smoke-check entry point - returns 1 iff the demo-adapters
// __attribute__((constructor)) has fired (i.e. the tester-plugin library is
// loaded). Use as the first assertion in every index-adapter e2e test so a
// misconfigured CMake / Podspec fails fast rather than silently producing a
// `createIndexAdapterFromFactory()` → nullptr downstream.
int mc_demo_adapters_loaded(void);

// How many fresh `IIndexAdapter` instances came out of the factory registered
// under `typeName` since the last reset. Unknown names return 0. Assert >= 1
// after constructing a `MediaCache` with `indexAdapterType: "demo-counting"`
// to prove the bridge routed the type name through the C++ factory.
int mc_demo_adapter_created_count(const char* typeName);

// How many `putEntry` writes the "demo-counting" adapter has serviced since the
// last reset - proves records actually persisted through the custom backend.
int mc_demo_adapter_put_count(void);

// How many `getEntry` reads the "demo-counting" adapter has serviced since the
// last reset (includes load-time `iterate`-driven reads being separate).
int mc_demo_adapter_get_count(void);

// Resets all demo-adapter counters to zero. Call between test cases. Does NOT
// touch plugin / policy counters.
void mc_demo_adapter_reset_counters(void);

#ifdef __cplusplus
}  // extern "C"
#endif
