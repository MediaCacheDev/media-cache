#pragma once
#include "scalar_config.h"     // ScalarConfig / ConfigValue + config* helpers
#include "strategy_engine.h"   // for GetOptions / GetResult
#include "logging.h"
#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <unordered_map>
#include <vector>

namespace mediacache {

/**
 * Lifecycle context handed to every plugin hook.
 *
 * The plugin can inspect the url / cache key / call-site options, but
 * **cannot mutate** url or key in place - hooks that transform key / bytes
 * do so via their return value. `opts` is a pointer into the live GetOptions
 * the engine is about to act on; plugins may read it freely and the two
 * hooks that want to veto should throw or return early rather than mutate.
 */
struct PluginContext {
    std::string url;
    std::string cacheKey;
    const GetOptions* opts = nullptr;
    /** Size of the stored body `cacheWillWrite` / `cacheWillRead` are handed;
        -1 in the other hooks. */
    int64_t sizeBytes = -1;
    /** Reads `[fromBytes, toBytes)` of that body through the storage adapter -
        the way to see the bytes when there is no file (`filePath` empty).
        nullopt when the range isn't stored. Unset in the other hooks; valid
        only for the duration of the hook. */
    std::function<std::optional<std::vector<uint8_t>>(int64_t fromBytes, int64_t toBytes)>
        readRange;
    /** `handlerDidError` only: the stored entry at `cacheKey` as a successful
        result marked `fromFallback`, whatever its freshness - a placeholder
        or an offline page to answer the failed get with. nullopt when nothing
        servable is stored there. No plugin hooks run for it. Unset in the
        other hooks. */
    std::function<std::optional<GetResult>(const std::string& cacheKey)> cacheMatch;
};

/**
 * Abstract plugin interface - the C++ equivalent of the JS `MediaCachePlugin`
 * type. The hook set is deliberately small (6 hooks) and mirrors the JS
 * surface, with one difference: the cache returns **file URIs** rather than
 * in-memory buffers, so `cacheWillWrite` / `cacheWillRead` are handed a file
 * path, and they **observe or reject - they must not modify the file**. The
 * path is the stored entry itself: rewriting it in place would hand the
 * caller the rewritten bytes and leave them at rest. That rules out
 * encryption here - at-rest encryption belongs in a storage adapter, which
 * sees every byte written. (The JS hooks differ: they take and return an
 * `ArrayBuffer`, so they can transform.)
 *
 * The path is empty when the storage adapter keeps no files (SQLite, an
 * encrypting store); the hooks still run, and `ctx.sizeBytes` and
 * `ctx.readRange` see the body either way. A plugin meant for any backend
 * should use those rather than open the path.
 *
 * All hooks run synchronously on the calling thread. Throwing from a hook
 * aborts the in-flight `get()` - the exception is caught by the engine, the
 * cache reports the error via `GetResult::error` with `errorCode`
 * `PLUGIN_ERROR` (or the code of a thrown `ExtensionError`), and (if
 * implemented) `handlerDidError` is given a chance to recover.
 *
 * Default implementations are no-ops / identity transforms so subclasses
 * only need to override the hooks they care about.
 *
 *     class ChecksumPlugin : public mediacache::CachePlugin {
 *     public:
 *         std::string name() const override { return "checksum"; }
 *         void cacheWillWrite(const PluginContext& ctx, const std::string&) override {
 *             auto bytes = ctx.readRange(0, ctx.sizeBytes);
 *             if (!bytes || sha256(*bytes) != expectedFor(ctx.url))
 *                 throw std::runtime_error("checksum mismatch");  // not cached
 *         }
 *     };
 *
 *     mediacache::registerCachePluginFactory("checksum",
 *         [](const ScalarConfig&) -> std::shared_ptr<CachePlugin> {
 *             return std::make_shared<ChecksumPlugin>();
 *         });
 */
class CachePlugin {
public:
    virtual ~CachePlugin() = default;

    /** Stable identifier, primarily for debugging / logging. */
    virtual std::string name() const = 0;

    /** The owning cache's logger, handed over when the plugin is installed. */
    virtual void attachLog(const log::Logger& /*log*/) {}

    /** Fired once per `MediaCache::get()` before cache lookup and network.
        Throwing here aborts the request. */
    virtual void requestWillStart(const PluginContext& /*ctx*/) {}

    /** Transforms the cache key. Plugins see the previous plugin's output
        (chained in registration order). Return `cacheKey` unchanged for no-op;
        an empty key fails the get as PLUGIN_ERROR. */
    virtual std::string cacheKeyWillResolve(const PluginContext& /*ctx*/,
                                            const std::string& cacheKey) {
        return cacheKey;
    }

    /** Fired once per whole-file cache hit, before the result is returned to
        the caller. Read-only: inspect the body (verify a signature or
        checksum, audit) but do not modify it. `filePath` is empty when the
        storage adapter keeps no files. Throwing fails this `get()`; the entry
        stays cached - remove it yourself if it should go. */
    virtual void cacheWillRead(const PluginContext& /*ctx*/,
                               const std::string& /*filePath*/) {}

    /** Fired after a whole-file download has been stored, before the entry is
        indexed. Read-only: inspect the body but do not modify it. `filePath`
        is empty when the storage adapter keeps no files. Throwing rejects the
        download - it is discarded rather than cached, and the `get()` fails. */
    virtual void cacheWillWrite(const PluginContext& /*ctx*/,
                                const std::string& /*filePath*/) {}

    /** Called before an eviction candidate is actually removed. Return
        `false` to veto this eviction; the engine will move to the next
        candidate. Default: allow. Throwing counts as a veto - a hook that
        failed to answer has not consented to the delete - and is reported
        as `plugin.hook_failed`. */
    virtual bool cacheWillEvict(const PluginContext& /*ctx*/,
                                const std::string& /*cacheKey*/) {
        return true;
    }

    /** Called when a get() fails - a hook or the engine threw, or the result
        is an error (offline, an HTTP error, a cache-only miss), though not a
        cancellation. Returning a non-nullopt result short-circuits the error:
        subsequent plugins are skipped and the caller receives the result.
        `ctx.cacheMatch(key)` builds that result from another stored entry.
        Default: propagate the error. */
    virtual std::optional<GetResult> handlerDidError(const PluginContext& /*ctx*/,
                                                     const std::string& /*errorMessage*/) {
        return std::nullopt;
    }
};

// ─── Factory registry ──────────────────────────────────────────────────
//
// Registering a plugin factory by name mirrors the eviction-policy story.
// Hybrid SDKs (React Native, Capacitor, Flutter) should not cross the
// bridge with plugin bytes - instead, users drop a .cpp into their native
// target and register a factory here:
//
//     static std::shared_ptr<CachePlugin> createMyPlugin(const ScalarConfig& cfg) {
//         auto p = std::make_shared<MyPlugin>();
//         p->threshold_ = configDouble(cfg, "threshold", 0.5);
//         return p;
//     }
//     __attribute__((constructor))
//     static void reg() {
//         mediacache::registerCachePluginFactory("my_plugin", createMyPlugin);
//     }
//
// From the host language (Swift / Kotlin / Dart / TS) the user then passes
// only the type name + a scalar config map. No data crosses the bridge.
// See ``scalar_config.h`` for the ``ScalarConfig`` container and the
// ``configDouble`` / ``configInt`` / ``configString`` / ``configBool``
// extractor helpers.

using CachePluginFactory = std::shared_ptr<CachePlugin>(*)(
    const ScalarConfig& config);

void registerCachePluginFactory(const std::string& typeName,
                                CachePluginFactory factory);

std::shared_ptr<CachePlugin> createCachePluginFromFactory(
    const std::string& typeName,
    const ScalarConfig& config = {});

bool hasCachePluginFactory(const std::string& typeName);

/** Whether a registration was removed. Caches already created keep theirs. */
bool unregisterCachePluginFactory(const std::string& typeName);

// ─── Runtime plumbing helpers ─────────────────────────────────────────

/**
 * Thin wrapper that owns the registered plugin list and dispatches hooks
 * in registration order. Kept out of `MediaCache` proper so that
 * `StrategyEngine` + `EvictionManager` can share the same instance without
 * depending on the top-level cache type.
 */
class CachePluginRegistry {
public:
    explicit CachePluginRegistry(std::vector<std::shared_ptr<CachePlugin>> plugins = {})
        : plugins_(std::move(plugins)) {}

    bool empty() const { return plugins_.empty(); }
    size_t size() const { return plugins_.size(); }

    /** Where contained hook failures are reported, also handed to each
        plugin's `attachLog`. Silent until set. */
    void setLog(log::Logger log);

    /** Run `requestWillStart` across all plugins. Plugin exceptions
        propagate to the caller. */
    void runRequestWillStart(const PluginContext& ctx);

    /** Chain `cacheKeyWillResolve` across plugins; each plugin sees the
        output of the previous one. Returns the final resolved key. */
    std::string runCacheKeyWillResolve(const PluginContext& ctx,
                                       const std::string& cacheKey);

    /** Run `cacheWillRead` in order; the first throw propagates. */
    void runCacheWillRead(const PluginContext& ctx, const std::string& filePath);

    /** Run `cacheWillWrite` in order; the first throw propagates. */
    void runCacheWillWrite(const PluginContext& ctx, const std::string& filePath);

    /** Short-circuits on first `false` or throw. Returns `true` iff all
        plugins allow the eviction. Never throws. */
    bool runCacheWillEvict(const PluginContext& ctx, const std::string& cacheKey);

    /** Short-circuits on the first non-nullopt. Returns nullopt when every
        plugin declines to recover. A plugin that throws is logged as
        `plugin.hook_failed` and skipped; a `fromFallback` answer is logged as
        `plugin.fallback_served`. Never throws. */
    std::optional<GetResult> runHandlerDidError(const PluginContext& ctx,
                                                const std::string& errorMessage);

private:
    void reportHookThrow(CachePlugin& plugin, const char* hook, const std::string& cacheKey,
                         const char* what) noexcept;

    std::vector<std::shared_ptr<CachePlugin>> plugins_;
    log::Logger log_;
};

}  // namespace mediacache
