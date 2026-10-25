// Demo C++ eviction policies used by the end-to-end tester apps
// (MediaCacheKit native iOS tests, media-cache-android instrumented tests,
// examples/rn Detox, examples/flutter integration_test, examples/ionic
// Maestro). Same shape as demo_plugins.{h,cpp} but for the custom
// eviction-policy factory registry (see
// `mediacache::registerEvictionPolicyFactory` in `eviction_policy.h`).
//
// Three policies exercise the full factory path end-to-end:
//
//   Type name         | Semantics                            | Config
//   ------------------+--------------------------------------+----------------------
//   "fifo"            | oldest createdAt evicted first       | (none)
//   "priority-prefix" | protected prefix evicted last        | protectedPrefix: str
//   "evict-none"      | never returns any candidate          | (none)
//
// Factories auto-register at library-load time via __attribute__((constructor))
// alongside the plugin factories in demo_plugins.cpp - sharing the same
// shared-library / Podspec / SwiftPM target, so host-language tests need only
// load the one target to exercise both subsystems.
//
// Counter read-back C API follows the same pattern as
// `mc_demo_get_counter` / `mc_demo_reset_counters`: the count lives entirely
// in C++, the bridge only carries the final int32_t back. Distinct function
// names (`mc_demo_policy_*`) so plugin counters and policy counters can be
// reset independently in a single test method.

#pragma once

#ifdef __cplusplus
extern "C" {
#endif

// Smoke-check entry point - returns 1 iff the demo-policies
// __attribute__((constructor)) has fired, i.e. the tester-plugin library
// has actually been loaded into the process. Use as the first assertion
// in every eviction-policy e2e test so a misconfigured CMake / Podspec
// fails fast with a clear message rather than silently producing a
// `createEvictionPolicyFromFactory()` → nullptr further downstream.
int mc_demo_policies_loaded(void);

// Counts how many times the factory registered under `typeName` was
// invoked - i.e. how many fresh `IEvictionPolicy` instances came out of
// that factory since the last reset. Unknown names return 0.
//
// Typical use: assert >= 1 after constructing a `MediaCache` that
// references a custom policy, which proves the JNI / Obj-C++ bridge
// successfully routed the host-language `NativeCustomEvictionPolicy("fifo")`
// through `createEvictionPolicyFromFactory` on the C++ side.
int mc_demo_policy_created_count(const char* typeName);

// Counts how many times `getEvictionCandidates` returned a non-empty
// result for a given policy type. Useful for asserting that the policy
// actually participated in an eviction pass - as opposed to merely being
// constructed and then sitting idle.
int mc_demo_policy_candidates_count(const char* typeName);

// Resets all demo-policy counters to zero. Call between test cases to
// avoid cross-test contamination. Does NOT touch the plugin counters
// (call `mc_demo_reset_counters` separately if the test also uses
// demo_plugins).
void mc_demo_policy_reset_counters(void);

#ifdef __cplusplus
}  // extern "C"
#endif
