#include "mediacache/negative_cache_json.h"
#include <cstdint>

#include <nlohmann/json.hpp>
#include <string>

namespace mediacache {

namespace {

BackoffStrategy backoffFromString(const std::string& s) {
    if (s == "fixed") return BackoffStrategy::Fixed;
    if (s == "linear") return BackoffStrategy::Linear;
    return BackoffStrategy::Exponential;
}

/** Booleans arrive as a tristate on the per-status map: -1 unset, 0/1 set. */
int triFromJson(const nlohmann::json& j, const char* key, int fallback) {
    if (j.contains(key) && j[key].is_boolean()) return j[key].get<bool>() ? 1 : 0;
    return fallback;
}

void parsePerStatus(const nlohmann::json& j, NegativeCachePolicy& out) {
    for (auto it = j.begin(); it != j.end(); ++it) {
        int code = 0;
        try { code = std::stoi(it.key()); } catch (...) { continue; }
        if (!it.value().is_object()) continue;
        // Merge onto whatever is already there rather than replacing, so a
        // sparse item-level override keeps the cache-level fields for the same
        // status.
        StatusNegativeCachePolicy sp = out.perStatusCode.count(code)
                                           ? out.perStatusCode[code]
                                           : StatusNegativeCachePolicy{};
        sp.remember = triFromJson(it.value(), "remember", sp.remember);
        if (it.value().contains("after") && it.value()["after"].is_number_integer())
            sp.after = it.value()["after"].get<int>();
        if (it.value().contains("ttlSeconds") && it.value()["ttlSeconds"].is_number())
            sp.ttlSeconds = it.value()["ttlSeconds"].get<int64_t>();
        if (it.value().contains("maxTtlSeconds") && it.value()["maxTtlSeconds"].is_number())
            sp.maxTtlSeconds = it.value()["maxTtlSeconds"].get<int64_t>();
        out.perStatusCode[code] = sp;
    }
}

}  // namespace

bool parseNegativeCachePolicyJson(std::string_view json, NegativeCachePolicy& out) {
    if (json.empty()) return false;
    try {
        auto j = nlohmann::json::parse(json, nullptr, true, true);
        if (!j.is_object()) return false;

        if (j.contains("enabled") && j["enabled"].is_boolean())
            out.enabled = j["enabled"].get<bool>();
        if (j.contains("consult") && j["consult"].is_boolean())
            out.consult = j["consult"].get<bool>();
        if (j.contains("remember") && j["remember"].is_boolean())
            out.remember = j["remember"].get<bool>();
        if (j.contains("after") && j["after"].is_number_integer())
            out.after = j["after"].get<int>();
        if (j.contains("ttlSeconds") && j["ttlSeconds"].is_number())
            out.ttlSeconds = j["ttlSeconds"].get<int64_t>();
        if (j.contains("maxTtlSeconds") && j["maxTtlSeconds"].is_number())
            out.maxTtlSeconds = j["maxTtlSeconds"].get<int64_t>();
        if (j.contains("backoff") && j["backoff"].is_string())
            out.backoff = backoffFromString(j["backoff"].get<std::string>());
        if (j.contains("honorServerHeaders") && j["honorServerHeaders"].is_boolean())
            out.honorServerHeaders = j["honorServerHeaders"].get<bool>();
        if (j.contains("transport") && j["transport"].is_boolean())
            out.transport = j["transport"].get<bool>();
        if (j.contains("maxEntries") && j["maxEntries"].is_number_integer())
            out.maxEntries = j["maxEntries"].get<int>();
        if (j.contains("retainAfterExpirySeconds") && j["retainAfterExpirySeconds"].is_number())
            out.retainAfterExpirySeconds = j["retainAfterExpirySeconds"].get<int64_t>();
        if (j.contains("perStatusCode") && j["perStatusCode"].is_object())
            parsePerStatus(j["perStatusCode"], out);
        return true;
    } catch (...) {
        return false;
    }
}

}  // namespace mediacache
