#include "mediacache/config_json.h"
#include <cstdint>
#include <string>
#include <unordered_set>

#include "mediacache/eviction_policy.h"
#include "mediacache/cache_plugin.h"
#include "mediacache/storage_adapter.h"
#include "mediacache/retry_policy_json.h"
#include "mediacache/negative_cache_json.h"
#include "mediacache/logging.h"

#include <nlohmann/json.hpp>

namespace mediacache {

namespace {

using nlohmann::json;

// ── scalar accessors (present + right-typed → value, else default) ──────────
// JS/host bridges send numbers as int or double interchangeably and booleans
// as either true/false or 0/1, so the numeric/bool readers accept both, exactly
// like the ObjC++ `intArg`/`boolArg` and JNI coercions they replace.

int64_t jInt(const json& j, const char* key, int64_t def) {
    auto it = j.find(key);
    if (it == j.end()) return def;
    if (it->is_number_integer()) return it->get<int64_t>();
    if (it->is_number_unsigned()) return static_cast<int64_t>(it->get<uint64_t>());
    if (it->is_number_float()) return static_cast<int64_t>(it->get<double>());
    if (it->is_boolean()) return it->get<bool>() ? 1 : 0;
    return def;
}

double jDouble(const json& j, const char* key, double def) {
    auto it = j.find(key);
    if (it == j.end()) return def;
    if (it->is_number_float()) return it->get<double>();
    if (it->is_number_integer()) return static_cast<double>(it->get<int64_t>());
    if (it->is_number_unsigned()) return static_cast<double>(it->get<uint64_t>());
    return def;
}

bool jBool(const json& j, const char* key, bool def) {
    auto it = j.find(key);
    if (it == j.end()) return def;
    if (it->is_boolean()) return it->get<bool>();
    if (it->is_number_integer()) return it->get<int64_t>() != 0;
    if (it->is_number_unsigned()) return it->get<uint64_t>() != 0;
    if (it->is_number_float()) return it->get<double>() != 0.0;
    return def;
}

std::string jStr(const json& j, const char* key, const std::string& def) {
    auto it = j.find(key);
    if (it == j.end() || !it->is_string()) return def;
    return it->get<std::string>();
}

bool jHas(const json& j, const char* key) { return j.find(key) != j.end(); }

// A missing key, a null, or an unrecognised word all read as "not specified" -
// the same tri-state the C++ config carries, so an overlay that omits a video
// knob leaves the caller's earlier choice (or the default) intact.
std::optional<VideoShape> jVideoShape(const json& j, const char* key) {
    const std::string v = jStr(j, key, "");
    if (v == "whole") return VideoShape::Whole;
    if (v == "chunk") return VideoShape::Chunk;
    return std::nullopt;
}

// Flatten a JSON object's scalar members into a ScalarConfig, skipping `skip`
// (the discriminator key). Mirrors the per-bridge inline loops that populated
// eviction-policy / plugin factory configs.
ScalarConfig scalarsFromObject(const json& obj, const char* skip) {
    ScalarConfig cfg;
    for (auto it = obj.begin(); it != obj.end(); ++it) {
        if (skip && it.key() == skip) continue;
        const auto& v = it.value();
        if (v.is_boolean()) cfg[it.key()] = v.get<bool>();
        else if (v.is_number_integer()) cfg[it.key()] = static_cast<int64_t>(v.get<int64_t>());
        else if (v.is_number_unsigned()) cfg[it.key()] = static_cast<int64_t>(v.get<uint64_t>());
        else if (v.is_number_float()) cfg[it.key()] = v.get<double>();
        else if (v.is_string()) cfg[it.key()] = v.get<std::string>();
    }
    return cfg;
}

std::vector<StrategyDescriptor> strategyDescriptorsFrom(const json& list) {
    std::vector<StrategyDescriptor> out;
    for (const auto& entry : list) {
        if (!entry.is_object()) continue;
        std::string type = jStr(entry, "type", "");
        if (type.empty()) continue;
        out.push_back({std::move(type), scalarsFromObject(entry, "type")});
    }
    return out;
}

void parseEviction(const json& j, MediaCacheConfig& out) {
    // Nothing here to apply: leave the policy the caller already installed. A
    // host that passes a native policy object (or picks one through the C ABI's
    // eviction_policy field) sends no eviction keys on purpose, and building the
    // default one anyway would replace their choice with Decay.
    if (!jHas(j, "evictionPolicy") && !jHas(j, "decayHalfLifeMs") &&
        !jHas(j, "sizeWeight") && !jHas(j, "ageWeight")) {
        return;
    }

    DecayConfig dc;
    // Top-level decay params are the base (mirrors the bridges); an
    // `evictionPolicy` object of type "decay" may override them below.
    int64_t halfLife = jInt(j, "decayHalfLifeMs", 0);
    if (halfLife > 0) dc.decayHalfLifeMs = halfLife;
    dc.sizeWeight = jDouble(j, "sizeWeight", 0.0);
    dc.ageWeight = jDouble(j, "ageWeight", 0.0);

    std::string policyName = "decay";
    ScalarConfig policyConfig;

    auto epIt = j.find("evictionPolicy");
    if (epIt != j.end() && epIt->is_object()) {
        policyName = jStr(*epIt, "type", "decay");
        policyConfig = scalarsFromObject(*epIt, "type");
        if (policyName == "decay") {
            if (policyConfig.count("decayHalfLifeMs"))
                dc.decayHalfLifeMs = configInt(policyConfig, "decayHalfLifeMs", dc.decayHalfLifeMs);
            if (policyConfig.count("sizeWeight"))
                dc.sizeWeight = configDouble(policyConfig, "sizeWeight", dc.sizeWeight);
            if (policyConfig.count("ageWeight"))
                dc.ageWeight = configDouble(policyConfig, "ageWeight", dc.ageWeight);
        }
    } else if (epIt != j.end() && epIt->is_string()) {
        policyName = epIt->get<std::string>();
    }

    if (policyName == "lru") {
        out.evictionPolicy = createEvictionPolicy(EvictionPolicyType::LRU, dc);
    } else if (policyName == "lfu") {
        out.evictionPolicy = createEvictionPolicy(EvictionPolicyType::LFU, dc);
    } else if (policyName == "decay") {
        out.evictionPolicy = createEvictionPolicy(EvictionPolicyType::Decay, dc);
    } else {
        auto custom = createEvictionPolicyFromFactory(policyName, policyConfig);
        out.evictionPolicy = custom ? custom
                                    : createEvictionPolicy(EvictionPolicyType::Decay, dc);
    }
}

// Every top-level key `parseMediaCacheConfigJson` reads. Adding a key to the
// parser without listing it here makes every create warn about it.
const std::unordered_set<std::string>& coreConfigKeys() {
    static const std::unordered_set<std::string> keys = {
        "basePath", "maxSizeBytes", "strategy", "strategies", "ttl", "maxConcurrentDownloads",
        "cleanupIntervalMs", "logLevel", "name", "ignoreServerHeaders",
        "includeQueryString", "redactUrls", "staleIfError", "layout", "naming",
        "retryConfigJson", "timeouts", "negativeCache", "negativeCacheJson",
        "evictionPolicy", "decayHalfLifeMs", "sizeWeight", "ageWeight",
        "proactiveSweepEnabled", "proactiveSweepTargetPct", "proactiveSweepIntervalHours",
        "idleDecayEnabled", "idleDecayHalfLifeDays", "idleDecayMinBudgetBytes",
        "idleDecaySweepIntervalHours", "storagePressure", "videoStorageMode",
        "videoEvictionMode", "chunkSizeBytes", "cacheProgressIntervalMs",
        "cacheProgressMinBytes", "downloadProgressIntervalMs", "downloadProgressMinBytes",
        "videoPrefetchBytes", "videoPrefetchSeconds", "videoFetchAheadSeconds",
        "videoDownloadMode", "plugins", "storageAdapterType", "storageAdapterConfigJson",
        "indexAdapterType", "indexAdapterConfigJson", "sync", "indexPersistence",
        "indexCoherence",
    };
    return keys;
}

// Consumed by the bindings before the config reaches the core. They arrive
// here anyway because the Flutter and React Native bridges forward the
// caller's whole config map.
const std::unordered_set<std::string>& hostConfigKeys() {
    static const std::unordered_set<std::string> keys = {
        "location", "cookies", "forwardLogs", "forwardTrace", "logStreamId",
        "configIgnoreServerHeaders",
    };
    return keys;
}

void warnUnknownKeys(const json& j) {
    for (auto it = j.begin(); it != j.end(); ++it) {
        const std::string& key = it.key();
        if (coreConfigKeys().count(key) || hostConfigKeys().count(key)) continue;
        MC_WARN(log::Logger(), MC_LOG_EVENT_CONFIG_UNKNOWN_KEY,
                log::str(MC_LOG_FIELD_FIELD, key));
    }
}

}  // namespace

bool parseMediaCacheConfigJson(std::string_view json_sv,
                               MediaCacheConfig& out,
                               std::string* errorOut) {
    // Empty / whitespace-only → no-op success (nothing to apply).
    bool allWs = true;
    for (char c : json_sv) {
        if (c != ' ' && c != '\t' && c != '\n' && c != '\r') { allWs = false; break; }
    }
    if (allWs) return true;

    json j = json::parse(json_sv, nullptr, /*allow_exceptions=*/false);
    if (j.is_discarded() || !j.is_object()) {
        if (errorOut) *errorOut = "config JSON is not a parseable object";
        return false;
    }
    warnUnknownKeys(j);

    // ── Core scalars ───────────────────────────────────────────────────────
    if (auto it = j.find("basePath"); it != j.end() && it->is_string())
        out.basePath = it->get<std::string>();

    int64_t maxSize = jInt(j, "maxSizeBytes", 0);
    if (maxSize > 0) out.maxSizeBytes = maxSize;

    // Absent means "not specified", not "give me the default". This document is
    // an overlay - some hosts send the whole config through it, others only a
    // group or two on top of a struct they already filled in - so writing a
    // default for a key nobody mentioned silently undoes the caller's choice.
    if (auto it = j.find("strategy"); it != j.end()) {
        if (it->is_string()) {
            out.strategy = it->get<std::string>();
            out.strategyConfig.clear();
        } else if (it->is_object()) {
            out.strategy = jStr(*it, "type", "");
            out.strategyConfig = scalarsFromObject(*it, "type");
        } else if (it->is_number_integer()) {
            // The host bridges still send the C ABI int; they move to types
            // with the per-binding strategy descriptors.
            out.strategy = strategyTypeFromLegacyInt(it->get<int>());
            out.strategyConfig.clear();
        }
    }
    if (auto it = j.find("strategies"); it != j.end() && it->is_array()) {
        out.strategies = strategyDescriptorsFrom(*it);
    }

    if (jHas(j, "ttl")) out.ttl = jInt(j, "ttl", -1);

    int mcd = static_cast<int>(jInt(j, "maxConcurrentDownloads", 0));
    if (mcd > 0) out.maxConcurrentDownloads = mcd;

    int64_t cim = jInt(j, "cleanupIntervalMs", 0);
    if (cim > 0) out.cleanupIntervalMs = cim;

    // `logLevel` arrives as a name ("warn"), matching the JS/Kotlin/Swift/Dart
    // config it was serialised from. An unrecognised name leaves the level unset
    // rather than guessing, and is reported once - silently defaulting a typo'd
    // level is how someone ends up believing they enabled logging.
    {
        std::string levelName = jStr(j, "logLevel", "");
        if (!levelName.empty()) {
            const int level = log::levelFromString(levelName.c_str());
            if (level != 0) {
                out.logLevel = level;
            } else {
                MC_WARN(log::Logger(), MC_LOG_EVENT_CONFIG_OPTION_DOWNGRADED,
                        log::str(MC_LOG_FIELD_FIELD, "logLevel"),
                        log::reason("unrecognised-level"),
                        log::str(MC_LOG_FIELD_MESSAGE, levelName));
            }
        }
    }
    out.name = jStr(j, "name", out.name);
    out.ignoreServerHeaders = jBool(j, "ignoreServerHeaders", out.ignoreServerHeaders);
    out.includeQueryString = jBool(j, "includeQueryString", out.includeQueryString);
    out.redactUrls = jBool(j, "redactUrls", out.redactUrls);

    // stale-if-error: boolean (true = unlimited, false = never) or a number of
    // seconds past expiry. Engine encoding: -1 unlimited / 0 never / >0 window.
    if (auto it = j.find("staleIfError"); it != j.end()) {
        if (it->is_boolean()) {
            out.staleIfError = it->get<bool>() ? -1 : 0;
        } else if (it->is_number()) {
            int64_t v = jInt(j, "staleIfError", -1);
            out.staleIfError = v < 0 ? -1 : v;
        }
    }

    {
        std::string layout = jStr(j, "layout", "");
        if (layout == "flat") out.layout = StorageLayout::Flat;
        else if (layout == "hashed") out.layout = StorageLayout::Hashed;
        else if (layout == "mirror") out.layout = StorageLayout::Mirror;
    }

    {
        std::string naming = jStr(j, "naming", "");
        if (!naming.empty()) out.naming = naming;
    }

    // ── Retry policy (JSON string, shallow-merged over defaults) ────────────
    {
        std::string retryJson = jStr(j, "retryConfigJson", "");
        if (!retryJson.empty())
            parseRetryPolicyJson(std::string_view(retryJson), out.retryPolicy);
    }

    if (auto it = j.find("timeouts"); it != j.end() && it->is_object()) {
        if (int64_t v = jInt(*it, "connectMs", 0); v > 0) out.timeouts.connectMs = v;
        if (int64_t v = jInt(*it, "stallMs", 0); v > 0) out.timeouts.stallMs = v;
    }

    // Negative cache. Accepted both as a nested object (the natural shape for a
    // host writing config JSON) and as a pre-serialised string (the shape a
    // host that already has the sub-object as JSON hands over), matching how
    // `retryConfigJson` arrives.
    if (auto it = j.find("negativeCache"); it != j.end() && it->is_object()) {
        parseNegativeCachePolicyJson(std::string_view(it->dump()), out.negativeCache);
    } else {
        std::string negJson = jStr(j, "negativeCacheJson", "");
        if (!negJson.empty())
            parseNegativeCachePolicyJson(std::string_view(negJson), out.negativeCache);
    }

    // ── Eviction policy ─────────────────────────────────────────────────────
    parseEviction(j, out);

    // ── Proactive sweep ─────────────────────────────────────────────────────
    if (jBool(j, "proactiveSweepEnabled", false)) {
        out.proactiveSweep.enabled = true;
        double pct = jDouble(j, "proactiveSweepTargetPct", 0);
        if (pct > 0) out.proactiveSweep.targetPercent = pct;
        double hrs = jDouble(j, "proactiveSweepIntervalHours", 0);
        if (hrs > 0) out.proactiveSweep.intervalHours = hrs;
    }

    // ── Idle cache decay ────────────────────────────────────────────────────
    if (jBool(j, "idleDecayEnabled", false)) {
        out.idleCacheDecay.enabled = true;
        double days = jDouble(j, "idleDecayHalfLifeDays", 0);
        if (days > 0) out.idleCacheDecay.halfLifeDays = days;
        out.idleCacheDecay.minBudgetBytes = jInt(j, "idleDecayMinBudgetBytes", 0);
        double sweepHrs = jDouble(j, "idleDecaySweepIntervalHours", 0);
        if (sweepHrs > 0) out.idleCacheDecay.sweepIntervalHours = sweepHrs;
    }

    // ── Storage pressure (storage-pressure design §2.1; opt-in) ─────────────
    if (auto it = j.find("storagePressure"); it != j.end() && it->is_object()) {
        auto& sp = out.storagePressure;
        sp.enabled = jBool(*it, "enabled", sp.enabled);
        int64_t v;
        if ((v = jInt(*it, "thresholdBytes", 0)) > 0) sp.thresholdBytes = v;
        if ((v = jInt(*it, "targetFreeBytes", 0)) > 0) sp.targetFreeBytes = v;
        if ((v = jInt(*it, "minBudgetBytes", -1)) >= 0) sp.minBudgetBytes = v;
        if ((v = jInt(*it, "cooldownMs", 0)) > 0) sp.cooldownMs = v;
        std::string agg = jStr(*it, "aggressiveness", "");
        if (agg == "gentle") sp.aggressiveness = StoragePressureAggressiveness::Gentle;
        else if (agg == "aggressive") sp.aggressiveness = StoragePressureAggressiveness::Aggressive;
        else if (agg == "moderate") sp.aggressiveness = StoragePressureAggressiveness::Moderate;
    }

    // ── Video shape ─────────────────────────────────────────────────────────
    // An absent key leaves the field unset rather than forcing a default, so a
    // partial overlay cannot silently un-choose what the caller chose, and the
    // core can still tell "defaulted" from "asked for".
    if (auto shape = jVideoShape(j, "videoStorageMode")) out.videoStorageMode = shape;
    if (auto shape = jVideoShape(j, "videoEvictionMode")) out.videoEvictionMode = shape;
    if (int64_t cs = jInt(j, "chunkSizeBytes", 0); cs > 0) out.chunkSizeBytes = cs;

    // ── Progress event coalescing (independent download / cache knobs) ───────
    out.cacheProgressIntervalMs =
        static_cast<int>(jInt(j, "cacheProgressIntervalMs", out.cacheProgressIntervalMs));
    out.cacheProgressMinBytes = jInt(j, "cacheProgressMinBytes", out.cacheProgressMinBytes);
    out.downloadProgressIntervalMs =
        static_cast<int>(jInt(j, "downloadProgressIntervalMs", out.downloadProgressIntervalMs));
    out.downloadProgressMinBytes = jInt(j, "downloadProgressMinBytes", out.downloadProgressMinBytes);

    // ── Video prefetch defaults ─────────────────────────────────────────────
    // Every key falls back to what `out` already holds: Apple builds the config
    // through the C ABI struct first and then parses a partial JSON doc over it,
    // so defaulting an absent key to 0 here would erase a prefetch default the
    // caller did set through the struct.
    out.videoPrefetch.prefetchBytes =
        jInt(j, "videoPrefetchBytes", out.videoPrefetch.prefetchBytes);
    out.videoPrefetch.prefetchSeconds =
        jInt(j, "videoPrefetchSeconds", out.videoPrefetch.prefetchSeconds);
    {
        int64_t fas = jInt(j, "videoFetchAheadSeconds", 0);
        if (fas > 0) out.videoPrefetch.bufferAheadMs = fas * 1000;
    }
    // React Native sends the mode by name; the other hosts send the ABI int.
    if (auto it = j.find("videoDownloadMode"); it != j.end() && it->is_string()) {
        const std::string mode = it->get<std::string>();
        if (mode == "full") out.videoPrefetch.downloadMode = DownloadMode::Full;
        else if (mode == "progressive") out.videoPrefetch.downloadMode = DownloadMode::Progressive;
    } else {
        const int64_t currentMode =
            out.videoPrefetch.downloadMode == DownloadMode::Full ? 1 : 0;
        out.videoPrefetch.downloadMode =
            (jInt(j, "videoDownloadMode", currentMode) == 1)
                ? DownloadMode::Full
                : DownloadMode::Progressive;
    }

    // ── Cache plugins (factory name + scalar config) ────────────────────────
    if (auto it = j.find("plugins"); it != j.end() && it->is_array()) {
        for (const auto& pEntry : *it) {
            if (!pEntry.is_object()) continue;
            std::string typeName = jStr(pEntry, "type", "");
            if (typeName.empty()) continue;
            ScalarConfig pCfg = scalarsFromObject(pEntry, "type");
            auto plugin = createCachePluginFromFactory(typeName, pCfg);
            if (plugin) out.plugins.push_back(std::move(plugin));
        }
    }

    // ── Pluggable storage / index backends (factory name + scalar JSON) ─────
    {
        std::string sType = jStr(j, "storageAdapterType", "");
        if (!sType.empty()) {
            out.storageAdapterType = sType;
            out.storageAdapterConfig =
                scalarConfigFromJson(jStr(j, "storageAdapterConfigJson", ""));
        }
        std::string iType = jStr(j, "indexAdapterType", "");
        if (!iType.empty()) {
            out.indexAdapterType = iType;
            out.indexAdapterConfig =
                scalarConfigFromJson(jStr(j, "indexAdapterConfigJson", ""));
        }
    }

    // ── Index↔data reconciliation ───────────────────────────────────────────
    // Absent = the core's defaults: one repair-only pass after init, no timer,
    // nothing deleted.
    if (auto it = j.find("sync"); it != j.end() && it->is_object()) {
        out.sync.onStartup = jBool(*it, "onStartup", out.sync.onStartup);
        out.sync.periodic = jBool(*it, "periodic", out.sync.periodic);
        out.sync.removeOrphanedFiles =
            jBool(*it, "removeOrphanedFiles", out.sync.removeOrphanedFiles);
        int64_t iv = jInt(*it, "intervalMs", 0);
        if (iv > 0) out.sync.intervalMs = iv;
    }

    // ── Index persistence cadence (design §9.6 / persistence doc §5) ────────
    // Same object shape as the web `indexPersistence`. `flushOnHidden` is a
    // web-only knob (no C++ lifecycle hook) and is ignored here - apps call
    // MediaCache::flushIndex() from their own lifecycle callbacks.
    if (auto it = j.find("indexPersistence"); it != j.end() && it->is_object()) {
        std::string mode = jStr(*it, "mode", "auto");
        if (mode == "through") out.indexPersistence.mode = IndexPersistMode::Through;
        else if (mode == "coalesced") out.indexPersistence.mode = IndexPersistMode::Coalesced;
        else out.indexPersistence.mode = IndexPersistMode::Auto;
        int64_t v;
        if ((v = jInt(*it, "debounceMs", 0)) > 0) out.indexPersistence.debounceMs = v;
        if ((v = jInt(*it, "maxDelayMs", 0)) > 0) out.indexPersistence.maxDelayMs = v;
        if ((v = jInt(*it, "maxBatch", 0)) > 0) out.indexPersistence.maxBatch = static_cast<int>(v);
    }

    // ── Cross-realm index coherence (persistence doc §5) ────────────────────
    if (auto it = j.find("indexCoherence"); it != j.end() && it->is_object()) {
        out.indexCoherence.shared = jBool(*it, "shared", out.indexCoherence.shared);
        out.indexCoherence.readThrough =
            jBool(*it, "readThrough", out.indexCoherence.readThrough);
        int64_t stale = jInt(*it, "staleMs", 0);
        if (stale > 0) out.indexCoherence.staleMs = stale;
    }

    return true;
}

std::vector<StrategyDescriptor> parseStrategyDescriptorsJson(std::string_view json_sv) {
    json j = json::parse(json_sv, nullptr, /*allow_exceptions=*/false);
    if (j.is_discarded() || !j.is_array()) return {};
    return strategyDescriptorsFrom(j);
}

}  // namespace mediacache
