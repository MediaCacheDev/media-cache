#include <mediacache/cache_plugin.h>
#include <mediacache/factory_registry.h>
#include <mutex>
#include <stdexcept>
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

void CachePluginRegistry::setLog(log::Logger log) {
    log_ = std::move(log);
    for (auto& p : plugins_) {
        if (p) p->attachLog(log_);
    }
}

void CachePluginRegistry::runRequestWillStart(const PluginContext& ctx) {
    for (auto& p : plugins_) {
        if (p) p->requestWillStart(ctx);
    }
}

std::string CachePluginRegistry::runCacheKeyWillResolve(const PluginContext& ctx,
                                                       const std::string& cacheKey) {
    std::string resolved = cacheKey;
    for (auto& p : plugins_) {
        if (!p) continue;
        resolved = p->cacheKeyWillResolve(ctx, resolved);
        if (resolved.empty()) {
            throw std::runtime_error("cache plugin \"" + p->name() + "\" resolved an empty cache key");
        }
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
            reportHookThrow(*p, "cacheWillEvict", cacheKey, e.what());
            return false;
        } catch (...) {
            reportHookThrow(*p, "cacheWillEvict", cacheKey, "unknown exception");
            return false;
        }
    }
    return true;
}

// `name()` is plugin code too; a record about the plugin goes out either way.
static std::string nameOf(const CachePlugin& plugin) noexcept {
    try {
        return plugin.name();
    } catch (...) {
        return {};
    }
}

void CachePluginRegistry::reportHookThrow(CachePlugin& plugin, const char* hook,
                                          const std::string& cacheKey, const char* what) noexcept {
    MC_ERROR(log_, MC_LOG_EVENT_PLUGIN_HOOK_FAILED, log::str(MC_LOG_FIELD_HOOK, hook),
             log::str(MC_LOG_FIELD_PLUGIN, nameOf(plugin)), log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
             log::str(MC_LOG_FIELD_ERROR, what));
}

std::optional<GetResult> CachePluginRegistry::runHandlerDidError(
    const PluginContext& ctx, const std::string& errorMessage) {
    for (auto& p : plugins_) {
        if (!p) continue;
        std::optional<GetResult> res;
        try {
            res = p->handlerDidError(ctx, errorMessage);
        } catch (const std::exception& e) {
            reportHookThrow(*p, "handlerDidError", ctx.cacheKey, e.what());
            continue;
        } catch (...) {
            reportHookThrow(*p, "handlerDidError", ctx.cacheKey, "unknown exception");
            continue;
        }
        if (res) {
            if (res->fromFallback) {
                MC_WARN(log_, MC_LOG_EVENT_PLUGIN_FALLBACK_SERVED, log::str(MC_LOG_FIELD_PLUGIN, nameOf(*p)),
                        log::str(MC_LOG_FIELD_CACHE_KEY, ctx.cacheKey),
                        log::str(MC_LOG_FIELD_FALLBACK_KEY, res->cacheKey),
                        log::str(MC_LOG_FIELD_ERROR, errorMessage));
            }
            return res;
        }
    }
    return std::nullopt;
}

}  // namespace mediacache
