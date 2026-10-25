#include <mediacache/strategy_engine.h>
#include <mediacache/cache_strategy.h>
#include <functional>
#include <cstdint>
#include <mediacache/range_store.h>
#include <mediacache/eviction_manager.h>
#include <mediacache/cache_key.h>
#include <mediacache/cache_plugin.h>
#include <mediacache/extension.h>
#include <mediacache/signed_url.h>
#include <mediacache/signed_url_session.h>
#include <mediacache/mp4_parser.h>
#include <mediacache/media_cache.h>
#include <algorithm>
#include <cctype>
#include <chrono>
#include <future>
#include <iomanip>
#include <random>
#include <regex>
#include <sstream>
#include <thread>

namespace mediacache {

static std::string toLower(const std::string& s) {
    std::string out = s;
    std::transform(out.begin(), out.end(), out.begin(),
                   [](unsigned char c) { return std::tolower(c); });
    return out;
}

// Case-insensitive header lookup is provided by the shared helper in
// `platform_http.h` (`getHeader` / `findHeader` / `hasHeader`); the local
// duplicate has been removed so all sites share one implementation.

static int64_t parseSwrSeconds(const std::string& cc) {
    std::regex swrRe("stale-while-revalidate=(\\d+)");
    std::smatch match;
    if (std::regex_search(cc, match, swrRe)) {
        return std::stoll(match[1].str());
    }
    return -1;
}

TtlResult resolveTtl(
    const std::unordered_map<std::string, std::string>& responseHeaders,
    int64_t optsTtl,
    int64_t cacheTtl,
    bool ignoreServerHeaders) {
    // User-first: explicit TTL short-circuits - headers are never consulted
    if (ttlIsSet(optsTtl)) return {optsTtl, -1, false};
    if (ttlIsSet(cacheTtl)) return {cacheTtl, -1, false};

    // No TTL set - check if headers are ignored (Cache-Everything Mode)
    if (ignoreServerHeaders) return {kTtlUnset, -1, false};

    // Server-Driven Mode: parse Cache-Control / Expires. We deliberately only
    // derive *freshness* (max-age / stale-while-revalidate / no-cache
    // revalidation) - `no-store` is intentionally ignored. Fetching through
    // MediaCache means intent to cache; use the `network-only` strategy to opt
    // out of storage.
    auto cacheControl = getHeader(responseHeaders, "Cache-Control");
    if (!cacheControl.empty()) {
        auto cc = toLower(cacheControl);
        int64_t swrSec = parseSwrSeconds(cc);

        if (cc.find("immutable") != std::string::npos) return {kTtlUnset, -1, false};

        bool needsRevalidation = cc.find("no-cache") != std::string::npos
                              || cc.find("must-revalidate") != std::string::npos;

        if (needsRevalidation) {
            std::regex maxAgeRe("max-age=(\\d+)");
            std::smatch match;
            int64_t ttl = kTtlUnset;
            if (std::regex_search(cc, match, maxAgeRe)) {
                ttl = std::stoll(match[1].str());
            }
            return {ttl, swrSec, true};
        }

        std::regex maxAgeRe("max-age=(\\d+)");
        std::smatch match;
        if (std::regex_search(cc, match, maxAgeRe)) {
            return {std::stoll(match[1].str()), swrSec, false};
        }
    }

    auto expires = getHeader(responseHeaders, "Expires");
    if (!expires.empty()) {
        struct tm tm{};
        if (strptime(expires.c_str(), "%a, %d %b %Y %H:%M:%S", &tm)) {
            auto expiresTime = std::chrono::system_clock::from_time_t(timegm(&tm));
            auto now = std::chrono::system_clock::now();
            auto diffMs = std::chrono::duration_cast<std::chrono::milliseconds>(expiresTime - now).count();
            return {std::max(static_cast<decltype(diffMs)>(0), diffMs / 1000), -1, false};
        }
    }

    return {kTtlUnset, -1, false};
}

StrategyEngine::StrategyEngine(CacheIndex& index, RangeStore& store,
                               DownloadManager& downloads, EvictionManager& eviction,
                               EventEmitter* events)
    : index_(index), store_(store), downloads_(downloads), eviction_(eviction), events_(events),
      strategies_(std::make_shared<StrategyRegistry>(
          StrategyDescriptor{CacheStrategy::CacheFirst, {}}, std::vector<StrategyDescriptor>{})) {}

// ──────────────────────────────────────────────────────────────────────────
// Filename derivation (download path)
//
// Mirrors `resolveFilename` in `packages/media-cache/src/cache-key.ts` so
// downloaded entries get the same on-disk name as the JS surface would
// produce for the same URL/options. Set BEFORE the first chunk is written
// so `RangeStore::dataPath` resolves to the correct file.
// ──────────────────────────────────────────────────────────────────────────

namespace {

std::string extractUrlFilenameSe(const std::string& url) {
    if (url.empty()) return "unnamed";
    auto qmark = url.find_first_of("?#");
    std::string clean = qmark == std::string::npos ? url : url.substr(0, qmark);
    auto slash = clean.find_last_of('/');
    std::string last = slash == std::string::npos ? clean : clean.substr(slash + 1);
    return last.empty() ? "unnamed" : last;
}

std::string urlExtensionSe(const std::string& url) {
    std::string filename = extractUrlFilenameSe(url);
    auto dot = filename.find_last_of('.');
    if (dot == std::string::npos || dot == 0) return std::string{};
    return filename.substr(dot);
}

std::string generateUuidV4Se() {
    static thread_local std::mt19937_64 rng{std::random_device{}()};
    std::uniform_int_distribution<uint64_t> dist;
    uint64_t a = dist(rng);
    uint64_t b = dist(rng);
    a = (a & 0xffffffffffff0fffULL) | 0x0000000000004000ULL;
    b = (b & 0x3fffffffffffffffULL) | 0x8000000000000000ULL;

    std::ostringstream oss;
    oss << std::hex << std::setfill('0');
    oss << std::setw(8) << ((a >> 32) & 0xffffffff) << '-';
    oss << std::setw(4) << ((a >> 16) & 0xffff) << '-';
    oss << std::setw(4) << (a & 0xffff) << '-';
    oss << std::setw(4) << ((b >> 48) & 0xffff) << '-';
    oss << std::setw(12) << (b & 0xffffffffffffULL);
    return oss.str();
}

/**
 * The headers a request should go out with, for the two paths that build one
 * without `resolveFetchContext`: what the entry remembers, with what this call
 * supplied layered over the top. Same per-key last-wins precedence as the
 * three-tier resolver, minus the config tier those paths do not have.
 */
std::unordered_map<std::string, std::string> replayRequestHeaders(const CacheEntry* entry,
                                                                  const GetOptions& opts) {
    std::unordered_map<std::string, std::string> headers;
    if (entry != nullptr) headers = entry->requestHeaders;
    for (const auto& [name, value] : opts.headers) headers[name] = value;
    return headers;
}

}  // namespace

std::string StrategyEngine::resolveDownloadFilename(const std::string& url,
                                                     const GetOptions& opts) const {
    if (!opts.filename.empty()) return opts.filename;
    const std::string& naming = !opts.naming.empty() ? opts.naming : naming_;
    if (naming == "uuid") {
        return generateUuidV4Se() + urlExtensionSe(url);
    }
    return extractUrlFilenameSe(url);
}

void StrategyEngine::ensureDownloadFilename(const std::string& cacheKey,
                                             const std::string& url,
                                             const GetOptions& opts) {
    // Skip if the store already has a filename for this key (e.g. a prior
    // put() set one explicitly, or a previous get() resolved it). Avoids
    // renaming a file that's about to be appended to with new ranges.
    if (!store_.getFilename(cacheKey).empty() &&
        store_.getFilename(cacheKey) != "data.bin") {
        return;
    }
    auto filename = resolveDownloadFilename(url, opts);
    if (!filename.empty()) {
        store_.setFilename(cacheKey, filename);
    }
}

std::string StrategyEngine::resolveKey(const std::string& url, const GetOptions& opts) const {
    if (!opts.cacheKey.empty()) return opts.cacheKey;
    bool includeQs = (opts.includeQueryString >= 0)
        ? (opts.includeQueryString != 0)
        : includeQueryString_;
    return normalizeUrl(url, includeQs);
}

bool StrategyEngine::isExpired(const CacheEntry& entry) const {
    if (entry.expiresAt <= 0) return false;

    auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
    return now >= entry.expiresAt;
}

// A get a throw ended - a plugin hook, usually. An extension's failure keeps
// the code it failed with, which is the only way a host learns which one;
// any other throw gets `fallbackCode`.
static GetResult thrownResult(const std::string& cacheKey, const std::exception& e,
                              const char* fallbackCode = "") {
    GetResult r{};
    r.cacheKey = cacheKey;
    r.error = e.what();
    const auto* extension = dynamic_cast<const ExtensionError*>(&e);
    r.errorCode = extension && *extension->code() ? extension->code() : fallbackCode;
    return r;
}

GetResult StrategyEngine::get(const std::string& url, const GetOptions& opts) {
    std::string cacheKey = resolveKey(url, opts);

    // ── Plugin hooks: requestWillStart + cacheKeyWillResolve ─────────
    // These fire BEFORE we emit MediaRequested so that a plugin-rewritten
    // key shows up in downstream analytics with the resolved value.
    PluginContext pluginCtx{url, cacheKey, &opts};
    if (plugins_ && !plugins_->empty()) {
        try {
            plugins_->runRequestWillStart(pluginCtx);
            cacheKey = plugins_->runCacheKeyWillResolve(pluginCtx, cacheKey);
            pluginCtx.cacheKey = cacheKey;
        } catch (const std::exception& e) {
            auto recovered = recoverWithPlugins(pluginCtx, e.what());
            if (recovered.has_value()) return *recovered;
            return thrownResult(cacheKey, e, MC_ERROR_PLUGIN_ERROR);
        } catch (...) {
            auto recovered = recoverWithPlugins(pluginCtx, "unknown error");
            if (recovered.has_value()) return *recovered;
            GetResult r{};
            r.cacheKey = cacheKey;
            r.error = "unknown error";
            r.errorCode = MC_ERROR_PLUGIN_ERROR;
            return r;
        }
    }

    // MediaRequested event
    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::MediaRequested;
        ev.cacheKey = cacheKey;
        events_->emit(ev);
    }

    auto registry = strategyRegistry();
    auto strategy = selectStrategy(cacheKey, opts, *registry);
    if (!strategy) {
        GetResult r;
        r.cacheKey = cacheKey;
        r.error = "Unknown cache strategy: " + opts.strategy;
        r.errorCode = MC_ERROR_UNKNOWN_STRATEGY;
        return r;
    }
    const std::string strategyType = strategy->type();

    // SWR needs stale entries to remain in the index so it can serve them
    // while background-revalidating, and a custom strategy may serve them for
    // reasons of its own, so only the built-ins that never serve past expiry
    // evict lazily. stale-if-error (RFC 5861) additionally makes expired bytes
    // a legitimate last resort when the refetch fails, so lazy TTL eviction
    // must not destroy an entry the effective policy could still serve - only
    // evict when stale-if-error is disabled (0) or the entry is past its
    // window. (Strategy dispatch still refetches expired entries; keeping the
    // bytes does not cause stale serving on the happy path.)
    if (isBuiltInStrategyType(strategyType) &&
        strategyType != CacheStrategy::StaleWhileRevalidate) {
        auto peek = index_.get(cacheKey);
        const bool preserveForStaleIfError =
            peek.has_value() && staleIfErrorAllows(*peek, opts);
        if (!preserveForStaleIfError) {
            eviction_.checkAndEvict(cacheKey);
        }
    }

    // Dispatch wrapped in try/catch so plugin-throwing hooks further down
    // (cacheWillRead / cacheWillWrite) can still be recovered from.
    auto dispatch = [&]() -> GetResult {
        // Byte-range slice get → composite offset path (design §4j). Routed here
        // (after key/strategy resolution) so it honours the resolved strategy's
        // streaming behaviour but bypasses `handle()` and the whole-file leader
        // completeness logic.
        if (opts.fromBytes >= 0 && opts.toBytes > opts.fromBytes) {
            return getRange(cacheKey, url, opts, strategy->streaming());
        }
        // Seconds-window slice get (progressive MP4) → resolve via moov, then
        // run the byte path. Only when no explicit byte range was given.
        if (opts.fromSeconds >= 0 && opts.toSeconds > opts.fromSeconds) {
            return getRangeBySeconds(cacheKey, url, opts, strategy->streaming());
        }
        return runStrategy(*strategy, cacheKey, url, opts);
    };

    if (!plugins_ || plugins_->empty()) {
        return dispatch();
    }

    try {
        // A failed result - offline, an HTTP error, a cache-only miss - is
        // offered for recovery just like a throw. A cancellation is not: the
        // caller asked for it.
        GetResult result = dispatch();
        if (result.error.empty() || result.error == "Cancelled") return result;
        auto recovered = recoverWithPlugins(pluginCtx, result.error);
        return recovered.has_value() ? *recovered : result;
    } catch (const std::exception& e) {
        auto recovered = recoverWithPlugins(pluginCtx, e.what());
        if (recovered.has_value()) return *recovered;
        return thrownResult(cacheKey, e);
    } catch (...) {
        auto recovered = recoverWithPlugins(pluginCtx, "unknown error");
        if (recovered.has_value()) return *recovered;
        GetResult r{}; r.cacheKey = cacheKey; r.error = "unknown error"; return r;
    }
}

std::optional<GetResult> StrategyEngine::recoverWithPlugins(PluginContext& ctx,
                                                            const std::string& errorMessage) {
    ctx.cacheMatch = [this](const std::string& fallbackKey) { return serveFallback(fallbackKey); };
    return plugins_->runHandlerDidError(ctx, errorMessage);
}

std::optional<GetResult> StrategyEngine::serveFallback(const std::string& cacheKey) {
    auto entry = index_.get(cacheKey);
    if (!entry.has_value() || !canServeCachedOrSelfHeal(cacheKey, *entry)) return std::nullopt;
    eviction_.touch(cacheKey);

    GetResult result;
    result.cacheKey = cacheKey;
    result.fromCache = true;
    result.fromFallback = true;
    result.sizeBytes = entry->cachedBytes;
    if (auto file = store_.wholeFile(cacheKey, entry->totalSize)) result.uri = file->string();
    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::CacheHit;
        ev.cacheKey = cacheKey;
        ev.sizeBytes = entry->cachedBytes;
        events_->emit(ev);
    }
    return result;
}

// What `cacheWillRead` / `cacheWillWrite` see of a stored body. The reader goes
// through the storage adapter, so a backend with no files still has plugins.
static PluginContext storedBodyContext(RangeStore& store, const std::string& url,
                                       const std::string& cacheKey, const GetOptions* opts,
                                       int64_t sizeBytes) {
    PluginContext ctx{url, cacheKey, opts};
    ctx.sizeBytes = sizeBytes;
    ctx.readRange = [&store, cacheKey](int64_t fromBytes, int64_t toBytes) {
        return store.readRange(cacheKey, fromBytes, toBytes);
    };
    return ctx;
}

// Runs a read or write hook, so that what it throws fails the get as the
// plugin's error rather than the engine's.
template <typename Hook>
static void runBodyHook(Hook&& hook) {
    try {
        hook();
    } catch (const ExtensionError& e) {
        if (*e.code()) throw;
        throw ExtensionError(MC_ERROR_PLUGIN_ERROR, e.what());
    } catch (const std::exception& e) {
        throw ExtensionError(MC_ERROR_PLUGIN_ERROR, e.what());
    }
}

// Fire `cacheWillRead` once per whole-file hit. A no-op with no plugins.
static void applyCacheWillRead(CachePluginRegistry* plugins, RangeStore& store,
                               const std::string& url, const std::string& cacheKey,
                               const GetOptions* opts, const std::string& filePath,
                               int64_t sizeBytes) {
    if (!plugins || plugins->empty() || sizeBytes <= 0) return;
    runBodyHook([&] {
        plugins->runCacheWillRead(storedBodyContext(store, url, cacheKey, opts, sizeBytes), filePath);
    });
}

// Fire `cacheWillWrite` once per stored whole-file download, before indexing.
static void applyCacheWillWrite(CachePluginRegistry* plugins, RangeStore& store,
                                const std::string& url, const std::string& cacheKey,
                                const GetOptions* opts, const std::string& filePath,
                                int64_t sizeBytes) {
    if (!plugins || plugins->empty() || sizeBytes <= 0) return;
    runBodyHook([&] {
        plugins->runCacheWillWrite(storedBodyContext(store, url, cacheKey, opts, sizeBytes), filePath);
    });
}

bool StrategyEngine::canServeCachedOrSelfHeal(const std::string& cacheKey, const CacheEntry& entry) {
    int64_t bytes = store_.getCachedBytes(cacheKey);
    if (bytes == 0) {
        // Cold coverage after a restart: hydrate this key's range manifest from
        // the index record before concluding anything (avoids treating a valid
        // entry whose coverage simply isn't in memory yet as a miss/phantom).
        store_.loadIndex(cacheKey);
        bytes = store_.getCachedBytes(cacheKey);
    }

    // Bytes are not the asset. Coverage counts what arrived, and a whole-asset
    // get needs all of it: a partial range warm, and (before the discard on the
    // fetch path) an interrupted download, both leave a row holding bytes that
    // are not the whole asset - which reached the caller as
    // fromCache=true with an empty URI, on every call, forever. A provisional
    // row is coverage with no entry behind it at all. Neither is a hit; both
    // keep their bytes and fall through to the network
    // (docs/partial-bytes-cancellation-and-coverage.md §4).
    if (isProvisionalEntry(entry) || isKnownIncomplete(entry, bytes)) {
        MC_DEBUG(log_, MC_LOG_EVENT_CACHE_MISS, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
                 log::i64(MC_LOG_FIELD_BYTES, bytes),
                 log::reason(isProvisionalEntry(entry) ? "provisional-entry" : "incomplete-entry"));
        return false;
    }

    // `hasPhysicalData` is a pure physical probe: true when the blob is present
    // OR cannot be cheaply verified (segmented/opaque/composite backends); false
    // only when a whole-file path backend's data file is *confirmed* gone.
    const bool physical = store_.hasPhysicalData(cacheKey);
    if (bytes > 0 && physical) return true;  // real, servable hit

    // Not servable. Self-heal (design §9.7 #4) - but ONLY when provably safe: a
    // non-composite entry that claims to hold data whose blob is confirmed gone
    // is a phantom (deleted out from under the index). Drop it so stats stay
    // truthful and the next call refetches cleanly. This catches both the classic
    // phantom (coverage still claims bytes) and the coverage-lost+blob-gone case.
    // Composite parents, fresh empty placeholders, and any unverifiable backend
    // are left intact - never delete recoverable data.
    const bool composite = isCompositeEntry(entry);
    const bool claimsData = entry.cachedBytes > 0 || entry.complete;
    if (!physical && !composite && claimsData) {
        // Debug, not warn, on purpose: an OS-driven purge of the cache
        // directory produces one of these per entry, and a thousand warnings
        // about a single event is how a log becomes unreadable. The aggregate
        // is reported once by the sync engine.
        MC_DEBUG(log_, MC_LOG_EVENT_INDEX_ORPHAN_DETECTED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
                 log::str(MC_LOG_FIELD_URL, entry.url));
        index_.remove(cacheKey);
        if (events_) {
            CacheEvent ev{};
            ev.type = EventType::CacheSyncOrphaned;
            ev.cacheKey = cacheKey;
            events_->emit(ev);
        }
        return false;
    }
    // Coverage present but unverifiable (composite / opaque) → trust and serve;
    // otherwise a genuine miss with the entry left intact.
    return bytes > 0;
}

void StrategyEngine::reportHit(const std::string& cacheKey, int64_t bytes,
                               std::chrono::steady_clock::time_point startedAt) {
    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::CacheHit;
        ev.cacheKey = cacheKey;
        ev.sizeBytes = bytes;
        events_->emit(ev);
    }
    MC_DEBUG(log_, MC_LOG_EVENT_CACHE_HIT, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
             log::i64(MC_LOG_FIELD_BYTES, bytes),
             log::i64(MC_LOG_FIELD_DURATION_MS,
                      std::chrono::duration_cast<std::chrono::milliseconds>(
                          std::chrono::steady_clock::now() - startedAt)
                          .count()));
}

void StrategyEngine::reportMiss(const std::string& cacheKey) {
    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::CacheMiss;
        ev.cacheKey = cacheKey;
        events_->emit(ev);
    }
    MC_DEBUG(log_, MC_LOG_EVENT_CACHE_MISS, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey));
}

bool StrategyEngine::staleIfErrorAllows(const CacheEntry& entry, const GetOptions& opts) const {
    const int64_t v = opts.staleIfError != kStaleIfErrorUnset ? opts.staleIfError
                                                              : staleIfError_;
    if (v == 0) return false;                       // strict: never serve expired
    if (v == kStaleIfErrorUnlimited) return true;   // unlimited window
    if (entry.expiresAt <= 0) return true;
    auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
    return now < entry.expiresAt + v * 1000;
}

std::optional<GetResult> StrategyEngine::tryServeStaleOnError(const std::string& cacheKey,
                                                              const std::string& url,
                                                              const GetOptions& opts) {
    auto entry = index_.get(cacheKey);
    if (!entry.has_value()) return std::nullopt;
    if (isExpired(*entry) && !staleIfErrorAllows(*entry, opts)) return std::nullopt;
    if (!canServeCachedOrSelfHeal(cacheKey, *entry)) return std::nullopt;

    eviction_.touch(cacheKey);
    applyRequestDefaultsToEntry(*entry, opts);
    index_.put(*entry);

    GetResult result;
    result.cacheKey = cacheKey;
    result.fromCache = true;
    result.sizeBytes = entry->cachedBytes;
    if (auto file = store_.wholeFile(cacheKey, entry->totalSize)) result.uri = file->string();
    applyCacheWillRead(plugins_, store_, url, cacheKey, &opts, result.uri, entry->totalSize);
    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::CacheHit;
        ev.cacheKey = cacheKey;
        ev.sizeBytes = entry->cachedBytes;
        events_->emit(ev);
    }
    // D6: the caller gets bytes and a successful result, so nothing in its own
    // code path reveals that the network attempt failed or how old these are.
    const auto nowMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                           std::chrono::system_clock::now().time_since_epoch())
                           .count();
    MC_WARN(log_, MC_LOG_EVENT_CACHE_STALE_SERVED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
            log::i64(MC_LOG_FIELD_AGE_MS, entry->lastAccessedAt > 0 ? nowMs - entry->lastAccessedAt : 0),
            log::i64(MC_LOG_FIELD_BYTES, entry->cachedBytes),
            entry->expiresAt > 0 ? log::i64(MC_LOG_FIELD_EXPIRED_FOR_MS, nowMs - entry->expiresAt)
                                 : log::none());
    return result;
}

std::shared_ptr<ICacheStrategy> StrategyEngine::selectStrategy(const std::string& cacheKey,
                                                               const GetOptions& opts,
                                                               StrategyRegistry& registry) {
    // Three tiers, as in the JS core: the request, then the type the entry was
    // fetched with (set by put() or a past get()), then the cache's.
    if (!opts.strategy.empty()) return registry.forRequest(opts.strategy, opts.strategyConfig);
    auto entry = index_.get(cacheKey);
    if (entry.has_value() && !entry->strategy.empty()) {
        return registry.forStoredType(entry->strategy, cacheKey);
    }
    return registry.cacheLevel();
}

GetResult StrategyEngine::runStrategy(ICacheStrategy& strategy, const std::string& cacheKey,
                                      const std::string& url, const GetOptions& opts) {
    auto entry = index_.get(cacheKey);
    const Freshness freshness = freshnessOf(entry);
    StrategyHandler handler(*this, cacheKey, url, opts, std::move(entry), freshness);
    GetResult result = strategy.handle(handler);

    // A strategy that looked in the cache, found nothing and never went to the
    // network (cache-only, or a custom one deciding not to) still missed.
    if (handler.missPending_) {
        handler.missPending_ = false;
        reportMiss(cacheKey);
    }
    if (result.error.empty() && !handler.producedHere(result)) {
        GetResult invalid;
        invalid.cacheKey = cacheKey;
        invalid.error = "strategy \"" + strategy.type() +
                        "\" returned a result no building block produced";
        invalid.errorCode = MC_ERROR_STRATEGY_RESULT_INVALID;
        return invalid;
    }
    return result;
}

Freshness StrategyEngine::freshnessOf(const std::optional<CacheEntry>& entry) const {
    if (!entry.has_value()) return Freshness::Missing;
    const bool expired = isExpired(*entry);
    if (!expired && !entry->stale) return Freshness::Fresh;
    // Must-revalidate entries are stale whatever their age. Past expiry, the
    // stale-while-revalidate window decides; no server-provided window means
    // unlimited, since choosing SWR is already consent to stale serving.
    if (entry->stale || !expired || entry->swrExpiresAt <= 0) return Freshness::Stale;
    const auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
                         std::chrono::system_clock::now().time_since_epoch())
                         .count();
    return now < entry->swrExpiresAt ? Freshness::Stale : Freshness::Expired;
}

GetResult StrategyEngine::serveHit(const std::string& cacheKey, const std::string& url,
                                   const GetOptions& opts, CacheEntry entry,
                                   std::chrono::steady_clock::time_point startedAt) {
    eviction_.touch(cacheKey);
    // Write call-time options into entry.requestDefaults (last-wins).
    applyRequestDefaultsToEntry(entry, opts);
    index_.put(entry);
    GetResult result;
    result.cacheKey = cacheKey;
    result.fromCache = true;
    result.sizeBytes = entry.cachedBytes;
    if (auto file = store_.wholeFile(cacheKey, entry.totalSize)) result.uri = file->string();
    applyCacheWillRead(plugins_, store_, url, cacheKey, &opts, result.uri, entry.totalSize);
    reportHit(cacheKey, entry.cachedBytes, startedAt);
    return result;
}

void StrategyEngine::revalidateInBackground(const std::string& cacheKey, const std::string& url,
                                            const GetOptions& opts) {
    auto entry = index_.get(cacheKey);
    // Background revalidation with conditional headers. The credentials come
    // from the entry as well as the call: nobody is waiting on this request, so
    // a caller that omitted the token it originally supplied would otherwise
    // send an unauthenticated conditional GET, take a 401, and quietly never
    // refresh. `resolveFetchContext` applies the same precedence on the
    // foreground paths.
    DownloadRequest req;
    req.cacheKey = cacheKey;
    req.url = url;
    req.priority = DownloadPriority::Low;
    req.headers = replayRequestHeaders(entry.has_value() ? &*entry : nullptr, opts);
    req.timeouts = opts.timeouts;
    if (entry.has_value() && !entry->etag.empty()) {
        req.headers["If-None-Match"] = entry->etag;
    }
    if (entry.has_value() && !entry->lastModified.empty()) {
        req.headers["If-Modified-Since"] = entry->lastModified;
    }
    auto tags = opts.tags;
    int64_t optsTtl = opts.ttl;
    int64_t defTtl = ttl_;
    bool ignoreHdrs = opts.ignoreServerHeaders || ignoreServerHeaders_;
    // Background revalidation only writes new bytes when the server returns
    // 200 (not 304). Set the on-disk filename now so the first chunk in
    // `RangeStore::writeRange` lands at the right path. Idempotent for keys
    // that already have one.
    ensureDownloadFilename(cacheKey, url, opts);
    downloads_.enqueue(req, nullptr, [this, cacheKey, url, tags, optsTtl, defTtl, ignoreHdrs](const DownloadResult& dr) {
        if (!dr.success) {
            // The caller already has its (stale) bytes and has moved on, so
            // this failure has no other way to be noticed - until the entry
            // never refreshes and someone asks why.
            MC_WARN(log_, MC_LOG_EVENT_REVALIDATE_FAILED,
                    log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
                    log::str(MC_LOG_FIELD_ERROR, dr.errorMessage),
                    log::code(dr.httpStatus > 0 ? MC_ERROR_HTTP_ERROR
                                                : MC_ERROR_NETWORK_TIMEOUT));
            return;
        }
        auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();
        TtlResult ttlResult = resolveTtl(dr.responseHeaders, optsTtl, defTtl, ignoreHdrs);

        if (dr.httpStatus == 304) {
            auto existing = index_.get(cacheKey);
            if (existing.has_value()) {
                CacheEntry refreshed = *existing;
                refreshed.lastAccessedAt = now;
                refreshed.stale = ttlResult.stale;
                if (ttlResult.ttl >= 0) {
                    refreshed.expiresAt = now + ttlResult.ttl * 1000;
                    if (ttlResult.swrSeconds >= 0) {
                        refreshed.swrExpiresAt = refreshed.expiresAt + ttlResult.swrSeconds * 1000;
                    }
                }
                index_.put(refreshed);
            }
            if (events_) {
                CacheEvent ev{};
                ev.type = EventType::EntryRevalidated;
                ev.cacheKey = cacheKey;
                ev.sizeBytes = existing.has_value() ? existing->cachedBytes : 0;
                events_->emit(ev);
            }
            MC_DEBUG(log_, MC_LOG_EVENT_REVALIDATE_NOT_MODIFIED,
                     log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey));
            return;
        }

        int64_t effectiveTotal = dr.totalSize;
        if (effectiveTotal <= 0 && dr.bytesDownloaded > 0) {
            effectiveTotal = dr.bytesDownloaded;
        }

        CacheEntry updated;
        updated.cacheKey = cacheKey;
        updated.url = url;
        updated.totalSize = effectiveTotal;
        updated.cachedBytes = dr.bytesDownloaded;
        updated.lastAccessedAt = now;
        updated.tags = tags;
        updated.stale = ttlResult.stale;
        if (ttlResult.ttl >= 0) {
            updated.expiresAt = now + ttlResult.ttl * 1000;
            if (ttlResult.swrSeconds >= 0) {
                updated.swrExpiresAt = updated.expiresAt + ttlResult.swrSeconds * 1000;
            }
        }
        updated.complete = (effectiveTotal > 0 && dr.bytesDownloaded >= effectiveTotal);
        auto etagIt = dr.responseHeaders.find("etag");
        if (etagIt != dr.responseHeaders.end()) updated.etag = etagIt->second;
        auto lmIt = dr.responseHeaders.find("last-modified");
        if (lmIt != dr.responseHeaders.end()) updated.lastModified = lmIt->second;
        index_.put(updated);

        if (events_) {
            CacheEvent ev{};
            ev.type = EventType::EntryRevalidated;
            ev.cacheKey = cacheKey;
            ev.sizeBytes = dr.bytesDownloaded;
            events_->emit(ev);
        }
    });
}

const char* revalidateStatusName(RevalidateStatus status) {
    switch (status) {
        case RevalidateStatus::Updated: return "updated";
        case RevalidateStatus::NotModified: return "not-modified";
        case RevalidateStatus::Failed: return "failed";
        case RevalidateStatus::Unsupported: return "unsupported";
    }
    return "failed";
}

namespace {

/**
 * Why an entry is not a single whole file `revalidate()` can refetch, or null
 * when it is one. A range-filled entry that has since completed passes - it is
 * then indistinguishable from a whole-file download.
 */
const char* revalidateUnsupportedReason(const CacheEntry& entry) {
    if (!entry.parentCacheKey.empty() || entry.chunkIndex >= 0) return "member";
    if (entry.chunkType == "progressive" || entry.segmentSize > 0) return "video";
    if (isCompositeEntry(entry) || entry.sidecars.count("members") > 0) return "composite";
    if (!entry.complete) return "partial";
    return nullptr;
}

RevalidateResult revalidateFailure(const std::string& cacheKey, std::string error, std::string errorCode) {
    RevalidateResult result;
    result.status = RevalidateStatus::Failed;
    result.cacheKey = cacheKey;
    result.error = std::move(error);
    result.errorCode = std::move(errorCode);
    return result;
}

}  // namespace

RevalidateResult StrategyEngine::revalidate(const std::string& cacheKey, const RevalidateOptions& opts) {
    auto entry = index_.get(cacheKey);
    if (!entry.has_value() || isFailureOnlyEntry(*entry)) {
        return revalidateFailure(cacheKey, "no cached entry for this key", MC_ERROR_ENTRY_NOT_FOUND);
    }
    if (entry->url.empty()) {
        return revalidateFailure(cacheKey, "entry has no URL to revalidate from", MC_ERROR_NO_SOURCE_URL);
    }
    if (const char* reason = revalidateUnsupportedReason(*entry)) {
        MC_DEBUG(log_, MC_LOG_EVENT_REVALIDATE_UNSUPPORTED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
                 log::reason(reason));
        RevalidateResult result;
        result.status = RevalidateStatus::Unsupported;
        result.cacheKey = cacheKey;
        result.reason = reason;
        return result;
    }

    // The refetch replaces the row wholesale, so everything the entry carries
    // that is not a replayed request default has to ride in on the options.
    GetOptions fetchOpts;
    fetchOpts.tags = entry->tags;
    fetchOpts.pinned = entry->pinned;
    fetchOpts.filename = entry->filename;
    fetchOpts.ignoreServerHeaders = entry->ignoreServerHeaders == 1;

    GetResult fetched = fetchAndStore(cacheKey, entry->url, fetchOpts, /*conditional=*/!opts.force);
    if (!fetched.error.empty()) {
        return revalidateFailure(cacheKey, fetched.error, fetched.errorCode);
    }

    RevalidateResult result;
    result.status = fetched.fromCache ? RevalidateStatus::NotModified : RevalidateStatus::Updated;
    result.cacheKey = cacheKey;
    result.sizeBytes = fetched.sizeBytes;
    result.uri = fetched.uri;
    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::EntryRevalidated;
        ev.cacheKey = cacheKey;
        ev.sizeBytes = fetched.sizeBytes;
        events_->emit(ev);
    }
    return result;
}

std::shared_future<GetResult> StrategyEngine::fetchAndStoreDetached(const std::string& cacheKey,
                                                                    const std::string& url,
                                                                    const GetOptions& opts) {
    auto promise = std::make_shared<std::promise<GetResult>>();
    std::shared_future<GetResult> future = promise->get_future().share();
    bool admitted = false;
    {
        std::lock_guard<std::mutex> lk(asyncMutex_);
        if (!asyncShuttingDown_) {
            ++inflightAsync_;
            admitted = true;
        }
    }
    if (!admitted) {
        // Nothing may outlive teardown, so there is no thread to hand the
        // download to; the caller simply waits for it.
        promise->set_value(fetchAndStore(cacheKey, url, opts));
        return future;
    }
    std::thread([this, cacheKey, url, opts, promise]() {
        try {
            promise->set_value(fetchAndStore(cacheKey, url, opts));
        } catch (...) {
            promise->set_exception(std::current_exception());
        }
        {
            std::lock_guard<std::mutex> lk(asyncMutex_);
            --inflightAsync_;
        }
        asyncCv_.notify_all();
    }).detach();
    return future;
}

GetResult StrategyEngine::fetchWithoutStore(const std::string& cacheKey, const std::string& url,
                                            const GetOptions& opts) {
    return fetchIntoMemory(cacheKey, url, opts, std::nullopt);
}

GetResult StrategyEngine::fetchIntoMemory(const std::string& cacheKey, const std::string& url,
                                          const GetOptions& opts,
                                          std::optional<std::pair<int64_t, int64_t>> range,
                                          int64_t* totalSize) {
    if (totalSize) *totalSize = -1;
    // Suppressed too, despite this strategy meaning "always go to the network".
    // The clash is only apparent: network-only is a statement about not reading
    // *bytes* from the cache, and this feature is not about bytes. Exempting it
    // would leave the one strategy that hits the origin hardest with no
    // protection at all.
    if (auto suppressed = consultNegativeCache(cacheKey, opts)) {
        return suppressedResult(cacheKey, *suppressed);
    }

    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::DownloadStarted;
        ev.cacheKey = cacheKey;
        events_->emit(ev);
    }

    // Same signed-URL policy as the stored paths: reuse a recorded non-expired
    // signature, mint a fresh one otherwise.
    const auto& resolver = opts.resolveSignedUrl ? opts.resolveSignedUrl : resolveSignedUrl_;
    CallbackSignedUrlStore urlStore(
        [this](const std::string& k) -> std::optional<SignedUrlResult> {
            auto e = index_.get(k);
            if (e.has_value() && !e->url.empty() && e->signedUrlExpiresAt > 0) {
                return SignedUrlResult{e->url, e->signedUrlExpiresAt};
            }
            return std::nullopt;
        },
        /*save*/ [](const std::string&, const SignedUrlResult&) {},
        /*erase*/ nullptr);
    SignedUrlSession urlSession(resolver, urlStore);
    urlSession.withLog(log_);
    const ResolvedSignedUrl signedUrl = urlSession.resolve(cacheKey);
    const std::string fetchUrl = signedUrl.url.empty() ? url : signedUrl.url;

    HttpRequest req;
    req.url = fetchUrl;
    req.method = "GET";
    // Network-only bypasses the cache as a *source of bytes*; it does not
    // discard what the entry remembers about how to reach the origin. The JS
    // core resolves the same three tiers here (`resolveFetchContext` with the
    // stored entry), and a caller repeating a network-only get without
    // restating its token expects it to keep working.
    auto storedEntry = index_.get(cacheKey);
    req.headers = replayRequestHeaders(storedEntry.has_value() ? &*storedEntry : nullptr, opts);
    req.applyTimeouts(opts.timeouts.over(downloads_.defaultTimeouts()));
    if (range) {
        req.headers["Range"] = "bytes=" + std::to_string(range->first) + "-" +
                               std::to_string(range->second - 1);
    }

    // Nothing may be written, so the body is held in memory - and capped, since
    // it is sized by the origin. Checked against Content-Length before any byte
    // arrives, and again as bytes arrive, for a missing or wrong header.
    const int64_t cap = maxInMemoryBodyBytes(opts);
    auto body = std::make_shared<std::vector<uint8_t>>();
    int status = 0;
    bool tooLarge = false;
    const auto giveUpTooLarge = [&] {
        tooLarge = true;
        body->clear();
        body->shrink_to_fit();
        // Cancellation is per URL; a stored download of the same key may share it.
        if (!downloads_.isCacheKeyInFlight(cacheKey)) downloads_.http().cancel(fetchUrl);
    };

    // This path bypasses the DownloadManager, so it has to time its own request
    // - otherwise its DownloadCompleted counts toward `avgNetworkLatencyMs`
    // carrying the default 0.
    const auto requestStartedAt = std::chrono::steady_clock::now();
    HttpResponse resp;
    downloads_.http().executeStreaming(
        req,
        [&](const uint8_t* data, size_t length) {
            const bool success = status == 0 || (status >= 200 && status < 300);
            if (tooLarge || !success) return;
            if (static_cast<int64_t>(body->size() + length) > cap) {
                giveUpTooLarge();
                return;
            }
            body->insert(body->end(), data, data + length);
        },
        [&](const HttpResponse& final) { resp = final; },
        [&](int statusCode, const std::unordered_map<std::string, std::string>& headers) {
            status = statusCode;
            if (statusCode < 200 || statusCode >= 300) return;
            const auto contentLength = findHeader(headers, "Content-Length");
            if (!contentLength) return;
            const int64_t announced = std::strtoll(contentLength->c_str(), nullptr, 10);
            if (announced > cap) {
                giveUpTooLarge();
            } else if (announced > 0) {
                body->reserve(static_cast<size_t>(announced));
            }
        });
    const double requestLatencyMs = std::chrono::duration<double, std::milli>(
                                        std::chrono::steady_clock::now() - requestStartedAt)
                                        .count();

    if (tooLarge) {
        const std::string message =
            "network-only: the response is larger than maxInMemoryBodyBytes (" +
            std::to_string(cap) +
            " bytes). Network-only bodies are held in memory; raise maxInMemoryBodyBytes, "
            "use stream() for video, or network-first to store large files";
        if (events_) {
            CacheEvent ev{};
            ev.type = EventType::DownloadFailed;
            ev.cacheKey = cacheKey;
            ev.reason = message;
            ev.httpStatus = status;
            events_->emit(ev);
        }
        // Not remembered as a failure: the origin answered fine.
        GetResult result;
        result.cacheKey = cacheKey;
        result.error = message;
        result.errorCode = MC_ERROR_BODY_TOO_LARGE;
        return result;
    }

    // Any non-2xx is a failure - matches the JS core, which rejects on
    // `!response.ok` (a 404/403 must not report success).
    if (resp.statusCode < 200 || resp.statusCode >= 300 || !resp.error.empty()) {
        if (events_) {
            CacheEvent ev{};
            ev.type = EventType::DownloadFailed;
            ev.cacheKey = cacheKey;
            ev.reason = resp.error.empty() ? "HTTP " + std::to_string(resp.statusCode) : resp.error;
            ev.httpStatus = resp.statusCode;
            events_->emit(ev);
        }
        // Terminal by construction on this path: it bypasses the
        // DownloadManager, so there was only ever one attempt.
        rememberFailure(cacheKey, url, opts, resp.statusCode, resp.error, resp.headers);
        GetResult result;
        result.cacheKey = cacheKey;
        result.error = resp.error.empty() ? "HTTP " + std::to_string(resp.statusCode) : resp.error;
        return result;
    }

    if (totalSize) {
        *totalSize = DownloadManager::parseTotalSizeFromHeaders(resp.headers, resp.statusCode);
        if (*totalSize <= 0 && resp.statusCode == 200) *totalSize = static_cast<int64_t>(body->size());
    }

    // An origin that ignores Range answers 200 with the whole resource.
    if (range && resp.statusCode == 200) {
        const auto size = static_cast<int64_t>(body->size());
        const int64_t from = std::min(range->first, size);
        const int64_t to = std::min(range->second, size);
        body->erase(body->begin() + to, body->end());
        body->erase(body->begin(), body->begin() + from);
        body->shrink_to_fit();
    }

    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::DownloadCompleted;
        ev.cacheKey = cacheKey;
        ev.sizeBytes = static_cast<int64_t>(body->size());
        ev.latencyMs = requestLatencyMs;
        events_->emit(ev);
    }

    GetResult result;
    result.cacheKey = cacheKey;
    result.fromCache = false;
    result.sizeBytes = static_cast<int64_t>(body->size());
    result.body = std::move(body);
    return result;
}

// ─── StrategyHandler ──────────────────────────────────────────────────

StrategyHandler::StrategyHandler(StrategyEngine& engine, std::string cacheKey, std::string url,
                                 const GetOptions& opts, std::optional<CacheEntry> entry,
                                 Freshness freshness)
    : engine_(engine),
      cacheKey_(std::move(cacheKey)),
      url_(std::move(url)),
      opts_(opts),
      entry_(std::move(entry)),
      freshness_(freshness),
      startedAt_(std::chrono::steady_clock::now()) {}

GetResult StrategyHandler::produced(GetResult result) {
    if (result.error.empty()) produced_.push_back(result);
    return result;
}

bool StrategyHandler::producedHere(const GetResult& result) const {
    return std::any_of(produced_.begin(), produced_.end(), [&](const GetResult& p) {
        return p.uri == result.uri && p.cacheKey == result.cacheKey &&
               p.fromCache == result.fromCache && p.sizeBytes == result.sizeBytes;
    });
}

std::optional<GetResult> StrategyHandler::cacheMatch(CacheMatchOptions match) {
    // The live entry, not the snapshot: a strategy may have fetched before
    // looking (a cache/network race), and the answer should reflect that.
    auto current = engine_.index_.get(cacheKey_);
    if (current.has_value()) {
        const Freshness freshness = engine_.freshnessOf(current);
        const bool accepted = freshness == Freshness::Fresh ||
                              (match.acceptStale && freshness == Freshness::Stale) ||
                              (match.acceptMustRevalidate && !engine_.isExpired(*current));
        if (accepted && engine_.canServeCachedOrSelfHeal(cacheKey_, *current)) {
            return produced(engine_.serveHit(cacheKey_, url_, opts_, std::move(*current), startedAt_));
        }
    }
    missPending_ = true;
    return std::nullopt;
}

GetResult StrategyHandler::fetchAndCachePut(int64_t deadlineMs) {
    std::shared_future<GetResult> download;
    if (pendingDownload_.has_value()) {
        download = *pendingDownload_;
    } else {
        // Consulted here rather than left to `fetchAndStore` purely for the
        // accounting: a request that never left is not a cache miss, and
        // counting it as one would let a broken asset re-requested on every
        // render drag the hit rate to nothing. Suppression stops the
        // *request*, not the serve - `serveStale()` can still hand over bytes.
        if (auto suppressed = engine_.consultNegativeCache(cacheKey_, opts_)) {
            missPending_ = false;
            return StrategyEngine::suppressedResult(cacheKey_, *suppressed);
        }
        if (missPending_) {
            missPending_ = false;
            engine_.reportMiss(cacheKey_);
        }
        if (deadlineMs < 0) return produced(engine_.fetchAndStore(cacheKey_, url_, opts_));
        download = engine_.fetchAndStoreDetached(cacheKey_, url_, opts_);
    }

    if (deadlineMs >= 0 &&
        download.wait_for(std::chrono::milliseconds(deadlineMs)) != std::future_status::ready) {
        pendingDownload_ = download;
        GetResult late;
        late.cacheKey = cacheKey_;
        late.error = "no answer from the network within " + std::to_string(deadlineMs) +
                     "ms; the download continues in the background";
        late.errorCode = MC_ERROR_DEADLINE_EXCEEDED;
        return late;
    }
    pendingDownload_.reset();
    return produced(download.get());
}

GetResult StrategyHandler::fetch() {
    return produced(engine_.fetchWithoutStore(cacheKey_, url_, opts_));
}

std::optional<GetResult> StrategyHandler::serveStale() {
    auto stale = engine_.tryServeStaleOnError(cacheKey_, url_, opts_);
    if (!stale.has_value()) return std::nullopt;
    return produced(std::move(*stale));
}

void StrategyHandler::revalidate() {
    engine_.revalidateInBackground(cacheKey_, url_, opts_);
}

GetResult StrategyHandler::miss(const std::string& message) const {
    GetResult result;
    result.cacheKey = cacheKey_;
    result.error = message;
    return result;
}

void StrategyEngine::registerCaller(const std::string& cacheKey, uint64_t requestId) {
    std::lock_guard<std::mutex> lk(callerMutex_);
    callersByCacheKey_[cacheKey].push_back(requestId);
}

void StrategyEngine::releaseCaller(const std::string& cacheKey, uint64_t requestId) {
    std::lock_guard<std::mutex> lk(callerMutex_);
    auto it = callersByCacheKey_.find(cacheKey);
    if (it == callersByCacheKey_.end()) return;
    auto& ids = it->second;
    auto found = std::find(ids.begin(), ids.end(), requestId);
    if (found != ids.end()) ids.erase(found);
    if (ids.empty()) callersByCacheKey_.erase(it);
}

bool StrategyEngine::withdrawCaller(const std::string& cacheKey, uint64_t requestId) {
    // No identity means the caller is not claiming to be one of several - it is
    // asking for the old, unconditional behaviour, and gets it.
    if (requestId == 0) return true;

    std::lock_guard<std::mutex> lk(callerMutex_);
    auto it = callersByCacheKey_.find(cacheKey);
    if (it == callersByCacheKey_.end()) return true;

    auto& ids = it->second;
    auto found = std::find(ids.begin(), ids.end(), requestId);
    if (found != ids.end()) ids.erase(found);
    if (ids.empty()) {
        callersByCacheKey_.erase(it);
        return true;
    }
    // Somebody else is still waiting on these bytes. Note that this is also the
    // answer when `requestId` was never registered and others are live: a stale
    // or repeated cancel must not be able to abort a download on behalf of
    // callers that never asked it to.
    return false;
}

void StrategyEngine::withdrawAllCallers(const std::string& cacheKey) {
    std::lock_guard<std::mutex> lk(callerMutex_);
    callersByCacheKey_.erase(cacheKey);
}

GetResult StrategyEngine::fetchAndStore(const std::string& cacheKey, const std::string& url,
                                        const GetOptions& opts, bool conditional) {
    // Negative cache: answered before the caller registry and the leader gate,
    // so a suppressed request consumes no download slot and never joins a
    // coalescing group. The point of the feature is that a broken asset costs
    // nothing, and a suppression that still parked a caller behind a queue
    // would not be that.
    if (auto suppressed = consultNegativeCache(cacheKey, opts)) {
        return suppressedResult(cacheKey, *suppressed);
    }

    // Registered before the leader gate and released on every way out, so the
    // window in which a cancel can see this caller covers the whole time it is
    // waiting for the bytes - including the follower's parked wait below.
    registerCaller(cacheKey, opts.requestId);
    struct CallerGuard {
        StrategyEngine& engine;
        const std::string& cacheKey;
        uint64_t requestId;
        ~CallerGuard() { engine.releaseCaller(cacheKey, requestId); }
    } callerGuard{*this, cacheKey, opts.requestId};

    // §P1.5g leader gate: only one concurrent caller per key executes the
    // download + write + lifecycle-event emission. Others subscribe to the
    // leader's shared_future<GetResult> and return the same result.
    std::shared_future<GetResult> shared;
    std::shared_ptr<std::promise<GetResult>> leaderPromise;
    {
        std::lock_guard<std::mutex> lk(inflightFetchMutex_);
        auto it = inflightFetches_.find(cacheKey);
        if (it != inflightFetches_.end()) {
            shared = it->second;
        } else {
            leaderPromise = std::make_shared<std::promise<GetResult>>();
            shared = leaderPromise->get_future().share();
            inflightFetches_[cacheKey] = shared;
        }
    }

    if (!leaderPromise) {
        // Subscriber - block until the leader publishes its GetResult.
        return shared.get();
    }

    GetResult result;
    try {
        result = fetchAndStoreLeader(cacheKey, url, opts, conditional);
    } catch (...) {
        {
            std::lock_guard<std::mutex> lk(inflightFetchMutex_);
            inflightFetches_.erase(cacheKey);
        }
        leaderPromise->set_exception(std::current_exception());
        throw;
    }

    {
        std::lock_guard<std::mutex> lk(inflightFetchMutex_);
        inflightFetches_.erase(cacheKey);
    }
    leaderPromise->set_value(result);
    return result;
}

GetResult StrategyEngine::fetchAndStoreLeader(const std::string& cacheKey, const std::string& url,
                                              const GetOptions& opts, bool conditional) {
    std::string resolvedUrl = url;
    int64_t signedUrlExpiresAt = 0;
    const auto& resolver = opts.resolveSignedUrl ? opts.resolveSignedUrl : resolveSignedUrl_;

    // Signed-URL lifecycle (resolve-once / reuse-until-expiry / re-resolve-once)
    // delegated to the shared SignedUrlSession so `get`, `stream` and members
    // share one tested implementation. The leader keys records by cache key on
    // the CacheIndex entry; reuse strictness (only reuse a recorded **known**
    // expiry, `signedUrlExpiresAt > 0`) lives in this store's `load()` to
    // preserve the leader's exact behaviour. `save`/`erase` are no-ops here -
    // the leader persists `url` + `signedUrlExpiresAt` on the final CacheEntry
    // only on success (see below), never speculatively.
    CallbackSignedUrlStore urlStore(
        [this](const std::string& k) -> std::optional<SignedUrlResult> {
            auto e = index_.get(k);
            if (e.has_value() && !e->url.empty() && e->signedUrlExpiresAt > 0) {
                return SignedUrlResult{e->url, e->signedUrlExpiresAt};
            }
            return std::nullopt;
        },
        /*save*/ [](const std::string&, const SignedUrlResult&) {},
        /*erase*/ nullptr);
    SignedUrlSession urlSession(resolver, urlStore);
    urlSession.withLog(log_);

    // Whether we reused a previously-cached signed URL (vs minting a fresh one
    // this call). A 403 on a *reused* URL means the signature went stale and
    // earns one free re-resolve below; a 403 on a *fresh* URL is a genuine
    // authorization failure and is governed directly by the retry policy.
    ResolvedSignedUrl signedUrl = urlSession.resolve(cacheKey);
    if (!signedUrl.url.empty()) {
        resolvedUrl = signedUrl.url;
        signedUrlExpiresAt = signedUrl.expiresAt;
    }
    const bool urlWasReused = signedUrl.wasReused;

    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::DownloadStarted;
        ev.cacheKey = cacheKey;
        events_->emit(ev);
    }

    std::promise<DownloadResult> promise;
    std::future<DownloadResult> future = promise.get_future();

    // Build the outgoing request via the 3-tier resolver so a refetch
    // replays the stored entry.requestDefaults (headers, credentials, retry,
    // priority). Falls through to opts.headers when no entry is on disk.
    auto existingEntry = index_.get(cacheKey);
    FetchContextDefaults defaults;
    defaults.strategy = strategy();
    defaults.ignoreServerHeaders = ignoreServerHeaders_;
    defaults.includeQueryString = includeQueryString_;
    ResolvedFetchContext rfc = resolveFetchContext(
        opts, existingEntry.has_value() ? &*existingEntry : nullptr, defaults);

    DownloadRequest req;
    req.cacheKey = cacheKey;
    req.url = resolvedUrl;
    req.fromBytes = -1;
    req.toBytes = -1;
    req.priority = rfc.priority;
    req.headers = rfc.headers;
    req.timeouts = opts.timeouts;

    // Effective retry policy for this request: per-call > per-entry > cache
    // default. We materialise it (rather than leaving `retryOverride` empty to
    // let the DownloadManager fall back to its own copy) so we can derive the
    // 403-fail-fast variant below from the *same* effective policy.
    RetryPolicy effectivePolicy = opts.retry.has_value()
        ? *opts.retry
        : (existingEntry.has_value() && existingEntry->retry.has_value()
               ? *existingEntry->retry
               : retryPolicy_);
    req.retryOverride = effectivePolicy;

    // Reused signed URL: a 403 almost certainly means the signature lapsed, so
    // fail the dead URL fast (don't spend the retry budget on it) and let the
    // single free re-resolve below mint a fresh one. We only force 403 fast-fail
    // for *this* first attempt; the post-re-resolve request uses the unmodified
    // effective policy so a fresh-URL 403 obeys `perStatusCode`.
    if (resolver && urlWasReused) {
        RetryPolicy firstAttempt = effectivePolicy;
        StatusCodeRetryPolicy noRetry403;
        noRetry403.retry = false;
        firstAttempt.http.perStatusCode[403] = noRetry403;
        req.retryOverride = firstAttempt;
    }

    // Conditional request: send If-None-Match / If-Modified-Since for
    // revalidation. Network-only never gets here - it fetches through
    // `fetchWithoutStore`, which has nothing to revalidate.
    if (conditional && existingEntry.has_value()) {
        if (!existingEntry->etag.empty()) {
            req.headers["If-None-Match"] = existingEntry->etag;
        }
        if (!existingEntry->lastModified.empty()) {
            req.headers["If-Modified-Since"] = existingEntry->lastModified;
        }
    }

    // Set the on-disk filename now so the streaming write lands at the right
    // path. Honours `opts.filename > opts.naming > config.naming > URL basename`.
    ensureDownloadFilename(cacheKey, resolvedUrl.empty() ? url : resolvedUrl, opts);

    downloads_.enqueue(req, nullptr,
        [&promise](const DownloadResult& result) {
            promise.set_value(result);
        });

    DownloadResult dr = future.get();

    // One free signed-URL re-resolve on a 403 - but only for a *reused* URL
    // (a fresh URL's 403 is real and already obeyed the retry policy above).
    // The re-download uses the unmodified effective policy, so if the freshly
    // signed URL *still* 403s it's governed by `perStatusCode` (and retries
    // reuse that fresh URL - no re-resolve per attempt). Matches the JS
    // `cache.get()` two-layer model.
    if (!dr.success && urlSession.shouldFreeReResolve(signedUrl, dr.httpStatus == 403)) {
        // A signature that expired while the bytes were still in flight. The
        // recovery below is invisible on success, and on failure looks like a
        // plain 403 - neither tells anyone the URL lifetime is too short for
        // the download it has to cover.
        MC_WARN(log_, MC_LOG_EVENT_SIGNED_URL_EXPIRED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
                log::i64(MC_LOG_FIELD_HTTP_STATUS, dr.httpStatus), log::reason("reused-url-rejected"));
        ResolvedSignedUrl refreshed = urlSession.resolve(cacheKey, /*forceRefresh=*/true);
        if (!refreshed.url.empty() && refreshed.url != resolvedUrl) {
            resolvedUrl = refreshed.url;
            signedUrlExpiresAt = refreshed.expiresAt;
            std::promise<DownloadResult> retryPromise;
            std::future<DownloadResult> retryFuture = retryPromise.get_future();
            DownloadRequest retryReq = req;
            retryReq.url = resolvedUrl;
            retryReq.retryOverride = effectivePolicy;
            downloads_.enqueue(retryReq, nullptr,
                [&retryPromise](const DownloadResult& result) {
                    retryPromise.set_value(result);
                });
            dr = retryFuture.get();
        }
    }

    if (!dr.success) {
        // Bytes landed and the transfer then failed or was cancelled. This is a
        // whole-asset fetch, so what is on disk is a truncated copy of the *new*
        // asset (the attempt reset the object before its first byte) and nothing
        // resumes from it - a retry restarts at zero. Leaving it behind is what
        // turned a cancel into a key that reported a hit and served an empty URI
        // for the rest of the process's life. Drop the bytes and the row
        // together.
        //
        // A fetch that never got a byte - 403, 500, DNS, offline - takes none of
        // this: the previous copy is untouched, which is exactly what
        // stale-if-error goes on to serve below.
        if (dr.bytesDownloaded > 0) {
            MC_DEBUG(log_, MC_LOG_EVENT_CACHE_STORE_SKIPPED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
                     log::i64(MC_LOG_FIELD_BYTES, dr.bytesDownloaded),
                     log::reason("partial-discarded"));
            // Cleanup runs on a path that is already reporting a failure, and it
            // reaches a host-supplied storage adapter. Letting it throw would
            // replace that failure with an exception raised at every coalesced
            // caller - a worse answer than the one they were about to get, for a
            // problem none of them can act on. The leftover bytes are the sync
            // pass's job from here.
            try {
                store_.deleteAll(cacheKey);
                index_.remove(cacheKey);
            } catch (const std::exception& e) {
                MC_WARN(log_, MC_LOG_EVENT_STORAGE_DELETE_FAILED,
                        log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
                        log::i64(MC_LOG_FIELD_BYTES, dr.bytesDownloaded),
                        log::reason("partial-discard-failed"), log::err(e));
            } catch (...) {
                MC_WARN(log_, MC_LOG_EVENT_STORAGE_DELETE_FAILED,
                        log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
                        log::i64(MC_LOG_FIELD_BYTES, dr.bytesDownloaded),
                        log::reason("partial-discard-failed"));
            }
        }
        if (events_) {
            CacheEvent ev{};
            ev.type = EventType::DownloadFailed;
            ev.cacheKey = cacheKey;
            ev.reason = dr.errorMessage;
            ev.httpStatus = dr.httpStatus;
            events_->emit(ev);
        }
        // Terminal, and reached exactly once per request: DownloadManager has
        // already exhausted both retry lanes by the time it reports `!success`,
        // and it emits nothing failure-shaped of its own per attempt. So this
        // is the one place a failure gets written down - the retry count and
        // the escalation curve both stay honest without any deduplication.
        //
        // Note the ordering against the partial discard above: the bytes and
        // the row go first, then the record is written onto whatever is left.
        // Reversing them would have the discard delete the record it just made.
        rememberFailure(cacheKey, url, opts, dr.httpStatus, dr.errorMessage, dr.responseHeaders);
        // Carry the failure on the result (parity with the range path) so the
        // C ABI / SDK handles can surface the cause instead of an empty result.
        GetResult failed;
        failed.cacheKey = cacheKey;
        failed.error = dr.errorMessage.empty()
            ? (dr.httpStatus > 0 ? "HTTP " + std::to_string(dr.httpStatus) : "download failed")
            : dr.errorMessage;
        return failed;
    }

    // 304 Not Modified - revalidation successful, refresh TTL and return cached data
    if (dr.httpStatus == 304 && existingEntry.has_value()) {
        MC_DEBUG(log_, MC_LOG_EVENT_REVALIDATE_NOT_MODIFIED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey));
        auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();

        TtlResult ttlResult = resolveTtl(dr.responseHeaders, opts.ttl, ttl_,
                                          opts.ignoreServerHeaders || ignoreServerHeaders_);
        CacheEntry updated = *existingEntry;
        updated.lastAccessedAt = now;
        updated.stale = ttlResult.stale;
        if (ttlResult.ttl >= 0) {
            updated.expiresAt = now + ttlResult.ttl * 1000;
            if (ttlResult.swrSeconds >= 0) {
                updated.swrExpiresAt = updated.expiresAt + ttlResult.swrSeconds * 1000;
            }
        }
        applyRequestDefaultsToEntry(updated, opts);
        index_.put(updated);

        // The origin answered, so whatever this asset was failing at is over.
        // Reached when stale-if-error has been serving an entry whose
        // revalidation kept 500ing and the origin has now recovered.
        clearFailureFor(cacheKey);
        eviction_.touch(cacheKey);
        GetResult result;
        result.cacheKey = cacheKey;
        result.fromCache = true;
        result.sizeBytes = updated.cachedBytes;
        if (auto file = store_.wholeFile(cacheKey, updated.totalSize)) result.uri = file->string();
        applyCacheWillRead(plugins_, store_, url, cacheKey, &opts, result.uri, updated.totalSize);
        return result;
    }

    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::DownloadCompleted;
        ev.cacheKey = cacheKey;
        ev.sizeBytes = dr.bytesDownloaded;
        // Without this the event carried the default 0 while still counting
        // toward `avgNetworkLatencyMs`, so ordinary `get()` traffic dragged the
        // average down to nothing.
        ev.latencyMs = dr.latencyMs;
        events_->emit(ev);
    }
    MC_DEBUG(log_, MC_LOG_EVENT_CACHE_STORED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
             log::i64(MC_LOG_FIELD_BYTES, dr.bytesDownloaded));

    auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();

    TtlResult ttlResult = resolveTtl(dr.responseHeaders, opts.ttl, ttl_,
                                      opts.ignoreServerHeaders || ignoreServerHeaders_);

    int64_t effectiveTotal = dr.totalSize;
    if (effectiveTotal <= 0 && dr.bytesDownloaded > 0) {
        effectiveTotal = dr.bytesDownloaded;
    }

    // Carry over the existing entry's persisted request defaults so a refetch
    // doesn't lose the headers/credentials/retry/etc that drove the fetch in
    // the first place. opts (applied below) takes last-wins precedence.
    CacheEntry entry;
    if (existingEntry.has_value()) {
        entry.strategy = existingEntry->strategy;
        entry.priority = existingEntry->priority;
        entry.credentials = existingEntry->credentials;
        entry.ignoreServerHeaders = existingEntry->ignoreServerHeaders;
        entry.includeQueryString = existingEntry->includeQueryString;
        entry.naming = existingEntry->naming;
        entry.version = existingEntry->version;
        entry.retry = existingEntry->retry;
        entry.requestHeaders = existingEntry->requestHeaders;
    }
    entry.cacheKey = cacheKey;
    entry.url = resolver ? resolvedUrl : url;
    entry.totalSize = effectiveTotal;
    entry.cachedBytes = dr.bytesDownloaded;
    entry.createdAt = now;
    entry.lastAccessedAt = now;
    entry.tags = opts.tags;
    if (signedUrlExpiresAt > 0) entry.signedUrlExpiresAt = signedUrlExpiresAt;
    if (ttlResult.ttl >= 0) {
        entry.expiresAt = now + ttlResult.ttl * 1000;
        if (ttlResult.swrSeconds >= 0) {
            entry.swrExpiresAt = entry.expiresAt + ttlResult.swrSeconds * 1000;
        }
    }
    entry.stale = ttlResult.stale;
    entry.pinned = opts.pinned;
    entry.complete = (effectiveTotal > 0 && dr.bytesDownloaded >= effectiveTotal);

    auto etagIt = dr.responseHeaders.find("etag");
    if (etagIt != dr.responseHeaders.end()) entry.etag = etagIt->second;
    auto lmIt = dr.responseHeaders.find("last-modified");
    if (lmIt != dr.responseHeaders.end()) entry.lastModified = lmIt->second;

    // Persist call-time options as request defaults for replay on later refetches.
    applyRequestDefaultsToEntry(entry, opts);

    GetResult result;
    result.cacheKey = cacheKey;
    result.fromCache = false;
    result.sizeBytes = dr.bytesDownloaded;
    if (auto file = store_.wholeFile(cacheKey, effectiveTotal)) result.uri = file->string();

    // cacheWillWrite observes the fresh body and rejects it by throwing. It runs
    // before the entry is indexed, so a rejected download is never served: its
    // bytes are dropped, along with any older row for the key whose bytes the
    // download has already overwritten.
    try {
        applyCacheWillWrite(plugins_, store_, url, cacheKey, &opts, result.uri, effectiveTotal);
    } catch (...) {
        MC_DEBUG(log_, MC_LOG_EVENT_CACHE_STORE_SKIPPED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
                 log::i64(MC_LOG_FIELD_BYTES, dr.bytesDownloaded),
                 log::reason("plugin-rejected"));
        try {
            store_.deleteAll(cacheKey);
            index_.remove(cacheKey);
        } catch (const std::exception& e) {
            MC_WARN(log_, MC_LOG_EVENT_STORAGE_DELETE_FAILED,
                    log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
                    log::i64(MC_LOG_FIELD_BYTES, dr.bytesDownloaded),
                    log::reason("plugin-rejected-discard-failed"), log::err(e));
        }
        throw;
    }

    // Any success voids the failure history - a single one, not a run of them,
    // because the alternative is an asset that recovered still being suppressed.
    // Before the put rather than after: `entry` is built fresh and carries no
    // `failure`, so the put would drop the record silently, with nobody told.
    clearFailureFor(cacheKey);
    index_.put(entry);

    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::CacheStored;
        ev.cacheKey = cacheKey;
        ev.sizeBytes = dr.bytesDownloaded;
        events_->emit(ev);
    }

    return result;
}

GetResult StrategyEngine::getRange(const std::string& cacheKey, const std::string& url,
                                   const GetOptions& opts, StreamingBehaviour streaming) {
    const int64_t fromBytes = opts.fromBytes;
    const int64_t toBytes = opts.toBytes;  // exclusive
    const int64_t length = toBytes - fromBytes;

    const StreamingFlags flags = streamingFlags(streaming);
    const bool preferCache = flags.readCache;
    const bool allowNetwork = flags.network;

    // Network-only: the window comes from the origin into memory - no coverage
    // read, nothing written, no entry - like a whole-file network-only get.
    if (allowNetwork && !flags.writeCache) {
        return fetchIntoMemory(cacheKey, url, opts, std::make_pair(fromBytes, toBytes));
    }

    auto nowMs = []() {
        return std::chrono::duration_cast<std::chrono::milliseconds>(
                   std::chrono::system_clock::now().time_since_epoch())
            .count();
    };

    // The window's `uri` is only meaningful for SPARSE storage on a file-backed
    // adapter, where the bytes sit at [fromBytes,toBytes) in the single backing
    // file. For SEGMENTED keys the bytes are spread across `<data>.seg.N`, and
    // an adapter that keeps no files has no path at all, so `uri` is empty and
    // the caller reads the window via `readRangeInto`/`mc_read_blocking` (which
    // spans segments). Mirrors the web, which returns bytes from composite
    // fragments with `storage: undefined` rather than a whole-asset path.
    auto windowUri = [&]() -> std::string {
        return store_.getStorageMode(cacheKey) == VideoStorageMode::Sparse
                   ? store_.getFilePath(cacheKey).string()
                   : std::string{};
    };

    // Serve the window only when *fully* covered (toBytes-exclusive, like getMissing).
    auto serveFromCache = [&]() -> std::optional<GetResult> {
        if (!store_.getRangeMap(cacheKey).contains(fromBytes, toBytes)) return std::nullopt;
        eviction_.touch(cacheKey);
        GetResult r;
        r.cacheKey = cacheKey;
        r.fromCache = true;
        r.sizeBytes = length;
        r.uri = windowUri();
        return r;
    };

    if (preferCache) {
        if (auto hit = serveFromCache()) {
            if (events_) {
                CacheEvent ev{}; ev.type = EventType::CacheHit; ev.cacheKey = cacheKey;
                events_->emit(ev);
            }
            return *hit;
        }
        if (!allowNetwork) {  // CacheOnly miss
            if (events_) {
                CacheEvent ev{}; ev.type = EventType::CacheMiss; ev.cacheKey = cacheKey;
                events_->emit(ev);
            }
            GetResult r; r.cacheKey = cacheKey;
            r.error = "cache-only: range [" + std::to_string(fromBytes) + "," +
                      std::to_string(toBytes) + ") not cached";
            return r;
        }
    }

    // ── Signed-URL resolution - shared SignedUrlSession, index-backed store ──
    // Same policy/strictness as the whole-file leader: reuse a recorded
    // non-expired (>0) signature, mint fresh otherwise, one free re-resolve on a
    // reused-URL 403. Persistence stays on the final CacheEntry (save = no-op).
    const auto& resolver =
        opts.resolveSignedUrl ? opts.resolveSignedUrl : resolveSignedUrl_;
    CallbackSignedUrlStore urlStore(
        [this](const std::string& k) -> std::optional<SignedUrlResult> {
            auto e = index_.get(k);
            if (e.has_value() && !e->url.empty() && e->signedUrlExpiresAt > 0) {
                return SignedUrlResult{e->url, e->signedUrlExpiresAt};
            }
            return std::nullopt;
        },
        /*save*/ [](const std::string&, const SignedUrlResult&) {},
        /*erase*/ nullptr);
    SignedUrlSession urlSession(resolver, urlStore);
    urlSession.withLog(log_);

    std::string resolvedUrl = url;
    int64_t signedUrlExpiresAt = 0;
    ResolvedSignedUrl signedUrl = urlSession.resolve(cacheKey);
    if (!signedUrl.url.empty()) {
        resolvedUrl = signedUrl.url;
        signedUrlExpiresAt = signedUrl.expiresAt;
    }

    // Fetch context (headers/priority) + effective retry policy, mirroring the
    // leader's 3-tier resolution so a ranged refetch replays stored defaults.
    auto existingEntry = index_.get(cacheKey);
    FetchContextDefaults defaults;
    defaults.strategy = strategy();
    defaults.ignoreServerHeaders = ignoreServerHeaders_;
    defaults.includeQueryString = includeQueryString_;
    ResolvedFetchContext rfc = resolveFetchContext(
        opts, existingEntry.has_value() ? &*existingEntry : nullptr, defaults);

    RetryPolicy effectivePolicy = opts.retry.has_value()
        ? *opts.retry
        : (existingEntry.has_value() && existingEntry->retry.has_value()
               ? *existingEntry->retry
               : retryPolicy_);

    ensureDownloadFilename(cacheKey, resolvedUrl.empty() ? url : resolvedUrl, opts);

    if (events_) {
        CacheEvent ev{}; ev.type = EventType::DownloadStarted; ev.cacheKey = cacheKey;
        events_->emit(ev);
    }

    // Gap-fill only the missing sub-ranges over a ranged request. downloadMissing
    // computes the gaps (getMissing), status-gates writes (no error body lands),
    // and writes each gap at its true offset under `cacheKey`.
    auto fill = [&](const std::string& fetchUrl,
                    std::optional<RetryPolicy> retry) -> DownloadResult {
        std::promise<DownloadResult> p;
        std::future<DownloadResult> f = p.get_future();
        downloads_.downloadMissing(cacheKey, fetchUrl, fromBytes, toBytes, rfc.priority,
                                   /*onProgress*/ nullptr,
                                   [&p](const DownloadResult& r) { p.set_value(r); },
                                   rfc.headers, retry, opts.timeouts);
        return f.get();
    };

    // Reused signed URL: fail a 403 fast so the single free re-resolve fires,
    // rather than spending the retry budget on a dead signature (leader parity).
    RetryPolicy firstPolicy = effectivePolicy;
    if (signedUrl.wasReused) {
        StatusCodeRetryPolicy noRetry403; noRetry403.retry = false;
        firstPolicy.http.perStatusCode[403] = noRetry403;
    }
    DownloadResult dr = fill(resolvedUrl, firstPolicy);

    if (!dr.success &&
        urlSession.shouldFreeReResolve(signedUrl, dr.httpStatus == 403)) {
        ResolvedSignedUrl refreshed = urlSession.resolve(cacheKey, /*forceRefresh=*/true);
        if (!refreshed.url.empty() && refreshed.url != resolvedUrl) {
            resolvedUrl = refreshed.url;
            signedUrlExpiresAt = refreshed.expiresAt;
            dr = fill(resolvedUrl, effectivePolicy);
        }
    }

    if (!dr.success) {
        // network-first: fall back to cached coverage of the window if present.
        if (flags.fallbackToCacheOnError) {
            if (auto hit = serveFromCache()) return *hit;
        }
        if (events_) {
            CacheEvent ev{}; ev.type = EventType::DownloadFailed; ev.cacheKey = cacheKey;
            ev.reason = dr.errorMessage; events_->emit(ev);
        }
        GetResult r; r.cacheKey = cacheKey;
        r.error = dr.errorMessage.empty() ? "range fetch failed" : dr.errorMessage;
        return r;
    }

    // DownloadManager does not persist the index - do it now so the warmed
    // window survives a restart (reload-safe).
    store_.persistIndex(cacheKey);

    if (!store_.getRangeMap(cacheKey).contains(fromBytes, toBytes)) {
        GetResult r; r.cacheKey = cacheKey;
        r.error = "range incomplete after fetch (origin may not honour Range)";
        return r;
    }

    // Register / refresh the parent entry for eviction + reuse. A range get
    // never asserts whole-file completeness, so `complete` only flips when the
    // origin reported a total size (Content-Range) and we happen to hold it all.
    TtlResult ttlResult = resolveTtl(dr.responseHeaders, opts.ttl, ttl_,
                                     opts.ignoreServerHeaders || ignoreServerHeaders_);
    {
        auto now = nowMs();
        CacheEntry entry = existingEntry.has_value() ? *existingEntry : CacheEntry{};
        entry.cacheKey = cacheKey;
        entry.url = resolver ? resolvedUrl : url;
        if (dr.totalSize > 0) entry.totalSize = dr.totalSize;
        entry.cachedBytes = store_.getCachedBytes(cacheKey);
        if (entry.createdAt == 0) entry.createdAt = now;
        entry.lastAccessedAt = now;
        if (!opts.tags.empty()) entry.tags = opts.tags;
        if (signedUrlExpiresAt > 0) entry.signedUrlExpiresAt = signedUrlExpiresAt;
        if (ttlResult.ttl >= 0) {
            entry.expiresAt = now + ttlResult.ttl * 1000;
            if (ttlResult.swrSeconds >= 0) {
                entry.swrExpiresAt = entry.expiresAt + ttlResult.swrSeconds * 1000;
            }
        }
        entry.stale = ttlResult.stale;
        entry.pinned = opts.pinned;
        entry.complete = (entry.totalSize > 0 && entry.cachedBytes >= entry.totalSize);
        auto etagIt = dr.responseHeaders.find("etag");
        if (etagIt != dr.responseHeaders.end()) entry.etag = etagIt->second;
        auto lmIt = dr.responseHeaders.find("last-modified");
        if (lmIt != dr.responseHeaders.end()) entry.lastModified = lmIt->second;
        applyRequestDefaultsToEntry(entry, opts);
        index_.put(entry);
    }

    if (events_) {
        CacheEvent ev{}; ev.type = EventType::DownloadCompleted; ev.cacheKey = cacheKey;
        ev.sizeBytes = dr.bytesDownloaded; ev.latencyMs = dr.latencyMs;
        events_->emit(ev);
    }

    GetResult result;
    result.cacheKey = cacheKey;
    result.fromCache = false;
    result.sizeBytes = length;
    result.uri = windowUri();
    return result;
}

GetResult StrategyEngine::getRangeBySeconds(const std::string& cacheKey,
                                            const std::string& url,
                                            const GetOptions& opts,
                                            StreamingBehaviour streaming) {
    auto bytes = resolveSecondsToByteRange(cacheKey, url, opts, streaming);
    if (!bytes) {
        // Soft miss - parity with the web `get({ fromSeconds })` null result: empty
        // uri AND no error, so frameworks surface "no bytes" rather than a throw.
        if (events_) {
            CacheEvent ev{}; ev.type = EventType::CacheMiss; ev.cacheKey = cacheKey;
            events_->emit(ev);
        }
        GetResult r; r.cacheKey = cacheKey; r.fromCache = false;
        return r;
    }
    GetOptions byteOpts = opts;
    byteOpts.fromBytes = bytes->first;
    byteOpts.toBytes = bytes->second;
    byteOpts.fromSeconds = -1;
    byteOpts.toSeconds = -1;
    return getRange(cacheKey, url, byteOpts, streaming);
}

std::optional<std::pair<int64_t, int64_t>>
StrategyEngine::resolveSecondsToByteRange(const std::string& cacheKey,
                                          const std::string& url,
                                          const GetOptions& opts,
                                          StreamingBehaviour streaming) {
    const bool allowNetwork = streamingFlags(streaming).network;

    // Twelve different things can stop this resolution, and every one of them
    // returns the same empty answer to the caller - which then reports a
    // routine cache miss. The reason is the only way to tell "this file has no
    // moov" from "the network is down" from "cache-only and nothing warmed".
    const auto giveUp = [&](const char* why) -> std::optional<std::pair<int64_t, int64_t>> {
        MC_WARN(log_, MC_LOG_EVENT_VIDEO_MOOV_FAILED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
                log::reason(why));
        return std::nullopt;
    };

    constexpr int64_t kProbeEnd = 64 * 1024;
    int64_t totalSize = -1;
    std::optional<std::vector<uint8_t>> head;
    // [s, e) of the resource, or nullopt when it can't be had.
    std::function<std::optional<std::vector<uint8_t>>(int64_t, int64_t)> readWindow;

    if (allowNetwork && !streamingFlags(streaming).writeCache) {
        // Network-only writes nothing, so each probe goes from the origin into
        // memory - the same request a byte-range network-only get makes.
        readWindow = [&](int64_t s, int64_t e) -> std::optional<std::vector<uint8_t>> {
            int64_t reportedTotal = -1;
            GetResult r = fetchIntoMemory(cacheKey, url, opts, std::make_pair(s, e), &reportedTotal);
            if (!r.error.empty() || !r.body || r.body->empty()) return std::nullopt;
            if (reportedTotal > 0) totalSize = reportedTotal;
            return *r.body;
        };
        head = readWindow(0, kProbeEnd);
        if (!head) return giveUp("probe-failed");
    } else {
        // Resolve a (possibly signed) fetch URL - same index-backed policy as the
        // byte getRange (reuse a recorded non-expired signature, mint otherwise).
        const auto& resolver =
            opts.resolveSignedUrl ? opts.resolveSignedUrl : resolveSignedUrl_;
        CallbackSignedUrlStore urlStore(
            [this](const std::string& k) -> std::optional<SignedUrlResult> {
                auto e = index_.get(k);
                if (e.has_value() && !e->url.empty() && e->signedUrlExpiresAt > 0) {
                    return SignedUrlResult{e->url, e->signedUrlExpiresAt};
                }
                return std::nullopt;
            },
            [](const std::string&, const SignedUrlResult&) {}, nullptr);
        SignedUrlSession urlSession(resolver, urlStore);
        urlSession.withLog(log_);
        ResolvedSignedUrl signedUrl = urlSession.resolve(cacheKey);
        const std::string resolvedUrl = signedUrl.url.empty() ? url : signedUrl.url;
        if (resolvedUrl.empty()) return giveUp("no-url");  // no byte source

        auto blockingFill = [this, cacheKey, resolvedUrl, &opts](int64_t s, int64_t e) -> DownloadResult {
            std::promise<DownloadResult> p;
            std::future<DownloadResult> f = p.get_future();
            downloads_.downloadMissing(
                cacheKey, resolvedUrl, s, e, DownloadPriority::High, /*onProgress*/ nullptr,
                [&p](const DownloadResult& r) { p.set_value(r); },
                /*headers*/ {}, /*retry*/ std::nullopt, opts.timeouts);
            return f.get();
        };
        // Served from the store, filling a gap first when the network is allowed.
        readWindow = [this, cacheKey, allowNetwork, blockingFill](int64_t s, int64_t e)
            -> std::optional<std::vector<uint8_t>> {
            if (!store_.getRangeMap(cacheKey).contains(s, e)) {
                if (!allowNetwork) return std::nullopt;
                if (!blockingFill(s, e).success) return std::nullopt;
            }
            auto bytes = store_.readRange(cacheKey, s, e);
            if (!bytes || bytes->empty()) return std::nullopt;
            return bytes;
        };

        // ── Probe the head: discover totalSize + locate the moov. ──
        if (auto e = index_.get(cacheKey); e.has_value() && e->totalSize > 0) {
            totalSize = e->totalSize;
        }
        if (totalSize <= 0 ||
            !store_.getRangeMap(cacheKey).contains(0, std::min(totalSize, kProbeEnd))) {
            if (!allowNetwork) {
                if (totalSize <= 0) return giveUp("cache-only-unknown-size");  // cache-only, nothing known
            } else {
                DownloadResult dr = blockingFill(0, kProbeEnd);
                if (!dr.success) return giveUp("probe-failed");
                if (dr.totalSize > 0) totalSize = dr.totalSize;
            }
        }
        if (totalSize <= 0) return giveUp("unknown-total-size");
        head = readWindow(0, std::min(totalSize, kProbeEnd));
        if (!head) return giveUp("head-fetch-failed");
    }
    if (totalSize <= 0) return giveUp("unknown-total-size");

    Mp4Layout layout = detectLayout(head->data(), head->size());
    std::vector<Mp4TrackInfo> tracks;

    if (layout.moov && layout.moov->size > 0 &&
        layout.moov->offset + layout.moov->size <=
            static_cast<int64_t>(head->size())) {
        // moov fully inside the head probe (fast-fromBytes / small file).
        tracks = parseMoov(head->data() + layout.moov->offset,
                           static_cast<size_t>(layout.moov->size));
    } else if (layout.moov && layout.moov->size > 0) {
        // moov located but beyond the probe - fetch its exact byte range.
        const int64_t mOff = layout.moov->offset;
        const int64_t mSize = layout.moov->size;
        auto moov = readWindow(mOff, mOff + mSize);
        if (!moov) return giveUp("moov-fetch-failed");
        tracks = parseMoov(moov->data(), moov->size());
    } else if (layout.mdat && layout.mdat->size > 0) {
        // No moov in the head and not fast-fromBytes → infer a tail moov after mdat.
        const int64_t mdatEnd = layout.mdat->offset + layout.mdat->size;
        if (mdatEnd > static_cast<int64_t>(head->size()) && mdatEnd < totalSize) {
            const int64_t mOff = mdatEnd;
            const int64_t mSize = totalSize - mdatEnd;
            auto tail = readWindow(mOff, mOff + mSize);
            if (!tail) return giveUp("tail-fetch-failed");
            // The fetched range starts on the moov box boundary.
            Mp4Layout tailLayout = detectLayout(tail->data(), tail->size());
            if (tailLayout.moov && tailLayout.moov->size > 0) {
                tracks = parseMoov(tail->data() + tailLayout.moov->offset,
                                   static_cast<size_t>(tailLayout.moov->size));
            } else {
                tracks = parseMoov(tail->data(), tail->size());
            }
        }
    }

    if (tracks.empty()) return giveUp("no-tracks");

    // seconds → bytes: proportional to the first track's duration (mirrors the
    // JS `resolveSecondsToBytes` / native `resolvePrefetchSecondsToBytes`).
    const auto secToByte = [&](double sec) -> int64_t {
        const auto& t = tracks.front();
        if (t.duration <= 0 || t.timescale <= 0) return -1;
        const double durationMs =
            (static_cast<double>(t.duration) / t.timescale) * 1000.0;
        if (durationMs <= 0.0) return -1;
        const double targetMs = sec > 0 ? sec * 1000.0 : 0.0;
        if (targetMs >= durationMs) return totalSize;
        return static_cast<int64_t>((targetMs / durationMs) * totalSize);
    };

    const int64_t fromBytes = secToByte(opts.fromSeconds);
    int64_t toBytes = secToByte(opts.toSeconds);
    if (fromBytes < 0 || toBytes < 0) return giveUp("no-duration");
    if (toBytes <= fromBytes) {
        if (totalSize > fromBytes) toBytes = totalSize;
        else return giveUp("seconds-out-of-range");
    }
    return std::make_pair(fromBytes, toBytes);
}

void StrategyEngine::getAsync(const std::string& url, const GetOptions& opts,
                               std::function<void(GetResult)> onComplete,
                               std::function<void(std::string error)> onError) {
    {
        std::lock_guard<std::mutex> lk(asyncMutex_);
        if (asyncShuttingDown_) {
            // Cache is tearing down - refuse to spawn work that would touch
            // subsystems about to be destroyed. Report as a benign error.
            if (onError) onError("cache shutting down");
            return;
        }
        ++inflightAsync_;
    }
    std::thread([this, url, opts, onComplete, onError]() {
        try {
            GetResult result = get(url, opts);
            if (onComplete) {
                onComplete(result);
            }
        } catch (const std::exception& e) {
            if (onError) {
                onError(e.what());
            }
        } catch (...) {
            if (onError) {
                onError("unknown error");
            }
        }
        {
            std::lock_guard<std::mutex> lk(asyncMutex_);
            --inflightAsync_;
        }
        asyncCv_.notify_all();
    }).detach();
}

void StrategyEngine::stopAsync() {
    std::unique_lock<std::mutex> lk(asyncMutex_);
    asyncShuttingDown_ = true;
    asyncCv_.wait(lk, [this] { return inflightAsync_ == 0; });
}

// Merge a batch's `shared` options with one item's `options`: item wins per
// field, `tags` are UNIONED, and `cacheKey` is taken ONLY from the item (a
// shared cacheKey would collide across every URL in the batch, so it is
// dropped here regardless). Ranges are per-item only (whole-file prefetch keeps
// the item's defaults). Mirrors the JS core's `mergePrefetchOptions`.
static GetOptions mergePrefetchOptions(const GetOptions& shared,
                                       const PrefetchItem& item) {
    GetOptions m = shared;
    // Never inherit a shared cacheKey - it can't be shared without colliding.
    m.cacheKey.clear();

    if (!item.optionsSet) return m;
    const GetOptions& it = item.options;

    if (!it.strategy.empty()) {
        m.strategy = it.strategy;
        m.strategyConfig = it.strategyConfig;
    }
    if (ttlIsSet(it.ttl)) m.ttl = it.ttl;
    // tags: shared first, then any item tags not already present (dedup, union).
    for (const auto& t : it.tags) {
        if (std::find(m.tags.begin(), m.tags.end(), t) == m.tags.end()) {
            m.tags.push_back(t);
        }
    }
    if (it.prioritySet) { m.priority = it.priority; m.prioritySet = true; }
    if (!it.cacheKey.empty()) m.cacheKey = it.cacheKey;  // per-item only
    for (const auto& kv : it.headers) m.headers[kv.first] = kv.second;
    if (it.ignoreServerHeadersTri != -1) {
        m.ignoreServerHeadersTri = it.ignoreServerHeadersTri;
        m.ignoreServerHeaders = it.ignoreServerHeaders;
    }
    if (it.resolveSignedUrl) m.resolveSignedUrl = it.resolveSignedUrl;
    if (it.pinned) m.pinned = true;
    if (it.includeQueryString != -1) m.includeQueryString = it.includeQueryString;
    if (it.retry.has_value()) m.retry = it.retry;
    m.timeouts = it.timeouts.over(m.timeouts);
    if (!it.credentials.empty()) m.credentials = it.credentials;
    if (!it.naming.empty()) m.naming = it.naming;
    if (!it.filename.empty()) m.filename = it.filename;
    if (!it.version.empty()) m.version = it.version;
    m.fromBytes = it.fromBytes;
    m.toBytes = it.toBytes;
    m.fromSeconds = it.fromSeconds;
    m.toSeconds = it.toSeconds;
    if (it.staleIfError != kStaleIfErrorUnset) m.staleIfError = it.staleIfError;
    return m;
}

void StrategyEngine::prefetch(const std::vector<PrefetchItem>& items,
                              const GetOptions& shared) {
    for (const auto& item : items) {
        GetOptions opts = mergePrefetchOptions(shared, item);
        // Fire-and-forget, low priority unless the caller pinned one explicitly.
        if (!opts.prioritySet) {
            opts.priority = DownloadPriority::Low;
            opts.prioritySet = true;
        }
        // Loop the full get() path (idempotent cache-first, real key resolution,
        // honors opts) on a detached thread - never throws back to the caller.
        getAsync(item.url, opts, nullptr, nullptr);
    }
}

void StrategyEngine::prefetch(const std::vector<std::string>& urls,
                              const GetOptions& shared) {
    std::vector<PrefetchItem> items;
    items.reserve(urls.size());
    for (const auto& url : urls) {
        PrefetchItem it;
        it.url = url;
        it.optionsSet = false;  // inherit shared/cache defaults wholesale
        items.push_back(std::move(it));
    }
    prefetch(items, shared);
}

void StrategyEngine::setStrategies(const StrategyDescriptor& cacheLevel,
                                   const std::vector<StrategyDescriptor>& strategies) {
    auto registry = std::make_shared<StrategyRegistry>(cacheLevel, strategies, log_);
    std::lock_guard<std::mutex> lk(strategiesMutex_);
    strategies_ = std::move(registry);
}

void StrategyEngine::setLog(log::Logger log) {
    log_ = std::move(log);
    strategyRegistry()->setLog(log_);
}

std::shared_ptr<StrategyRegistry> StrategyEngine::strategyRegistry() const {
    std::lock_guard<std::mutex> lk(strategiesMutex_);
    return strategies_;
}

std::string StrategyEngine::strategy() const {
    return strategyRegistry()->cacheLevelType();
}

StreamingBehaviour StrategyEngine::streamingBehaviourFor(const std::string& type) const {
    return strategyRegistry()->streamingFor(type);
}

void StrategyEngine::setTtl(int64_t seconds) {
    ttl_ = seconds;
}

void StrategyEngine::setStaleIfError(int64_t value) {
    staleIfError_ = value;
}

void StrategyEngine::setMaxInMemoryBodyBytes(int64_t bytes) {
    maxInMemoryBodyBytes_ = bytes > 0 ? bytes : kDefaultMaxInMemoryBodyBytes;
}

void StrategyEngine::setIgnoreServerHeaders(bool ignore) {
    ignoreServerHeaders_ = ignore;
}

void StrategyEngine::setIncludeQueryString(bool include) {
    includeQueryString_ = include;
}

void StrategyEngine::setNaming(const std::string& naming) {
    if (naming.empty()) return;
    naming_ = naming;
}

void StrategyEngine::setResolveSignedUrl(SignedUrlResolver resolver) {
    resolveSignedUrl_ = std::move(resolver);
}

void StrategyEngine::setRetryPolicy(const RetryPolicy& policy) {
    retryPolicy_ = policy;
}

// ── Negative cache ────────────────────────────────────────────────────
// docs/negative-caching-design.md. Three touch points on the network-going
// paths - consult, remember, clear - and no timers anywhere: a suppression
// window is a stored timestamp compared against the clock by whoever asks next.

// Wall clock, not steady: a suppression window has to survive a restart, and
// the entry it is stored on is compared against `Date.now()`-shaped timestamps
// everywhere else in the index.
static int64_t wallClockMs() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
}

void StrategyEngine::setNegativeCachePolicy(const NegativeCachePolicy& policy) {
    negativeCache_ = policy;
}

const NegativeCachePolicy& StrategyEngine::negativeCacheFor(const GetOptions& opts) const {
    return opts.negativeCache.has_value() ? *opts.negativeCache : negativeCache_;
}

std::optional<FailureRecord> StrategyEngine::consultNegativeCache(const std::string& cacheKey,
                                                                  const GetOptions& opts) {
    const NegativeCachePolicy& policy = negativeCacheFor(opts);
    if (!policy.enabled || !policy.consult) return std::nullopt;

    auto entry = index_.get(cacheKey);
    if (!entry.has_value() || !entry->failure.has_value()) return std::nullopt;

    const int64_t now = wallClockMs();
    if (!isSuppressed(*entry->failure, now)) return std::nullopt;

    // Diagnostics only, so it is folded into the row we are already holding
    // rather than costing a second read.
    entry->failure->suppressedHits++;
    index_.put(*entry);

    MC_DEBUG(log_, MC_LOG_EVENT_NEGATIVE_SUPPRESSED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
             log::i64(MC_LOG_FIELD_CONSECUTIVE, entry->failure->consecutive),
             log::i64(MC_LOG_FIELD_HTTP_STATUS, entry->failure->status),
             log::i64(MC_LOG_FIELD_DELAY_MS, entry->failure->suppressUntil - now),
             log::code(entry->failure->errorCode.c_str()),
             log::reason(entry->failure->reason.c_str()));

    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::FetchSuppressed;
        ev.cacheKey = cacheKey;
        ev.reason = entry->failure->reason;
        ev.httpStatus = entry->failure->status;
        ev.consecutiveFailures = entry->failure->consecutive;
        ev.suppressUntil = entry->failure->suppressUntil;
        events_->emit(ev);
    }

    return entry->failure;
}

GetResult StrategyEngine::suppressedResult(const std::string& cacheKey, const FailureRecord& record) {
    GetResult out;
    out.cacheKey = cacheKey;
    out.errorCode = "REQUEST_SUPPRESSED";
    out.error = "Request suppressed by the negative cache after " +
                std::to_string(record.consecutive) + " failure(s): " + record.reason;
    return out;
}

void StrategyEngine::rememberFailure(
    const std::string& cacheKey, const std::string& url, const GetOptions& opts, int httpStatus,
    const std::string& errorMessage,
    const std::unordered_map<std::string, std::string>& responseHeaders) {
    const NegativeCachePolicy& policy = negativeCacheFor(opts);
    if (!policy.enabled || !policy.remember) return;

    auto outcome = classifyFailure(httpStatus, errorMessage);
    if (!outcome.has_value()) return;  // a cancellation says nothing about the asset

    // A transport failure while the device is known to be offline describes the
    // network, not the asset. Recording it is how one train tunnel poisons
    // every asset requested during it, so the policy's `transport` switch is
    // not enough on its own.
    if (outcome->status == 0) {
        ConnectivityObserver* connectivity = downloads_.connectivity();
        if (connectivity != nullptr && !connectivity->isOnline()) return;
    }

    const int64_t now = wallClockMs();
    ServerFailureHint hint;
    if (policy.honorServerHeaders) hint = parseServerFailureHint(responseHeaders, now);

    auto entry = index_.get(cacheKey);
    const FailureRecord* existing =
        entry.has_value() && entry->failure.has_value() ? &*entry->failure : nullptr;
    auto record = recordFailure(existing, *outcome, policy, now, hint);
    // Not remembered - and any existing record is left alone, since a 403
    // arriving after two 404s says nothing about the 404s.
    if (!record.has_value()) return;

    if (!entry.has_value()) {
        // Nothing was ever cached under this key, so the record needs a row to
        // live on. Zero bytes and never complete, which is exactly what
        // `isFailureOnlyEntry` recognises: invisible to the read paths and to
        // byte-pressure eviction.
        CacheEntry created;
        created.cacheKey = cacheKey;
        created.url = url;
        created.createdAt = now;
        created.lastAccessedAt = now;
        entry = created;
    }
    entry->failure = record;
    index_.put(*entry);
    pruneFailureRows(policy, now, /*justWritten=*/cacheKey);

    MC_INFO(log_, MC_LOG_EVENT_NEGATIVE_REMEMBERED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
            log::i64(MC_LOG_FIELD_CONSECUTIVE, record->consecutive),
            log::i64(MC_LOG_FIELD_HTTP_STATUS, record->status),
            // Zero when the failure is being counted but not yet suppressed.
            log::i64(MC_LOG_FIELD_DELAY_MS,
                     record->suppressUntil > 0 ? record->suppressUntil - now : 0),
            log::code(record->errorCode.c_str()), log::reason(record->reason.c_str()));

    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::FailureRemembered;
        ev.cacheKey = cacheKey;
        ev.reason = record->reason;
        ev.httpStatus = record->status;
        ev.consecutiveFailures = record->consecutive;
        ev.suppressUntil = record->suppressUntil;
        events_->emit(ev);
    }
}

void StrategyEngine::clearFailureFor(const std::string& cacheKey) {
    // Unconditional on the policy: a record written while the feature was on
    // must still be cleared by a success after it was turned off, or disabling
    // the feature would freeze whatever it last believed.
    auto entry = index_.get(cacheKey);
    if (!entry.has_value() || !entry->failure.has_value()) return;

    const int consecutive = entry->failure->consecutive;
    const int64_t suppressedHits = entry->failure->suppressedHits;
    const int status = entry->failure->status;
    // A row that existed only to carry the record goes with it, rather than
    // lingering as a zero-byte entry that the read paths would then have to
    // keep declining to serve.
    const bool failureOnly = isFailureOnlyEntry(*entry);
    entry->failure.reset();
    if (failureOnly) {
        index_.remove(cacheKey);
    } else {
        index_.put(*entry);
    }

    MC_INFO(log_, MC_LOG_EVENT_NEGATIVE_CLEARED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
            log::i64(MC_LOG_FIELD_CONSECUTIVE, consecutive),
            log::i64(MC_LOG_FIELD_HTTP_STATUS, status),
            // The traffic the record saved before the asset came back.
            log::i64(MC_LOG_FIELD_COUNT, suppressedHits), log::reason("recovered"));

    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::FailureCleared;
        ev.cacheKey = cacheKey;
        ev.reason = "recovered";
        ev.httpStatus = status;
        ev.consecutiveFailures = consecutive;
        events_->emit(ev);
    }
}

std::optional<FailureRecord> StrategyEngine::getFailure(const std::string& cacheKey) const {
    auto entry = index_.get(cacheKey);
    if (!entry.has_value()) return std::nullopt;
    return entry->failure;
}

bool StrategyEngine::clearFailure(const std::string& cacheKey) {
    auto entry = index_.get(cacheKey);
    if (!entry.has_value() || !entry->failure.has_value()) return false;
    const int consecutive = entry->failure->consecutive;
    const int64_t suppressedHits = entry->failure->suppressedHits;
    const bool failureOnly = isFailureOnlyEntry(*entry);
    entry->failure.reset();
    if (failureOnly) {
        index_.remove(cacheKey);
    } else {
        index_.put(*entry);
    }
    MC_INFO(log_, MC_LOG_EVENT_NEGATIVE_CLEARED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
            log::i64(MC_LOG_FIELD_CONSECUTIVE, consecutive),
            log::i64(MC_LOG_FIELD_COUNT, suppressedHits), log::reason("cleared"));
    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::FailureCleared;
        ev.cacheKey = cacheKey;
        ev.reason = "cleared";
        ev.consecutiveFailures = consecutive;
        events_->emit(ev);
    }
    return true;
}

int StrategyEngine::clearFailures() {
    std::vector<std::string> cacheKeys;
    for (const auto& [cacheKey, entry] : index_.entries()) {
        if (entry.failure.has_value()) cacheKeys.push_back(cacheKey);
    }
    int cleared = 0;
    for (const std::string& cacheKey : cacheKeys) {
        if (clearFailure(cacheKey)) ++cleared;
    }
    return cleared;
}

void StrategyEngine::pruneFailureRows(const NegativeCachePolicy& policy, int64_t now,
                                      const std::string& justWritten) {
    // Runs on write rather than on a timer, which is the point: this cache has
    // no clock of its own, and a record nobody asks about costs nothing but the
    // bytes it sits in. The two bounds are separate - a record can be over the
    // retention grace without the cache being anywhere near `maxEntries`.
    std::vector<std::pair<std::string, int64_t>> failureOnly;  // key, lastFailedAt
    std::vector<std::string> sweep;
    for (const auto& [cacheKey, entry] : index_.entries()) {
        if (!entry.failure.has_value()) continue;
        // The record this pass was triggered by is current by definition, so it
        // is never *stale*. Without this, a policy whose window and retention
        // are both zero would sweep the record on the same write that created
        // it, and suppress nothing ever. It still counts toward the bound
        // below - that is about how many records exist, not how old they are.
        if (cacheKey != justWritten && isSweepable(*entry.failure, policy, now)) {
            sweep.push_back(cacheKey);
            continue;
        }
        // Only failure-*only* rows are bounded. A row with bytes is already
        // accounted for by the byte budget, and dropping it to enforce a
        // failure bound would evict a perfectly good asset.
        if (isFailureOnlyEntry(entry)) failureOnly.emplace_back(cacheKey, entry.failure->lastFailedAt);
    }

    if (policy.maxEntries > 0 && static_cast<int>(failureOnly.size()) > policy.maxEntries) {
        std::sort(failureOnly.begin(), failureOnly.end(),
                  [](const auto& a, const auto& b) { return a.second < b.second; });
        size_t remaining = failureOnly.size() - static_cast<size_t>(policy.maxEntries);
        for (const auto& [cacheKey, lastFailedAt] : failureOnly) {
            if (remaining == 0) break;
            (void)lastFailedAt;
            // Never the record just written: evicting it would make the write
            // that triggered this pass a no-op.
            if (cacheKey == justWritten) continue;
            sweep.push_back(cacheKey);
            --remaining;
        }
    }

    for (const std::string& cacheKey : sweep) {
        auto entry = index_.get(cacheKey);
        if (!entry.has_value()) continue;
        if (isFailureOnlyEntry(*entry)) {
            index_.remove(cacheKey);
        } else {
            entry->failure.reset();
            index_.put(*entry);
        }
    }
}

void StrategyEngine::setPluginRegistry(CachePluginRegistry* plugins) {
    plugins_ = plugins;
}

// ─── 3-tier resolveFetchContext + applyRequestDefaultsToEntry ──────────

void applyRetryOverlay(RetryPolicy& base, const RetryPolicy& overlay);

ResolvedFetchContext resolveFetchContext(
    const GetOptions& opts,
    const CacheEntry* entry,
    const FetchContextDefaults& defaults) {
    ResolvedFetchContext rfc;

    // Strategy: opts (if set) > entry (if set) > defaults.
    if (!opts.strategy.empty()) {
        rfc.strategy = opts.strategy;
    } else if (entry && !entry->strategy.empty()) {
        rfc.strategy = entry->strategy;
    } else {
        rfc.strategy = defaults.strategy;
    }

    // Priority: opts (if explicit) > entry (if set) > Normal.
    // Same backward-compat heuristic as strategy: `Normal` is the legacy
    // "unset" sentinel. New callers can flip `prioritySet = true`.
    bool optsHasPriority = opts.prioritySet || opts.priority != DownloadPriority::Normal;
    if (optsHasPriority) {
        rfc.priority = opts.priority;
    } else if (entry && entry->priority != -1) {
        rfc.priority = static_cast<DownloadPriority>(entry->priority);
    } else {
        rfc.priority = DownloadPriority::Normal;
    }

    // Credentials: opts > entry > defaults
    if (!opts.credentials.empty()) {
        rfc.credentials = opts.credentials;
    } else if (entry && !entry->credentials.empty()) {
        rfc.credentials = entry->credentials;
    } else {
        rfc.credentials = defaults.credentials;
    }

    // Headers: deep merge defaults → entry → opts (per-key last-source-wins).
    rfc.headers = defaults.headers;
    if (entry && !entry->requestHeaders.empty()) {
        for (const auto& [k, v] : entry->requestHeaders) rfc.headers[k] = v;
    }
    for (const auto& [k, v] : opts.headers) rfc.headers[k] = v;

    // ignoreServerHeaders: opts (tristate) > entry (-1=unset) > defaults
    if (opts.ignoreServerHeadersTri != -1) {
        rfc.ignoreServerHeaders = opts.ignoreServerHeadersTri != 0;
    } else if (entry && entry->ignoreServerHeaders != -1) {
        rfc.ignoreServerHeaders = entry->ignoreServerHeaders != 0;
    } else {
        rfc.ignoreServerHeaders = defaults.ignoreServerHeaders;
    }

    // includeQueryString: opts (tristate) > entry (-1=unset) > defaults
    if (opts.includeQueryString != -1) {
        rfc.includeQueryString = opts.includeQueryString != 0;
    } else if (entry && entry->includeQueryString != -1) {
        rfc.includeQueryString = entry->includeQueryString != 0;
    } else {
        rfc.includeQueryString = defaults.includeQueryString;
    }

    // Retry: per-lane deep merge defaults → entry → opts.
    rfc.retry = defaults.retry;
    if (entry && entry->retry.has_value()) applyRetryOverlay(rfc.retry, *entry->retry);
    if (opts.retry.has_value()) applyRetryOverlay(rfc.retry, *opts.retry);

    return rfc;
}

// ── Retry overlay helpers ───────────────────────────────────────────────
//
// We can't tell which scalar fields an overlay "explicitly set" since the
// lane structs have no per-field tristate. Match the JS behaviour at lane
// granularity: an overlay lane that is byte-identical to the defaults is
// treated as "not set" and skipped; otherwise it replaces the base lane's
// scalars (host SDKs sparse-merge via JSON before handing the engine an
// overlay, so a touched lane arrives fully populated). `perStatusCode`
// deep-merges key-by-key.

static bool httpLaneIsDefault(const HttpRetryPolicy& h) {
    return h.enabled == false
        && h.maxRetries == 3
        && h.backoff == BackoffStrategy::Exponential
        && h.backoffDelayMs == 1000
        && h.maxBackoffDelayMs == 60000
        && h.backoffJitter == 0.2
        && h.perStatusCode.empty();
}

static bool transportLaneIsDefault(const TransportRetryPolicy& t) {
    return t.enabled == true
        && t.maxRetries == 3
        && t.waitForReconnect == true
        && t.reconnectWaitMs == -1
        && t.backoff == BackoffStrategy::Exponential
        && t.backoffDelayMs == 1000
        && t.maxBackoffDelayMs == 60000
        && t.backoffJitter == 0.2;
}

void applyRetryOverlay(RetryPolicy& base, const RetryPolicy& overlay) {
    if (!httpLaneIsDefault(overlay.http)) {
        auto mergedPsc = base.http.perStatusCode;
        for (const auto& [code, sp] : overlay.http.perStatusCode) {
            mergedPsc[code] = sp;
        }
        base.http = overlay.http;
        base.http.perStatusCode = std::move(mergedPsc);
    }
    if (!transportLaneIsDefault(overlay.transport)) {
        base.transport = overlay.transport;
    }
}

void applyRequestDefaultsToEntry(CacheEntry& entry, const GetOptions& opts) {
    bool optsHasPriority = opts.prioritySet || opts.priority != DownloadPriority::Normal;
    if (!opts.strategy.empty()) entry.strategy = opts.strategy;
    if (optsHasPriority) entry.priority = static_cast<int>(opts.priority);
    if (!opts.credentials.empty()) entry.credentials = opts.credentials;
    if (opts.ignoreServerHeadersTri != -1) entry.ignoreServerHeaders = opts.ignoreServerHeadersTri;
    if (opts.includeQueryString != -1) entry.includeQueryString = opts.includeQueryString;
    if (!opts.naming.empty()) entry.naming = opts.naming;
    if (!opts.version.empty()) entry.version = opts.version;
    if (!opts.tags.empty()) entry.tags = opts.tags;
    if (!opts.filename.empty()) entry.filename = opts.filename;
    if (opts.pinned) entry.pinned = true;
    // Headers - deep merge per-key (last wins).
    for (const auto& [k, v] : opts.headers) entry.requestHeaders[k] = v;
    if (opts.retry.has_value()) {
        if (!entry.retry.has_value()) {
            entry.retry = *opts.retry;
        } else {
            // Same overlay rule as resolveFetchContext: per-lane replacement
            // of scalars, perStatusCode deep-merges key-by-key.
            applyRetryOverlay(*entry.retry, *opts.retry);
        }
    }
}

}  // namespace mediacache
