// Demo C++ cache strategy used by the end-to-end tester apps
// (examples/ios DemoPluginsE2ETests, examples/android instrumented tests,
// examples/rn Detox, examples/flutter integration_test, examples/ionic
// Maestro). Same shape as demo_plugins.{h,cpp} and
// demo_eviction_policies.{h,cpp} but for the strategy factory registry (see
// `mediacache::registerCacheStrategyFactory` in `cache_strategy.h`).
//
//   Type name             | Semantics                                | Config
//   ----------------------+------------------------------------------+---------------------
//   "counted-cache-first" | cache-first; on a miss with              | allowNetwork: bool
//                         | allowNetwork=false, fails instead of     | (default true)
//                         | fetching                                 |
//
// The factory auto-registers at library-load time via
// __attribute__((constructor)), in the same tester library as the plugin and
// policy factories.
//
// Counter read-back C API follows the `mc_demo_policy_*` pattern: the counts
// live in C++, the bridge only carries the final int32_t back. The factory
// count tells a test which instance answered - a bare type resolves to the one
// the cache built from `strategies` (or from the factory on first use), while
// a request carrying options gets a fresh instance of its own.

#pragma once

#ifdef __cplusplus
extern "C" {
#endif

// Returns 1 iff the demo-strategies __attribute__((constructor)) has fired,
// i.e. the tester library is loaded and "counted-cache-first" is registered.
int mc_demo_strategies_loaded(void);

// How many instances the factory registered under `typeName` has built since
// the last reset. Unknown names return 0.
int mc_demo_strategy_created_count(const char* typeName);

// How many requests a strategy of `typeName` has handled since the last
// reset - proof the engine dispatched to it rather than to a built-in.
int mc_demo_strategy_handled_count(const char* typeName);

// Resets the demo-strategy counters. Does NOT touch the plugin or policy
// counters.
void mc_demo_strategy_reset_counters(void);

#ifdef __cplusplus
}  // extern "C"
#endif
