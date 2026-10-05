#pragma once
#include "media_cache.h"
#include <string>
#include <string_view>

namespace mediacache {

/**
 * Populate the plain-data + factory-name fields of `out` from a JSON config
 * document. This is the single, shared parser behind every host-language
 * binding (RN / Flutter / Capacitor via CMediaCache, Android via JNI) so the
 * "config map → MediaCacheConfig" semantics - defaults, guards, enum strings,
 * eviction/plugin/adapter factory resolution - live in exactly one place
 * instead of being re-implemented per bridge.
 *
 * The canonical key set is the JS/RN config shape (camelCase); see the parser
 * source for the full list. Unknown keys are ignored (forward-compatible).
 *
 * This deliberately does NOT set the fields that cannot be expressed as plain
 * JSON or are platform/host concerns - the caller injects these AFTER this
 * returns, exactly as the bridges do today:
 *   - `http`               (platform HTTP impl: URLSession / OkHttp)
 *   - `connectivity`       (created when `retryPolicy.transport.enabled && .waitForReconnect`)
 *   - `resolveSignedUrl`   (host callback that round-trips to JS/Dart/Kotlin)
 *   - in-process object overrides: `evictionPolicy` (raw object), extra
 *     `plugins`, `storageAdapter` / `indexAdapter` object form.
 * (The string/factory-name forms of eviction/plugins/adapters ARE resolved
 * here; the in-process-object forms remain caller overrides.)
 *
 * Missing keys leave the corresponding `out` field untouched, so pass a fresh
 * `MediaCacheConfig{}` to get struct defaults for anything absent.
 *
 * Returns false and fills `*errorOut` (when non-null) only when `json` is
 * non-empty and not a parseable JSON object. Empty / whitespace input and a
 * well-formed empty object both succeed and change nothing.
 */
bool parseMediaCacheConfigJson(std::string_view json,
                               MediaCacheConfig& out,
                               std::string* errorOut = nullptr);

/**
 * The `strategies` list: `[{ "type": …, …scalars }]`. Entries without a type
 * are skipped; anything that is not an array yields an empty list.
 */
std::vector<StrategyDescriptor> parseStrategyDescriptorsJson(std::string_view json);

}  // namespace mediacache
