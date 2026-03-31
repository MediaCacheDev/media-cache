#pragma once
#include "cache_index.h"
#include <string>
#include <vector>
#include <unordered_map>
#include <memory>
#include <cstdint>
#include <variant>

namespace mediacache {

/**
 * Abstract eviction policy interface.
 *
 * Implement this to create a custom eviction strategy:
 *
 *   class FIFOEvictionPolicy : public IEvictionPolicy {
 *   public:
 *       std::string type() const override { return "fifo"; }
 *       void onAccess(CacheEntry& entry, int64_t nowMs) override {
 *           entry.lastAccessedAt = nowMs;
 *       }
 *       std::vector<std::string> getEvictionCandidates(
 *           const std::unordered_map<std::string, CacheEntry>& entries,
 *           int count) override {
 *           // sort by createdAt ascending, return first `count` keys
 *       }
 *   };
 */
class IEvictionPolicy {
public:
    virtual ~IEvictionPolicy() = default;

    virtual std::string type() const = 0;

    /**
     * Called on every cache hit. Update score, accessCount,
     * lastAccessedAt, or any custom fields in place.
     */
    virtual void onAccess(CacheEntry& entry, int64_t nowMs) = 0;

    /**
     * Return up to `count` keys sorted in eviction order
     * (first element = first to evict).
     */
    virtual std::vector<std::string> getEvictionCandidates(
        const std::unordered_map<std::string, CacheEntry>& entries,
        int count) = 0;
};

// ─── Built-in policies ──────────────────────────────────────

class LRUEvictionPolicy : public IEvictionPolicy {
public:
    std::string type() const override { return "lru"; }
    void onAccess(CacheEntry& entry, int64_t nowMs) override;
    std::vector<std::string> getEvictionCandidates(
        const std::unordered_map<std::string, CacheEntry>& entries,
        int count) override;
};

class LFUEvictionPolicy : public IEvictionPolicy {
public:
    std::string type() const override { return "lfu"; }
    void onAccess(CacheEntry& entry, int64_t nowMs) override;
    std::vector<std::string> getEvictionCandidates(
        const std::unordered_map<std::string, CacheEntry>& entries,
        int count) override;
};

struct DecayConfig {
    int64_t decayHalfLifeMs = 604800000;  // 7 days
    double sizeWeight = 0.0;
    double ageWeight = 0.0;
};

class DecayEvictionPolicy : public IEvictionPolicy {
public:
    explicit DecayEvictionPolicy(DecayConfig config = {});

    std::string type() const override { return "decay"; }
    void onAccess(CacheEntry& entry, int64_t nowMs) override;
    std::vector<std::string> getEvictionCandidates(
        const std::unordered_map<std::string, CacheEntry>& entries,
        int count) override;

private:
    DecayConfig config_;
    double lambda_;
};

// ─── Convenience enum + factory ─────────────────────────────

enum class EvictionPolicyType { LRU, LFU, Decay };

std::shared_ptr<IEvictionPolicy> createEvictionPolicy(
    EvictionPolicyType type = EvictionPolicyType::Decay,
    const DecayConfig& decay = {});

// ─── Custom policy factory registry ─────────────────────────
//
// Lets app-level code register a factory by type name so that
// background workers can recreate the policy after a process
// restart without modifying libmediacache.
//
// The factory receives a config map whose values can be int64_t,
// double, std::string, or bool — covering all common parameter types.
//
// Typical usage in an app's .cpp file:
//
//   static auto createMyPolicy(const EvictionPolicyConfig& cfg) {
//       double threshold = configDouble(cfg, "threshold", 0.5);
//       std::string mode = configString(cfg, "mode", "strict");
//       return std::make_shared<MyPolicy>(threshold, mode);
//   }
//   __attribute__((constructor))
//   static void reg() {
//       mediacache::registerEvictionPolicyFactory("my_policy", createMyPolicy);
//   }

using ConfigValue = std::variant<int64_t, double, std::string, bool>;
using EvictionPolicyConfig = std::unordered_map<std::string, ConfigValue>;

// ─── Config helpers ──────────────────────────────────────────

inline double configDouble(const EvictionPolicyConfig& cfg,
                           const std::string& key, double def = 0.0) {
    auto it = cfg.find(key);
    if (it == cfg.end()) return def;
    if (auto* d = std::get_if<double>(&it->second)) return *d;
    if (auto* i = std::get_if<int64_t>(&it->second)) return static_cast<double>(*i);
    return def;
}

inline int64_t configInt(const EvictionPolicyConfig& cfg,
                         const std::string& key, int64_t def = 0) {
    auto it = cfg.find(key);
    if (it == cfg.end()) return def;
    if (auto* i = std::get_if<int64_t>(&it->second)) return *i;
    if (auto* d = std::get_if<double>(&it->second)) return static_cast<int64_t>(*d);
    return def;
}

inline std::string configString(const EvictionPolicyConfig& cfg,
                                const std::string& key,
                                const std::string& def = "") {
    auto it = cfg.find(key);
    if (it == cfg.end()) return def;
    if (auto* s = std::get_if<std::string>(&it->second)) return *s;
    return def;
}

inline bool configBool(const EvictionPolicyConfig& cfg,
                       const std::string& key, bool def = false) {
    auto it = cfg.find(key);
    if (it == cfg.end()) return def;
    if (auto* b = std::get_if<bool>(&it->second)) return *b;
    if (auto* i = std::get_if<int64_t>(&it->second)) return *i != 0;
    return def;
}

using EvictionPolicyFactory = std::shared_ptr<IEvictionPolicy>(*)(
    const EvictionPolicyConfig& config);

void registerEvictionPolicyFactory(const std::string& typeName,
                                   EvictionPolicyFactory factory);

std::shared_ptr<IEvictionPolicy> createEvictionPolicyFromFactory(
    const std::string& typeName,
    const EvictionPolicyConfig& config = {});

bool hasEvictionPolicyFactory(const std::string& typeName);

}  // namespace mediacache
