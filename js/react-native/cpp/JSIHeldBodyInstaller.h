#pragma once

#include <jsi/jsi.h>

#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace mediacache::rn {

/**
 * How the platform module reaches the bodies it holds for results with no
 * file, by the token it returned from `get` as `heldBody`. Both are called on the JS
 * thread, and `release` also from garbage collection, so both must be
 * thread-safe and `release` idempotent.
 */
struct HeldBodyHooks {
  /** A copy of the body, or nullopt once it was released. */
  std::function<std::optional<std::vector<uint8_t>>(const std::string& token)> read;
  std::function<void(const std::string& token)> release;
};

/**
 * Installs two host functions for results with no file (network-only, or
 * stored by an adapter that keeps no files):
 *
 * - `globalThis.__mc_readHeldBody(token): ArrayBuffer` - the body behind
 *   `CachedMedia.data()/.text()/.json()`; throws once it was released.
 * - `globalThis.__mc_holdBody(token): object` - a keeper the JS side stores on
 *   the `CachedMedia`. When the garbage collector reclaims the keeper (that is,
 *   the `CachedMedia`), its destructor releases the body. This is how React
 *   Native frees a body nobody passed to `cache.release(cacheKey)`.
 *
 * Idempotent: repeat calls replace the globals.
 */
void installHeldBodyBindings(facebook::jsi::Runtime& runtime, std::shared_ptr<HeldBodyHooks> hooks);

} // namespace mediacache::rn
