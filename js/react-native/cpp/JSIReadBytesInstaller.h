#pragma once

#include <jsi/jsi.h>

namespace mediacache::rn {

/**
 * Installs `globalThis.__mc_readBytes(path: string): ArrayBuffer` on the
 * given JSI runtime — a synchronous host function that reads the file at
 * `path` into a freshly-allocated `ArrayBuffer` and returns it to JS.
 *
 * This is the hot path for `CachedMedia.data()/.text()/.json()` on RN:
 * it skips RN's networking layer (no `fetch(file://...)` round-trip) and
 * lands bytes directly in JS heap memory.
 *
 * Idempotent — repeat calls overwrite the existing global. Safe to call
 * from any thread that holds the runtime (the TurboModule call sites
 * already do).
 *
 * Throws nothing; on file-read failures the host fn throws a JS Error
 * that surfaces as a rejection from `data()/.text()/.json()`.
 */
void installReadBytesBinding(facebook::jsi::Runtime& runtime);

} // namespace mediacache::rn
