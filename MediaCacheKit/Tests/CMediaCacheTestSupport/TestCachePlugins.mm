// Test-support plugin factories for MediaCacheKitTests.
//
// Built as a separate SPM target so that it can share the C++ cache_plugin
// factory registry with the vendored libmediacache compiled into CMediaCache.
// When the test binary is linked, both translation units collapse into the
// same registry singleton.

#include <mediacache/cache_plugin.h>

#include <cstring>
#include <mutex>
#include <string>
#include <unordered_map>

#include "include/CMediaCacheTestSupport.h"

namespace {

std::mutex& markerMutex() {
    static std::mutex m;
    return m;
}

// counter map: marker-id → request count
std::unordered_map<std::string, int>& markerCounters() {
    static std::unordered_map<std::string, int> m;
    return m;
}

// last-URL map: marker-id → last URL
std::unordered_map<std::string, std::string>& markerUrls() {
    static std::unordered_map<std::string, std::string> m;
    return m;
}

// ---------- mc-test-marker ----------
class TestMarkerPlugin : public mediacache::CachePlugin {
public:
    explicit TestMarkerPlugin(std::string id) : id_(std::move(id)) {}
    std::string name() const override { return "mc-test-marker"; }

    void requestWillStart(const mediacache::PluginContext& ctx) override {
        std::lock_guard<std::mutex> lock(markerMutex());
        markerCounters()[id_] += 1;
        markerUrls()[id_] = ctx.url;
    }
private:
    std::string id_;
};

// ---------- mc-test-key-rewriter ----------
// Mutates the cacheKey via cacheKeyWillResolve by prepending a prefix taken
// from plugin config.
class TestKeyRewriterPlugin : public mediacache::CachePlugin {
public:
    explicit TestKeyRewriterPlugin(std::string prefix) : prefix_(std::move(prefix)) {}
    std::string name() const override { return "mc-test-key-rewriter"; }

    std::string cacheKeyWillResolve(const mediacache::PluginContext&,
                                    const std::string& key) override {
        return prefix_ + key;
    }
private:
    std::string prefix_;
};

std::string configStringOr(const mediacache::CachePluginConfig& cfg,
                           const std::string& key,
                           std::string fallback) {
    auto it = cfg.find(key);
    if (it == cfg.end()) return fallback;
    if (auto* s = std::get_if<std::string>(&it->second)) return *s;
    return fallback;
}

} // namespace

extern "C" {

void mc_test_register_test_plugins(void) {
    static std::once_flag once;
    std::call_once(once, [] {
        mediacache::registerCachePluginFactory(
            "mc-test-marker",
            [](const mediacache::CachePluginConfig& cfg)
                -> std::shared_ptr<mediacache::CachePlugin> {
                std::string id = configStringOr(cfg, "id", "default");
                return std::make_shared<TestMarkerPlugin>(std::move(id));
            });
        mediacache::registerCachePluginFactory(
            "mc-test-key-rewriter",
            [](const mediacache::CachePluginConfig& cfg)
                -> std::shared_ptr<mediacache::CachePlugin> {
                std::string prefix = configStringOr(cfg, "prefix", "t:");
                return std::make_shared<TestKeyRewriterPlugin>(std::move(prefix));
            });
    });
}

int mc_test_marker_get_request_count(const char* id) {
    if (!id) return 0;
    std::lock_guard<std::mutex> lock(markerMutex());
    auto it = markerCounters().find(id);
    return it == markerCounters().end() ? 0 : it->second;
}

const char* mc_test_marker_last_url(const char* id) {
    if (!id) return nullptr;
    std::lock_guard<std::mutex> lock(markerMutex());
    auto it = markerUrls().find(id);
    if (it == markerUrls().end()) return nullptr;
    return it->second.c_str();
}

void mc_test_marker_reset(void) {
    std::lock_guard<std::mutex> lock(markerMutex());
    markerCounters().clear();
    markerUrls().clear();
}

} // extern "C"
