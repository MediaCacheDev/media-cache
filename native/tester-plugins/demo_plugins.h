// Demo C++ cache plugins used by the end-to-end tester apps
// (MediaCacheKit native iOS tests, media-cache-android instrumented tests,
// examples/rn Detox, examples/flutter integration_test, examples/ionic
// Maestro). The same two source files (demo_plugins.h / demo_plugins.cpp)
// are compiled into each tester app's native target — *never* into the
// shipped media-cache SDKs themselves — which makes these files a true
// reference implementation of the "drop a .cpp into your app" story.
//
// Four plugins exercise five of the six hook surfaces; `requestWillStart`
// is observed only via the counter plugin (no behaviour to assert).
//
//   Type name      | Hooks                               | Config
//   ---------------+-------------------------------------+---------------------
//   "xor-encrypt"  | cacheWillWrite, cacheWillRead       | key: int (0-255)
//   "hook-counter" | every hook (counts invocations)     | (none)
//   "key-prefix"   | cacheKeyWillResolve                 | prefix: string
//   "evict-veto"   | cacheWillEvict                      | protectedPrefix: str
//
// Factories auto-register at library-load time via __attribute__((constructor)).
//
// Counter read-back C API lets host-language tests (Swift, Kotlin, Dart, TS)
// assert how many times each hook fired without dragging a callback across
// the bridge — the counter lives entirely in C++, the bridge only carries
// the final int32_t back.

#pragma once

#ifdef __cplusplus
extern "C" {
#endif

// Returns the current invocation count for the named hook.
//   hookName must be one of:
//     "requestWillStart"
//     "cacheKeyWillResolve"
//     "cacheWillRead"
//     "cacheWillWrite"
//     "cacheWillEvict"
//     "handlerDidError"
//   Unknown names return 0.
int mc_demo_get_counter(const char* hookName);

// Resets all hook counters to zero. Call between test cases to avoid
// cross-test contamination.
void mc_demo_reset_counters(void);

// Smoke-check entry point — returns 1 iff the factory auto-registration
// constructor has fired (i.e. the tester plugin library has actually
// been loaded into the process). Useful as the first assertion in every
// e2e test so we fail fast with a clear message if the CMake / Podspec
// wiring is wrong, rather than spending 30 seconds waiting for a
// createCachePluginFromFactory("xor-encrypt") call to silently return
// nullptr.
int mc_demo_plugins_loaded(void);

#ifdef __cplusplus
}  // extern "C"
#endif
