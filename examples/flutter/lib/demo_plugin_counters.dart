/// Thin Dart wrapper around the native DemoPluginCounters MethodChannel.
///
/// Mirrors the same three-method surface as DemoPluginCounters on
/// examples/ios / examples/android / examples/rn so the integration_test
/// suite can stay bit-identical with the XCTest and Detox matrices.
///
/// Backed by a single MethodChannel registered by the platform layer
/// (see `AppDelegate.swift` on iOS and `MainActivity.kt` / `DemoPluginCountersPlugin.kt`
/// on Android). The channel forwards straight to the C API from
/// `tester-plugins/demo_plugins.cpp` - no Dart-side plugin logic runs.
library demo_plugin_counters;

import 'package:flutter/services.dart';

class DemoPluginCounters {
  static const MethodChannel _channel = MethodChannel(
    'dev.mediacache.demo.flutter/plugin_counters',
  );

  /// `true` when libtester_plugins has been dynamically linked and its
  /// `__attribute__((constructor))` has fired - which is the signal that
  /// the four demo factories (size-guard / hook-counter / key-prefix /
  /// evict-veto) are registered in the C++ `CachePluginRegistry`.
  static Future<bool> pluginsLoaded() async {
    final result = await _channel.invokeMethod<bool>('pluginsLoaded');
    return result ?? false;
  }

  /// Returns how many times the named hook fired across all live
  /// `HookCounterPlugin` instances since the last [reset].
  ///
  /// Hook name must match one of:
  ///   `requestWillStart`, `cacheKeyWillResolve`, `cacheWillRead`,
  ///   `cacheWillWrite`, `cacheWillEvict`, `handlerDidError`.
  static Future<int> getCounter(String hook) async {
    final result = await _channel.invokeMethod<int>(
      'getCounter',
      {'hook': hook},
    );
    return result ?? 0;
  }

  /// Zeroes every counter maintained by the shared
  /// `tester-plugins/demo_plugins.cpp`. Call from `setUp`.
  static Future<void> reset() async {
    await _channel.invokeMethod<bool>('reset');
  }

  // ─── Eviction-policy counter surface ───────────────────────────────
  //
  // Backed by the same MethodChannel / JNI library / xcframework as
  // the plugin surface above - the shared
  // `tester-plugins/demo_eviction_policies.cpp` registers three
  // `IEvictionPolicy` factories (`fifo`, `priority-prefix`,
  // `evict-none`) at library-load time.

  /// `true` when the demo eviction-policy library has been dynamically
  /// linked and its `__attribute__((constructor))` has fired - i.e. the
  /// three custom factories are registered in the C++ registry.
  static Future<bool> policiesLoaded() async {
    final result = await _channel.invokeMethod<bool>('policiesLoaded');
    return result ?? false;
  }

  /// Returns how many times the factory registered under [type] was
  /// invoked since the last [resetPolicyCounters].
  static Future<int> policyCreatedCount(String type) async {
    final result = await _channel.invokeMethod<int>(
      'policyCreatedCount',
      {'type': type},
    );
    return result ?? 0;
  }

  /// Returns how many times [type]'s `getEvictionCandidates` returned
  /// a non-empty candidate list since the last [resetPolicyCounters].
  static Future<int> policyCandidatesCount(String type) async {
    final result = await _channel.invokeMethod<int>(
      'policyCandidatesCount',
      {'type': type},
    );
    return result ?? 0;
  }

  /// Zeroes every eviction-policy counter maintained by the shared
  /// `tester-plugins/demo_eviction_policies.cpp`. Call from `setUp`.
  static Future<void> resetPolicyCounters() async {
    await _channel.invokeMethod<bool>('resetPolicyCounters');
  }

  // ─── Cache-strategy counter surface ────────────────────────────────
  //
  // The shared `tester-plugins/demo_strategies.cpp` registers one
  // `ICacheStrategy` factory, `counted-cache-first` (option
  // `allowNetwork`, default true), at library-load time.

  /// `true` when the demo strategy library is linked and its
  /// `__attribute__((constructor))` has registered the factory.
  static Future<bool> strategiesLoaded() async {
    final result = await _channel.invokeMethod<bool>('strategiesLoaded');
    return result ?? false;
  }

  /// How many instances the factory registered under [type] built since
  /// the last [resetStrategyCounters].
  static Future<int> strategyCreatedCount(String type) async {
    final result = await _channel.invokeMethod<int>(
      'strategyCreatedCount',
      {'type': type},
    );
    return result ?? 0;
  }

  /// How many requests [type]'s `handle` resolved since the last
  /// [resetStrategyCounters].
  static Future<int> strategyHandledCount(String type) async {
    final result = await _channel.invokeMethod<int>(
      'strategyHandledCount',
      {'type': type},
    );
    return result ?? 0;
  }

  /// Zeroes the demo strategy counters. Call from `setUp`.
  static Future<void> resetStrategyCounters() async {
    await _channel.invokeMethod<bool>('resetStrategyCounters');
  }

  // ─── Example SQLite storage/index backend surface ──────────────────
  //
  // Backed by the same MethodChannel / native library as above - the
  // shared `tester-plugins/sqlite_adapters_example.cpp` registers the
  // `"sqlite"` storage + index factories at library-load time. This is a
  // host-authored CUSTOM backend (NOT part of the cache core), selectable
  // via `CacheConfig(storageAdapterType: 'sqlite', indexAdapterType: 'sqlite')`.

  /// `true` when the example SQLite adapters are linked + their
  /// `__attribute__((constructor))` has registered the `"sqlite"` factories.
  static Future<bool> sqliteLoaded() async {
    final result = await _channel.invokeMethod<bool>('sqliteLoaded');
    return result ?? false;
  }

  /// How many times the example SQLite **index** factory was invoked since
  /// the last [resetSqliteCounters].
  static Future<int> sqliteIndexCreatedCount() async {
    final result = await _channel.invokeMethod<int>('sqliteIndexCreatedCount');
    return result ?? 0;
  }

  /// How many times the example SQLite **storage** factory was invoked since
  /// the last [resetSqliteCounters].
  static Future<int> sqliteStorageCreatedCount() async {
    final result =
        await _channel.invokeMethod<int>('sqliteStorageCreatedCount');
    return result ?? 0;
  }

  /// Zeroes the example SQLite-adapter counters. Call from `setUp`.
  static Future<void> resetSqliteCounters() async {
    await _channel.invokeMethod<bool>('resetSqliteCounters');
  }

  // ─── Example "xor-fs" encrypting storage surface ───────────────────
  //
  // `tester-plugins/xor_fs_adapter_example.cpp` registers the `"xor-fs"`
  // storage factory at library-load time, selectable via
  // `CacheConfig(storageAdapterType: 'xor-fs')`.

  /// `true` when the example's `__attribute__((constructor))` has registered
  /// the `"xor-fs"` factory.
  static Future<bool> xorFsLoaded() async {
    final result = await _channel.invokeMethod<bool>('xorFsLoaded');
    return result ?? false;
  }

  /// How many adapters the `"xor-fs"` factory built since the last
  /// [resetXorFsCounters].
  static Future<int> xorFsCreatedCount() async {
    final result = await _channel.invokeMethod<int>('xorFsCreatedCount');
    return result ?? 0;
  }

  /// Zeroes the example `"xor-fs"` counter. Call from `setUp`.
  static Future<void> resetXorFsCounters() async {
    await _channel.invokeMethod<bool>('resetXorFsCounters');
  }
}
