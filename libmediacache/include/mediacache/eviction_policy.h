#pragma once
#include "cache_index.h"
#include <string>
#include <vector>
#include <unordered_map>
#include <memory>
#include <cstdint>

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

}  // namespace mediacache
