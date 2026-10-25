// Implementation of the four demo plugins + counter C API. See
// demo_plugins.h for the contract.
//
// This file intentionally stands alone - it only depends on the public
// libmediacache headers (cache_plugin.h, eviction_policy.h for the scalar
// config helpers). It is meant to be dropped into a tester app's native
// build target with a single `.cpp` line.

#include "demo_plugins.h"

// The public C++ plugin-author headers live in different places
// depending on how MediaCacheKit is consumed:
//
//   • iOS / macOS (CMediaCache.xcframework):
//         CMediaCache.framework/Headers/mediacache/*.h
//         reachable as  #include <CMediaCache/mediacache/…>
//
//   • Android NDK + libmediacache unit tests (source build):
//         libmediacache/include/mediacache/*.h
//         reachable as  #include <mediacache/…>
//
// __has_include (C++17) picks the right form at preprocess time so the
// same .cpp compiles unchanged on both platforms - this is the shape
// downstream plugin authors will copy when their own plugin .cpp needs
// to support both targets.
#if __has_include(<CMediaCache/mediacache/cache_plugin.h>)
#   include <CMediaCache/mediacache/cache_plugin.h>
#   include <CMediaCache/mediacache/eviction_policy.h>
#else
#   include <mediacache/cache_plugin.h>
#   include <mediacache/eviction_policy.h>
#endif

#include <atomic>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <memory>
#include <stdexcept>
#include <string>

namespace demo_plugins {
namespace {

// ─── Shared counters (accessed via the C API at the bottom) ────────────────
//
// Six named hooks, one atomic<int> each. atomic<int> because hook dispatch
// happens on the engine's download thread while the test-op code may read
// the counters from the UI / main thread.

struct Counters {
    std::atomic<int> requestWillStart{0};
    std::atomic<int> cacheKeyWillResolve{0};
    std::atomic<int> cacheWillRead{0};
    std::atomic<int> cacheWillWrite{0};
    std::atomic<int> cacheWillEvict{0};
    std::atomic<int> handlerDidError{0};
};

Counters& counters() {
    static Counters c;
    return c;
}

// ─── Plugin 1: Size guard ──────────────────────────────────────────────────
//
// Rejects a download larger than `maxBytes` from cacheWillWrite: the get
// fails and nothing is cached, so the next get fetches again. It goes by
// `ctx.sizeBytes` rather than the file, so it works on any storage adapter,
// including one that keeps no files. C++ byte hooks observe or reject; they
// never modify the stored body. (At-rest encryption belongs in a storage
// adapter, not here.)

class SizeGuardPlugin final : public mediacache::CachePlugin {
public:
    explicit SizeGuardPlugin(int64_t maxBytes) : maxBytes_(maxBytes) {}

    std::string name() const override { return "size-guard"; }

    void cacheWillWrite(const mediacache::PluginContext& ctx,
                        const std::string& /*filePath*/) override {
        if (ctx.sizeBytes > maxBytes_) {
            throw std::runtime_error("size-guard: " + std::to_string(ctx.sizeBytes) +
                                     " bytes exceeds maxBytes " + std::to_string(maxBytes_));
        }
    }

private:
    int64_t maxBytes_;
};

// ─── Plugin 2: Hook counter ────────────────────────────────────────────────
//
// Records every hook firing but is otherwise a no-op (all hooks chain through
// unchanged, eviction is allowed, no error recovery). Registered separately
// so a test can construct a cache with *only* the counter and observe which
// hooks the engine actually fires for a given scenario.

class HookCounterPlugin final : public mediacache::CachePlugin {
public:
    std::string name() const override { return "hook-counter"; }

    void requestWillStart(const mediacache::PluginContext& /*ctx*/) override {
        counters().requestWillStart.fetch_add(1, std::memory_order_relaxed);
    }

    std::string cacheKeyWillResolve(const mediacache::PluginContext& /*ctx*/,
                                    const std::string& cacheKey) override {
        counters().cacheKeyWillResolve.fetch_add(1, std::memory_order_relaxed);
        return cacheKey;
    }

    void cacheWillRead(const mediacache::PluginContext& /*ctx*/,
                       const std::string& /*filePath*/) override {
        counters().cacheWillRead.fetch_add(1, std::memory_order_relaxed);
    }

    void cacheWillWrite(const mediacache::PluginContext& /*ctx*/,
                        const std::string& /*filePath*/) override {
        counters().cacheWillWrite.fetch_add(1, std::memory_order_relaxed);
    }

    bool cacheWillEvict(const mediacache::PluginContext& /*ctx*/,
                        const std::string& /*cacheKey*/) override {
        counters().cacheWillEvict.fetch_add(1, std::memory_order_relaxed);
        return true;  // counter is observational; never vetoes
    }

    std::optional<mediacache::GetResult> handlerDidError(
        const mediacache::PluginContext& /*ctx*/,
        const std::string& /*errorMessage*/) override {
        counters().handlerDidError.fetch_add(1, std::memory_order_relaxed);
        return std::nullopt;  // don't recover; let the error propagate
    }
};

// ─── Plugin 3: Cache-key prefix rewriter ───────────────────────────────────
//
// Prepends a configured prefix to every cache key. Tests assert that the
// cache can be queried by the rewritten key (`has(prefix + normalized)`) and
// that the un-prefixed lookup misses.

class KeyPrefixPlugin final : public mediacache::CachePlugin {
public:
    explicit KeyPrefixPlugin(std::string prefix) : prefix_(std::move(prefix)) {}

    std::string name() const override { return "key-prefix"; }

    std::string cacheKeyWillResolve(const mediacache::PluginContext& /*ctx*/,
                                    const std::string& cacheKey) override {
        return prefix_ + cacheKey;
    }

private:
    std::string prefix_;
};

// ─── Plugin 4: Eviction veto ───────────────────────────────────────────────
//
// Vetoes eviction of any key that starts with a configured prefix. Mirrors
// the real-world "pin this asset" use case - far cleaner than adding a
// dedicated `isPinned` flag to the cache schema.

class EvictionVetoPlugin final : public mediacache::CachePlugin {
public:
    explicit EvictionVetoPlugin(std::string protectedPrefix)
        : protectedPrefix_(std::move(protectedPrefix)) {}

    std::string name() const override { return "evict-veto"; }

    bool cacheWillEvict(const mediacache::PluginContext& /*ctx*/,
                        const std::string& cacheKey) override {
        if (protectedPrefix_.empty()) return true;
        if (cacheKey.size() < protectedPrefix_.size()) return true;
        return cacheKey.compare(0, protectedPrefix_.size(), protectedPrefix_) != 0;
    }

private:
    std::string protectedPrefix_;
};

// ─── Auto-registration ─────────────────────────────────────────────────────
//
// `__attribute__((constructor))` fires at library-load time on both macOS /
// iOS (dyld) and Android (linker). The tester app's CMakeLists / Podspec /
// Package.swift compiles this .cpp into the app binary (or a sibling .so /
// .dylib linked to the same address space as libmediacache), so by the time
// the host-language MediaCache.init() call runs, the factory registry
// already knows how to create all four plugin types.

std::atomic<bool> g_loaded{false};

__attribute__((constructor))
void registerDemoPlugins() {
    mediacache::registerCachePluginFactory(
        "size-guard",
        [](const mediacache::ScalarConfig& cfg)
            -> std::shared_ptr<mediacache::CachePlugin> {
            return std::make_shared<SizeGuardPlugin>(
                mediacache::configInt(cfg, "maxBytes", 1024 * 1024));
        });

    mediacache::registerCachePluginFactory(
        "hook-counter",
        [](const mediacache::ScalarConfig& /*cfg*/)
            -> std::shared_ptr<mediacache::CachePlugin> {
            return std::make_shared<HookCounterPlugin>();
        });

    mediacache::registerCachePluginFactory(
        "key-prefix",
        [](const mediacache::ScalarConfig& cfg)
            -> std::shared_ptr<mediacache::CachePlugin> {
            return std::make_shared<KeyPrefixPlugin>(
                mediacache::configString(cfg, "prefix", "p/"));
        });

    mediacache::registerCachePluginFactory(
        "evict-veto",
        [](const mediacache::ScalarConfig& cfg)
            -> std::shared_ptr<mediacache::CachePlugin> {
            return std::make_shared<EvictionVetoPlugin>(
                mediacache::configString(cfg, "protectedPrefix", "pinned/"));
        });

    g_loaded.store(true, std::memory_order_release);
}

}  // namespace
}  // namespace demo_plugins

// ─── Exported C API (called from host-language tests) ──────────────────────

extern "C" int mc_demo_get_counter(const char* hookName) {
    if (!hookName) return 0;
    auto& c = demo_plugins::counters();
    if (std::strcmp(hookName, "requestWillStart") == 0)
        return c.requestWillStart.load(std::memory_order_relaxed);
    if (std::strcmp(hookName, "cacheKeyWillResolve") == 0)
        return c.cacheKeyWillResolve.load(std::memory_order_relaxed);
    if (std::strcmp(hookName, "cacheWillRead") == 0)
        return c.cacheWillRead.load(std::memory_order_relaxed);
    if (std::strcmp(hookName, "cacheWillWrite") == 0)
        return c.cacheWillWrite.load(std::memory_order_relaxed);
    if (std::strcmp(hookName, "cacheWillEvict") == 0)
        return c.cacheWillEvict.load(std::memory_order_relaxed);
    if (std::strcmp(hookName, "handlerDidError") == 0)
        return c.handlerDidError.load(std::memory_order_relaxed);
    return 0;
}

extern "C" void mc_demo_reset_counters(void) {
    auto& c = demo_plugins::counters();
    c.requestWillStart.store(0, std::memory_order_relaxed);
    c.cacheKeyWillResolve.store(0, std::memory_order_relaxed);
    c.cacheWillRead.store(0, std::memory_order_relaxed);
    c.cacheWillWrite.store(0, std::memory_order_relaxed);
    c.cacheWillEvict.store(0, std::memory_order_relaxed);
    c.handlerDidError.store(0, std::memory_order_relaxed);
}

extern "C" int mc_demo_plugins_loaded(void) {
    return demo_plugins::g_loaded.load(std::memory_order_acquire) ? 1 : 0;
}
