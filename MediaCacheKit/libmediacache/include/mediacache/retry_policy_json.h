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
// Schema (all fields optional, sensible defaults applied on missing keys):
// {
//   "enabled":             bool,   // master switch, default true
//   "maxRetries":          int,    // HTTP-lane retries, default 0
//   "backoff":             string, // "fixed" | "exponential" | "linear"
//   "backoffDelay":        int,    // base backoff in ms
//   "maxBackoffDelay":     int,    // clamp ceiling in ms
//   "backoffJitter":       float,  // 0..1 (+/- fraction)
//   "retryOnReconnect":    bool,
//   "reconnectWaitMs":     int,    // -1 = unbounded
//   "maxReconnectRetries": int,    // -1 = unbounded
//   "perStatusCode": {
//     "<code>": { "retry": bool, "backoffMs": int, "maxRetries": int }
//   }
// }
//
// Callers should populate `out` with the cache-level defaults first and then
// pass it through this function to "shallow-merge" an item-level override.

#include "retry_policy.h"
#include <string_view>

namespace mediacache {

bool parseRetryPolicyJson(std::string_view json, RetryPolicy& out);

}  // namespace mediacache
