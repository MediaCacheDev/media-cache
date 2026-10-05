// Implementation of the demo cache strategy + counter C API. See
// demo_strategies.h for the contract.
//
// Like demo_plugins.cpp it depends only on the public libmediacache headers
// and is dropped into a tester app's native build target as a single .cpp -
// the same steps a downstream developer takes to ship their own strategy.

#include "demo_strategies.h"

// Same conditional-include pattern as demo_plugins.cpp - see the comment
// there (iOS xcframework vs Android NDK / source build).
#if __has_include(<CMediaCache/mediacache/cache_strategy.h>)
#   include <CMediaCache/mediacache/cache_strategy.h>
#else
#   include <mediacache/cache_strategy.h>
#endif

#include <atomic>
#include <map>
#include <memory>
#include <mutex>
#include <string>

namespace demo_strategies {
namespace {

constexpr const char* kCountedCacheFirst = "counted-cache-first";

// ─── Counters ──────────────────────────────────────────────────────────────
//
// Factories run on whichever thread builds the cache or issues the request;
// `handle()` runs on the `get()` thread. std::map keeps each entry's address
// stable, so a reference taken under the lock stays valid after it.

struct StrategyCounters {
    std::atomic<int> created{0};
    std::atomic<int> handled{0};
};

std::mutex& countersMutex() {
    static std::mutex m;
    return m;
}

std::map<std::string, StrategyCounters>& allCounters() {
    static std::map<std::string, StrategyCounters> c;
    return c;
}

StrategyCounters& counters(const std::string& typeName) {
    std::lock_guard<std::mutex> lock(countersMutex());
    return allCounters()[typeName];
}

// ─── Strategy: counted cache-first ─────────────────────────────────────────
//
// Serves a fresh cached copy, otherwise fetches and stores - unless the
// instance was built with allowNetwork=false, in which case a miss fails.
// The option changes the outcome of an uncached request, so a test can tell
// which configured instance answered it.

class CountedCacheFirst final : public mediacache::ICacheStrategy {
public:
    explicit CountedCacheFirst(bool allowNetwork) : allowNetwork_(allowNetwork) {}

    std::string type() const override { return kCountedCacheFirst; }

    mediacache::GetResult handle(mediacache::StrategyHandler& h) override {
        counters(kCountedCacheFirst).handled.fetch_add(1, std::memory_order_relaxed);
        if (auto hit = h.cacheMatch()) return *hit;
        if (!allowNetwork_) return h.miss("counted-cache-first: network not allowed");
        return h.fetchAndCachePut();
    }

private:
    bool allowNetwork_;
};

// ─── Auto-registration ─────────────────────────────────────────────────────

std::atomic<bool> g_loaded{false};

__attribute__((constructor))
void registerDemoStrategies() {
    mediacache::registerCacheStrategyFactory(
        kCountedCacheFirst,
        [](const mediacache::ScalarConfig& cfg) -> std::shared_ptr<mediacache::ICacheStrategy> {
            counters(kCountedCacheFirst).created.fetch_add(1, std::memory_order_relaxed);
            return std::make_shared<CountedCacheFirst>(
                mediacache::configBool(cfg, "allowNetwork", true));
        });

    g_loaded.store(true, std::memory_order_release);
}

}  // namespace
}  // namespace demo_strategies

// ─── Exported C API (called from host-language tests) ──────────────────────

extern "C" int mc_demo_strategies_loaded(void) {
    return demo_strategies::g_loaded.load(std::memory_order_acquire) ? 1 : 0;
}

extern "C" int mc_demo_strategy_created_count(const char* typeName) {
    if (!typeName) return 0;
    return demo_strategies::counters(typeName).created.load(std::memory_order_relaxed);
}

extern "C" int mc_demo_strategy_handled_count(const char* typeName) {
    if (!typeName) return 0;
    return demo_strategies::counters(typeName).handled.load(std::memory_order_relaxed);
}

extern "C" void mc_demo_strategy_reset_counters(void) {
    std::lock_guard<std::mutex> lock(demo_strategies::countersMutex());
    for (auto& kv : demo_strategies::allCounters()) {
        kv.second.created.store(0, std::memory_order_relaxed);
        kv.second.handled.store(0, std::memory_order_relaxed);
    }
}
