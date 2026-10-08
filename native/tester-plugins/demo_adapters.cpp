// Implementation of the demo custom index adapter + counter C API. See
// demo_adapters.h for the contract.
//
// Mirrors demo_eviction_policies.cpp / demo_plugins.cpp: it depends only on the
// public libmediacache headers (index_adapter.h + scalar_config.h) and is meant
// to be dropped into a tester app's native build target as a single .cpp,
// exercising the exact code path a downstream developer uses to register a
// custom C++ index adapter from their own app (design §11.6).
//
// The file is compiled alongside demo_plugins.cpp + demo_eviction_policies.cpp
// into every tester app's native target, so the __attribute__((constructor))
// dispatch fires all three subsystems' registrations at library-load time.

#include "demo_adapters.h"

// Same conditional-include pattern as demo_plugins.cpp - see the comment there
// for the full rationale (iOS xcframework framework-qualified headers vs Android
// NDK source build). Pulls in `IIndexAdapter` + the factory registry +
// `ScalarConfig` helpers.
#if __has_include(<CMediaCache/mediacache/index_adapter.h>)
#   include <CMediaCache/mediacache/index_adapter.h>
#else
#   include <mediacache/index_adapter.h>
#endif

#include <atomic>
#include <mutex>
#include <optional>
#include <string>
#include <unordered_map>

namespace demo_adapters {
namespace {

// ─── Counters ───────────────────────────────────────────────────────────────
//
// Factory-invocation count is keyed by type name (so new demo adapter types can
// be added without touching the C API); put/get counts are global to the single
// "demo-counting" adapter. All atomic because factory dispatch runs on the host
// thread that called MediaCache(config) while index reads/writes run on the
// core's index/flush paths.

std::atomic<int> g_putCount{0};
std::atomic<int> g_getCount{0};

std::unordered_map<std::string, std::atomic<int>>& createdCounters() {
    static std::unordered_map<std::string, std::atomic<int>> c;
    return c;
}

std::atomic<int>& createdCounter(const std::string& typeName) {
    static std::mutex mu;
    std::lock_guard<std::mutex> lock(mu);
    return createdCounters()[typeName];
}

// ─── Demo adapter: in-memory counting record store ──────────────────────────
//
// Implements the six mandatory tier-1 `IIndexAdapter` methods over an in-memory
// map of opaque record JSON. The core owns serialization, so this stays a dumb
// record store - exactly what a real custom backend (SQLite, an encrypted KV, a
// shared DB) implements. Each method bumps a counter so a host test can prove
// the index routed through here and not the filesystem default.

class DemoCountingIndexAdapter final : public mediacache::IIndexAdapter {
public:
    std::optional<std::string> getEntry(std::string_view cacheKey) override {
        g_getCount.fetch_add(1, std::memory_order_relaxed);
        std::lock_guard<std::mutex> lock(mu_);
        auto it = entries_.find(std::string(cacheKey));
        if (it == entries_.end()) return std::nullopt;
        return it->second;
    }

    void putEntry(std::string_view cacheKey, std::string_view recordJson) override {
        g_putCount.fetch_add(1, std::memory_order_relaxed);
        std::lock_guard<std::mutex> lock(mu_);
        entries_[std::string(cacheKey)] = std::string(recordJson);
    }

    void removeEntry(std::string_view cacheKey) override {
        std::lock_guard<std::mutex> lock(mu_);
        entries_.erase(std::string(cacheKey));
    }

    void iterate(const std::function<void(std::string_view,
                                          std::string_view)>& fn) override {
        std::lock_guard<std::mutex> lock(mu_);
        for (const auto& kv : entries_) fn(kv.first, kv.second);
    }

    std::optional<std::string> getMeta() override {
        std::lock_guard<std::mutex> lock(mu_);
        if (!meta_.has_value()) return std::nullopt;
        return meta_;
    }

    void putMeta(std::string_view json) override {
        std::lock_guard<std::mutex> lock(mu_);
        meta_ = std::string(json);
    }

private:
    std::mutex mu_;
    std::unordered_map<std::string, std::string> entries_;
    std::optional<std::string> meta_;
};

// ─── Auto-registration ──────────────────────────────────────────────────────
//
// Same construction-time registration trick used by demo_plugins.cpp /
// demo_eviction_policies.cpp. Because all three files compile into the same
// shared library (Android) / static pod (iOS), every constructor fires during
// the same dyld / linker load, so by the time the host-language MediaCache
// constructor runs, every factory is known to the registry.

std::atomic<bool> g_loaded{false};

__attribute__((constructor))
void registerDemoAdapters() {
    mediacache::registerIndexAdapterFactory(
        "demo-counting",
        [](const mediacache::ScalarConfig& /*cfg*/)
            -> std::shared_ptr<mediacache::IIndexAdapter> {
            createdCounter("demo-counting").fetch_add(1, std::memory_order_relaxed);
            return std::make_shared<DemoCountingIndexAdapter>();
        });

    g_loaded.store(true, std::memory_order_release);
}

}  // namespace
}  // namespace demo_adapters

// ─── Exported C API (called from host-language tests) ───────────────────────

extern "C" int mc_demo_adapters_loaded(void) {
    return demo_adapters::g_loaded.load(std::memory_order_acquire) ? 1 : 0;
}

extern "C" int mc_demo_adapter_created_count(const char* typeName) {
    if (!typeName) return 0;
    return demo_adapters::createdCounter(typeName).load(std::memory_order_relaxed);
}

extern "C" int mc_demo_adapter_put_count(void) {
    return demo_adapters::g_putCount.load(std::memory_order_relaxed);
}

extern "C" int mc_demo_adapter_get_count(void) {
    return demo_adapters::g_getCount.load(std::memory_order_relaxed);
}

extern "C" void mc_demo_adapter_reset_counters(void) {
    demo_adapters::g_putCount.store(0, std::memory_order_relaxed);
    demo_adapters::g_getCount.store(0, std::memory_order_relaxed);
    for (auto& kv : demo_adapters::createdCounters()) {
        kv.second.store(0, std::memory_order_relaxed);
    }
}
