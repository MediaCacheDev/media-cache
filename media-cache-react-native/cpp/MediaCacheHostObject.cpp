#include "MediaCacheHostObject.h"
#include <mediacache/event_emitter.h>
#include <mediacache/cache_index.h>
#include <mediacache/metrics_collector.h>
#include <mediacache/cache_sync.h>

namespace mediacachern {

using namespace facebook;

MediaCacheHostObject::MediaCacheHostObject(mediacache::MediaCacheConfig config)
    : cache_(config) {}

MediaCacheHostObject::~MediaCacheHostObject() {
    {
        std::lock_guard<std::mutex> lock(sessionMutex_);
        sessions_.clear();
    }
    {
        std::lock_guard<std::mutex> lock(listenerMutex_);
        for (auto& [id, unsub] : unsubscribers_) {
            unsub();
        }
        unsubscribers_.clear();
    }
}

std::vector<jsi::PropNameID> MediaCacheHostObject::getPropertyNames(jsi::Runtime& rt) {
    std::vector<jsi::PropNameID> names;
    names.push_back(jsi::PropNameID::forAscii(rt, "get"));
    names.push_back(jsi::PropNameID::forAscii(rt, "has"));
    names.push_back(jsi::PropNameID::forAscii(rt, "invalidate"));
    names.push_back(jsi::PropNameID::forAscii(rt, "invalidateByTag"));
    names.push_back(jsi::PropNameID::forAscii(rt, "clear"));
    names.push_back(jsi::PropNameID::forAscii(rt, "stats"));
    names.push_back(jsi::PropNameID::forAscii(rt, "metrics"));
    names.push_back(jsi::PropNameID::forAscii(rt, "resetMetrics"));
    names.push_back(jsi::PropNameID::forAscii(rt, "listAll"));
    names.push_back(jsi::PropNameID::forAscii(rt, "sync"));
    names.push_back(jsi::PropNameID::forAscii(rt, "cancelDownload"));
    names.push_back(jsi::PropNameID::forAscii(rt, "cancelAllDownloads"));
    names.push_back(jsi::PropNameID::forAscii(rt, "createVideoSource"));
    names.push_back(jsi::PropNameID::forAscii(rt, "on"));
    names.push_back(jsi::PropNameID::forAscii(rt, "removeListener"));
    names.push_back(jsi::PropNameID::forAscii(rt, "destroy"));
    names.push_back(jsi::PropNameID::forAscii(rt, "createStreamingSession"));
    names.push_back(jsi::PropNameID::forAscii(rt, "destroyStreamingSession"));
    names.push_back(jsi::PropNameID::forAscii(rt, "getBufferedRanges"));
    names.push_back(jsi::PropNameID::forAscii(rt, "getTotalSize"));
    names.push_back(jsi::PropNameID::forAscii(rt, "requestRange"));
    names.push_back(jsi::PropNameID::forAscii(rt, "sessionPlayerIdle"));
    return names;
}

jsi::Value MediaCacheHostObject::get(jsi::Runtime& rt, const jsi::PropNameID& name) {
    auto prop = name.utf8(rt);

    if (prop == "get") return makeGetFunction(rt);
    if (prop == "has") return makeHasFunction(rt);
    if (prop == "invalidate") return makeInvalidateFunction(rt);
    if (prop == "invalidateByTag") return makeInvalidateByTagFunction(rt);
    if (prop == "clear") return makeClearFunction(rt);
    if (prop == "stats") return makeStatsFunction(rt);
    if (prop == "metrics") return makeMetricsFunction(rt);
    if (prop == "resetMetrics") return makeResetMetricsFunction(rt);
    if (prop == "listAll") return makeListAllFunction(rt);
    if (prop == "sync") return makeSyncFunction(rt);
    if (prop == "cancelDownload") return makeCancelDownloadFunction(rt);
    if (prop == "cancelAllDownloads") return makeCancelAllDownloadsFunction(rt);
    if (prop == "createVideoSource") return makeCreateVideoSourceFunction(rt);
    if (prop == "on") return makeOnFunction(rt);
    if (prop == "removeListener") return makeRemoveListenerFunction(rt);
    if (prop == "destroy") return makeDestroyFunction(rt);
    if (prop == "createStreamingSession") return makeCreateStreamingSessionFunction(rt);
    if (prop == "destroyStreamingSession") return makeDestroyStreamingSessionFunction(rt);
    if (prop == "getBufferedRanges") return makeGetBufferedRangesFunction(rt);
    if (prop == "getTotalSize") return makeGetTotalSizeFunction(rt);
    if (prop == "requestRange") return makeRequestRangeFunction(rt);
    if (prop == "sessionPlayerIdle") return makeSessionPlayerIdleFunction(rt);

    return jsi::Value::undefined();
}

// get(url: string, strategy: number, ttl: number) -> { uri, fromCache, sizeBytes, key }
jsi::Value MediaCacheHostObject::makeGetFunction(jsi::Runtime& rt) {
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "get"), 3,
        [this](jsi::Runtime& rt, const jsi::Value& thisVal,
               const jsi::Value* args, size_t count) -> jsi::Value {
            auto url = args[0].asString(rt).utf8(rt);
            int strategy = count > 1 ? static_cast<int>(args[1].asNumber()) : 0;
            int64_t ttl = count > 2 ? static_cast<int64_t>(args[2].asNumber()) : 0;

            mediacache::GetOptions opts;
            opts.strategy = static_cast<mediacache::CacheStrategy>(strategy);
            opts.ttl = ttl;

            auto result = cache_.get(url, opts);

            jsi::Object obj(rt);
            obj.setProperty(rt, "uri", jsi::String::createFromUtf8(rt, result.uri));
            obj.setProperty(rt, "fromCache", jsi::Value(result.fromCache));
            obj.setProperty(rt, "sizeBytes", jsi::Value(static_cast<double>(result.sizeBytes)));
            obj.setProperty(rt, "key", jsi::String::createFromUtf8(rt, result.key));
            return obj;
        });
}

// has(key: string) -> boolean
jsi::Value MediaCacheHostObject::makeHasFunction(jsi::Runtime& rt) {
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "has"), 1,
        [this](jsi::Runtime& rt, const jsi::Value&,
               const jsi::Value* args, size_t) -> jsi::Value {
            auto key = args[0].asString(rt).utf8(rt);
            return jsi::Value(cache_.has(key));
        });
}

// invalidate(key: string) -> void
jsi::Value MediaCacheHostObject::makeInvalidateFunction(jsi::Runtime& rt) {
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "invalidate"), 1,
        [this](jsi::Runtime& rt, const jsi::Value&,
               const jsi::Value* args, size_t) -> jsi::Value {
            auto key = args[0].asString(rt).utf8(rt);
            cache_.invalidate(key);
            return jsi::Value::undefined();
        });
}

// invalidateByTag(tag: string) -> number
jsi::Value MediaCacheHostObject::makeInvalidateByTagFunction(jsi::Runtime& rt) {
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "invalidateByTag"), 1,
        [this](jsi::Runtime& rt, const jsi::Value&,
               const jsi::Value* args, size_t) -> jsi::Value {
            auto tag = args[0].asString(rt).utf8(rt);
            int count = cache_.invalidateByTag(tag);
            return jsi::Value(count);
        });
}

// clear() -> void
jsi::Value MediaCacheHostObject::makeClearFunction(jsi::Runtime& rt) {
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "clear"), 0,
        [this](jsi::Runtime&, const jsi::Value&,
               const jsi::Value*, size_t) -> jsi::Value {
            cache_.clear();
            return jsi::Value::undefined();
        });
}

// stats() -> { totalSize, maxSize, entryCount, usagePercent, activeDownloads, queuedDownloads }
jsi::Value MediaCacheHostObject::makeStatsFunction(jsi::Runtime& rt) {
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "stats"), 0,
        [this](jsi::Runtime& rt, const jsi::Value&,
               const jsi::Value*, size_t) -> jsi::Value {
            auto s = cache_.stats();
            jsi::Object obj(rt);
            obj.setProperty(rt, "totalSize", jsi::Value(static_cast<double>(s.totalSize)));
            obj.setProperty(rt, "maxSize", jsi::Value(static_cast<double>(s.maxSize)));
            obj.setProperty(rt, "entryCount", jsi::Value(s.entryCount));
            obj.setProperty(rt, "usagePercent", jsi::Value(s.usagePercent));
            obj.setProperty(rt, "activeDownloads", jsi::Value(s.activeDownloads));
            obj.setProperty(rt, "queuedDownloads", jsi::Value(s.queuedDownloads));
            return obj;
        });
}

// metrics() -> CacheMetrics
jsi::Value MediaCacheHostObject::makeMetricsFunction(jsi::Runtime& rt) {
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "metrics"), 0,
        [this](jsi::Runtime& rt, const jsi::Value&,
               const jsi::Value*, size_t) -> jsi::Value {
            auto m = cache_.getMetrics();
            jsi::Object obj(rt);
            obj.setProperty(rt, "totalRequests", jsi::Value(static_cast<double>(m.totalRequests)));
            obj.setProperty(rt, "cacheHits", jsi::Value(static_cast<double>(m.cacheHits)));
            obj.setProperty(rt, "cacheMisses", jsi::Value(static_cast<double>(m.cacheMisses)));
            obj.setProperty(rt, "hitRate", jsi::Value(m.hitRate));
            obj.setProperty(rt, "totalBytesDownloaded", jsi::Value(static_cast<double>(m.totalBytesDownloaded)));
            obj.setProperty(rt, "bandwidthSaved", jsi::Value(static_cast<double>(m.bandwidthSaved)));
            obj.setProperty(rt, "avgCacheLatencyMs", jsi::Value(m.avgCacheLatencyMs));
            obj.setProperty(rt, "avgNetworkLatencyMs", jsi::Value(m.avgNetworkLatencyMs));
            obj.setProperty(rt, "totalErrors", jsi::Value(static_cast<double>(m.totalErrors)));
            obj.setProperty(rt, "failedDownloads", jsi::Value(static_cast<double>(m.failedDownloads)));
            return obj;
        });
}

// resetMetrics() -> void
jsi::Value MediaCacheHostObject::makeResetMetricsFunction(jsi::Runtime& rt) {
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "resetMetrics"), 0,
        [this](jsi::Runtime&, const jsi::Value&,
               const jsi::Value*, size_t) -> jsi::Value {
            cache_.resetMetrics();
            return jsi::Value::undefined();
        });
}

// listAll() -> Array<CacheEntry>
jsi::Value MediaCacheHostObject::makeListAllFunction(jsi::Runtime& rt) {
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "listAll"), 0,
        [this](jsi::Runtime& rt, const jsi::Value&,
               const jsi::Value*, size_t) -> jsi::Value {
            auto entries = cache_.listAll();
            jsi::Array arr(rt, entries.size());

            for (size_t i = 0; i < entries.size(); i++) {
                const auto& e = entries[i];
                jsi::Object obj(rt);
                obj.setProperty(rt, "key", jsi::String::createFromUtf8(rt, e.key));
                obj.setProperty(rt, "url", jsi::String::createFromUtf8(rt, e.url));
                obj.setProperty(rt, "totalSize", jsi::Value(static_cast<double>(e.totalSize)));
                obj.setProperty(rt, "cachedBytes", jsi::Value(static_cast<double>(e.cachedBytes)));
                obj.setProperty(rt, "complete", jsi::Value(e.complete));
                obj.setProperty(rt, "createdAt", jsi::Value(static_cast<double>(e.createdAt)));
                obj.setProperty(rt, "lastAccessedAt", jsi::Value(static_cast<double>(e.lastAccessedAt)));
                obj.setProperty(rt, "expiresAt", jsi::Value(static_cast<double>(e.expiresAt)));
                arr.setValueAtIndex(rt, i, std::move(obj));
            }

            return arr;
        });
}

// sync(removeOrphans: boolean) -> { orphanedEntries, orphanedFiles, removedFiles }
jsi::Value MediaCacheHostObject::makeSyncFunction(jsi::Runtime& rt) {
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "sync"), 1,
        [this](jsi::Runtime& rt, const jsi::Value&,
               const jsi::Value* args, size_t count) -> jsi::Value {
            bool removeOrphans = count > 0 ? args[0].getBool() : true;
            auto result = cache_.sync(removeOrphans);

            jsi::Object obj(rt);
            obj.setProperty(rt, "orphanedEntries",
                            jsi::Value(static_cast<int>(result.orphanedEntries.size())));
            obj.setProperty(rt, "orphanedFiles",
                            jsi::Value(static_cast<int>(result.orphanedFiles.size())));
            obj.setProperty(rt, "removedFiles", jsi::Value(result.removedOrphanedFiles));
            return obj;
        });
}

// cancelDownload(key: string) -> void
jsi::Value MediaCacheHostObject::makeCancelDownloadFunction(jsi::Runtime& rt) {
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "cancelDownload"), 1,
        [this](jsi::Runtime& rt, const jsi::Value&,
               const jsi::Value* args, size_t) -> jsi::Value {
            auto key = args[0].asString(rt).utf8(rt);
            cache_.cancelDownload(key);
            return jsi::Value::undefined();
        });
}

// cancelAllDownloads() -> void
jsi::Value MediaCacheHostObject::makeCancelAllDownloadsFunction(jsi::Runtime& rt) {
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "cancelAllDownloads"), 0,
        [this](jsi::Runtime&, const jsi::Value&,
               const jsi::Value*, size_t) -> jsi::Value {
            cache_.cancelAllDownloads();
            return jsi::Value::undefined();
        });
}

// createVideoSource(key: string, url: string) -> { uri, type }
jsi::Value MediaCacheHostObject::makeCreateVideoSourceFunction(jsi::Runtime& rt) {
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "createVideoSource"), 2,
        [this](jsi::Runtime& rt, const jsi::Value&,
               const jsi::Value* args, size_t) -> jsi::Value {
            auto key = args[0].asString(rt).utf8(rt);
            auto url = args[1].asString(rt).utf8(rt);

            mediacache::GetOptions opts;
            opts.cacheKey = key;
            auto result = cache_.get(url, opts);

            jsi::Object obj(rt);
            obj.setProperty(rt, "uri", jsi::String::createFromUtf8(rt, result.uri));
            if (!result.uri.empty()) {
                auto ext = result.uri.substr(result.uri.find_last_of('.') + 1);
                if (ext == "mp4" || ext == "m4v") {
                    obj.setProperty(rt, "type", jsi::String::createFromUtf8(rt, "video/mp4"));
                } else if (ext == "webm") {
                    obj.setProperty(rt, "type", jsi::String::createFromUtf8(rt, "video/webm"));
                }
            }
            return obj;
        });
}

// on(eventType: number, callback: (event) => void) -> listenerId: number
jsi::Value MediaCacheHostObject::makeOnFunction(jsi::Runtime& rt) {
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "on"), 2,
        [this](jsi::Runtime& rt, const jsi::Value&,
               const jsi::Value* args, size_t) -> jsi::Value {
            int eventTypeInt = static_cast<int>(args[0].asNumber());
            auto eventType = static_cast<mediacache::EventType>(eventTypeInt);

            auto callback = std::make_shared<jsi::Function>(
                args[1].asObject(rt).asFunction(rt));
            auto rtPtr = &rt;

            int listenerId;
            {
                std::lock_guard<std::mutex> lock(listenerMutex_);
                listenerId = nextListenerId_++;
            }

            auto unsub = cache_.on(eventType,
                [rtPtr, callback, listenerId](const mediacache::CacheEvent& event) {
                    auto& runtime = *rtPtr;
                    jsi::Object eventObj(runtime);
                    eventObj.setProperty(runtime, "type", jsi::Value(static_cast<int>(event.type)));
                    eventObj.setProperty(runtime, "key",
                        jsi::String::createFromUtf8(runtime, event.key));
                    eventObj.setProperty(runtime, "sizeBytes",
                        jsi::Value(static_cast<double>(event.sizeBytes)));
                    eventObj.setProperty(runtime, "percent", jsi::Value(event.percent));
                    callback->call(runtime, std::move(eventObj));
                });

            {
                std::lock_guard<std::mutex> lock(listenerMutex_);
                unsubscribers_[listenerId] = std::move(unsub);
            }

            return jsi::Value(listenerId);
        });
}

// removeListener(id: number) -> void
jsi::Value MediaCacheHostObject::makeRemoveListenerFunction(jsi::Runtime& rt) {
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "removeListener"), 1,
        [this](jsi::Runtime& rt, const jsi::Value&,
               const jsi::Value* args, size_t) -> jsi::Value {
            int id = static_cast<int>(args[0].asNumber());
            std::lock_guard<std::mutex> lock(listenerMutex_);
            auto it = unsubscribers_.find(id);
            if (it != unsubscribers_.end()) {
                it->second();
                unsubscribers_.erase(it);
            }
            return jsi::Value::undefined();
        });
}

// createStreamingSession(key, url, prefetchStrategy) -> sessionId
jsi::Value MediaCacheHostObject::makeCreateStreamingSessionFunction(jsi::Runtime& rt) {
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "createStreamingSession"), 3,
        [this](jsi::Runtime& rt, const jsi::Value&,
               const jsi::Value* args, size_t) -> jsi::Value {
            auto key = args[0].asString(rt).utf8(rt);
            auto url = args[1].asString(rt).utf8(rt);
            int strategy = static_cast<int>(args[2].asNumber());

            mediacache::StreamingConfig config;
            config.prefetchStrategy = (strategy == 1)
                ? mediacache::PrefetchStrategy::Full
                : mediacache::PrefetchStrategy::Progressive;

            auto session = cache_.createStreamingSession(key, url, config);

            std::lock_guard<std::mutex> lock(sessionMutex_);
            int id = nextSessionId_++;
            sessions_[id] = std::move(session);
            return jsi::Value(id);
        });
}

// destroyStreamingSession(sessionId) -> void
jsi::Value MediaCacheHostObject::makeDestroyStreamingSessionFunction(jsi::Runtime& rt) {
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "destroyStreamingSession"), 1,
        [this](jsi::Runtime&, const jsi::Value&,
               const jsi::Value* args, size_t) -> jsi::Value {
            int id = static_cast<int>(args[0].asNumber());
            std::lock_guard<std::mutex> lock(sessionMutex_);
            sessions_.erase(id);
            return jsi::Value::undefined();
        });
}

// getBufferedRanges(key) -> Array<{start, end}>
jsi::Value MediaCacheHostObject::makeGetBufferedRangesFunction(jsi::Runtime& rt) {
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "getBufferedRanges"), 1,
        [this](jsi::Runtime& rt, const jsi::Value&,
               const jsi::Value* args, size_t) -> jsi::Value {
            auto key = args[0].asString(rt).utf8(rt);
            auto ranges = cache_.getBufferedRanges(key);

            jsi::Array arr(rt, ranges.size());
            for (size_t i = 0; i < ranges.size(); i++) {
                jsi::Object obj(rt);
                obj.setProperty(rt, "start", jsi::Value(static_cast<double>(ranges[i].start)));
                obj.setProperty(rt, "end", jsi::Value(static_cast<double>(ranges[i].end)));
                arr.setValueAtIndex(rt, i, std::move(obj));
            }
            return arr;
        });
}

// getTotalSize(key) -> number
jsi::Value MediaCacheHostObject::makeGetTotalSizeFunction(jsi::Runtime& rt) {
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "getTotalSize"), 1,
        [this](jsi::Runtime& rt, const jsi::Value&,
               const jsi::Value* args, size_t) -> jsi::Value {
            auto key = args[0].asString(rt).utf8(rt);
            auto entry = cache_.getMetadata(key);
            if (!entry.has_value()) return jsi::Value(-1);
            return jsi::Value(static_cast<double>(entry->totalSize));
        });
}

// requestRange(sessionId, start, end) -> void
jsi::Value MediaCacheHostObject::makeRequestRangeFunction(jsi::Runtime& rt) {
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "requestRange"), 3,
        [this](jsi::Runtime&, const jsi::Value&,
               const jsi::Value* args, size_t) -> jsi::Value {
            int id = static_cast<int>(args[0].asNumber());
            int64_t start = static_cast<int64_t>(args[1].asNumber());
            int64_t end = static_cast<int64_t>(args[2].asNumber());

            std::lock_guard<std::mutex> lock(sessionMutex_);
            auto it = sessions_.find(id);
            if (it != sessions_.end()) {
                it->second->requestRange(start, end);
            }
            return jsi::Value::undefined();
        });
}

// sessionPlayerIdle(sessionId) -> void
jsi::Value MediaCacheHostObject::makeSessionPlayerIdleFunction(jsi::Runtime& rt) {
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "sessionPlayerIdle"), 1,
        [this](jsi::Runtime&, const jsi::Value&,
               const jsi::Value* args, size_t) -> jsi::Value {
            int id = static_cast<int>(args[0].asNumber());
            std::lock_guard<std::mutex> lock(sessionMutex_);
            auto it = sessions_.find(id);
            if (it != sessions_.end()) {
                it->second->playerIdle();
            }
            return jsi::Value::undefined();
        });
}

// destroy() -> void — tears down listeners and sessions early
jsi::Value MediaCacheHostObject::makeDestroyFunction(jsi::Runtime& rt) {
    return jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "destroy"), 0,
        [this](jsi::Runtime&, const jsi::Value&,
               const jsi::Value*, size_t) -> jsi::Value {
            {
                std::lock_guard<std::mutex> lock(sessionMutex_);
                sessions_.clear();
            }
            {
                std::lock_guard<std::mutex> lock(listenerMutex_);
                for (auto& [id, unsub] : unsubscribers_) {
                    unsub();
                }
                unsubscribers_.clear();
            }
            return jsi::Value::undefined();
        });
}

static mediacache::MediaCacheConfig parseJSConfig(
    jsi::Runtime& rt,
    const jsi::Object& jsConfig,
    const PathResolver& resolver,
    std::shared_ptr<mediacache::PlatformHttp> http)
{
    mediacache::MediaCacheConfig cfg;

    std::string name = jsConfig.getProperty(rt, "name").asString(rt).utf8(rt);
    std::string location = "cache";
    if (jsConfig.hasProperty(rt, "location")) {
        location = jsConfig.getProperty(rt, "location").asString(rt).utf8(rt);
    }

    if (jsConfig.hasProperty(rt, "basePath") && !jsConfig.getProperty(rt, "basePath").isUndefined()) {
        cfg.basePath = jsConfig.getProperty(rt, "basePath").asString(rt).utf8(rt);
    } else {
        cfg.basePath = resolver(name, location);
    }

    if (jsConfig.hasProperty(rt, "maxSizeBytes")) {
        cfg.maxCacheSize = static_cast<int64_t>(jsConfig.getProperty(rt, "maxSizeBytes").asNumber());
    }
    if (jsConfig.hasProperty(rt, "defaultStrategy")) {
        cfg.defaultStrategy = static_cast<mediacache::CacheStrategy>(
            static_cast<int>(jsConfig.getProperty(rt, "defaultStrategy").asNumber()));
    }
    if (jsConfig.hasProperty(rt, "defaultTTL")) {
        cfg.defaultTTL = static_cast<int64_t>(jsConfig.getProperty(rt, "defaultTTL").asNumber());
    }
    if (jsConfig.hasProperty(rt, "maxConcurrentDownloads")) {
        cfg.maxConcurrentDownloads = static_cast<int>(
            jsConfig.getProperty(rt, "maxConcurrentDownloads").asNumber());
    }
    if (jsConfig.hasProperty(rt, "cleanupIntervalMs")) {
        cfg.cleanupIntervalMs = static_cast<int64_t>(
            jsConfig.getProperty(rt, "cleanupIntervalMs").asNumber());
    }
    if (jsConfig.hasProperty(rt, "debug")) {
        cfg.debug = jsConfig.getProperty(rt, "debug").getBool();
    }

    cfg.http = std::move(http);
    return cfg;
}

void installMediaCacheFactory(jsi::Runtime& rt,
                              PathResolver resolver,
                              std::shared_ptr<mediacache::PlatformHttp> http) {
    auto sharedResolver = std::make_shared<PathResolver>(std::move(resolver));
    auto sharedHttp = std::move(http);

    auto factory = jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "__createMediaCache"), 1,
        [sharedResolver, sharedHttp](
            jsi::Runtime& rt, const jsi::Value&,
            const jsi::Value* args, size_t count) -> jsi::Value {
            if (count < 1 || !args[0].isObject()) {
                throw jsi::JSError(rt, "__createMediaCache requires a config object");
            }
            auto jsConfig = args[0].asObject(rt);
            auto cfg = parseJSConfig(rt, jsConfig, *sharedResolver, sharedHttp);

            auto hostObject = std::make_shared<MediaCacheHostObject>(cfg);
            return jsi::Object::createFromHostObject(rt, hostObject);
        });

    rt.global().setProperty(rt, "__createMediaCache", std::move(factory));
}

}  // namespace mediacachern
