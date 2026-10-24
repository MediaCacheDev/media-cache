#pragma once
#include "cache_index.h"
#include "logging.h"
#include "scalar_config.h"
#include <string>
#include <vector>
#include <unordered_map>
#include <memory>
#include <optional>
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
     * Optionally receives the owning cache's logger, once the cache is built.
     * Default no-op, as for the adapters' `attachLog`.
     */
    virtual void attachLog(const log::Logger&) {}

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

    /**
     * Tier-3 query pushdown (index_adapter.h / tier3-query-pushdown-design.md):
     * describe this policy's eviction ordering as a single-key backend sort so
     * a query-capable index adapter can rank candidates with
     * `WHERE … ORDER BY … LIMIT` instead of the core sorting every entry in
     * memory. Return nullopt (the default - the escape hatch for custom
     * policies) when the ordering cannot be expressed as one sort key; the
     * core then uses getEvictionCandidates as always. Pushdown replaces only
     * this ranking; onAccess bookkeeping is unaffected.
     */
    virtual std::optional<IndexQueryDescriptor> queryDescriptor() const {
        return std::nullopt;
    }
};

// ─── Built-in policies ──────────────────────────────────────

class LRUEvictionPolicy : public IEvictionPolicy {
public:
    std::string type() const override { return "lru"; }
    void onAccess(CacheEntry& entry, int64_t nowMs) override;
    std::vector<std::string> getEvictionCandidates(
        const std::unordered_map<std::string, CacheEntry>& entries,
        int count) override;
    std::optional<IndexQueryDescriptor> queryDescriptor() const override;
};

class LFUEvictionPolicy : public IEvictionPolicy {
public:
    std::string type() const override { return "lfu"; }
    void onAccess(CacheEntry& entry, int64_t nowMs) override;
    std::vector<std::string> getEvictionCandidates(
        const std::unordered_map<std::string, CacheEntry>& entries,
        int count) override;
    std::optional<IndexQueryDescriptor> queryDescriptor() const override;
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
    std::optional<IndexQueryDescriptor> queryDescriptor() const override;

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
// The factory receives a ``ScalarConfig`` whose values can be ``int64_t``,
// ``double``, ``std::string``, or ``bool`` - covering all common parameter
// types. See ``scalar_config.h`` for the full helper surface
// (``configDouble``, ``configInt``, ``configString``, ``configBool``).
//
// Typical usage in an app's .cpp file:
//
//   static auto createMyPolicy(const ScalarConfig& cfg) {
//       double threshold = configDouble(cfg, "threshold", 0.5);
//       std::string mode = configString(cfg, "mode", "strict");
//       return std::make_shared<MyPolicy>(threshold, mode);
//   }
//   __attribute__((constructor))
//   static void reg() {
//       mediacache::registerEvictionPolicyFactory("my_policy", createMyPolicy);
//   }

using EvictionPolicyFactory = std::shared_ptr<IEvictionPolicy>(*)(
    const ScalarConfig& config);

void registerEvictionPolicyFactory(const std::string& typeName,
                                   EvictionPolicyFactory factory);

/**
 * The built-ins are registered too, as "lru", "lfu" and "decay" (which reads
 * decayHalfLifeMs, sizeWeight and ageWeight), so every name resolves here and
 * registering over a built-in replaces it. Null for an unknown name.
 */
std::shared_ptr<IEvictionPolicy> createEvictionPolicyFromFactory(
    const std::string& typeName,
    const ScalarConfig& config = {});

/** The "decay" factory's reading of its config; absent keys keep the defaults. */
DecayConfig decayConfigFrom(const ScalarConfig& config);
/** Sets the "decay" keys `config` lacks from `decay`, leaving the rest. */
void addDecayDefaults(ScalarConfig& config, const DecayConfig& decay);

bool hasEvictionPolicyFactory(const std::string& typeName);

/** Whether a registration was removed. Caches already created keep theirs. */
bool unregisterEvictionPolicyFactory(const std::string& typeName);

}  // namespace mediacache
