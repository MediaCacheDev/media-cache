#pragma once

// ─── Pluggable cache strategies ────────────────────────────────────────────
//
// A strategy decides which building blocks a whole-asset `get()` runs - read the
// cache, fetch and store, serve a stale copy - and in what order. It never sees
// bytes: every block moves them inside the engine and hands back a `GetResult`.
// The five built-ins below are ordinary implementations; a custom one is
// written the same way and registered by type, like plugins and eviction
// policies:
//
//     class WifiOnly : public mediacache::ICacheStrategy {
//      public:
//       std::string type() const override { return "wifi-only"; }
//       mediacache::GetResult handle(mediacache::StrategyHandler& h) override {
//         mediacache::CacheMatchOptions match;
//         match.acceptStale = !onWifi();
//         if (auto hit = h.cacheMatch(match)) return *hit;
//         if (!onWifi()) return h.miss("wifi-only: offline on cellular");
//         return h.fetchAndCachePut();
//       }
//     };
//     __attribute__((constructor)) static void reg() {
//       mediacache::registerCacheStrategyFactory("wifi-only",
//           [](const mediacache::ScalarConfig&) -> std::shared_ptr<mediacache::ICacheStrategy> {
//             return std::make_shared<WifiOnly>();
//           });
//     }
//
// Host languages then select it by type ("wifi-only") or by descriptor
// (`{ "type": "wifi-only", …scalars }`); the scalars reach the factory.

#include "strategy_engine.h"
#include "strategy_types.h"
#include "scalar_config.h"
#include "logging.h"

#include <chrono>
#include <future>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

namespace mediacache {

/** Which entries `StrategyHandler::cacheMatch` serves besides fresh ones. */
struct CacheMatchOptions {
    /** Also serve an entry that is stale but servable (`Freshness::Stale`). */
    bool acceptStale = false;
    /**
     * Also serve an unexpired entry flagged must-revalidate (`no-cache`,
     * `must-revalidate`, a soft invalidate). Cache-only uses this: it has no
     * network to revalidate with, so an unexpired copy is the answer.
     */
    bool acceptMustRevalidate = false;
};

/**
 * The building blocks one `get()` may use, with its key, URL and options bound.
 * Created by the engine per request after key resolution; the only thing a
 * strategy touches. Every block runs the plugins, events and invariants it
 * always has, so a custom strategy gets them without doing anything.
 *
 * A successful result returned from `ICacheStrategy::handle` must be one a
 * block produced for this handler; the engine replaces anything else with a
 * `STRATEGY_RESULT_INVALID` failure. Failures may be built freely (`miss()`
 * is the usual one).
 *
 * Do not call the owning cache's `get()` for the same key from inside
 * `handle()`: it would wait on the download this request is about to lead.
 */
class StrategyHandler {
public:
    StrategyHandler(const StrategyHandler&) = delete;
    StrategyHandler& operator=(const StrategyHandler&) = delete;

    const std::string& url() const { return url_; }
    const std::string& cacheKey() const { return cacheKey_; }
    const GetOptions& options() const { return opts_; }
    /** The entry as it was before the strategy ran. Metadata only. */
    const std::optional<CacheEntry>& entry() const { return entry_; }
    Freshness freshness() const { return freshness_; }

    /**
     * Serve from cache: fresh entries always, others as `match` allows. Runs
     * `cacheWillRead`, emits the hit, self-heals a dead row. Nullopt on miss.
     */
    std::optional<GetResult> cacheMatch(CacheMatchOptions match = {});

    /**
     * Fetch and store. Coalesced per key, negative-cache guarded, signed-URL
     * aware, retried, conditional (a 304 refreshes in place), `cacheWillWrite`.
     *
     * With `deadlineMs >= 0` this stops *waiting* after that long and returns a
     * `DEADLINE_EXCEEDED` failure - the download keeps running and still fills
     * the cache. Calling `fetchAndCachePut()` again on the same handler waits
     * for that same download instead of starting another.
     */
    GetResult fetchAndCachePut(int64_t deadlineMs = -1);

    /** Fetch without storing - network-only's block. */
    GetResult fetch();

    /** The `staleIfError` fallback after a failed fetch, or nullopt when the rules say no. */
    std::optional<GetResult> serveStale();

    /**
     * Revalidate in the background with a conditional request. A 304 refreshes
     * the entry's freshness; a 200 replaces it. Nothing waits on it.
     */
    void revalidate();

    /** A cache-miss failure for this key, with `message` as the error. */
    GetResult miss(const std::string& message) const;

private:
    friend class StrategyEngine;
    StrategyHandler(StrategyEngine& engine, std::string cacheKey, std::string url,
                    const GetOptions& opts, std::optional<CacheEntry> entry,
                    Freshness freshness);

    GetResult produced(GetResult result);
    bool producedHere(const GetResult& result) const;

    StrategyEngine& engine_;
    std::string cacheKey_;
    std::string url_;
    const GetOptions& opts_;
    std::optional<CacheEntry> entry_;
    Freshness freshness_;
    std::chrono::steady_clock::time_point startedAt_;
    /** `cacheMatch` missed and the miss has not been counted yet. */
    bool missPending_ = false;
    /** A deadline-abandoned download this handler can wait on again. */
    std::optional<std::shared_future<GetResult>> pendingDownload_;
    std::vector<GetResult> produced_;
};

/**
 * A cache strategy. `type()` is persisted on entries and must not change
 * between releases; a subclass that changes behaviour needs its own type.
 */
class ICacheStrategy {
public:
    virtual ~ICacheStrategy() = default;
    virtual std::string type() const = 0;
    /**
     * Optionally receives the owning cache's logger, once the cache is built.
     * Default no-op, as for the adapters' `attachLog`.
     */
    virtual void attachLog(const log::Logger&) {}
    /** What range, streaming and member paths do under this strategy. */
    virtual StreamingBehaviour streaming() const { return StreamingBehaviour::CacheFirst; }
    /** Resolve one whole-asset request. Runs synchronously on the `get()` thread; may block. */
    virtual GetResult handle(StrategyHandler& handler) = 0;
};

class CacheFirstStrategy : public ICacheStrategy {
public:
    std::string type() const override { return CacheStrategy::CacheFirst; }
    GetResult handle(StrategyHandler& h) override;
};

class NetworkFirstStrategy : public ICacheStrategy {
public:
    /** `fallbackAfterMs >= 0`: answer from cache after that long; the download continues. */
    explicit NetworkFirstStrategy(int64_t fallbackAfterMs = -1) : fallbackAfterMs_(fallbackAfterMs) {}
    std::string type() const override { return CacheStrategy::NetworkFirst; }
    StreamingBehaviour streaming() const override { return StreamingBehaviour::NetworkFirst; }
    GetResult handle(StrategyHandler& h) override;

private:
    int64_t fallbackAfterMs_;
};

class StaleWhileRevalidateStrategy : public ICacheStrategy {
public:
    std::string type() const override { return CacheStrategy::StaleWhileRevalidate; }
    GetResult handle(StrategyHandler& h) override;
};

class CacheOnlyStrategy : public ICacheStrategy {
public:
    std::string type() const override { return CacheStrategy::CacheOnly; }
    StreamingBehaviour streaming() const override { return StreamingBehaviour::CacheOnly; }
    GetResult handle(StrategyHandler& h) override;
};

class NetworkOnlyStrategy : public ICacheStrategy {
public:
    std::string type() const override { return CacheStrategy::NetworkOnly; }
    StreamingBehaviour streaming() const override { return StreamingBehaviour::NetworkOnly; }
    GetResult handle(StrategyHandler& h) override;
};

// ─── Factory registry ──────────────────────────────────────────────────
//
// Same shape as the plugin and eviction-policy registries: a factory per type,
// fed the descriptor's scalars. Factories should be cheap and stateless - a
// per-request descriptor with options instantiates one per `get()`.

using CacheStrategyFactory = std::shared_ptr<ICacheStrategy> (*)(const ScalarConfig& config);

/** False (and nothing registered) for an empty type, a null factory, or a built-in type. */
bool registerCacheStrategyFactory(const std::string& type, CacheStrategyFactory factory);

std::shared_ptr<ICacheStrategy> createCacheStrategyFromFactory(const std::string& type,
                                                               const ScalarConfig& config = {});

bool hasCacheStrategyFactory(const std::string& type);

/** Whether a registration was removed. A cache keeps a strategy it has already
    resolved; one that has not yet used the type no longer finds it. */
bool unregisterCacheStrategyFactory(const std::string& type);

/**
 * One cache's strategies by type. Resolves, in order: the cache-level strategy,
 * the configured `strategies` list, the built-ins, then the factory registry
 * with empty options. Instances are built once and shared across requests.
 */
class StrategyRegistry {
public:
    StrategyRegistry(const StrategyDescriptor& cacheLevel,
                     const std::vector<StrategyDescriptor>& strategies,
                     log::Logger log = {});

    /**
     * Where the once-per-type `strategy.unregistered` warning goes. Also
     * attached to every instance built from now on, and to those built so far.
     */
    void setLog(log::Logger log);

    const std::shared_ptr<ICacheStrategy>& cacheLevel() const { return cacheLevel_; }
    const std::string& cacheLevelType() const { return cacheLevelType_; }

    /**
     * An explicit per-request type. `config` non-empty builds a one-off
     * instance with those options; it does not replace the registered one.
     * Null when nothing provides the type.
     */
    std::shared_ptr<ICacheStrategy> forRequest(const std::string& type, const ScalarConfig& config);

    /**
     * A type persisted on an entry. An unregistered one falls back to the
     * cache-level strategy and logs `strategy.unregistered` once per type.
     */
    std::shared_ptr<ICacheStrategy> forStoredType(const std::string& type,
                                                  const std::string& cacheKey = {});

    /** The streaming behaviour of `type` (empty = the cache-level strategy). */
    StreamingBehaviour streamingFor(const std::string& type);

private:
    std::shared_ptr<ICacheStrategy> lookup(const std::string& type);
    static std::shared_ptr<ICacheStrategy> build(const std::string& type, const ScalarConfig& config,
                                                 const log::Logger& log);

    log::Logger log_;
    std::string cacheLevelType_;
    std::shared_ptr<ICacheStrategy> cacheLevel_;
    std::mutex mutex_;
    std::unordered_map<std::string, std::shared_ptr<ICacheStrategy>> byType_;
    std::unordered_set<std::string> warnedTypes_;
};

}  // namespace mediacache
