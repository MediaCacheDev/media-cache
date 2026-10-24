# tester-plugins

User-authored C++ cache plugins shared across every end-to-end tester
suite: MediaCacheKit native iOS tests, media-cache-android instrumented
tests, test-app-rn (Detox), test-app-flutter (integration_test), and
test-app-ionic (Maestro).

**These files are deliberately not part of any shipped SDK.** Each tester
app compiles them into its *own* native target - exactly how a real
downstream consumer would integrate a custom C++ plugin with the
media-cache stack.

## Contents

- [`demo_plugins.h`](./demo_plugins.h) - counter read-back C API for the
  cache-plugin hooks.
- [`demo_plugins.cpp`](./demo_plugins.cpp) - four plugins + factory
  auto-registration via `__attribute__((constructor))`.
- [`demo_eviction_policies.h`](./demo_eviction_policies.h) - counter
  read-back C API for the custom eviction-policy factory registry.
- [`demo_eviction_policies.cpp`](./demo_eviction_policies.cpp) - three
  custom `IEvictionPolicy` implementations registered via
  `registerEvictionPolicyFactory`.
- [`demo_strategies.h`](./demo_strategies.h) - counter read-back C API
  for the custom cache-strategy factory registry.
- [`demo_strategies.cpp`](./demo_strategies.cpp) - one custom
  `ICacheStrategy` registered via `registerCacheStrategyFactory`.
- [`sqlite_adapters_example.cpp`](./sqlite_adapters_example.cpp) - SQLite
  storage and index adapters (needs `scripts/fetch_sqlite.sh`).
- [`xor_fs_adapter_example.cpp`](./xor_fs_adapter_example.cpp) - an
  encrypting storage adapter over the default filesystem layout.
- [`memory_adapters_example.c`](./memory_adapters_example.c) - in-memory
  storage and index adapters in plain C99, through the `mediacache_ext.h`
  vtables.
- [`eviction_policy_example.c`](./eviction_policy_example.c) - an eviction
  policy in plain C99.
- [`cache_plugin_example.c`](./cache_plugin_example.c) - a cache plugin in
  plain C99, with every hook.
- [`strategy_example.c`](./strategy_example.c) - a cache strategy in plain
  C99, sequencing the handler's building blocks.

## Plugins

| Type name      | Hooks                               | Config                |
|----------------|-------------------------------------|-----------------------|
| `size-guard`   | `cacheWillWrite` (rejects over `maxBytes`; never modifies the file) | `maxBytes: int` (default 1 MiB) |
| `hook-counter` | every hook (invocation count only)  | _(none)_              |
| `key-prefix`   | `cacheKeyWillResolve`               | `prefix: string`      |
| `evict-veto`   | `cacheWillEvict`                    | `protectedPrefix: string` |

## Eviction policies

| Type name         | Semantics                              | Config                      |
|-------------------|----------------------------------------|-----------------------------|
| `fifo`            | oldest `createdAt` evicted first       | _(none)_                    |
| `priority-prefix` | protected-prefix keys evicted last     | `protectedPrefix: string`   |
| `evict-none`      | never returns any eviction candidate   | _(none)_                    |

## Cache strategies

| Type name             | Semantics                                                  | Config                               |
|-----------------------|------------------------------------------------------------|--------------------------------------|
| `counted-cache-first` | cache-first; on a miss fetches, or refuses when not allowed | `allowNetwork: bool` (default `true`) |
| `c-stale-fallback`    | a fresh copy if there is one; otherwise fetches, and when that fails or outlasts the deadline serves whatever copy the cache still has (with none, waits the download out). Written in C | `deadlineMs: int` (default: the registration's) |

`counted-cache-first`'s counters are per type: `created` counts factory calls (a configured
instance at construction, or a one-off built from per-request options) and
`handled` counts requests the strategy resolved, so a refusal by the
strategy reads differently from a request that never reached it. The RN and
Ionic web stand-ins carry a JS twin (`CountedCacheFirstWeb` in
`demoPluginsWeb.ts`) that the JS engine takes as an instance.

## Storage and index adapters

| Type name | Surface         | Semantics                                              | Config |
|-----------|-----------------|--------------------------------------------------------|--------|
| `sqlite`  | storage + index | bytes in a BLOB column; one row per index entry        | `path: string` |
| `xor-fs`  | storage         | files under `<basePath>/data`, XOR-sealed at their byte offset; no `mmap` or `installFile`, so results have no file and reads decrypt | `key: string` |
| `c-memory` | storage + index | heap buffers and records, one instance per cache; nothing persists. Written in C; the index implements the granular-chunks tier | _(none)_ |

`xor-fs` is how encryption at rest is meant to be done natively: in a storage
adapter, since plugin byte hooks only observe or reject. The XOR stands in for
a real cipher. Besides the tester apps, it is compiled into the core
`mediacache_tests` suite and the `MediaCacheKit` tests.

`c-memory` is the reference for adapters written in C, or in any language
that exports C functions. It registers when `mc_memory_example_register()` is
called rather than at load, the way a host runtime would. The core
`mediacache_tests` suite compiles it as C and runs it, both directly and
behind a deferring vtable, through the same conformance tests as the built-in
filesystem adapters (`tests/test_ext_adapters.cpp`). The tester apps don't
build it.

## Eviction policies

| Type name         | Semantics                                                                  | Config |
|-------------------|----------------------------------------------------------------------------|--------|
| `c-largest-first` | evicts the most cached bytes first, the least recently used on a tie; describes itself to a query-capable index as `cachedBytes` descending | _(none)_ |

`c-largest-first` is the reference for eviction policies written in C. Like
`c-memory` it registers when `mc_largest_first_example_register()` is called,
and only the core `mediacache_tests` suite builds it: it runs wrapped, behind a
deferring vtable and by name through the same eviction passes
(`tests/test_ext_eviction_policy.cpp`).

## Cache plugins written in C

| Type name      | Hooks | Settings |
|----------------|-------|----------|
| `c-gatekeeper` | all six: refuses URLs containing `blocked_host`, prepends `key_prefix` to keys, requires stored bodies to start with `magic` (read through `mc_plugin_ctx_read_range`, so any storage adapter works), keeps keys starting with `keep_prefix` from eviction, and answers a failed get with the entry stored under `fallback_key` | `mc_gatekeeper_example_settings_t`, each field optional |

`c-gatekeeper` is the reference for cache plugins written in C. An unset
setting leaves its hook doing nothing, so each hook can be shown on its own.
It registers when `mc_gatekeeper_example_register(&settings)` is called. The
core `mediacache_tests` suite runs it through real gets wrapped, behind a
deferring vtable and by name (`tests/test_ext_cache_plugin.cpp`), and the
`MediaCacheKit` tests run its fallback end to end from Swift. The tester apps
don't build it.

## How each tester app picks these up

| Tester                    | Build hook                                                                                                                       |
|---------------------------|----------------------------------------------------------------------------------------------------------------------------------|
| `MediaCacheKit` tests     | New SwiftPM `TesterPlugins` target compiles `demo_plugins.cpp` and is consumed by `MediaCacheKitTests`.                          |
| `test-app-android`        | `app/src/main/cpp/CMakeLists.txt` builds `libtester_plugins.so`, links against the prebuilt `libmediacache_jni.so`.              |
| `test-app-rn/android`     | Same CMake pattern scoped to the RN app target.                                                                                 |
| `test-app-rn/ios`         | Sources added to the Xcode app target - rely on `MediaCacheKit` headers imported through the Pod.                                |
| `test-app-flutter`        | Android: app-level CMake. iOS: sources added to `Runner` via Podfile `script_phase` / direct Xcode project edit.                  |
| `test-app-ionic`          | Android: app-level CMake. iOS: sources added to the `App` target.                                                                |

See also: the README "Cache Plugins" section for the user-facing
story and the "Custom C++ Eviction Policies" section for the parallel
pattern on eviction.

The app build hooks above compile every `.cpp` here: the iOS targets glob
their `DemoPlugins/` directory of symlinks and the Android `CMakeLists.txt`
files list each file.
