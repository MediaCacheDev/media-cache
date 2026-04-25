#include <mediacache/strategy_engine.h>
#include <mediacache/range_store.h>
#include <mediacache/eviction_manager.h>
#include <mediacache/cache_key.h>
#include <mediacache/cache_plugin.h>
#include <mediacache/signed_url.h>
#include <algorithm>
#include <cctype>
#include <chrono>
#include <future>
#include <regex>
#include <thread>

namespace mediacache {

static std::string toLower(const std::string& s) {
    std::string out = s;
    std::transform(out.begin(), out.end(), out.begin(),
                   [](unsigned char c) { return std::tolower(c); });
    return out;
}

// Case-insensitive header lookup (HTTP header names are case-insensitive)
static std::string getHeader(
    const std::unordered_map<std::string, std::string>& headers,
    const std::string& name) {
    auto it = headers.find(name);
    if (it != headers.end()) return it->second;
    // Try lowercase
    auto lower = toLower(name);
    it = headers.find(lower);
    if (it != headers.end()) return it->second;
    // Brute force search
    for (const auto& [k, v] : headers) {
        if (toLower(k) == lower) return v;
    }
    return {};
}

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
    int64_t defaultTtl,
    bool ignoreServerHeaders) {
    // User-first: explicit TTL short-circuits — headers are never consulted
    if (optsTtl != kTtlUnset) return {optsTtl, -1, false, false};
    if (defaultTtl != kTtlUnset) return {defaultTtl, -1, false, false};

    // No TTL set — check if headers are ignored (Cache-Everything Mode)
    if (ignoreServerHeaders) return {kTtlUnset, -1, false, false};

    // Server-Driven Mode: parse Cache-Control / Expires
    auto cacheControl = getHeader(responseHeaders, "Cache-Control");
    if (!cacheControl.empty()) {
        auto cc = toLower(cacheControl);
        int64_t swrSec = parseSwrSeconds(cc);

        if (cc.find("immutable") != std::string::npos) return {kTtlUnset, -1, false, false};

        bool needsRevalidation = cc.find("no-cache") != std::string::npos
                              || cc.find("must-revalidate") != std::string::npos;

        if (cc.find("no-store") != std::string::npos && !needsRevalidation) {
            return {kTtlUnset, -1, false, true};
        }

        if (needsRevalidation) {
            std::regex maxAgeRe("max-age=(\\d+)");
            std::smatch match;
            int64_t ttl = kTtlUnset;
            if (std::regex_search(cc, match, maxAgeRe)) {
                ttl = std::stoll(match[1].str());
            }
            return {ttl, swrSec, true, false};
        }

        if (cc.find("no-store") != std::string::npos) return {kTtlUnset, -1, false, true};

        std::regex maxAgeRe("max-age=(\\d+)");
        std::smatch match;
        if (std::regex_search(cc, match, maxAgeRe)) {
            return {std::stoll(match[1].str()), swrSec, false, false};
        }
    }

    auto expires = getHeader(responseHeaders, "Expires");
    if (!expires.empty()) {
        struct tm tm{};
        if (strptime(expires.c_str(), "%a, %d %b %Y %H:%M:%S", &tm)) {
            auto expiresTime = std::chrono::system_clock::from_time_t(timegm(&tm));
            auto now = std::chrono::system_clock::now();
            auto diffMs = std::chrono::duration_cast<std::chrono::milliseconds>(expiresTime - now).count();
            return {std::max(static_cast<decltype(diffMs)>(0), diffMs / 1000), -1, false, false};
        }
    }

    return {kTtlUnset, -1, false, false};
}

StrategyEngine::StrategyEngine(CacheIndex& index, RangeStore& store,
                               DownloadManager& downloads, EvictionManager& eviction,
                               EventEmitter* events)
    : index_(index), store_(store), downloads_(downloads), eviction_(eviction), events_(events) {}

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

GetResult StrategyEngine::get(const std::string& url, const GetOptions& opts) {
    std::string key = resolveKey(url, opts);

    // ── Plugin hooks: requestWillStart + cacheKeyWillResolve ─────────
    // These fire BEFORE we emit MediaRequested so that a plugin-rewritten
    // key shows up in downstream analytics with the resolved value.
    PluginContext pluginCtx{url, key, &opts};
    if (plugins_ && !plugins_->empty()) {
        try {
            plugins_->runRequestWillStart(pluginCtx);
            key = plugins_->runCacheKeyWillResolve(pluginCtx, key);
            pluginCtx.key = key;
        } catch (const std::exception& e) {
            auto recovered = plugins_->runHandlerDidError(pluginCtx, e.what());
            if (recovered.has_value()) return *recovered;
            GetResult r{}; r.key = key; r.error = e.what(); return r;
        } catch (...) {
            auto recovered = plugins_->runHandlerDidError(pluginCtx, "unknown error");
            if (recovered.has_value()) return *recovered;
            GetResult r{}; r.key = key; r.error = "unknown error"; return r;
        }
    }

    // MediaRequested event
    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::MediaRequested;
        ev.key = key;
        events_->emit(ev);
    }

    CacheStrategy strategy = (opts.strategy != CacheStrategy::CacheFirst)
        ? opts.strategy : defaultStrategy_;

    // SWR needs stale entries to remain in the index so it can serve them
    // while background-revalidating; skip lazy eviction for that strategy.
    if (strategy != CacheStrategy::StaleWhileRevalidate) {
        eviction_.checkAndEvict(key);
    }

    // Dispatch wrapped in try/catch so plugin-throwing hooks further down
    // (cacheWillRead / cacheWillWrite) can still be recovered from.
    auto dispatch = [&]() -> GetResult {
        switch (strategy) {
            case CacheStrategy::CacheFirst:
                return executeCacheFirst(key, url, opts);
            case CacheStrategy::NetworkFirst:
                return executeNetworkFirst(key, url, opts);
            case CacheStrategy::StaleWhileRevalidate:
                return executeSWR(key, url, opts);
            case CacheStrategy::CacheOnly:
                return executeCacheOnly(key, url, opts);
            case CacheStrategy::NetworkOnly:
                return executeNetworkOnly(key, url, opts);
        }
        return executeCacheFirst(key, url, opts);
    };

    if (!plugins_ || plugins_->empty()) {
        return dispatch();
    }

    try {
        return dispatch();
    } catch (const std::exception& e) {
        auto recovered = plugins_->runHandlerDidError(pluginCtx, e.what());
        if (recovered.has_value()) return *recovered;
        GetResult r{}; r.key = key; r.error = e.what(); return r;
    } catch (...) {
        auto recovered = plugins_->runHandlerDidError(pluginCtx, "unknown error");
        if (recovered.has_value()) return *recovered;
        GetResult r{}; r.key = key; r.error = "unknown error"; return r;
    }
}

// Helper: fire `cacheWillRead` against the assembled file URI, once per hit
// path. Safe to call with no plugins registered (becomes a no-op).
static void applyCacheWillRead(CachePluginRegistry* plugins, const std::string& url,
                               const std::string& key, const GetOptions* opts,
                               const std::string& filePath) {
    if (!plugins || plugins->empty() || filePath.empty()) return;
    PluginContext ctx{url, key, opts};
    plugins->runCacheWillRead(ctx, filePath);
}

// Helper: fire `cacheWillWrite` against the freshly-assembled file URI after
// a download completes. Called once per successful fetch in fetchAndStoreLeader.
static void applyCacheWillWrite(CachePluginRegistry* plugins, const std::string& url,
                                const std::string& key, const GetOptions* opts,
                                const std::string& filePath) {
    if (!plugins || plugins->empty() || filePath.empty()) return;
    PluginContext ctx{url, key, opts};
    plugins->runCacheWillWrite(ctx, filePath);
}

GetResult StrategyEngine::executeCacheFirst(const std::string& key, const std::string& url,
                                            const GetOptions& opts) {
    auto entry = index_.get(key);
    if (entry.has_value() && !entry->stale && !isExpired(*entry) && store_.getCachedBytes(key) > 0) {
        eviction_.touch(key);
        GetResult result;
        result.key = key;
        result.fromCache = true;
        result.sizeBytes = entry->cachedBytes;
        if (entry->totalSize > 0) {
            auto assembled = store_.assembleFile(key, entry->totalSize);
            if (assembled.has_value()) {
                result.uri = assembled->string();
            }
        }
        applyCacheWillRead(plugins_, url, key, &opts, result.uri);
        if (events_) {
            CacheEvent ev{};
            ev.type = EventType::CacheHit;
            ev.key = key;
            ev.sizeBytes = entry->cachedBytes;
            events_->emit(ev);
        }
        return result;
    }

    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::CacheMiss;
        ev.key = key;
        events_->emit(ev);
    }
    return fetchAndStore(key, url, opts);
}

GetResult StrategyEngine::executeNetworkFirst(const std::string& key, const std::string& url,
                                              const GetOptions& opts) {
    GetResult networkResult = fetchAndStore(key, url, opts);
    if (networkResult.sizeBytes > 0) {
        return networkResult;
    }

    auto entry = index_.get(key);
    if (entry.has_value() && store_.getCachedBytes(key) > 0) {
        eviction_.touch(key);
        GetResult cached;
        cached.key = key;
        cached.fromCache = true;
        cached.sizeBytes = entry->cachedBytes;
        if (entry->totalSize > 0) {
            auto assembled = store_.assembleFile(key, entry->totalSize);
            if (assembled.has_value()) {
                cached.uri = assembled->string();
            }
        }
        applyCacheWillRead(plugins_, url, key, &opts, cached.uri);
        if (events_) {
            CacheEvent ev{};
            ev.type = EventType::CacheHit;
            ev.key = key;
            ev.sizeBytes = entry->cachedBytes;
            events_->emit(ev);
        }
        return cached;
    }

    return GetResult{};
}

GetResult StrategyEngine::executeSWR(const std::string& key, const std::string& url,
                                     const GetOptions& opts) {
    auto entry = index_.get(key);
    if (entry.has_value() && store_.getCachedBytes(key) > 0) {
        bool expired = isExpired(*entry);
        bool requiresRevalidation = entry->stale;

        // STATE 1: Fresh and no revalidation flag — serve from cache, no network
        if (!expired && !requiresRevalidation) {
            eviction_.touch(key);
            GetResult result;
            result.key = key;
            result.fromCache = true;
            result.sizeBytes = entry->cachedBytes;
            if (entry->totalSize > 0) {
                auto assembled = store_.assembleFile(key, entry->totalSize);
                if (assembled.has_value()) {
                    result.uri = assembled->string();
                }
            }
            applyCacheWillRead(plugins_, url, key, &opts, result.uri);
            if (events_) {
                CacheEvent ev{};
                ev.type = EventType::CacheHit;
                ev.key = key;
                ev.sizeBytes = entry->cachedBytes;
                events_->emit(ev);
            }
            return result;
        }

        // Determine if we're within the SWR window.
        // swrExpiresAt == 0 means no server-provided window → treat as unlimited
        // (backward compat: user chose SWR strategy, so always allow stale serving).
        bool inSwrWindow = true;
        if (expired && entry->swrExpiresAt > 0) {
            auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
                std::chrono::system_clock::now().time_since_epoch()).count();
            inSwrWindow = now < entry->swrExpiresAt;
        }

        if (requiresRevalidation || inSwrWindow) {
            // STATE 2: Stale but within SWR window (or no-cache) — serve stale + bg revalidate
            eviction_.touch(key);
            GetResult result;
            result.key = key;
            result.fromCache = true;
            result.sizeBytes = entry->cachedBytes;
            if (entry->totalSize > 0) {
                auto assembled = store_.assembleFile(key, entry->totalSize);
                if (assembled.has_value()) {
                    result.uri = assembled->string();
                }
            }
            applyCacheWillRead(plugins_, url, key, &opts, result.uri);
            if (events_) {
                CacheEvent ev{};
                ev.type = EventType::CacheHit;
                ev.key = key;
                ev.sizeBytes = entry->cachedBytes;
                events_->emit(ev);
            }

            // Background revalidation with conditional headers
            DownloadRequest req;
            req.key = key;
            req.url = url;
            req.priority = DownloadPriority::Low;
            req.headers = opts.headers;
            if (!entry->etag.empty()) {
                req.headers["If-None-Match"] = entry->etag;
            }
            if (!entry->lastModified.empty()) {
                req.headers["If-Modified-Since"] = entry->lastModified;
            }
            auto tags = opts.tags;
            int64_t optsTtl = opts.ttl;
            int64_t defTtl = defaultTTL_;
            bool ignoreHdrs = opts.ignoreServerHeaders || ignoreServerHeaders_;
            downloads_.enqueue(req, nullptr, [this, key, url, tags, optsTtl, defTtl, ignoreHdrs](const DownloadResult& dr) {
                if (dr.success) {
                    auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
                        std::chrono::system_clock::now().time_since_epoch()).count();
                    TtlResult ttlResult = resolveTtl(dr.responseHeaders, optsTtl, defTtl, ignoreHdrs);

                    if (ttlResult.skipStore) return;

                    if (dr.httpStatus == 304) {
                        auto existing = index_.get(key);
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
                            ev.key = key;
                            ev.sizeBytes = existing.has_value() ? existing->cachedBytes : 0;
                            events_->emit(ev);
                        }
                        return;
                    }

                    int64_t effectiveTotal = dr.totalSize;
                    if (effectiveTotal <= 0 && dr.bytesDownloaded > 0) {
                        effectiveTotal = dr.bytesDownloaded;
                    }

                    CacheEntry updated;
                    updated.key = key;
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
                        ev.key = key;
                        ev.sizeBytes = dr.bytesDownloaded;
                        events_->emit(ev);
                    }
                }
            });

            return result;
        }

        // STATE 3: Too stale (past SWR window) — blocking fetch
    }

    return fetchAndStore(key, url, opts);
}

GetResult StrategyEngine::executeCacheOnly(const std::string& key, const std::string& url,
                                           const GetOptions& opts) {
    auto entry = index_.get(key);
    if (entry.has_value() && !isExpired(*entry) && store_.getCachedBytes(key) > 0) {
        eviction_.touch(key);
        GetResult result;
        result.key = key;
        result.fromCache = true;
        result.sizeBytes = entry->cachedBytes;
        if (entry->totalSize > 0) {
            auto assembled = store_.assembleFile(key, entry->totalSize);
            if (assembled.has_value()) {
                result.uri = assembled->string();
            }
        }
        applyCacheWillRead(plugins_, url, key, &opts, result.uri);
        if (events_) {
            CacheEvent ev{};
            ev.type = EventType::CacheHit;
            ev.key = key;
            ev.sizeBytes = entry->cachedBytes;
            events_->emit(ev);
        }
        return result;
    }

    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::CacheMiss;
        ev.key = key;
        events_->emit(ev);
    }
    GetResult miss;
    miss.key = key;
    return miss;
}

GetResult StrategyEngine::executeNetworkOnly(const std::string& key, const std::string& url,
                                             const GetOptions& opts) {
    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::DownloadStarted;
        ev.key = key;
        events_->emit(ev);
    }

    HttpRequest req;
    req.url = url;
    req.method = "GET";
    req.headers = opts.headers;

    HttpResponse resp = downloads_.http().execute(req);

    if (resp.statusCode == 0 || resp.statusCode >= 500 || !resp.error.empty()) {
        if (events_) {
            CacheEvent ev{};
            ev.type = EventType::DownloadFailed;
            ev.key = key;
            ev.reason = resp.error.empty() ? "HTTP " + std::to_string(resp.statusCode) : resp.error;
            events_->emit(ev);
        }
        GetResult result;
        result.key = key;
        result.error = resp.error.empty() ? "HTTP " + std::to_string(resp.statusCode) : resp.error;
        return result;
    }

    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::DownloadCompleted;
        ev.key = key;
        ev.sizeBytes = static_cast<int64_t>(resp.body.size());
        events_->emit(ev);
    }

    GetResult result;
    result.key = key;
    result.fromCache = false;
    result.sizeBytes = static_cast<int64_t>(resp.body.size());
    return result;
}

GetResult StrategyEngine::fetchAndStore(const std::string& key, const std::string& url,
                                        const GetOptions& opts) {
    // §P1.5g leader gate: only one concurrent caller per key executes the
    // download + write + lifecycle-event emission. Others subscribe to the
    // leader's shared_future<GetResult> and return the same result.
    std::shared_future<GetResult> shared;
    std::shared_ptr<std::promise<GetResult>> leaderPromise;
    {
        std::lock_guard<std::mutex> lk(inflightFetchMutex_);
        auto it = inflightFetches_.find(key);
        if (it != inflightFetches_.end()) {
            shared = it->second;
        } else {
            leaderPromise = std::make_shared<std::promise<GetResult>>();
            shared = leaderPromise->get_future().share();
            inflightFetches_[key] = shared;
        }
    }

    if (!leaderPromise) {
        // Subscriber — block until the leader publishes its GetResult.
        return shared.get();
    }

    GetResult result;
    try {
        result = fetchAndStoreLeader(key, url, opts);
    } catch (...) {
        {
            std::lock_guard<std::mutex> lk(inflightFetchMutex_);
            inflightFetches_.erase(key);
        }
        leaderPromise->set_exception(std::current_exception());
        throw;
    }

    {
        std::lock_guard<std::mutex> lk(inflightFetchMutex_);
        inflightFetches_.erase(key);
    }
    leaderPromise->set_value(result);
    return result;
}

GetResult StrategyEngine::fetchAndStoreLeader(const std::string& key, const std::string& url,
                                              const GetOptions& opts) {
    std::string resolvedUrl = url;
    int64_t signedUrlExpiresAt = 0;
    const auto& resolver = opts.resolveSignedUrl ? opts.resolveSignedUrl : resolveSignedUrl_;
    if (resolver) {
        // Check if we have a cached signed URL that's still valid
        auto existing = index_.get(key);
        if (existing.has_value() && !existing->url.empty()
            && existing->signedUrlExpiresAt > 0
            && !isSignedUrlExpired(existing->signedUrlExpiresAt)) {
            resolvedUrl = existing->url;
            signedUrlExpiresAt = existing->signedUrlExpiresAt;
        } else {
            auto resolved = normalizeSignedUrlResult(resolver(key));
            if (!resolved.url.empty()) {
                resolvedUrl = resolved.url;
                signedUrlExpiresAt = resolved.expiresAt;
            }
        }
    }

    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::DownloadStarted;
        ev.key = key;
        events_->emit(ev);
    }

    std::promise<DownloadResult> promise;
    std::future<DownloadResult> future = promise.get_future();

    DownloadRequest req;
    req.key = key;
    req.url = resolvedUrl;
    req.rangeStart = -1;
    req.rangeEnd = -1;
    req.priority = opts.priority;
    req.headers = opts.headers;
    if (opts.retry.has_value()) {
        req.retryOverride = opts.retry;
    }

    // Conditional request: send If-None-Match / If-Modified-Since for revalidation.
    // Skip for network-only — always wants a full fresh response.
    auto existingEntry = index_.get(key);
    if (opts.strategy != CacheStrategy::NetworkOnly && existingEntry.has_value()) {
        if (!existingEntry->etag.empty()) {
            req.headers["If-None-Match"] = existingEntry->etag;
        }
        if (!existingEntry->lastModified.empty()) {
            req.headers["If-Modified-Since"] = existingEntry->lastModified;
        }
    }

    downloads_.enqueue(req, nullptr,
        [&promise](const DownloadResult& result) {
            promise.set_value(result);
        });

    DownloadResult dr = future.get();

    // On 403 with signed URL, try resolving a fresh URL and retrying once
    if (!dr.success && resolver && dr.httpStatus == 403) {
        auto refreshed = normalizeSignedUrlResult(resolver(key));
        if (!refreshed.url.empty() && refreshed.url != resolvedUrl) {
            resolvedUrl = refreshed.url;
            signedUrlExpiresAt = refreshed.expiresAt;
            std::promise<DownloadResult> retryPromise;
            std::future<DownloadResult> retryFuture = retryPromise.get_future();
            DownloadRequest retryReq = req;
            retryReq.url = resolvedUrl;
            downloads_.enqueue(retryReq, nullptr,
                [&retryPromise](const DownloadResult& result) {
                    retryPromise.set_value(result);
                });
            dr = retryFuture.get();
        }
    }

    if (!dr.success) {
        if (events_) {
            CacheEvent ev{};
            ev.type = EventType::DownloadFailed;
            ev.key = key;
            ev.reason = dr.errorMessage;
            events_->emit(ev);
        }
        return GetResult{};
    }

    // 304 Not Modified — revalidation successful, refresh TTL and return cached data
    if (dr.httpStatus == 304 && existingEntry.has_value()) {
        auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();

        TtlResult ttlResult = resolveTtl(dr.responseHeaders, opts.ttl, defaultTTL_,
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
        index_.put(updated);

        eviction_.touch(key);
        GetResult result;
        result.key = key;
        result.fromCache = true;
        result.sizeBytes = updated.cachedBytes;
        if (updated.totalSize > 0) {
            auto assembled = store_.assembleFile(key, updated.totalSize);
            if (assembled.has_value()) {
                result.uri = assembled->string();
            }
        }
        applyCacheWillRead(plugins_, url, key, &opts, result.uri);
        return result;
    }

    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::DownloadCompleted;
        ev.key = key;
        ev.sizeBytes = dr.bytesDownloaded;
        events_->emit(ev);
    }

    auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();

    TtlResult ttlResult = resolveTtl(dr.responseHeaders, opts.ttl, defaultTTL_,
                                      opts.ignoreServerHeaders || ignoreServerHeaders_);

    // no-store: skip storage entirely, return the fetched result without caching
    if (ttlResult.skipStore) {
        GetResult result;
        result.key = key;
        result.fromCache = false;
        result.sizeBytes = dr.bytesDownloaded;
        return result;
    }

    int64_t effectiveTotal = dr.totalSize;
    if (effectiveTotal <= 0 && dr.bytesDownloaded > 0) {
        effectiveTotal = dr.bytesDownloaded;
    }

    CacheEntry entry;
    entry.key = key;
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
    if (effectiveTotal > 0) {
        entry.cachedPercent = static_cast<double>(dr.bytesDownloaded) / effectiveTotal * 100.0;
    }

    auto etagIt = dr.responseHeaders.find("etag");
    if (etagIt != dr.responseHeaders.end()) entry.etag = etagIt->second;
    auto lmIt = dr.responseHeaders.find("last-modified");
    if (lmIt != dr.responseHeaders.end()) entry.lastModified = lmIt->second;

    index_.put(entry);

    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::CacheStored;
        ev.key = key;
        ev.sizeBytes = dr.bytesDownloaded;
        events_->emit(ev);
    }

    GetResult result;
    result.key = key;
    result.fromCache = false;
    result.sizeBytes = dr.bytesDownloaded;

    if (effectiveTotal > 0) {
        auto assembled = store_.assembleFile(key, effectiveTotal);
        if (assembled.has_value()) {
            result.uri = assembled->string();
        }
    }

    // cacheWillWrite fires once per fresh download, after the assembled file
    // is on disk but before the URI is returned. Plugins may transform the
    // file in place (encrypt / sign / rewrite).
    applyCacheWillWrite(plugins_, url, key, &opts, result.uri);

    return result;
}

void StrategyEngine::getAsync(const std::string& url, const GetOptions& opts,
                               std::function<void(GetResult)> onComplete,
                               std::function<void(std::string error)> onError) {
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
    }).detach();
}

void StrategyEngine::prefetch(const std::vector<std::string>& urls, DownloadPriority priority) {
    for (const auto& url : urls) {
        DownloadRequest req;
        req.key = url;
        req.url = url;
        req.rangeStart = -1;
        req.rangeEnd = -1;
        req.priority = priority;
        downloads_.enqueue(req);
    }
}

void StrategyEngine::setDefaultStrategy(CacheStrategy strategy) {
    defaultStrategy_ = strategy;
}

void StrategyEngine::setDefaultTTL(int64_t seconds) {
    defaultTTL_ = seconds;
}

void StrategyEngine::setIgnoreServerHeaders(bool ignore) {
    ignoreServerHeaders_ = ignore;
}

void StrategyEngine::setIncludeQueryString(bool include) {
    includeQueryString_ = include;
}

void StrategyEngine::setResolveSignedUrl(SignedUrlResolver resolver) {
    resolveSignedUrl_ = std::move(resolver);
}

void StrategyEngine::setPluginRegistry(CachePluginRegistry* plugins) {
    plugins_ = plugins;
}

}  // namespace mediacache
