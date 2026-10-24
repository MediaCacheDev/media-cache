#include <mediacache/cache_plugin.h>
#include <mediacache/factory_registry.h>
#include <mutex>
#include <unordered_map>

namespace mediacache {

// ─── Factory registry ──────────────────────────────────────────────────

FactoryRegistry<CachePlugin>& cachePluginFactories() {
    static auto* registry = new FactoryRegistry<CachePlugin>("cache-plugin");
    return *registry;
}

void registerCachePluginFactory(const std::string& typeName,
                                CachePluginFactory factory) {
    if (factory != nullptr) cachePluginFactories().add(typeName, factory);
}

std::shared_ptr<CachePlugin> createCachePluginFromFactory(
    const std::string& typeName,
    const ScalarConfig& config) {
    return cachePluginFactories().create(typeName, config);
}

bool hasCachePluginFactory(const std::string& typeName) {
    return cachePluginFactories().has(typeName);
}

bool unregisterCachePluginFactory(const std::string& typeName) {
    return cachePluginFactories().remove(typeName);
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
        try {
            if (!p->cacheWillEvict(ctx, cacheKey)) return false;
        } catch (const std::exception& e) {
            reportEvictHookThrow(*p, cacheKey, e.what());
            return false;
        } catch (...) {
            reportEvictHookThrow(*p, cacheKey, "unknown exception");
            return false;
        }
    }
    return true;
}

void CachePluginRegistry::reportEvictHookThrow(CachePlugin& plugin, const std::string& cacheKey,
                                               const char* what) noexcept {
    std::string name;
    try {
        name = plugin.name();
    } catch (...) {
        // `name()` is plugin code too. The veto stands either way.
    }
    MC_ERROR(log_, MC_LOG_EVENT_PLUGIN_HOOK_FAILED, log::str(MC_LOG_FIELD_HOOK, "cacheWillEvict"),
             log::str(MC_LOG_FIELD_PLUGIN, name), log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
             log::str(MC_LOG_FIELD_ERROR, what));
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
