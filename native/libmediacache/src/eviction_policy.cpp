#include <mediacache/eviction_policy.h>
#include <mediacache/factory_registry.h>
#include <cstdint>
#include <algorithm>
#include <chrono>
#include <cmath>

namespace mediacache {

namespace {

int64_t nowMs() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
}

constexpr double DEFAULT_HALF_LIFE_MS = 604800000.0;  // 7 days
const double LN2_OVER_DEFAULT = std::log(2.0) / DEFAULT_HALF_LIFE_MS;

}  // namespace

// ─── LRU ─────────────────────────────────────────────────────

void LRUEvictionPolicy::onAccess(CacheEntry& entry, int64_t now) {
    double timeDelta = static_cast<double>(now - entry.lastAccessedAt);
    entry.score = entry.score * std::exp(-LN2_OVER_DEFAULT * timeDelta) + 1.0;
    entry.accessCount++;
    entry.lastAccessedAt = now;
}

std::vector<std::string> LRUEvictionPolicy::getEvictionCandidates(
    const std::unordered_map<std::string, CacheEntry>& entries, int count) {

    std::vector<const CacheEntry*> sorted;
    sorted.reserve(entries.size());
    for (const auto& [k, v] : entries) {
        sorted.push_back(&v);
    }
    std::sort(sorted.begin(), sorted.end(),
              [](const CacheEntry* a, const CacheEntry* b) {
                  return a->lastAccessedAt < b->lastAccessedAt;
              });

    std::vector<std::string> result;
    int n = std::min(count, static_cast<int>(sorted.size()));
    for (int i = 0; i < n; ++i) {
        result.push_back(sorted[i]->cacheKey);
    }
    return result;
}

std::optional<IndexQueryDescriptor> LRUEvictionPolicy::queryDescriptor() const {
    return IndexQueryDescriptor{"lastAccessedAt", /*ascending=*/true, {}};
}

// ─── LFU ─────────────────────────────────────────────────────

void LFUEvictionPolicy::onAccess(CacheEntry& entry, int64_t now) {
    double timeDelta = static_cast<double>(now - entry.lastAccessedAt);
    entry.score = entry.score * std::exp(-LN2_OVER_DEFAULT * timeDelta) + 1.0;
    entry.accessCount++;
    entry.lastAccessedAt = now;
}

std::vector<std::string> LFUEvictionPolicy::getEvictionCandidates(
    const std::unordered_map<std::string, CacheEntry>& entries, int count) {

    std::vector<const CacheEntry*> sorted;
    sorted.reserve(entries.size());
    for (const auto& [k, v] : entries) {
        sorted.push_back(&v);
    }
    std::sort(sorted.begin(), sorted.end(),
              [](const CacheEntry* a, const CacheEntry* b) {
                  return a->accessCount < b->accessCount;
              });

    std::vector<std::string> result;
    int n = std::min(count, static_cast<int>(sorted.size()));
    for (int i = 0; i < n; ++i) {
        result.push_back(sorted[i]->cacheKey);
    }
    return result;
}

std::optional<IndexQueryDescriptor> LFUEvictionPolicy::queryDescriptor() const {
    return IndexQueryDescriptor{"accessCount", /*ascending=*/true, {}};
}

// ─── Decay ───────────────────────────────────────────────────

DecayEvictionPolicy::DecayEvictionPolicy(DecayConfig config)
    : config_(config)
    , lambda_(config.decayHalfLifeMs > 0
              ? std::log(2.0) / static_cast<double>(config.decayHalfLifeMs)
              : 0.0) {}

void DecayEvictionPolicy::onAccess(CacheEntry& entry, int64_t now) {
    double timeDelta = static_cast<double>(now - entry.lastAccessedAt);
    entry.score = entry.score * std::exp(-lambda_ * timeDelta) + 1.0;
    entry.accessCount++;
    entry.lastAccessedAt = now;
}

std::vector<std::string> DecayEvictionPolicy::getEvictionCandidates(
    const std::unordered_map<std::string, CacheEntry>& entries, int count) {

    int64_t now = nowMs();
    struct Scored { std::string cacheKey; double score; };
    std::vector<Scored> scored;
    scored.reserve(entries.size());

    for (const auto& [k, v] : entries) {
        double timeDelta = static_cast<double>(now - v.lastAccessedAt);
        double s = v.score * std::exp(-lambda_ * timeDelta);

        if (config_.sizeWeight != 0.0) {
            double sizeMB = static_cast<double>(v.cachedBytes) / (1024.0 * 1024.0);
            s *= std::exp(config_.sizeWeight * sizeMB);
        }
        if (config_.ageWeight != 0.0) {
            double ageDays = static_cast<double>(now - v.createdAt) / 86400000.0;
            s *= std::exp(config_.ageWeight * ageDays);
        }

        scored.push_back({k, s});
    }

    std::sort(scored.begin(), scored.end(),
              [](const Scored& a, const Scored& b) { return a.score < b.score; });

    std::vector<std::string> result;
    int n = std::min(count, static_cast<int>(scored.size()));
    for (int i = 0; i < n; ++i) {
        result.push_back(scored[i].cacheKey);
    }
    return result;
}

// Pushdownable iff the score is pure recency/frequency: ranking by
// effectiveScore = score * e^(-lambda * (now - lastAccessedAt)) is
// order-equivalent to ranking by ln(score) + lambda * lastAccessedAt - the
// common e^(-lambda * now) factor cancels (score <= 0 rows sort first). The
// size/age weight multipliers make the ordering multi-term, so those configs
// fall back to in-memory ranking.
std::optional<IndexQueryDescriptor> DecayEvictionPolicy::queryDescriptor() const {
    if (config_.sizeWeight != 0.0 || config_.ageWeight != 0.0) return std::nullopt;
    return IndexQueryDescriptor{
        "decayRank", /*ascending=*/true, {{"lambda", lambda_}}};
}

// ─── Factory ─────────────────────────────────────────────────

std::shared_ptr<IEvictionPolicy> createEvictionPolicy(
    EvictionPolicyType type, const DecayConfig& decay) {
    switch (type) {
        case EvictionPolicyType::LRU:
            return std::make_shared<LRUEvictionPolicy>();
        case EvictionPolicyType::LFU:
            return std::make_shared<LFUEvictionPolicy>();
        case EvictionPolicyType::Decay:
            return std::make_shared<DecayEvictionPolicy>(decay);
        default:
            return std::make_shared<DecayEvictionPolicy>(decay);
    }
}

// ─── Custom policy factory registry ─────────────────────────

DecayConfig decayConfigFrom(const ScalarConfig& config) {
    DecayConfig decay;
    const int64_t halfLife = configInt(config, "decayHalfLifeMs", 0);
    if (halfLife > 0) decay.decayHalfLifeMs = halfLife;
    decay.sizeWeight = configDouble(config, "sizeWeight", decay.sizeWeight);
    decay.ageWeight = configDouble(config, "ageWeight", decay.ageWeight);
    return decay;
}

void addDecayDefaults(ScalarConfig& config, const DecayConfig& decay) {
    if (config.count("decayHalfLifeMs") == 0) config["decayHalfLifeMs"] = decay.decayHalfLifeMs;
    if (config.count("sizeWeight") == 0) config["sizeWeight"] = decay.sizeWeight;
    if (config.count("ageWeight") == 0) config["ageWeight"] = decay.ageWeight;
}

FactoryRegistry<IEvictionPolicy>& evictionPolicyFactories() {
    using Factory = FactoryRegistry<IEvictionPolicy>::Factory;
    static auto* registry = new FactoryRegistry<IEvictionPolicy>(
        "eviction-policy",
        {
            {"lru", Factory([](const ScalarConfig&) -> std::shared_ptr<IEvictionPolicy> {
                 return std::make_shared<LRUEvictionPolicy>();
             })},
            {"lfu", Factory([](const ScalarConfig&) -> std::shared_ptr<IEvictionPolicy> {
                 return std::make_shared<LFUEvictionPolicy>();
             })},
            {"decay", Factory([](const ScalarConfig& config) -> std::shared_ptr<IEvictionPolicy> {
                 return std::make_shared<DecayEvictionPolicy>(decayConfigFrom(config));
             })},
        });
    return *registry;
}

void registerEvictionPolicyFactory(const std::string& typeName,
                                   EvictionPolicyFactory factory) {
    if (factory != nullptr) evictionPolicyFactories().add(typeName, factory);
}

std::shared_ptr<IEvictionPolicy> createEvictionPolicyFromFactory(
    const std::string& typeName,
    const ScalarConfig& config) {
    return evictionPolicyFactories().create(typeName, config);
}

bool hasEvictionPolicyFactory(const std::string& typeName) {
    return evictionPolicyFactories().has(typeName);
}

bool unregisterEvictionPolicyFactory(const std::string& typeName) {
    return evictionPolicyFactories().remove(typeName);
}

}  // namespace mediacache
