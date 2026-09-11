#pragma once
//
// JSON ↔ RetryPolicy helpers. Declared here, defined in
// src/retry_policy_json.cpp — that translation unit owns the
// nlohmann/json dependency so this public header stays free of it.
//
// External consumers of CMediaCache.xcframework (the React Native iOS
// module, the Flutter iOS plugin, the Capacitor iOS plugin, …) include
// this header to round-trip the canonical RetryConfig JSON shape into a
// `mediacache::RetryPolicy`. They do *not* have nlohmann on their
// include path — the implementation lives inside libmediacache /
// CMediaCache.framework and is linked in.
//
// Schema — two independent lane objects, all fields optional (missing keys
// leave the corresponding `out` field untouched, so callers get a sparse
// per-field merge onto whatever defaults `out` already carries):
// {
//   "http": {
//     "enabled":           bool,   // lane switch, default false
//     "maxRetries":        int,    // retries once enabled, default 3
//     "backoff":           string, // "fixed" | "exponential" | "linear"
//     "backoffDelayMs":    int,    // base backoff in ms
//     "maxBackoffDelayMs": int,    // clamp ceiling in ms
//     "backoffJitter":     float,  // 0..1 (+/- fraction)
//     "perStatusCode": {
//       "<code>": { "retry": bool, "backoffMs": int, "maxRetries": int }
//     }
//   },
//   "transport": {
//     "enabled":           bool,   // lane switch, default true
//     "maxRetries":        int,    // -1 = unbounded, 0 = none, default 3
//     "waitForReconnect":  bool,   // wait for `online` before retrying
//     "reconnectWaitMs":   int,    // -1 = unbounded
//     "backoff":           string,
//     "backoffDelayMs":    int,
//     "maxBackoffDelayMs": int,
//     "backoffJitter":     float
//   }
// }
//
// Callers should populate `out` with the cache-level defaults first and then
// pass it through this function to sparse-merge an item-level override.

#include "retry_policy.h"
#include <string>
#include <string_view>

namespace mediacache {

bool parseRetryPolicyJson(std::string_view json, RetryPolicy& out);

/**
 * Emit the schema above — the inverse of `parseRetryPolicyJson`, and dense
 * rather than sparse: every field is written, since a read-back is describing
 * a policy that is already fully resolved.
 *
 * This existed three times before it lived here: once `static` in
 * `cache_index.cpp` for index persistence, once copied into
 * `mediacache_capi.cpp` as `retryToJsonLocal` because the first was
 * unreachable across translation units, and it was about to be copied a third
 * time into the Android JNI bridge. All three now call this.
 */
std::string retryPolicyToJsonString(const RetryPolicy& in);

}  // namespace mediacache
