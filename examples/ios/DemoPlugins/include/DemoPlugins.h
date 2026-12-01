#ifndef DEMO_PLUGINS_H
#define DEMO_PLUGINS_H

/*
 * Module umbrella for the DemoPlugins SwiftPM target inside examples/ios.
 *
 * The implementation lives in `demo_plugins.cpp`,
 * `demo_eviction_policies.cpp` and `demo_strategies.cpp` - symlinks into the shared repo-root
 * `tester-plugins/` source tree. The matching private headers sit next
 * to the .cpp files so they can `#include "demo_plugins.h"` /
 * `#include "demo_eviction_policies.h"` at compile time. We re-declare
 * the same `extern "C"` counter-readback APIs here as the *public*
 * header of this SwiftPM target so Swift tests can `import DemoPlugins`
 * and call `mc_demo_get_counter(...)` / `mc_demo_policy_created_count(...)`
 * directly.
 *
 * Keep these declarations in sync with the shared
 * `tester-plugins/demo_plugins.h`,
 * `tester-plugins/demo_eviction_policies.h` and
 * `tester-plugins/demo_strategies.h`.
 */

#ifdef __cplusplus
extern "C" {
#endif

// ─── Cache-plugin counter API (see tester-plugins/demo_plugins.h) ──────────
int mc_demo_get_counter(const char* hookName);
void mc_demo_reset_counters(void);
int mc_demo_plugins_loaded(void);

// ─── Eviction-policy counter API (see tester-plugins/demo_eviction_policies.h) ─
int mc_demo_policies_loaded(void);
int mc_demo_policy_created_count(const char* typeName);
int mc_demo_policy_candidates_count(const char* typeName);
void mc_demo_policy_reset_counters(void);

// ─── Cache-strategy counter API (see tester-plugins/demo_strategies.h) ─────
int mc_demo_strategies_loaded(void);
int mc_demo_strategy_created_count(const char* typeName);
int mc_demo_strategy_handled_count(const char* typeName);
void mc_demo_strategy_reset_counters(void);

// ─── Example SQLite adapter API (see tester-plugins/sqlite_adapters_example.h) ─
int mc_sqlite_example_loaded(void);
int mc_sqlite_example_index_created_count(void);
int mc_sqlite_example_storage_created_count(void);
void mc_sqlite_example_reset_counters(void);

// ─── Example "xor-fs" adapter API (see tester-plugins/xor_fs_adapter_example.h) ─
int mc_xor_fs_example_loaded(void);
int mc_xor_fs_example_created_count(void);
void mc_xor_fs_example_reset_counters(void);

#ifdef __cplusplus
}
#endif

#endif /* DEMO_PLUGINS_H */
