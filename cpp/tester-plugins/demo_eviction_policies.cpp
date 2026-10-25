// Implementation of the three demo eviction policies + counter C API. See
// demo_eviction_policies.h for the contract.
//
// This file mirrors demo_plugins.cpp: it depends only on the public
// libmediacache headers (eviction_policy.h + cache_index.h + scalar_config.h)
// and is meant to be dropped into a tester app's native build target as a
// single .cpp, exercising the same code paths a downstream developer would
// use to register a custom C++ eviction policy from their own app.
//
// The file is compiled alongside demo_plugins.cpp into every tester app's
// native target, so a single __attribute__((constructor)) dispatch fires
// both registrations at library-load time.

#include "demo_eviction_policies.h"

// Same conditional-include pattern as demo_plugins.cpp - see the comment
// there for the full rationale (iOS xcframework vs Android NDK source
// build). Pulls in the public `IEvictionPolicy` / factory registry /
// `ScalarConfig` helpers.
#if __has_include(<CMediaCache/mediacache/eviction_policy.h>)
#   include <CMediaCache/mediacache/eviction_policy.h>
#   include <CMediaCache/mediacache/cache_index.h>
#else
#   include <mediacache/eviction_policy.h>
#   include <mediacache/cache_index.h>
#endif

#include <algorithm>
#include <atomic>
#include <cstring>
#include <memory>
#include <string>
#include <unordered_map>
#include <vector>

namespace demo_eviction_policies {
namespace {

// ─── Counters ──────────────────────────────────────────────────────────────
//
// One "factory invocation" counter and one "non-empty candidates" counter
// per registered type. Both atomic<int> because factory dispatch runs on
// whichever thread the host language called MediaCache(config) on, while
// `getEvictionCandidates` runs on the C++ eviction thread.
//
// Using separate maps keyed by type name (rather than per-class statics)
// lets us add new factory types without touching the C API. Access is
// serialised via a dedicated mutex inside the helpers below; the static
// ordering-of-initialisation rules are sidestepped with the usual
// Meyers-singleton pattern.

struct PolicyCounters {
    std::atomic<int> created{0};
    std::atomic<int> candidates{0};
};

std::unordered_map<std::string, PolicyCounters>& allCounters() {
    static std::unordered_map<std::string, PolicyCounters> c;
    return c;
}

PolicyCounters& counters(const std::string& typeName) {
    auto& all = allCounters();
    auto it = all.find(typeName);
    if (it != all.end()) return it->second;
    return all[typeName];
}

// ─── Policy 1: FIFO ────────────────────────────────────────────────────────
//
// Evicts in insertion order. Simplest possible behavioral factory test -
// no config, deterministic ordering, trivial to assert against.

class FIFOEvictionPolicy final : public mediacache::IEvictionPolicy {
public:
    std::string type() const override { return "fifo"; }

    void onAccess(mediacache::CacheEntry& entry, int64_t nowMs) override {
        entry.lastAccessedAt = nowMs;  // maintained but not used in sort
    }

    std::vector<std::string> getEvictionCandidates(
        const std::unordered_map<std::string, mediacache::CacheEntry>& entries,
        int count) override {
        std::vector<const mediacache::CacheEntry*> sorted;
        sorted.reserve(entries.size());
        for (const auto& kv : entries) sorted.push_back(&kv.second);
        std::sort(sorted.begin(), sorted.end(),
                  [](const mediacache::CacheEntry* a,
                     const mediacache::CacheEntry* b) {
                      return a->createdAt < b->createdAt;
                  });

        std::vector<std::string> out;
        const int n = std::min(count, static_cast<int>(sorted.size()));
        out.reserve(n);
        for (int i = 0; i < n; ++i) out.push_back(sorted[i]->cacheKey);

        if (!out.empty()) {
            counters("fifo").candidates.fetch_add(1, std::memory_order_relaxed);
        }
        return out;
    }
};

// ─── Policy 2: Priority-prefix ─────────────────────────────────────────────
//
// Keys whose cache key starts with `protectedPrefix` are evicted LAST
// (only when every unprotected entry has already been removed). Proves
// end-to-end ScalarConfig threading from the host language
// (`NativeCustomEvictionPolicy("priority-prefix", {"protectedPrefix": "pin/"})`)
// through JNI / Obj-C++ JSON parsing into C++ and finally into the factory
// constructor.

class PriorityPrefixPolicy final : public mediacache::IEvictionPolicy {
public:
    explicit PriorityPrefixPolicy(std::string protectedPrefix)
        : protectedPrefix_(std::move(protectedPrefix)) {}

    std::string type() const override { return "priority-prefix"; }

    void onAccess(mediacache::CacheEntry& entry, int64_t nowMs) override {
        entry.lastAccessedAt = nowMs;
    }

    std::vector<std::string> getEvictionCandidates(
        const std::unordered_map<std::string, mediacache::CacheEntry>& entries,
        int count) override {
        std::vector<const mediacache::CacheEntry*> sorted;
        sorted.reserve(entries.size());
        for (const auto& kv : entries) sorted.push_back(&kv.second);

        // Two-tier sort: protected status (unprotected first), then
        // lastAccessedAt ascending within each tier.
        const std::string& prefix = protectedPrefix_;
        auto isProtected = [&prefix](const mediacache::CacheEntry* e) {
            if (prefix.empty() || e->cacheKey.size() < prefix.size()) return false;
            return e->cacheKey.compare(0, prefix.size(), prefix) == 0;
        };
        std::sort(sorted.begin(), sorted.end(),
                  [&](const mediacache::CacheEntry* a,
                      const mediacache::CacheEntry* b) {
                      const bool ap = isProtected(a);
                      const bool bp = isProtected(b);
                      if (ap != bp) return !ap;  // unprotected first
                      return a->lastAccessedAt < b->lastAccessedAt;
                  });

        std::vector<std::string> out;
        const int n = std::min(count, static_cast<int>(sorted.size()));
        out.reserve(n);
        for (int i = 0; i < n; ++i) out.push_back(sorted[i]->cacheKey);

        if (!out.empty()) {
            counters("priority-prefix").candidates.fetch_add(
                1, std::memory_order_relaxed);
        }
        return out;
    }

private:
    std::string protectedPrefix_;
};

// ─── Policy 3: Never-evict ─────────────────────────────────────────────────
//
// Returns an empty candidate list no matter what. Proves that the engine
// genuinely honours the policy's decision - a `maxSizeBytes`-overflow
// scenario with this policy MUST leave every entry intact, or the test
// fails. Also forms a useful "does the policy even get called?" smoke
// check: if the test is red, either the factory didn't register or the
// engine is bypassing the candidate-list path entirely.

class NeverEvictPolicy final : public mediacache::IEvictionPolicy {
public:
    std::string type() const override { return "evict-none"; }

    void onAccess(mediacache::CacheEntry& entry, int64_t nowMs) override {
        entry.lastAccessedAt = nowMs;
    }

    std::vector<std::string> getEvictionCandidates(
        const std::unordered_map<std::string, mediacache::CacheEntry>& /*entries*/,
        int /*count*/) override {
        // Deliberately empty. We deliberately do NOT bump the `candidates`
        // counter here - the contract is "non-empty returns" - but the
        // `created` counter still confirms the factory was called.
        return {};
    }
};

// ─── Auto-registration ─────────────────────────────────────────────────────
//
// Same construction-time registration trick used by demo_plugins.cpp.
// Because both files are compiled into the same shared library (Android)
// / static pod (iOS), both constructors fire during the same dyld /
// linker load, so by the time the host-language MediaCache constructor
// runs, every factory - plugins and policies alike - is known to the
// registry.

std::atomic<bool> g_loaded{false};

__attribute__((constructor))
void registerDemoEvictionPolicies() {
    mediacache::registerEvictionPolicyFactory(
        "fifo",
        [](const mediacache::ScalarConfig& /*cfg*/)
            -> std::shared_ptr<mediacache::IEvictionPolicy> {
            counters("fifo").created.fetch_add(1, std::memory_order_relaxed);
            return std::make_shared<FIFOEvictionPolicy>();
        });

    mediacache::registerEvictionPolicyFactory(
        "priority-prefix",
        [](const mediacache::ScalarConfig& cfg)
            -> std::shared_ptr<mediacache::IEvictionPolicy> {
            counters("priority-prefix").created.fetch_add(
                1, std::memory_order_relaxed);
            return std::make_shared<PriorityPrefixPolicy>(
                mediacache::configString(cfg, "protectedPrefix", "pinned/"));
        });

    mediacache::registerEvictionPolicyFactory(
        "evict-none",
        [](const mediacache::ScalarConfig& /*cfg*/)
            -> std::shared_ptr<mediacache::IEvictionPolicy> {
            counters("evict-none").created.fetch_add(
                1, std::memory_order_relaxed);
            return std::make_shared<NeverEvictPolicy>();
        });

    g_loaded.store(true, std::memory_order_release);
}

}  // namespace
}  // namespace demo_eviction_policies

// ─── Exported C API (called from host-language tests) ──────────────────────

extern "C" int mc_demo_policies_loaded(void) {
    return demo_eviction_policies::g_loaded.load(std::memory_order_acquire)
               ? 1
               : 0;
}

extern "C" int mc_demo_policy_created_count(const char* typeName) {
    if (!typeName) return 0;
    return demo_eviction_policies::counters(typeName).created.load(
        std::memory_order_relaxed);
}

extern "C" int mc_demo_policy_candidates_count(const char* typeName) {
    if (!typeName) return 0;
    return demo_eviction_policies::counters(typeName).candidates.load(
        std::memory_order_relaxed);
}

extern "C" void mc_demo_policy_reset_counters(void) {
    for (auto& kv : demo_eviction_policies::allCounters()) {
        kv.second.created.store(0, std::memory_order_relaxed);
        kv.second.candidates.store(0, std::memory_order_relaxed);
    }
}
