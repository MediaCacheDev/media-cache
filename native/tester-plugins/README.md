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

## Plugins

| Type name      | Hooks                               | Config                |
|----------------|-------------------------------------|-----------------------|
| `xor-encrypt`  | `cacheWillWrite`, `cacheWillRead`   | `key: int` (0-255)    |
| `hook-counter` | every hook (invocation count only)  | _(none)_              |
| `key-prefix`   | `cacheKeyWillResolve`               | `prefix: string`      |
| `evict-veto`   | `cacheWillEvict`                    | `protectedPrefix: string` |

## Eviction policies

| Type name         | Semantics                              | Config                      |
|-------------------|----------------------------------------|-----------------------------|
| `fifo`            | oldest `createdAt` evicted first       | _(none)_                    |
| `priority-prefix` | protected-prefix keys evicted last     | `protectedPrefix: string`   |
| `evict-none`      | never returns any eviction candidate   | _(none)_                    |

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
