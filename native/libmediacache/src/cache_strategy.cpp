#include <mediacache/cache_strategy.h>
#include <mediacache/log_events.h>

#include <mutex>
#include <unordered_map>

namespace mediacache {

// ─── Type names ────────────────────────────────────────────────────────

bool isBuiltInStrategyType(std::string_view type) {
    return type == CacheStrategy::CacheFirst || type == CacheStrategy::NetworkFirst ||
           type == CacheStrategy::StaleWhileRevalidate || type == CacheStrategy::CacheOnly ||
           type == CacheStrategy::NetworkOnly;
}

StreamingBehaviour builtInStreamingBehaviour(std::string_view type) {
    if (type == CacheStrategy::NetworkFirst) return StreamingBehaviour::NetworkFirst;
    if (type == CacheStrategy::CacheOnly) return StreamingBehaviour::CacheOnly;
    if (type == CacheStrategy::NetworkOnly) return StreamingBehaviour::NetworkOnly;
    return StreamingBehaviour::CacheFirst;
}

const char* strategyTypeFromLegacyInt(int value) {
    switch (value) {
        case 0: return CacheStrategy::CacheFirst;
        case 1: return CacheStrategy::NetworkFirst;
        case 2: return CacheStrategy::StaleWhileRevalidate;
        case 3: return CacheStrategy::CacheOnly;
        case 4: return CacheStrategy::NetworkOnly;
        default: return "";
    }
}

int legacyIntFromStrategyType(std::string_view type) {
    if (type == CacheStrategy::CacheFirst) return 0;
    if (type == CacheStrategy::NetworkFirst) return 1;
    if (type == CacheStrategy::StaleWhileRevalidate) return 2;
    if (type == CacheStrategy::CacheOnly) return 3;
    if (type == CacheStrategy::NetworkOnly) return 4;
    return -1;
}

// ─── Built-ins ─────────────────────────────────────────────────────────

GetResult CacheFirstStrategy::handle(StrategyHandler& h) {
    if (auto hit = h.cacheMatch()) return *hit;
    GetResult net = h.fetchAndCachePut();
    if (!net.error.empty()) {
        // stale-if-error (RFC 5861): the expired or must-revalidate entry
        // skipped above may still serve as a last resort.
        if (auto stale = h.serveStale()) return *stale;
    }
    return net;
}

GetResult NetworkFirstStrategy::handle(StrategyHandler& h) {
    GetResult net = h.fetchAndCachePut(fallbackAfterMs_);
    if (net.error.empty() && net.sizeBytes > 0) return net;
    // A fresh entry always serves; an expired one only within the
    // stale-if-error window.
    if (auto cached = h.serveStale()) return *cached;
    // Out of patience with nothing to fall back to: the download is still
    // running, and it is the only answer there is.
    if (net.errorCode == MC_ERROR_DEADLINE_EXCEEDED) return h.fetchAndCachePut();
    return net;
}

GetResult StaleWhileRevalidateStrategy::handle(StrategyHandler& h) {
    CacheMatchOptions match;
    match.acceptStale = true;
    if (auto hit = h.cacheMatch(match)) {
        if (h.freshness() == Freshness::Stale) h.revalidate();
        return *hit;
    }
    // Too stale (past the SWR window) or missing - a blocking fetch, with the
    // same last-resort rule as cache-first.
    GetResult net = h.fetchAndCachePut();
    if (!net.error.empty()) {
        if (auto stale = h.serveStale()) return *stale;
    }
    return net;
}

GetResult CacheOnlyStrategy::handle(StrategyHandler& h) {
    CacheMatchOptions match;
    match.acceptMustRevalidate = true;
    if (auto hit = h.cacheMatch(match)) return *hit;
    // Parity with the range path ("cache-only: range … not cached") and the JS
    // core's CacheOnlyMissError: SDK handles surface the cause, not a bare null.
    return h.miss("cache-only: \"" + h.key() + "\" is not cached");
}

GetResult NetworkOnlyStrategy::handle(StrategyHandler& h) {
    return h.fetch();
}

namespace {

std::shared_ptr<ICacheStrategy> createBuiltInStrategy(const std::string& type,
                                                      const ScalarConfig& config) {
    if (type == CacheStrategy::CacheFirst) return std::make_shared<CacheFirstStrategy>();
    if (type == CacheStrategy::NetworkFirst) {
        return std::make_shared<NetworkFirstStrategy>(configInt(config, "fallbackAfterMs", -1));
    }
    if (type == CacheStrategy::StaleWhileRevalidate) {
        return std::make_shared<StaleWhileRevalidateStrategy>();
    }
    if (type == CacheStrategy::CacheOnly) return std::make_shared<CacheOnlyStrategy>();
    if (type == CacheStrategy::NetworkOnly) return std::make_shared<NetworkOnlyStrategy>();
    return nullptr;
}

std::shared_ptr<ICacheStrategy> createStrategy(const std::string& type, const ScalarConfig& config) {
    if (auto builtIn = createBuiltInStrategy(type, config)) return builtIn;
    return createCacheStrategyFromFactory(type, config);
}

// ─── Factory registry ──────────────────────────────────────────────────

std::mutex& factoryMutex() {
    static std::mutex m;
    return m;
}

std::unordered_map<std::string, CacheStrategyFactory>& factoryRegistry() {
    static std::unordered_map<std::string, CacheStrategyFactory> registry;
    return registry;
}

}  // namespace

bool registerCacheStrategyFactory(const std::string& type, CacheStrategyFactory factory) {
    // Built-in types are reserved: the type is what entries persist, so a
    // factory claiming one would silently change how every such entry behaves.
    if (type.empty() || !factory || isBuiltInStrategyType(type)) return false;
    std::lock_guard<std::mutex> lock(factoryMutex());
    factoryRegistry()[type] = factory;
    return true;
}

std::shared_ptr<ICacheStrategy> createCacheStrategyFromFactory(const std::string& type,
                                                               const ScalarConfig& config) {
    CacheStrategyFactory factory = nullptr;
    {
        std::lock_guard<std::mutex> lock(factoryMutex());
        auto it = factoryRegistry().find(type);
        if (it == factoryRegistry().end()) return nullptr;
        factory = it->second;
    }
    return factory(config);
}

bool hasCacheStrategyFactory(const std::string& type) {
    std::lock_guard<std::mutex> lock(factoryMutex());
    return factoryRegistry().count(type) > 0;
}

// ─── StrategyRegistry ──────────────────────────────────────────────────

StrategyRegistry::StrategyRegistry(const StrategyDescriptor& cacheLevel,
                                   const std::vector<StrategyDescriptor>& strategies,
                                   log::Logger log)
    : log_(std::move(log)) {
    for (const auto& descriptor : strategies) {
        if (descriptor.type.empty()) continue;
        if (byType_.count(descriptor.type) != 0) {
            MC_WARN(log_, MC_LOG_EVENT_CONFIG_OPTION_DOWNGRADED,
                    log::str(MC_LOG_FIELD_FIELD, "strategies"), log::reason("duplicate-type"),
                    log::code(MC_ERROR_STRATEGY_TYPE_CONFLICT),
                    log::str(MC_LOG_FIELD_MESSAGE, descriptor.type));
            continue;
        }
        auto strategy = createStrategy(descriptor.type, descriptor.config);
        if (!strategy) {
            MC_WARN(log_, MC_LOG_EVENT_CONFIG_OPTION_DOWNGRADED,
                    log::str(MC_LOG_FIELD_FIELD, "strategies"), log::reason("unregistered-type"),
                    log::code(MC_ERROR_UNKNOWN_STRATEGY),
                    log::str(MC_LOG_FIELD_MESSAGE, descriptor.type));
            continue;
        }
        byType_[descriptor.type] = std::move(strategy);
    }

    std::string type = cacheLevel.type.empty() ? CacheStrategy::CacheFirst : cacheLevel.type;
    // A bare type resolves through the list, so `strategy: "wifi-only"` picks
    // up the options configured once in `strategies`. Options given here win.
    if (!cacheLevel.config.empty() && byType_.count(type) != 0) {
        MC_WARN(log_, MC_LOG_EVENT_CONFIG_OPTION_DOWNGRADED,
                log::str(MC_LOG_FIELD_FIELD, "strategies"), log::reason("duplicate-type"),
                log::code(MC_ERROR_STRATEGY_TYPE_CONFLICT), log::str(MC_LOG_FIELD_MESSAGE, type));
    }
    std::shared_ptr<ICacheStrategy> level = cacheLevel.config.empty() ? lookup(type)
                                                                      : createStrategy(type, cacheLevel.config);
    if (!level) {
        MC_WARN(log_, MC_LOG_EVENT_CONFIG_OPTION_DOWNGRADED, log::str(MC_LOG_FIELD_FIELD, "strategy"),
                log::reason("unregistered-type"), log::code(MC_ERROR_UNKNOWN_STRATEGY),
                log::str(MC_LOG_FIELD_MESSAGE, type));
        type = CacheStrategy::CacheFirst;
        level = lookup(type);
    }
    cacheLevelType_ = type;
    cacheLevel_ = level;
    byType_[type] = std::move(level);
}

void StrategyRegistry::setLog(log::Logger log) {
    std::lock_guard<std::mutex> lock(mutex_);
    log_ = std::move(log);
}

std::shared_ptr<ICacheStrategy> StrategyRegistry::lookup(const std::string& type) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = byType_.find(type);
    if (it != byType_.end()) return it->second;
    auto strategy = createStrategy(type, {});
    if (strategy) byType_[type] = strategy;
    return strategy;
}

std::shared_ptr<ICacheStrategy> StrategyRegistry::forRequest(const std::string& type,
                                                             const ScalarConfig& config) {
    if (config.empty()) return lookup(type);
    return createStrategy(type, config);
}

std::shared_ptr<ICacheStrategy> StrategyRegistry::forStoredType(const std::string& type,
                                                                const std::string& cacheKey) {
    if (auto strategy = lookup(type)) return strategy;
    bool firstTime = false;
    log::Logger log;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        firstTime = warnedTypes_.insert(type).second;
        log = log_;
    }
    if (firstTime) {
        MC_WARN(log, MC_LOG_EVENT_STRATEGY_UNREGISTERED, log::str(MC_LOG_FIELD_STRATEGY, type),
                cacheKey.empty() ? log::none() : log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey));
    }
    return cacheLevel_;
}

StreamingBehaviour StrategyRegistry::streamingFor(const std::string& type) {
    if (type.empty()) return cacheLevel_->streaming();
    auto strategy = lookup(type);
    return strategy ? strategy->streaming() : cacheLevel_->streaming();
}

}  // namespace mediacache
