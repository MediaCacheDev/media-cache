/**
 * Typed proxy around the `DemoPluginCounters` Capacitor plugin.
 *
 * The native side is registered in `android/app/.../DemoPluginCountersPlugin.kt`
 * and `ios/DemoPlugins/DemoPluginCountersPlugin.swift` - both wrap the
 * C APIs exposed by `tester-plugins/demo_plugins.cpp` (plugin hook
 * counters) and `tester-plugins/demo_eviction_policies.cpp` (custom
 * eviction-policy factory counters):
 *   - `mc_demo_plugins_loaded()` / `mc_demo_get_counter(hook)` / `mc_demo_reset_counters()`
 *   - `mc_demo_policies_loaded()` / `mc_demo_policy_created_count(type)` /
 *     `mc_demo_policy_candidates_count(type)` / `mc_demo_policy_reset_counters()`
 *   - `mc_demo_strategies_loaded()` / `mc_demo_strategy_created_count(type)` /
 *     `mc_demo_strategy_handled_count(type)` / `mc_demo_strategy_reset_counters()`
 *     (custom cache-strategy factory counters, `tester-plugins/demo_strategies.cpp`)
 *
 * Used exclusively by the Maestro flows and the `TestRunnerPage` ops -
 * never by production code. Mirrors DemoPluginCounters on examples/ios /
 * examples/android / examples/rn / examples/flutter so the e2e matrices
 * stay bit-identical across platforms.
 */
import { registerPlugin } from '@capacitor/core';

export interface DemoPluginCountersPluginShape {
  pluginsLoaded(): Promise<{ loaded: boolean }>;
  getCounter(opts: { hook: string }): Promise<{ value: number }>;
  reset(): Promise<void>;
  policiesLoaded(): Promise<{ loaded: boolean }>;
  policyCreatedCount(opts: { type: string }): Promise<{ value: number }>;
  policyCandidatesCount(opts: { type: string }): Promise<{ value: number }>;
  resetPolicyCounters(): Promise<void>;
  // Demo cache strategy (tester-plugins/demo_strategies.cpp; a JS twin on web).
  strategiesLoaded(): Promise<{ loaded: boolean }>;
  strategyCreatedCount(opts: { type: string }): Promise<{ value: number }>;
  strategyHandledCount(opts: { type: string }): Promise<{ value: number }>;
  resetStrategyCounters(): Promise<void>;
  // Example SQLite storage/index backend (tester-plugins/sqlite_adapters_example.cpp).
  sqliteLoaded(): Promise<{ loaded: boolean }>;
  sqliteIndexCreatedCount(): Promise<{ value: number }>;
  sqliteStorageCreatedCount(): Promise<{ value: number }>;
  resetSqliteCounters(): Promise<void>;
  // Example encrypting storage backend (tester-plugins/xor_fs_adapter_example.cpp).
  xorFsLoaded(): Promise<{ loaded: boolean }>;
  xorFsCreatedCount(): Promise<{ value: number }>;
  resetXorFsCounters(): Promise<void>;
}

export const DemoPluginCounters = registerPlugin<DemoPluginCountersPluginShape>(
  'DemoPluginCounters',
  {
    // On web there is no C++ library to count, so the counters come from the
    // JS twins of the same four plugins - see `demoPluginsWeb.ts`. Registered
    // here rather than branched at the call site so a `plugins-*` op reads
    // identically on every platform.
    web: () => import('./demoPluginsWeb').then((m) => m.demoPluginCountersWeb),
  },
);
