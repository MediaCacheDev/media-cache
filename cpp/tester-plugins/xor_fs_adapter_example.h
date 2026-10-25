// Example encrypting storage adapter for the end-to-end tester apps
// (MediaCacheKit native iOS tests, media-cache-android instrumented tests,
// examples/rn Detox, examples/flutter integration_test, examples/ionic
// Maestro). Same shape as sqlite_adapters_example.{h,cpp}.
//
// It shows the pattern encryption at rest should follow: a storage adapter, not
// a cache plugin. "xor-fs" keeps the default filesystem layout - it wraps
// `FilesystemStorageAdapter` and reuses the path policy the core offers through
// `attachPathResolver` - and transforms the bytes on their way in and out. It
// turns off the `mmap` and `installFile` capabilities, because both would hand
// the ciphertext file to a caller as if it were the body. So a `get()` result
// has no file path and every read goes through the adapter, decrypting.
//
//   Type name | Backing store                    | Config
//   ----------+----------------------------------+------------------------------
//   "xor-fs"  | files under `<basePath>/data`    | `key: string` (XOR key)
//
// XOR with a repeating key is NOT encryption anyone should ship: it stands in
// for a real cipher so the example stays dependency-free. Swap `apply` for
// AES-CTR (or any cipher that can start at an arbitrary byte offset, since the
// core reads and writes at random offsets) to make it real.
//
// ⚠️  TEST-ONLY HEADER. It declares only the counter read-back C API the e2e
// tests use to prove the "xor-fs" factory ran. Copying the adapter into a real
// app needs only the class and the registration in xor_fs_adapter_example.cpp.

#pragma once

#ifdef __cplusplus
extern "C" {
#endif

// Returns 1 iff the example's __attribute__((constructor)) has fired, i.e. the
// "xor-fs" factory is registered.
int mc_xor_fs_example_loaded(void);

// How many adapters the "xor-fs" factory built since the last reset.
int mc_xor_fs_example_created_count(void);

// Resets the counter. Does NOT touch any other example's counters.
void mc_xor_fs_example_reset_counters(void);

#ifdef __cplusplus
}  // extern "C"
#endif
