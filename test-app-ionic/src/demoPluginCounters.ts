/**
 * Typed proxy around the `DemoPluginCounters` Capacitor plugin.
 *
 * The native side is registered in `android/app/.../DemoPluginCountersPlugin.kt`
 * and `ios/DemoPlugins/DemoPluginCountersPlugin.swift` — both wrap the
 * C API exposed by `tester-plugins/demo_plugins.cpp`:
 *   - `mc_demo_plugins_loaded()`
 *   - `mc_demo_get_counter(hook)`
 *   - `mc_demo_reset_counters()`
 *
 * Used exclusively by the Maestro flows and the `TestRunnerPage` ops —
 * never by production code. Mirrors DemoPluginCounters on test-app-ios /
 * test-app-android / test-app-rn / test-app-flutter so the e2e matrices
 * stay bit-identical across platforms.
 */
import { registerPlugin } from '@capacitor/core';

export interface DemoPluginCountersPluginShape {
  pluginsLoaded(): Promise<{ loaded: boolean }>;
  getCounter(opts: { hook: string }): Promise<{ value: number }>;
  reset(): Promise<void>;
}

export const DemoPluginCounters = registerPlugin<DemoPluginCountersPluginShape>(
  'DemoPluginCounters',
);
