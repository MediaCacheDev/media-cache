#pragma once
//
// JSON ↔ NegativeCachePolicy helpers. Declared here, defined in
// src/negative_cache_json.cpp - that translation unit owns the nlohmann/json
// dependency so this public header stays free of it, exactly as
// retry_policy_json.h does.
//
// External consumers of CMediaCache.xcframework (the React Native iOS module,
// the Flutter iOS plugin, the Capacitor iOS plugin, …) include this header to
// round-trip the canonical NegativeCacheConfig JSON shape into a
// `mediacache::NegativeCachePolicy`.
//
// Schema - all fields optional (a missing key leaves the corresponding `out`
// field untouched, so callers get a sparse per-field merge onto whatever
// defaults `out` already carries):
// {
//   "enabled":                   bool,   // master switch, default FALSE
//   "consult":                   bool,   // read records / suppress, default true
//   "remember":                  bool,   // write records, default true
//   "after":                     int,    // blanket override of the per-status threshold
//   "ttlSeconds":                int,    // blanket override of the base window
//   "maxTtlSeconds":             int,    // blanket override of the ceiling
//   "backoff":                   string, // "fixed" | "exponential" | "linear"
//   "honorServerHeaders":        bool,   // obey Retry-After / Cache-Control on errors
//   "transport":                 bool,   // remember transport failures too, default false
//   "maxEntries":                int,    // cap on remembered failures, default 2048
//   "retainAfterExpirySeconds":  int,    // grace before sweeping, default 3600
//   "perStatusCode": {
//     "<code>": { "remember": bool, "after": int,
//                 "ttlSeconds": int, "maxTtlSeconds": int }
//   }
// }
//
// There is deliberately no boolean shorthand for the whole object: the switch
// is always spelled out as `enabled`, matching `retry` rather than
// `staleIfError`. See the design doc §14.2.
//
// Callers should populate `out` with the cache-level defaults first and then
// pass it through this function to sparse-merge an item-level override.

#include "negative_cache.h"
#include <string_view>

namespace mediacache {

bool parseNegativeCachePolicyJson(std::string_view json, NegativeCachePolicy& out);

}  // namespace mediacache
