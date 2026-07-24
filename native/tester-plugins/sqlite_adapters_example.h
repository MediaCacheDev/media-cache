// Example custom C++ SQLite adapters for the end-to-end tester apps
// (MediaCacheKit native iOS tests, media-cache-android instrumented tests,
// examples/rn Detox, examples/flutter integration_test, examples/ionic
// Maestro). Same shape as demo_plugins.{h,cpp} / demo_eviction_policies.{h,cpp}
// but for the host-swappable storage + index adapter registries (design §11).
//
// This is the reference SQLite backend, provided as an *example a downstream
// developer copies into their own app* — NOT bundled inside libmediacache. It
// implements both adapter contracts over SQLite and self-registers them under
// the type name "sqlite":
//
//   Surface         | Class                  | Notes
//   ----------------+------------------------+---------------------------------
//   index  (§11.3)  | SqliteIndexAdapter     | one row per entry; in-place upsert
//   storage (§11.2) | SqliteStorageAdapter   | bytes in a BLOB column (segmented)
//
// SQLite itself is NOT vendored in the repo — run `scripts/fetch_sqlite.sh` to
// pull a pinned, checksum-verified amalgamation into the (git-ignored)
// `tester-plugins/third_party/sqlite3/` dir, which each tester app's native
// build compiles alongside this file. See that dir's note + the per-platform
// build wiring in each test app.
//
// Both factories auto-register at library-load time via
// __attribute__((constructor)) alongside the plugin + policy factories — same
// shared library / Podspec / SwiftPM target — so a host test loads one target
// to exercise every subsystem.
//
// ⚠️  TEST-ONLY HEADER. This declares nothing the adapters need — only the
// counter read-back C API the e2e tests use to prove the "sqlite" factories ran.
// If you're copying the adapters into a real app, you DON'T need this header at
// all: just take the two classes + the `__attribute__((constructor))`
// registration from sqlite_adapters_example.cpp and drop the counter plumbing.
//
// Counter read-back C API mirrors `mc_demo_*` / `mc_demo_policy_*` /
// `mc_demo_adapter_*`: counts live entirely in C++, the bridge carries the final
// int32_t back. Distinct `mc_sqlite_example_*` names so every subsystem's
// counters reset independently in a single test method.

#pragma once

#ifdef __cplusplus
extern "C" {
#endif

// Smoke-check: returns 1 iff the example's __attribute__((constructor)) has
// fired (i.e. the tester-plugin library is loaded and the "sqlite" factories are
// registered). Use as the first assertion in every SQLite e2e test so a
// misconfigured CMake / Podspec / fetch fails fast.
int mc_sqlite_example_loaded(void);

// How many fresh SqliteIndexAdapter / SqliteStorageAdapter instances the "sqlite"
// factories produced since the last reset — proves the host-language
// `indexAdapterType: "sqlite"` / `storageAdapterType: "sqlite"` routed through
// this example and not the filesystem default.
int mc_sqlite_example_index_created_count(void);
int mc_sqlite_example_storage_created_count(void);

// Resets the example's counters to zero. Call between test cases. Does NOT touch
// plugin / policy / demo-adapter counters.
void mc_sqlite_example_reset_counters(void);

#ifdef __cplusplus
}  // extern "C"
#endif
