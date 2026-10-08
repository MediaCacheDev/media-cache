#include <mediacache/cache_plugin.h>
#include <mutex>
#include <unordered_map>

namespace mediacache {

// ─── Factory registry (thread-safe) ────────────────────────────────────

namespace {

std::mutex& factoryMutex() {
    static std::mutex m;
    return m;
}

std::unordered_map<std::string, CachePluginFactory>& factoryRegistry() {
    static std::unordered_map<std::string, CachePluginFactory> reg;
    return reg;
}

}  // namespace

void registerCachePluginFactory(const std::string& typeName,
                                CachePluginFactory factory) {
    if (typeName.empty() || !factory) return;
    std::lock_guard<std::mutex> lock(factoryMutex());
    factoryRegistry()[typeName] = factory;
}

std::shared_ptr<CachePlugin> createCachePluginFromFactory(
    const std::string& typeName,
    const ScalarConfig& config) {
    CachePluginFactory f = nullptr;
    {
        std::lock_guard<std::mutex> lock(factoryMutex());
        auto it = factoryRegistry().find(typeName);
        if (it == factoryRegistry().end()) return nullptr;
        f = it->second;
    }
    return f ? f(config) : nullptr;
}

bool hasCachePluginFactory(const std::string& typeName) {
    std::lock_guard<std::mutex> lock(factoryMutex());
    return factoryRegistry().count(typeName) > 0;
}

// ─── Registry dispatcher ───────────────────────────────────────────────

void CachePluginRegistry::runRequestWillStart(const PluginContext& ctx) {
    for (auto& p : plugins_) {
        if (p) p->requestWillStart(ctx);
    }
}

std::string CachePluginRegistry::runCacheKeyWillResolve(const PluginContext& ctx,
                                                       const std::string& cacheKey) {
    std::string resolved = cacheKey;
    for (auto& p : plugins_) {
        if (p) resolved = p->cacheKeyWillResolve(ctx, resolved);
    }
    return resolved;
}

void CachePluginRegistry::runCacheWillRead(const PluginContext& ctx,
                                           const std::string& filePath) {
    for (auto& p : plugins_) {
        if (p) p->cacheWillRead(ctx, filePath);
    }
}

void CachePluginRegistry::runCacheWillWrite(const PluginContext& ctx,
                                            const std::string& filePath) {
    for (auto& p : plugins_) {
        if (p) p->cacheWillWrite(ctx, filePath);
    }
}

bool CachePluginRegistry::runCacheWillEvict(const PluginContext& ctx,
                                            const std::string& cacheKey) {
    for (auto& p : plugins_) {
        if (!p) continue;
        if (!p->cacheWillEvict(ctx, cacheKey)) return false;
    }
    return true;
}

std::optional<GetResult> CachePluginRegistry::runHandlerDidError(
    const PluginContext& ctx, const std::string& errorMessage) {
    for (auto& p : plugins_) {
        if (!p) continue;
        if (auto res = p->handlerDidError(ctx, errorMessage)) {
            return res;
        }
    }
    return std::nullopt;
}

}  // namespace mediacache
