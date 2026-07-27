#include "JSIIndexInstaller.h"
#include "MediaCacheInstanceRegistry.h"

// Cross-platform header lookup for libmediacache (see
// `MediaCacheInstanceRegistry.cpp` for full rationale): iOS exposes the
// C++ core as a CocoaPods framework, Android via the prefab.
#if __has_include(<CMediaCache/mediacache/media_cache.h>)
#include <CMediaCache/mediacache/media_cache.h>
#include <CMediaCache/mediacache/cache_index.h>
#else
#include <mediacache/media_cache.h>
#include <mediacache/cache_index.h>
#endif

#include <optional>
#include <string>
#include <vector>

namespace mediacache::rn {

namespace jsi = facebook::jsi;

namespace {

// Serialise a C++ `CacheEntry` to the same 9-field JS object the bridge
// `getEntry` returns (`BackendCacheEntry`). int64 timestamps / sizes are
// cast to double — within JS safe-integer range for any realistic cache.
jsi::Object entryToObject(jsi::Runtime& rt, const mediacache::CacheEntry& e) {
  jsi::Object obj(rt);
  obj.setProperty(rt, "key", jsi::String::createFromUtf8(rt, e.key));
  obj.setProperty(rt, "url", jsi::String::createFromUtf8(rt, e.url));
  obj.setProperty(rt, "totalSize", jsi::Value(static_cast<double>(e.totalSize)));
  obj.setProperty(rt, "cachedBytes", jsi::Value(static_cast<double>(e.cachedBytes)));
  obj.setProperty(rt, "complete", jsi::Value(e.complete));
  obj.setProperty(rt, "createdAt", jsi::Value(static_cast<double>(e.createdAt)));
  obj.setProperty(rt, "lastAccessedAt", jsi::Value(static_cast<double>(e.lastAccessedAt)));
  obj.setProperty(rt, "expiresAt", jsi::Value(static_cast<double>(e.expiresAt)));
  obj.setProperty(rt, "pinned", jsi::Value(e.pinned));
  return obj;
}

// Serialise `MediaCache::CacheStats` to the same 5-field JS object the
// bridge `stats()` returns (`BackendCacheStats`). `usagePercent` is
// intentionally dropped to match the bridge shape exactly.
jsi::Object statsToObject(jsi::Runtime& rt, const mediacache::MediaCache::CacheStats& s) {
  jsi::Object obj(rt);
  obj.setProperty(rt, "totalSizeBytes", jsi::Value(static_cast<double>(s.totalSizeBytes)));
  obj.setProperty(rt, "maxSizeBytes", jsi::Value(static_cast<double>(s.maxSizeBytes)));
  obj.setProperty(rt, "entryCount", jsi::Value(static_cast<double>(s.entryCount)));
  obj.setProperty(rt, "activeDownloads", jsi::Value(static_cast<double>(s.activeDownloads)));
  obj.setProperty(rt, "queuedDownloads", jsi::Value(static_cast<double>(s.queuedDownloads)));
  return obj;
}

// Serialise `CacheMetrics` to the same 16-field JS object the bridge
// `metrics()` returns (`BackendCacheMetrics`).
jsi::Object metricsToObject(jsi::Runtime& rt, const mediacache::CacheMetrics& m) {
  jsi::Object obj(rt);
  obj.setProperty(rt, "totalRequests", jsi::Value(static_cast<double>(m.totalRequests)));
  obj.setProperty(rt, "cacheHits", jsi::Value(static_cast<double>(m.cacheHits)));
  obj.setProperty(rt, "cacheMisses", jsi::Value(static_cast<double>(m.cacheMisses)));
  obj.setProperty(rt, "hitRate", jsi::Value(m.hitRate));
  obj.setProperty(rt, "totalBytesDownloaded", jsi::Value(static_cast<double>(m.totalBytesDownloaded)));
  obj.setProperty(rt, "totalBytesServedFromCache", jsi::Value(static_cast<double>(m.totalBytesServedFromCache)));
  obj.setProperty(rt, "bandwidthSaved", jsi::Value(static_cast<double>(m.bandwidthSaved)));
  obj.setProperty(rt, "bandwidthSavedPercent", jsi::Value(m.bandwidthSavedPercent));
  obj.setProperty(rt, "avgCacheLatencyMs", jsi::Value(m.avgCacheLatencyMs));
  obj.setProperty(rt, "avgNetworkLatencyMs", jsi::Value(m.avgNetworkLatencyMs));
  obj.setProperty(rt, "totalErrors", jsi::Value(static_cast<double>(m.totalErrors)));
  obj.setProperty(rt, "totalRetries", jsi::Value(static_cast<double>(m.totalRetries)));
  obj.setProperty(rt, "failedDownloads", jsi::Value(static_cast<double>(m.failedDownloads)));
  obj.setProperty(rt, "activeDownloads", jsi::Value(static_cast<double>(m.activeDownloads)));
  obj.setProperty(rt, "queuedDownloads", jsi::Value(static_cast<double>(m.queuedDownloads)));
  obj.setProperty(rt, "completedDownloads", jsi::Value(static_cast<double>(m.completedDownloads)));
  return obj;
}

mediacache::MediaCache* lookupCache(const jsi::Value* args, size_t count) {
  if (count < 1 || !args[0].isNumber()) return nullptr;
  int instanceId = static_cast<int>(args[0].getNumber());
  return InstanceRegistry::lookup(instanceId);
}

// `MediaCache::listAll()` includes chunk children (non-empty `parentKey`
// / `chunkIndex >= 0`); surface only top-level entries to match what the
// bridge `list()` returns.
bool isTopLevelEntry(const mediacache::CacheEntry& e) {
  return e.parentKey.empty() && e.chunkIndex < 0;
}

}  // namespace

void installIndexBinding(jsi::Runtime& runtime) {
  // Built as a plain object carrying four host-FUNCTION properties — the
  // exact primitives the proven `__mc_readBytes` / `__mc_writeBytes` fast
  // paths use. (A `jsi::HostObject` was tried first but did not surface on
  // `globalThis` under Hermes bridgeless new arch; plain function
  // properties install reliably across every RN arch + engine.)
  jsi::Object indexObj(runtime);

  indexObj.setProperty(
      runtime, "get",
      jsi::Function::createFromHostFunction(
          runtime, jsi::PropNameID::forAscii(runtime, "get"), /*paramCount=*/2,
          [](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
             size_t count) -> jsi::Value {
            auto* cache = lookupCache(args, count);
            if (cache == nullptr) return jsi::Value::null();
            if (count < 2 || !args[1].isString()) return jsi::Value::null();
            std::string key = args[1].getString(rt).utf8(rt);
            std::optional<mediacache::CacheEntry> entry = cache->getMetadata(key);
            if (!entry.has_value()) return jsi::Value::null();
            return entryToObject(rt, *entry);
          }));

  indexObj.setProperty(
      runtime, "keys",
      jsi::Function::createFromHostFunction(
          runtime, jsi::PropNameID::forAscii(runtime, "keys"), /*paramCount=*/1,
          [](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
             size_t count) -> jsi::Value {
            auto* cache = lookupCache(args, count);
            if (cache == nullptr) return jsi::Array(rt, 0);
            std::vector<mediacache::CacheEntry> all = cache->listAll();
            std::vector<const mediacache::CacheEntry*> top;
            top.reserve(all.size());
            for (const auto& e : all) {
              if (isTopLevelEntry(e)) top.push_back(&e);
            }
            jsi::Array out(rt, top.size());
            for (size_t i = 0; i < top.size(); i++) {
              out.setValueAtIndex(rt, i, jsi::String::createFromUtf8(rt, top[i]->key));
            }
            return out;
          }));

  indexObj.setProperty(
      runtime, "size",
      jsi::Function::createFromHostFunction(
          runtime, jsi::PropNameID::forAscii(runtime, "size"), /*paramCount=*/1,
          [](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
             size_t count) -> jsi::Value {
            auto* cache = lookupCache(args, count);
            if (cache == nullptr) return jsi::Value(0);
            std::vector<mediacache::CacheEntry> all = cache->listAll();
            int n = 0;
            for (const auto& e : all) {
              if (isTopLevelEntry(e)) n++;
            }
            return jsi::Value(n);
          }));

  indexObj.setProperty(
      runtime, "entries",
      jsi::Function::createFromHostFunction(
          runtime, jsi::PropNameID::forAscii(runtime, "entries"), /*paramCount=*/1,
          [](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
             size_t count) -> jsi::Value {
            auto* cache = lookupCache(args, count);
            if (cache == nullptr) return jsi::Array(rt, 0);
            std::vector<mediacache::CacheEntry> all = cache->listAll();
            std::vector<const mediacache::CacheEntry*> top;
            top.reserve(all.size());
            for (const auto& e : all) {
              if (isTopLevelEntry(e)) top.push_back(&e);
            }
            jsi::Array out(rt, top.size());
            for (size_t i = 0; i < top.size(); i++) {
              jsi::Array pair(rt, 2);
              pair.setValueAtIndex(rt, 0, jsi::String::createFromUtf8(rt, top[i]->key));
              pair.setValueAtIndex(rt, 1, entryToObject(rt, *top[i]));
              out.setValueAtIndex(rt, i, std::move(pair));
            }
            return out;
          }));

  // Aggregated counters — `stats()` / `getMetrics()` are synchronous
  // const reads of in-memory state. Surfacing them here lets the store
  // refresh its `metrics` / `queue` snapshot slices on every cache event
  // without the two async bridge round-trips it would otherwise make.
  indexObj.setProperty(
      runtime, "stats",
      jsi::Function::createFromHostFunction(
          runtime, jsi::PropNameID::forAscii(runtime, "stats"), /*paramCount=*/1,
          [](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
             size_t count) -> jsi::Value {
            auto* cache = lookupCache(args, count);
            if (cache == nullptr) return jsi::Value::null();
            return statsToObject(rt, cache->stats());
          }));

  indexObj.setProperty(
      runtime, "metrics",
      jsi::Function::createFromHostFunction(
          runtime, jsi::PropNameID::forAscii(runtime, "metrics"), /*paramCount=*/1,
          [](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
             size_t count) -> jsi::Value {
            auto* cache = lookupCache(args, count);
            if (cache == nullptr) return jsi::Value::null();
            return metricsToObject(rt, cache->getMetrics());
          }));

  runtime.global().setProperty(runtime, "__mc_index", std::move(indexObj));
}

}  // namespace mediacache::rn
