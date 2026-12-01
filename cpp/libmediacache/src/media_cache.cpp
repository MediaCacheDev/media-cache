#include <mediacache/media_cache.h>
#include <functional>
#include <cstdint>
#include <mediacache/cache_key.h>
#include <mediacache/signed_url.h>
#include <algorithm>
#include <stdexcept>
#include <chrono>
#include <cstring>
#include <filesystem>
#include <limits>
#include <random>
#include <set>
#include <sstream>
#include <iomanip>
#include <thread>
#include <sys/stat.h>

namespace mediacache {

namespace {

/// Free space on the volume that actually holds the cache - basePath may not
/// be on the primary data volume. Unknown reads as unlimited: no pressure.
std::function<int64_t()> volumeFreeBytesProbe(std::string basePath) {
    return [basePath = std::move(basePath)]() -> int64_t {
        std::error_code ec;
        auto info = std::filesystem::space(basePath, ec);
        if (ec) return std::numeric_limits<int64_t>::max();
        return static_cast<int64_t>(info.available);
    };
}

/**
 * How many streamed bytes may accumulate between `enforceSizeLimit()` passes.
 *
 * Streamed writes bypass the inline enforcement that `get()`/`put()` run, so a
 * long download would otherwise balloon past the budget until the next
 * get/put or background sweep. This is purely an enforcement *cadence* and has
 * nothing to do with how a video is chunked - it previously borrowed
 * `chunkSizeBytes`, which meant retuning the chunk unit silently retuned how
 * often the budget was checked.
 */
constexpr int64_t kStreamEnforceIntervalBytes = 2 * 1024 * 1024;

/**
 * Are this entry's bytes laid out in chunks? Progressive video is stamped with
 * a segment size when chunked storage is picked; adaptive parents are chunked
 * by construction, since their members are already separate objects.
 */
bool isChunkStored(const CacheEntry& e) {
    if (e.segmentSize > 0) return true;
    return e.chunkType == "hls" || e.chunkType == "dash" || e.chunkType == "composite";
}

// IRangeIndexStore backed by the CacheIndex (design §6.5 / p8): per-key coverage
// is folded into the entry record instead of a `.index/<hash>.json` sidecar, so
// the cache collapses to two surfaces (data bytes + index record). Coverage can
// be written before the parent CacheEntry exists (CompositeStore::writeMember
// persists coverage, then seeds the parent entry), so save() upserts a stub.
class IndexCoverageStore : public IRangeIndexStore {
public:
    explicit IndexCoverageStore(CacheIndex& index) : index_(index) {}

    void save(const std::string& cacheKey, const RangeIndexRecord& rec) override {
        bool updated = index_.update(cacheKey, [&](CacheEntry& e) {
            e.coverage = rec.rangesJson;
            e.segmentSize = rec.segmentSize;
            if (!rec.filename.empty()) e.filename = rec.filename;
        });
        if (!updated) {
            int64_t now = std::chrono::duration_cast<std::chrono::milliseconds>(
                              std::chrono::system_clock::now().time_since_epoch())
                              .count();
            CacheEntry e;
            e.cacheKey = cacheKey;
            e.createdAt = now;
            e.lastAccessedAt = now;
            e.coverage = rec.rangesJson;
            e.segmentSize = rec.segmentSize;
            e.filename = rec.filename;
            index_.put(e);
        }
        // Coverage updates ride the per-segment hot path; coalesce the write-back
        // (design §9.6) rather than forcing a synchronous flush per range.
        index_.schedulePersist();
    }

    std::optional<RangeIndexRecord> load(const std::string& cacheKey) override {
        auto e = index_.get(cacheKey);
        if (!e.has_value()) return std::nullopt;
        RangeIndexRecord rec;
        rec.rangesJson = e->coverage;
        rec.filename = e->filename;
        rec.segmentSize = e->segmentSize;
        return rec;
    }

    void erase(const std::string& cacheKey) override {
        // Clear coverage only; the entry's lifecycle (removal) is owned by the
        // eviction/invalidation paths via CacheIndex::remove.
        index_.update(cacheKey, [](CacheEntry& e) {
            e.coverage.clear();
            e.segmentSize = 0;
        });
    }

private:
    CacheIndex& index_;
};

// IMetadataStore backed by the CacheIndex (design §6.5 / p8): the composite
// member map and signed-URL cache fold into the entry record's `sidecars` map
// instead of `.members.json` / `.signed-urls.json` files. Like coverage, a
// sidecar can be written before the parent entry exists, so save() upserts.
class IndexMetadataStore : public IMetadataStore {
public:
    explicit IndexMetadataStore(CacheIndex& index) : index_(index) {}

    void save(const std::string& cacheKey, const std::string& name,
              const std::string& json) override {
        bool updated = index_.update(cacheKey, [&](CacheEntry& e) {
            e.sidecars[name] = json;
        });
        if (!updated) {
            int64_t now = std::chrono::duration_cast<std::chrono::milliseconds>(
                              std::chrono::system_clock::now().time_since_epoch())
                              .count();
            CacheEntry e;
            e.cacheKey = cacheKey;
            e.createdAt = now;
            e.lastAccessedAt = now;
            e.sidecars[name] = json;
            index_.put(e);
        }
        index_.schedulePersist();
    }

    std::optional<std::string> load(const std::string& cacheKey,
                                    const std::string& name) override {
        auto e = index_.get(cacheKey);
        if (!e.has_value()) return std::nullopt;
        auto it = e->sidecars.find(name);
        if (it == e->sidecars.end()) return std::nullopt;
        return it->second;
    }

    void erase(const std::string& cacheKey, const std::string& name) override {
        index_.update(cacheKey, [&](CacheEntry& e) { e.sidecars.erase(name); });
    }

private:
    CacheIndex& index_;
};
}  // namespace

ResolvedVideoShape resolveVideoShape(const MediaCacheConfig& cache,
                                     std::optional<VideoShape> itemStorage,
                                     std::optional<VideoShape> itemEviction,
                                     int64_t itemChunkSizeBytes) {
    ResolvedVideoShape out;

    // Item over cache. Both may still be unset, and that is information we
    // need below: "left alone" and "deliberately Whole" are reconciled
    // differently when they collide with chunk eviction.
    const std::optional<VideoShape> storage =
        itemStorage.has_value() ? itemStorage : cache.videoStorageMode;
    const std::optional<VideoShape> eviction =
        itemEviction.has_value() ? itemEviction : cache.videoEvictionMode;

    out.eviction = eviction.value_or(VideoShape::Whole);
    out.storage = storage.value_or(VideoShape::Whole);

    if (out.eviction == VideoShape::Chunk && out.storage == VideoShape::Whole) {
        if (storage.has_value()) {
            // Both stated, and they contradict: honour the explicit storage
            // choice, since bytes already committed to a shape are the harder
            // constraint, and tell the caller their eviction ask was dropped.
            out.eviction = VideoShape::Whole;
            out.evictionDowngraded = true;
        } else {
            // Storage was never chosen, so asking for chunk eviction is taken
            // as asking for the layout that makes it work.
            out.storage = VideoShape::Chunk;
        }
    }

    out.chunkSizeBytes = itemChunkSizeBytes > 0 ? itemChunkSizeBytes
                                                : cache.chunkSizeBytes;
    if (out.chunkSizeBytes <= 0) out.chunkSizeBytes = 4 * 1024 * 1024;
    return out;
}

int64_t resolvePrefetchSecondsToBytes(int64_t prefetchSeconds,
                                      int64_t totalSize,
                                      const std::vector<Mp4TrackInfo>& tracks) {
    if (tracks.empty() || totalSize <= 0) return 0;
    const auto& t = tracks.front();
    if (t.duration <= 0 || t.timescale <= 0) return 0;
    const double durationMs = (static_cast<double>(t.duration) / t.timescale) * 1000.0;
    if (durationMs <= 0.0) return 0;
    const double targetMs = prefetchSeconds > 0 ? static_cast<double>(prefetchSeconds) * 1000.0 : 0.0;
    if (targetMs >= durationMs) return totalSize;
    return static_cast<int64_t>((targetMs / durationMs) * totalSize);
}

static bool mkdirs_mc(const std::string& path) {
    if (path.empty() || path[0] != '/') return false;
    std::string built;
    built.reserve(path.size());
    for (size_t i = 0; i < path.size(); ++i) {
        built += path[i];
        if (path[i] == '/' || i == path.size() - 1) {
            struct stat st;
            if (::stat(built.c_str(), &st) == 0) {
                if (!S_ISDIR(st.st_mode)) return false;
                continue;
            }
            if (::mkdir(built.c_str(), 0755) != 0 && errno != EEXIST) return false;
        }
    }
    return true;
}

// Generate a v4-style UUID using <random>. Deliberately avoids platform UUID
// libraries so the libmediacache C++ core stays dependency-free across iOS,
// Android, Linux. Format matches `crypto.randomUUID()` output on the JS side.
static std::string generateUuidV4() {
    static thread_local std::mt19937_64 rng{std::random_device{}()};
    std::uniform_int_distribution<uint64_t> dist;
    uint64_t a = dist(rng);
    uint64_t b = dist(rng);
    // Set version (4) and variant (RFC 4122) bits.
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

// Extract the URL basename + its extension. Mirrors the JS helpers
// `extractFilename` / `getExtension` in `js/core/src/cache-key.ts`
// so the C++ engine and the JS surface produce byte-for-byte identical
// filenames when both walk the same URL.
static std::string extractUrlFilename(const std::string& url) {
    if (url.empty()) return "unnamed";
    // Strip query/fragment first so they don't bleed into the extension.
    auto qmark = url.find_first_of("?#");
    std::string clean = qmark == std::string::npos ? url : url.substr(0, qmark);
    auto slash = clean.find_last_of('/');
    std::string last = slash == std::string::npos ? clean : clean.substr(slash + 1);
    return last.empty() ? "unnamed" : last;
}

static std::string urlExtension(const std::string& url) {
    std::string filename = extractUrlFilename(url);
    auto dot = filename.find_last_of('.');
    if (dot == std::string::npos || dot == 0) return std::string{};
    return filename.substr(dot);
}

// Resolve filename for a cache entry given:
//   1. Explicit `opts.filename` - wins.
//   2. Per-call `opts.naming` - `"uuid"` mints a UUID with the URL's
//      extension; `"original"` falls through.
//   3. Cache-config `naming` - same semantics, fallback when
//      per-call `naming` is empty.
//   4. URL basename, or with no URL the cache key's last segment, so the
//      mirror layout puts the file at the key's path as the JS core's put does.
//
// Mirrors `resolveFilename()` in `js/core/src/cache-key.ts`.
static std::string resolveFilenameForPut(const std::string& url,
                                         const std::string& cacheKey,
                                         const GetOptions& opts,
                                         const std::string& cacheNaming) {
    if (!opts.filename.empty()) return opts.filename;

    const std::string& naming = !opts.naming.empty() ? opts.naming : cacheNaming;
    if (naming == "uuid") {
        return generateUuidV4() + urlExtension(url);
    }
    return extractUrlFilename(url.empty() ? cacheKey : url);
}

MediaCache::MediaCache(const MediaCacheConfig& config) : config_(config) {
    // Logging comes up before anything else so that the rest of construction -
    // which can reject a config or downgrade an option - has somewhere to
    // report it.
    logTarget_ = std::make_shared<log::LogTarget>();
    logTarget_->setLevel(config.logLevel);
    logTarget_->setRedactUrls(config.redactUrls);
    if (config.logCallback != nullptr) {
        logTarget_->setSink(config.logCallback, config.logCallbackUserData);
    }
    {
        static std::atomic<int64_t> instanceCounter{0};
        std::string cacheId = config.name;
        if (cacheId.empty()) {
            cacheId = "cache-" + std::to_string(instanceCounter.fetch_add(1) + 1);
        }
        log_ = log::Logger(logTarget_).child({log::str(MC_LOG_FIELD_CACHE_ID, cacheId)});
    }
    createdAt_ = std::chrono::steady_clock::now();

    // Everything below assumes this exists. If it does not, the cache comes up
    // looking healthy and then fails every single read and write.
    if (!mkdirs_mc(config.basePath)) {
        MC_ERROR(log_, MC_LOG_EVENT_STORAGE_WRITE_FAILED, log::str(MC_LOG_FIELD_PATH, "basePath"),
                 log::reason("base-path-not-created"), log::code(MC_ERROR_STORAGE_ERROR));
    }

    events_ = std::make_unique<EventEmitter>();
    events_->setLog(log_);

    // Resolve the host-swappable backends (design §11.5): an explicit C++ object
    // wins, otherwise a type name goes to the factory registry - and the default
    // is a type name like any other, not a branch to a privileged class.
    // `basePath` is injected into the factory scalar config so a factory backend
    // can root its own files.
    std::shared_ptr<IIndexAdapter> indexAdapter = config.indexAdapter;
    if (!indexAdapter) {
        const std::string type = config.indexAdapterType.empty()
                                     ? FilesystemIndexAdapter::kTypeName
                                     : config.indexAdapterType;
        ScalarConfig cfg = config.indexAdapterConfig;
        cfg["basePath"] = config.basePath;
        indexAdapter = createIndexAdapterFromFactory(type, cfg);
        if (!indexAdapter) {
            throw std::invalid_argument("mediacache: unknown index adapter type '" + type + "'");
        }
    }

    // Storage resolves the same way, except that the default is left for
    // `RangeStore` to build: it is the only thing that knows the byte root and
    // owns the layout policy the adapter is handed afterwards.
    std::shared_ptr<IStorageAdapter> storageAdapter = config.storageAdapter;
    if (!storageAdapter && !config.storageAdapterType.empty()) {
        ScalarConfig cfg = config.storageAdapterConfig;
        cfg["basePath"] = config.basePath;
        storageAdapter = createStorageAdapterFromFactory(config.storageAdapterType, cfg);
        if (!storageAdapter) {
            throw std::invalid_argument("mediacache: unknown storage adapter type '" +
                                     config.storageAdapterType + "'");
        }
    }

    index_ = std::make_unique<CacheIndex>(std::move(indexAdapter));
    // Wire the write cadence + cross-realm coherence (design §9.6 /
    // index-persistence doc §5). `shared` implies read-through - every native
    // adapter is granular, so both are O(1) per key.
    index_->setPersistConfig(config.indexPersistence);
    {
        IndexCoherenceConfig coh = config.indexCoherence;
        if (coh.shared) coh.readThrough = true;
        index_->setCoherenceConfig(coh);
    }
    index_->load();

    index_->setLog(log_);

    store_ = std::make_unique<RangeStore>(config.basePath + "/data", config.layout);
    store_->setLog(log_);
    if (storageAdapter) store_->setStorageAdapter(std::move(storageAdapter));
    // Fold per-key coverage into the index record (design §6.5 / p8): the
    // RangeStore routes its coverage manifest through the CacheIndex instead of
    // a `.index/<hash>.json` sidecar, collapsing to two surfaces.
    coverageStore_ = std::make_unique<IndexCoverageStore>(*index_);
    store_->setIndexStore(coverageStore_.get());
    metadataStore_ = std::make_unique<IndexMetadataStore>(*index_);
    store_->setMetadataStore(metadataStore_.get());
    composite_ = std::make_unique<CompositeStore>(*store_);
    composite_->setLog(log_);
    // Keep composite parents' cachedBytes synced with Layer-1 coverage on every
    // member write/evict so HLS/DASH/byte-range composites count toward the
    // eviction budget (§8.1). Touches only index_/store_, both live here.
    composite_->setOnCoverageChanged(
        [this](const std::string& parentCacheKey, const CoverageChange& change) {
            onCompositeCoverageChanged(parentCacheKey, change);
        });
    teeBuffer_ = std::make_unique<TeeBuffer>(TEE_DEFAULT_CAPACITY);
    teeBuffer_->setLog(log_);
    sessionBuffers_ = std::make_unique<SessionBuffers>();

    downloads_ = std::make_unique<DownloadManager>(
        *store_, *teeBuffer_, config.http, config.maxConcurrentDownloads,
        config.retryPolicy, config.connectivity.get());
    downloads_->setDefaultTimeouts(config.timeouts);
    // Lets the DownloadManager fan per-chunk progress out to the
    // EventEmitter - gated on `hasListenersFor` so it's a single hash
    // lookup when no SDK listener is attached (the common case).
    downloads_->setLog(log_);
    downloads_->setEventEmitter(events_.get());
    downloads_->setDownloadProgressCoalescing(config.downloadProgressIntervalMs,
                                              config.downloadProgressMinBytes);

    {
        EvictionConfig ecfg;
        ecfg.maxSizeBytes = config.maxSizeBytes;
        ecfg.cleanupIntervalMs = config.cleanupIntervalMs;
        ecfg.lazyTTLCheck = true;
        ecfg.policy = config.evictionPolicy;
        ecfg.proactiveSweep = config.proactiveSweep;
        ecfg.idleCacheDecay = config.idleCacheDecay;
        ecfg.storagePressure = config.storagePressure;
        // Cross-realm `shared` rule (persistence doc §5.7): a secondary holder
        // never runs local periodic sweeps - one designated holder owns
        // eviction (it configures readThrough WITHOUT shared). Storage-
        // pressure eviction follows the same single-owner rule.
        if (config.indexCoherence.shared) {
            ecfg.cleanupIntervalMs = 0;
            ecfg.proactiveSweep.enabled = false;
            ecfg.idleCacheDecay.enabled = false;
            ecfg.storagePressure.enabled = false;
        }
        eviction_ = std::make_unique<EvictionManager>(*index_, *store_, ecfg);
        eviction_->setLog(log_);
        // Emit reason-tagged CacheEvicted (ttl/size) as entries are reaped.
        eviction_->setEventEmitter(events_.get());
        // iOS overrides this with volumeAvailableCapacityForImportantUsage.
        if (ecfg.storagePressure.enabled) {
            eviction_->setDeviceFreeBytesProvider(volumeFreeBytesProbe(config.basePath));
        }
    }

    // Startup catch-up: run sweeps before markActive() resets the idle budget
    // (skipped for a shared secondary holder - the eviction owner sweeps).
    if (!config.indexCoherence.shared) {
        eviction_->runBackgroundSweep();
    }

    invalidation_ = std::make_unique<InvalidationEngine>(
        *index_, *store_, *events_);
    invalidation_->setLog(log_);

    strategy_ = std::make_unique<StrategyEngine>(
        *index_, *store_, *downloads_, *eviction_, events_.get());
    strategy_->setLog(log_);
    strategy_->setStrategies({config.strategy, config.strategyConfig}, config.strategies);
    strategy_->setTtl(config.ttl);
    strategy_->setStaleIfError(config.staleIfError);
    strategy_->setMaxInMemoryBodyBytes(config.maxInMemoryBodyBytes);
    strategy_->setIgnoreServerHeaders(config.ignoreServerHeaders);
    strategy_->setIncludeQueryString(config.includeQueryString);
    strategy_->setNaming(config.naming);
    strategy_->setRetryPolicy(config.retryPolicy);
    strategy_->setNegativeCachePolicy(config.negativeCache);
    if (config.resolveSignedUrl) {
        strategy_->setResolveSignedUrl(config.resolveSignedUrl);
    }

    // Plugin registry - shared by strategy and eviction. The registry is
    // owned by MediaCache; engines hold non-owning pointers. See
    // `cache_plugin.h` for the 6-hook surface and factory registration
    // pattern used by hybrid SDKs.
    if (!config.plugins.empty()) {
        pluginRegistry_ = std::make_unique<CachePluginRegistry>(config.plugins);
        pluginRegistry_->setLog(log_);
        strategy_->setPluginRegistry(pluginRegistry_.get());
        eviction_->setPluginRegistry(pluginRegistry_.get());
    }

    reader_ = std::make_unique<BlockingReader>(*store_, *teeBuffer_);
    reader_->setLog(log_);

    metrics_ = std::make_unique<MetricsCollector>(*events_);

    sync_ = std::make_unique<CacheSyncEngine>(*index_, *store_, *events_);
    sync_->setLog(log_);
    // Phase 2 must not reclaim a directory a download is still filling. It can
    // only ask that of the DownloadManager, which is why this is a callback rather
    // than a constructor argument: the sync engine knows the index and the store,
    // not the queue. `downloads_` brackets `sync_` on both ends - constructed
    // above, and stopped below only after the sync worker has been joined.
    sync_->setInFlightCacheKeysProvider(
        [this]() { return downloads_ ? downloads_->inFlightCacheKeys() : std::vector<std::string>{}; });
    // Reconcile once on startup (on by default) and/or on a timer, on a worker
    // this call does not wait for: Phase 1 is one disk probe per index row, and
    // this constructor is usually the host's main thread. The destructor joins it.
    sync_->start(config.sync);

    hls_ = std::make_unique<HlsManager>();
    dash_ = std::make_unique<DashManager>();

    downloads_->setRetryCallback([this]() {
        metrics_->incrementRetries();
    });

    downloads_->setDataAvailableCallback([this]() {
        reader_->notifyDataAvailable();
    });

    downloads_->setTotalSizeCallback([this](const std::string& cacheKey, int64_t totalSize) {
        auto entry = index_->get(cacheKey);
        if (entry.has_value() && entry->totalSize <= 0 && totalSize > 0) {
            entry->totalSize = totalSize;
            index_->put(*entry);
        }
    });

    downloads_->setDataWrittenCallback([this](const std::string& cacheKey, int64_t offset, size_t length) {
        // Streamed writes never reach the inline enforceSizeLimit() that get()/
        // put() run after storing, so a long download could balloon past the
        // budget until the next get/put or background sweep. Enforce here too,
        // coalesced to once per kStreamEnforceIntervalBytes of new bytes (the
        // write callback fires per HTTP chunk). The active download - and any
        // other in-flight key - is protected from eviction by the predicate
        // wired below.
        if (streamBytesSinceEnforce_.fetch_add(static_cast<int64_t>(length)) +
                static_cast<int64_t>(length) >= kStreamEnforceIntervalBytes) {
            streamBytesSinceEnforce_.store(0);
            eviction_->enforceSizeLimit();
        }

        // First-class push for progressive streams: the write callback fires per
        // HTTP chunk; maybeEmitCacheProgress gates on a live listener and
        // coalesces, so this is a cheap no-op when nobody is watching.
        maybeEmitCacheProgress(cacheKey, offset, static_cast<int64_t>(length));

        auto entry = index_->get(cacheKey);
        if (!entry.has_value()) return;
        // Chunk rows exist to make individual chunks eviction candidates, so
        // they are only worth their bookkeeping when chunk eviction was asked
        // for. Whole-eviction videos carry no child rows at all.
        if (entry->evictionGranularity != "chunk") return;
        if (entry->chunkType != "progressive") return;

        // Align rows with the segment files the bytes actually landed in, so
        // evicting a chunk row reclaims exactly one segment. `segmentSize` is
        // stamped on the entry when chunked storage is selected; the config
        // fallback only matters for entries predating that.
        int64_t chunkSize = entry->segmentSize > 0 ? entry->segmentSize
                                                   : config_.chunkSizeBytes;
        if (chunkSize <= 0) chunkSize = 4 * 1024 * 1024;

        const int64_t endByte = offset + static_cast<int64_t>(length);
        const int64_t startChunk = offset / chunkSize;
        const int64_t endChunk = (endByte - 1) / chunkSize;

        // Hoisted: the parent's coverage is the same for every chunk this write
        // touches, and getRangeMap() copies.
        const auto ranges = store_->getRangeMap(cacheKey).getAll();

        for (int64_t ci = startChunk; ci <= endChunk; ci++) {
            const std::string chunkKey = cacheKey + "#chunk:" + std::to_string(ci);
            const int64_t chunkStart = ci * chunkSize;
            const int64_t chunkEnd = (entry->totalSize > 0)
                ? std::min((ci + 1) * chunkSize, entry->totalSize)
                : (ci + 1) * chunkSize;
            if (std::min(endByte, chunkEnd) <= std::max(offset, chunkStart)) continue;

            int64_t chunkCached = 0;
            for (const auto& r : ranges) {
                const int64_t rStart = std::max(r.fromBytes, chunkStart);
                const int64_t rEnd = std::min(r.toBytes, chunkEnd);
                if (rEnd > rStart) chunkCached += (rEnd - rStart);
            }
            const bool complete = chunkCached >= (chunkEnd - chunkStart);

            // Mutate in place under the index lock. Writing back a whole row
            // built from an earlier read would drop any field a concurrent
            // range write (or a touch/pin) had set in between.
            const bool updated = index_->update(chunkKey, [&](CacheEntry& ce) {
                ce.cachedBytes = chunkCached;
                ce.complete = complete;
                // Total size is often unknown until the first response lands,
                // so an early row may have been sized against an open toBytes.
                ce.chunkEnd = chunkEnd;
            });
            if (updated) continue;

            CacheEntry ce;
            ce.cacheKey = chunkKey;
            ce.url = entry->url;
            ce.parentCacheKey = cacheKey;
            ce.chunkIndex = ci;
            ce.chunkStart = chunkStart;
            ce.chunkEnd = chunkEnd;
            ce.createdAt = std::chrono::duration_cast<std::chrono::milliseconds>(
                std::chrono::system_clock::now().time_since_epoch()).count();
            ce.lastAccessedAt = ce.createdAt;
            ce.pinned = entry->pinned;
            ce.expiresAt = entry->expiresAt;
            ce.tags = entry->tags;
            ce.cachedBytes = chunkCached;
            ce.complete = complete;
            index_->put(ce);
        }
    });

    // Protect actively-downloading resources from size eviction: deleting a
    // key's bytes while its download is still writing them would corrupt the
    // stream. Covers both the inline stream-write enforcement above and the
    // background sweep. downloads_ outlives eviction_ (declared earlier, so
    // destroyed later), so this callback is safe for eviction_'s lifetime.
    eviction_->setCacheKeyProtectedPredicate(
        [this](const std::string& k) { return downloads_->isCacheKeyInFlight(k); });

    downloads_->start();
    eviction_->startBackgroundCleanup();

    // At info because it happens once and answers the first question asked of
    // any cache log: which cache, rooted where, with how much room.
    MC_INFO(log_, MC_LOG_EVENT_LIFECYCLE_CREATED,
            log::str(MC_LOG_FIELD_BASE_PATH, config_.basePath),
            log::i64(MC_LOG_FIELD_MAX_SIZE_BYTES, config_.maxSizeBytes));
}

MediaCache::OpGuard::OpGuard(MediaCache& cache) : cache_(cache) {
    std::lock_guard<std::mutex> lk(cache_.opsMutex_);
    ++cache_.inflightOps_;
}

MediaCache::OpGuard::~OpGuard() {
    {
        std::lock_guard<std::mutex> lk(cache_.opsMutex_);
        --cache_.inflightOps_;
    }
    cache_.opsCv_.notify_all();
}

MediaCache::~MediaCache() {
    // Barrier 1 - synchronous binding calls. A host may free this cache from
    // one thread while another of its threads/queues is still inside a
    // blocking public call (get/put/read/warm/...). Cancel in-flight
    // downloads first so any leader parked on a fetch returns promptly, then
    // wait for every in-flight synchronous op to leave before we fromBytes
    // destroying subsystems out from under it.
    downloads_->cancelAll();
    {
        std::unique_lock<std::mutex> lk(opsMutex_);
        opsCv_.wait(lk, [this] { return inflightOps_ == 0; });
    }
    // Barrier 2 - detached prefetch (`getAsync`) worker threads.
    strategy_->stopAsync();
    // Barrier 3 - detached adaptive prefetch warms; their member stores
    // reference subsystems (composite_/store_/http) destroyed after this body.
    {
        std::unique_lock<std::mutex> lk(warmMutex_);
        shuttingDownWarms_ = true;
        warmCv_.wait(lk, [this] { return inflightPrefetchWarms_ == 0; });
    }
    eviction_->stopBackgroundCleanup();
    // Before `downloads_->stop()`, because the sync worker's Phase 2 guard calls
    // into it, and after the operation barriers, because a startup pass may still
    // be walking the index.
    sync_->stop();
    downloads_->stop();
    // A destructor that throws terminates the process, and the index adapter
    // may be host code. The metadata since the last good flush is lost, which
    // is the most this can cost.
    try {
        index_->persist();
    } catch (const std::exception& e) {
        MC_WARN(log_, MC_LOG_EVENT_INDEX_FLUSH_FAILED, log::reason("shutdown"),
                log::str(MC_LOG_FIELD_ERROR, e.what()));
    } catch (...) {
        MC_WARN(log_, MC_LOG_EVENT_INDEX_FLUSH_FAILED, log::reason("shutdown"),
                log::str(MC_LOG_FIELD_ERROR, "unknown exception"));
    }

    // Last thing said, and said after the barriers above: if a worker thread
    // were still running, its records could arrive after this one.
    const auto lifetimeMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                                std::chrono::steady_clock::now() - createdAt_)
                                .count();
    MC_INFO(log_, MC_LOG_EVENT_LIFECYCLE_DESTROYED,
            log::i64(MC_LOG_FIELD_DURATION_MS, static_cast<int64_t>(lifetimeMs)));
}

// --- Main API ---

std::string MediaCache::resolveCacheKey(const std::string& url, const GetOptions& opts) const {
    return strategy_->resolveCacheKey(url, opts);
}

GetResult MediaCache::get(const std::string& url, const GetOptions& opts) {
    OpGuard _op(*this);
    auto result = strategy_->get(url, opts);
    if (opts.pinned && result.error.empty()) {
        pin(result.cacheKey);
    }
    // Size-based eviction only. Expired entries stay in the index so the
    // spec-compliant SWR 3-state model can still serve them stale +
    // background-revalidate on a subsequent SWR request (see README
    // "Reactive Stale-While-Revalidate"). Background sweep handles eventual
    // reap of truly dead expired entries.
    eviction_->enforceSizeLimit();
    return result;
}

void MediaCache::getAsync(const std::string& url, const GetOptions& opts,
                          std::function<void(GetResult)> onComplete,
                          std::function<void(std::string)> onError) {
    strategy_->getAsync(url, opts,
        [this, onComplete](GetResult result) {
            eviction_->enforceSizeLimit();
            if (onComplete) onComplete(std::move(result));
        },
        std::move(onError));
}

// Build + persist the CacheEntry for a put-flavoured store. Shared between
// `put()` (in-memory bytes) and `putFromPath()` (file install) so both code
// paths produce identical entry shape, persisted defaults, and event payload.
// Caller is responsible for getting the bytes into RangeStore before invoking.
//
// `resolvedFilename` carries the storage filename actually written under the
// key (basename for path-installs, opts.filename when explicitly overridden,
// or empty when the engine falls back to the default `data.bin` slot).
void MediaCache::finaliseStoredEntry(const std::string& cacheKey,
                                     const std::string& urlOrEmpty,
                                     int64_t storedBytes,
                                     const GetOptions& opts,
                                     const std::string& resolvedFilename) {
    auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();

    CacheEntry entry;
    auto existing = index_->get(cacheKey);
    if (existing.has_value()) {
        // Preserve key fields users care about across a same-key put().
        entry = *existing;
    } else {
        entry.createdAt = now;
        entry.score = 1.0;
        entry.accessCount = 1;
    }
    entry.cacheKey = cacheKey;
    entry.url = urlOrEmpty;
    entry.totalSize = storedBytes;
    entry.cachedBytes = storedBytes;
    entry.lastAccessedAt = now;
    entry.complete = true;
    if (!resolvedFilename.empty()) entry.filename = resolvedFilename;
    else if (!opts.filename.empty()) entry.filename = opts.filename;

    // TTL: a set opts.ttl wins; 0 means "expire immediately".
    if (ttlIsSet(opts.ttl)) {
        entry.expiresAt = now + opts.ttl * 1000;
    } else if (ttlIsSet(config_.ttl)) {
        entry.expiresAt = now + config_.ttl * 1000;
    } else {
        entry.expiresAt = 0;  // no expiry
    }

    if (!opts.tags.empty()) entry.tags = opts.tags;
    if (opts.pinned) entry.pinned = true;

    // Persist the full request-defaults bundle for replay on later refetches.
    applyRequestDefaultsToEntry(entry, opts);

    index_->put(entry);
    // The write recorded its coverage in memory only. Without it on the record
    // a restart finds a complete entry holding no bytes, and misses. Between
    // the put and the eviction below: saving coverage for a key eviction has
    // just removed would bring it back as a stub.
    store_->persistIndex(cacheKey);

    if (events_) {
        CacheEvent ev{};
        ev.type = EventType::CacheStored;
        ev.cacheKey = cacheKey;
        ev.sizeBytes = storedBytes;
        events_->emit(ev);
    }

    eviction_->enforceSizeLimit();
}

// Resolve URL + cacheKey + per-put filename hint into a final cache key.
// Returns empty on URL-less-without-cacheKey error path.
std::string MediaCache::resolvePutCacheKey(const std::string& urlOrEmpty,
                                      const GetOptions& opts) {
    if (urlOrEmpty.empty() && opts.cacheKey.empty()) {
        return std::string{};
    }
    std::string cacheKey = opts.cacheKey;
    if (cacheKey.empty()) {
        bool includeQs = (opts.includeQueryString >= 0)
            ? (opts.includeQueryString != 0)
            : config_.includeQueryString;
        cacheKey = normalizeUrl(urlOrEmpty, includeQs);
    }
    return cacheKey;
}

std::string MediaCache::put(const std::string& urlOrEmpty,
                            const uint8_t* data, size_t size,
                            const GetOptions& opts) {
    OpGuard _op(*this);
    auto cacheKey = resolvePutCacheKey(urlOrEmpty, opts);
    if (cacheKey.empty()) return std::string{};

    // Resolve the on-disk filename via the same precedence the JS surface
    // uses (`resolveFilename` in `cache-key.ts`):
    //   opts.filename > opts.naming > config.naming > URL basename.
    std::string filename = resolveFilenameForPut(urlOrEmpty, cacheKey, opts,
                                                  config_.naming);

    // Filename has to land on the RangeStore BEFORE the write so the file
    // gets created at the right path (writeRange resolves dataPath via
    // filenames_).
    if (!filename.empty()) store_->setFilename(cacheKey, filename);

    // Write the bytes as a single range starting at offset 0. Mark the file
    // as a complete blob - no more ranges expected.
    store_->writeRange(cacheKey, 0, data, size);

    finaliseStoredEntry(cacheKey, urlOrEmpty, static_cast<int64_t>(size), opts,
                        filename);
    return cacheKey;
}

std::string MediaCache::putFromPath(const std::string& urlOrEmpty,
                                    const std::string& srcPath,
                                    const GetOptions& opts,
                                    bool move) {
    OpGuard _op(*this);
    auto cacheKey = resolvePutCacheKey(urlOrEmpty, opts);
    if (cacheKey.empty()) return std::string{};
    if (srcPath.empty()) return std::string{};

    // Filename precedence for putFromPath:
    //   opts.filename > naming-driven (uuid + url-extension) > srcPath basename.
    // Note this differs from put(bytes) only in the final fallback: source
    // basename rather than URL basename, preserving the "I downloaded
    // foo.mp4 - keep that name" UX when neither URL nor explicit name is
    // supplied.
    std::string filename;
    if (!opts.filename.empty()) {
        filename = opts.filename;
    } else {
        const std::string& naming =
            !opts.naming.empty() ? opts.naming : config_.naming;
        if (naming == "uuid") {
            // Prefer URL extension when available so the UUID file keeps the
            // right type; fall back to the source's extension.
            std::string ext = urlExtension(urlOrEmpty);
            if (ext.empty()) {
                ext = std::filesystem::path(srcPath).extension().string();
            }
            filename = generateUuidV4() + ext;
        } else {
            filename = std::filesystem::path(srcPath).filename().string();
        }
    }
    if (!filename.empty()) store_->setFilename(cacheKey, filename);

    int64_t storedBytes = store_->installFile(cacheKey, srcPath, move);
    if (storedBytes < 0) return std::string{};

    finaliseStoredEntry(cacheKey, urlOrEmpty, storedBytes, opts, filename);
    return cacheKey;
}

bool MediaCache::has(const std::string& urlOrCacheKey) {
    OpGuard _op(*this);
    // A resolved key is checked first: it is the cheaper answer, and for a
    // default-derived key the two are the same string anyway. Only when that
    // misses is the input treated as a URL - which is what callers who never
    // set a custom cacheKey naturally reach for, and what the web engine has
    // always accepted.
    if (hasRealEntry(urlOrCacheKey)) return true;
    const std::string derived = resolveCacheKey(urlOrCacheKey);
    return derived != urlOrCacheKey && hasRealEntry(derived);
}

bool MediaCache::hasRealEntry(const std::string& cacheKey) const {
    auto entry = index_->get(cacheKey);
    if (!entry.has_value()) return false;
    // Incompleteness deliberately does not disqualify: `has()` means "is there
    // an entry", and a video with one range cached answers true on both cores.
    // A provisional row is different - it is coverage the index is holding on
    // behalf of a transfer that never produced an entry, and on the web there is
    // no such thing, so reporting it would be native-only noise.
    return !isProvisionalEntry(*entry);
}

void MediaCache::prefetch(const std::vector<PrefetchItem>& items,
                          const GetOptions& shared) {
    strategy_->prefetch(items, shared);
}

void MediaCache::prefetch(const std::vector<std::string>& urls,
                          const GetOptions& shared) {
    strategy_->prefetch(urls, shared);
}

// --- Invalidation ---

void MediaCache::invalidate(const std::string& cacheKey, InvalidationMode mode) {
    invalidation_->invalidateByCacheKey(cacheKey, mode);
}

int MediaCache::invalidateMany(const std::vector<std::string>& cacheKeys,
                               InvalidationMode mode) {
    return invalidation_->invalidateMany(cacheKeys, mode);
}

int MediaCache::invalidateByPattern(const std::string& pattern,
                                    InvalidationMode mode) {
    return invalidation_->invalidateByPattern(pattern, mode);
}

int MediaCache::invalidateByTag(const std::string& tag,
                                InvalidationMode mode) {
    return invalidation_->invalidateByTag(tag, mode);
}

void MediaCache::clear() {
    downloads_->cancelAll();
    invalidation_->clearAll();
}

RevalidateResult MediaCache::revalidate(const std::string& cacheKey, const RevalidateOptions& opts) {
    OpGuard _op(*this);
    auto result = strategy_->revalidate(cacheKey, opts);
    if (result.status == RevalidateStatus::Updated) eviction_->enforceSizeLimit();
    return result;
}

// --- Negative cache ---
//
// All three take a URL or a cache key, resolved the same way `get()` resolves
// it, so a caller can pass the URL it asked for without knowing how keys are
// derived.

std::optional<FailureRecord> MediaCache::getFailure(const std::string& urlOrCacheKey) const {
    return strategy_->getFailure(strategy_->resolveCacheKey(urlOrCacheKey, {}));
}

bool MediaCache::clearFailure(const std::string& urlOrCacheKey) {
    return strategy_->clearFailure(strategy_->resolveCacheKey(urlOrCacheKey, {}));
}

int MediaCache::clearFailures() {
    return strategy_->clearFailures();
}

// --- Streaming ---

std::shared_ptr<StreamingSession> MediaCache::makeStreamingSession(
    const std::string& keyArg, const std::string& url, StreamingConfig config,
    int64_t& outPrefetchBytes, int64_t& outPrefetchSeconds) {
    auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();

    const GetOptions& opts = config.requestOptions;

    if (!config.streaming.has_value()) {
        config.streaming = strategy_->streamingBehaviourFor(config.cacheStrategy);
    }
    // Network-only streams into memory: the cache gets no entry, no storage
    // shape and no bytes for this key.
    const StreamingFlags flags = streamingFlags(*config.streaming);
    const bool networkOnly = flags.network && !flags.writeCache;

    // Explicit options.cacheKey wins as the storage identity, mirroring get()'s
    // resolveKey (cacheKey over url). Otherwise fall back to the positional key.
    // This closes the streaming/session asymmetry where only the positional key
    // was honoured and options.cache_key was silently ignored.
    const std::string cacheKey = opts.cacheKey.empty() ? keyArg : opts.cacheKey;

    // Signed-URL resolve, mirroring the `cache.get()` leader path: per-request
    // resolver wins over the cache-level default. If a previously-stored signed
    // URL for this key is still valid, reuse it; otherwise resolve a fresh one
    // and remember its expiry. The session then streams its range fetches from
    // the resolved URL so authed/signed video works out of the box.
    //
    // NOTE: this is a resolve-once-at-creation step. Mid-stream re-signing on a
    // 403 (for streams that outlive the signature) is not yet wired through the
    // per-range download path - tracked as a follow-up; the web path likewise
    // does a single re-resolve.
    std::string resolvedUrl = url;
    int64_t signedUrlExpiresAt = 0;
    const auto& resolver = opts.resolveSignedUrl ? opts.resolveSignedUrl
                                                 : config_.resolveSignedUrl;
    if (resolver) {
        auto existing = index_->get(cacheKey);
        if (existing.has_value() && !existing->url.empty()
            && existing->signedUrlExpiresAt > 0
            && !isSignedUrlExpired(existing->signedUrlExpiresAt)) {
            resolvedUrl = existing->url;
            signedUrlExpiresAt = existing->signedUrlExpiresAt;
        } else {
            auto resolved = normalizeSignedUrlResult(resolver(cacheKey));
            if (!resolved.url.empty()) {
                resolvedUrl = resolved.url;
                signedUrlExpiresAt = resolved.expiresAt;
            }
        }
    }

    // Ensure an index entry exists so getTotalSize / setTotalSizeCallback work.
    if (!networkOnly && !index_->has(cacheKey)) {
        CacheEntry entry;
        entry.cacheKey = cacheKey;
        entry.url = resolvedUrl;
        entry.createdAt = now;
        entry.lastAccessedAt = now;
        index_->put(entry);
    }

    // Make the streamed video a first-class cache entry: apply the same
    // per-request option bundle `cache.get()`/`put()` apply, so streamed video
    // honours TTL expiry, `invalidateByTag`, authed range fetches, pinning,
    // per-session priority, etc. - not just key/url. (Strategy is carried
    // separately on StreamingConfig and consumed by the session itself.)
    if (!networkOnly) {
        auto entry = index_->get(cacheKey);
        if (entry.has_value()) {
            // TTL: a set opts.ttl wins; 0 = expire immediately; else fall back
            // to the cache default only when no expiry is set yet.
            if (ttlIsSet(opts.ttl)) {
                entry->expiresAt = now + opts.ttl * 1000;
            } else if (ttlIsSet(config_.ttl) && entry->expiresAt == 0) {
                entry->expiresAt = now + config_.ttl * 1000;
            }

            // tags / pinned / priority / credentials / requestHeaders / retry /
            // strategy - shared with the get()/put() replay bundle.
            applyRequestDefaultsToEntry(*entry, opts);

            // Persist the resolved signed URL + its expiry so a later get()/
            // stream() for the same key can reuse it before it lapses.
            if (resolver && !resolvedUrl.empty()) {
                entry->url = resolvedUrl;
                if (signedUrlExpiresAt > 0) entry->signedUrlExpiresAt = signedUrlExpiresAt;
            }

            // Video shape: item-over-cache for both knobs, resolved together
            // because chunk eviction only reclaims disk over chunked storage.
            // Settled here, before the first range write - there is no
            // migration of bytes already on disk.
            const ResolvedVideoShape shape =
                resolveVideoShape(config_, config.videoStorageMode,
                                  config.videoEvictionMode, config.chunkSizeBytes);
            if (shape.evictionDowngraded) {
                MC_WARN(log_, MC_LOG_EVENT_CONFIG_OPTION_DOWNGRADED,
                        log::str(MC_LOG_FIELD_FIELD, "videoEvictionMode"),
                        log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
                        log::reason("chunk-eviction-needs-chunk-storage"));
            }
            entry->chunkType = "progressive";
            entry->evictionGranularity =
                shape.eviction == VideoShape::Chunk ? "chunk" : "whole";
            if (shape.storage == VideoShape::Chunk) {
                store_->setStorageMode(cacheKey, VideoStorageMode::Segmented,
                                       shape.chunkSizeBytes);
                // Mirror it onto the entry we are about to write: setStorageMode
                // persists through the coverage record, and the put() below
                // would otherwise overwrite that with this stale copy.
                entry->segmentSize = shape.chunkSizeBytes;
            } else {
                store_->setStorageMode(cacheKey, VideoStorageMode::Sparse, 0);
                entry->segmentSize = 0;
            }

            index_->put(*entry);
        }
    }

    // Fetch-ahead window: per-session override (positive prefetchWindowMs) wins;
    // otherwise inherit the cache-level VideoPrefetchDefaults.bufferAheadMs
    // (itself defaulting to 10000ms). Mirrors the prefetchBytes/Seconds and
    // storage/eviction fallbacks - without this the cache-level default is
    // silently ignored. Resolved before construction so the session stores the
    // effective value (StreamingSession reads config_.prefetchWindowMs directly).
    if (config.prefetchWindowMs <= 0) {
        config.prefetchWindowMs = config_.videoPrefetch.bufferAheadMs > 0
            ? config_.videoPrefetch.bufferAheadMs
            : 10000;
    }

    auto session = std::make_shared<StreamingSession>(
        cacheKey, resolvedUrl, *store_, *downloads_, *events_, config);
    if (networkOnly) {
        session->useBuffer(sessionBuffers_->acquire(cacheKey, [&] {
            SessionBuffer::Source source{resolvedUrl, opts.headers, opts.retry, opts.timeouts};
            auto buffer = std::make_shared<SessionBuffer>(
                cacheKey, std::move(source), maxInMemoryBodyBytes(opts), *downloads_, *events_);
            buffer->setLog(log_);
            return buffer;
        }));
    } else {
        if (auto existing = index_->get(cacheKey); existing.has_value() && existing->totalSize > 0) {
            // Hand the session the size a previous session already discovered.
            // Without it a warm session starts at "unknown" and cannot tell that
            // the key is fully cached until it has probed the network - so an
            // offline replay reported a miss, and reached out to confirm what was
            // already on disk.
            session->seedTotalSize(existing->totalSize);
        }
        // A session outlives no cache (it holds the store and downloads by
        // reference), so `this` is safe here.
        session->setIndexedSize([this, cacheKey] { return getTotalSize(cacheKey); });
    }
    // Sessions are the one subsystem worth correlating on its own: several can
    // run at once on the same cache, and their records interleave.
    {
        static std::atomic<int64_t> sessionCounter{0};
        const std::string sessionId =
            "session-" + std::to_string(sessionCounter.fetch_add(1) + 1);
        session->setLog(log_.child({log::str(MC_LOG_FIELD_SESSION_ID, sessionId),
                                    log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey)}));
    }

    // Resolve the effective head-prefetch, mirroring web `cache.stream()`: a
    // per-session prefetch overrides the cache-level `VideoPrefetchDefaults`;
    // explicit bytes win over seconds. The session resolves seconds→bytes itself
    // (probe + parse moov), since duration metadata isn't known at creation. The
    // caller decides how/when to drive the warm - see callers below.
    outPrefetchBytes = config.prefetchBytes > 0
        ? config.prefetchBytes
        : config_.videoPrefetch.prefetchBytes;
    outPrefetchSeconds = config.prefetchSeconds > 0
        ? config.prefetchSeconds
        : config_.videoPrefetch.prefetchSeconds;

    return session;
}

std::shared_ptr<StreamingSession> MediaCache::createStreamingSession(
    const std::string& cacheKey, const std::string& url, StreamingConfig config) {
    int64_t effBytes = 0, effSeconds = 0;
    auto session = makeStreamingSession(cacheKey, url, std::move(config),
                                        effBytes, effSeconds);
    // Interactive session: auto-warm the head and hand the live handle back for
    // playback. The caller owns the session lifetime.
    session->startPrefetch(effBytes, effSeconds);
    return session;
}

void MediaCache::prefetchStream(const std::string& cacheKey, const std::string& url,
                                int64_t bytes, int64_t seconds,
                                StreamingConfig config, int variantPreference,
                                int64_t maxBitrate) {
    OpGuard _op(*this);
    // Explicit verb args win over anything carried on the config bundle.
    if (bytes > 0) config.prefetchBytes = bytes;
    if (seconds > 0) config.prefetchSeconds = seconds;

    // Adaptive (HLS/DASH) URLs can't be head-warmed as a byte range: route to
    // the member-store warm so `bitrate` picks the same rendition the player's
    // ABR cap will select (warm⇄playback coherence, design §5). Progressive URLs
    // fall through to the byte/seconds head-warm below (bitrate is a no-op).
    VariantSelector variant;
    variant.preference = static_cast<VariantPreference>(variantPreference);
    variant.maxBitrate = maxBitrate;
    if (tryPrefetchAdaptiveSection(cacheKey, url, config, variant)) return;

    const StreamingFlags flags = streamingFlags(
        config.streaming.value_or(strategy_->streamingBehaviourFor(config.cacheStrategy)));
    if (flags.network && !flags.writeCache) return;

    int64_t effBytes = 0, effSeconds = 0;
    auto session = makeStreamingSession(cacheKey, url, std::move(config),
                                        effBytes, effSeconds);

    // Detached: nobody holds the handle, so retain it here until the warm chain
    // finishes enqueuing, then drop it. The bytes path completes synchronously
    // (download already handed to the DownloadManager); the seconds path keeps
    // the session alive across its async probe/parse hops via the completion
    // guard, which fires `onComplete` once the chain unwinds.
    StreamingSession* raw = session.get();
    {
        std::lock_guard<std::mutex> lock(detachedPrefetchMutex_);
        detachedPrefetches_[raw] = session;
    }
    session->startPrefetch(effBytes, effSeconds, [this, raw]() {
        std::lock_guard<std::mutex> lock(detachedPrefetchMutex_);
        detachedPrefetches_.erase(raw);
    });
}

std::optional<std::vector<uint8_t>> MediaCache::readBlocking(
    const std::string& cacheKey, int64_t fromBytes, int64_t toBytes,
    std::chrono::milliseconds timeout) {
    return reader_->readBlocking(cacheKey, fromBytes, toBytes, timeout);
}

int MediaCache::readBlockingInto(
    const std::string& cacheKey, int64_t fromBytes, int64_t toBytes,
    uint8_t* dest, size_t destSize,
    std::chrono::milliseconds timeout) {
    return reader_->readBlockingInto(cacheKey, fromBytes, toBytes, dest, destSize, timeout);
}

std::optional<std::vector<uint8_t>> MediaCache::readSessionBlocking(
    const StreamingSession& session, int64_t fromBytes, int64_t toBytes,
    std::chrono::milliseconds timeout) {
    if (auto buffer = session.buffer()) {
        return reader_->readBuffered(*buffer, fromBytes, toBytes, timeout);
    }
    return reader_->readBlocking(session.cacheKey(), fromBytes, toBytes, timeout);
}

int MediaCache::readSessionBlockingInto(
    const StreamingSession& session, int64_t fromBytes, int64_t toBytes,
    uint8_t* dest, size_t destSize,
    std::chrono::milliseconds timeout) {
    if (auto buffer = session.buffer()) {
        return reader_->readBufferedInto(*buffer, fromBytes, toBytes, dest, destSize, timeout);
    }
    return reader_->readBlockingInto(session.cacheKey(), fromBytes, toBytes, dest, destSize, timeout);
}

std::optional<MappedFile> MediaCache::mapFile(const std::string& cacheKey) {
    auto entry = index_->get(cacheKey);
    if (!entry.has_value() || entry->totalSize <= 0) return std::nullopt;

    auto path = store_->wholeFile(cacheKey, entry->totalSize);
    if (!path.has_value()) return std::nullopt;

    MappedFile mf(*path);
    if (!mf.valid()) return std::nullopt;
    return mf;
}

// --- Query & Audit ---

MediaCache::CacheStats MediaCache::stats() const {
    CacheStats s;
    s.totalSizeBytes = index_->getTotalCachedSize();
    s.maxSizeBytes = eviction_->maxSizeBytes();
    s.entryCount = index_->getEntryCountTopLevel();
    s.usagePercent = eviction_->usagePercent();
    auto qs = downloads_->getQueueState();
    s.activeDownloads = qs.active;
    s.queuedDownloads = qs.queued;
    return s;
}

int64_t MediaCache::getTotalSize(const std::string& cacheKey) const {
    auto entry = getMetadata(cacheKey);
    return entry.has_value() ? entry->totalSize : -1;
}

std::optional<CacheEntry> MediaCache::getMetadata(const std::string& cacheKey) const {
    auto entry = index_->get(cacheKey);
    if (!entry.has_value()) return entry;

    // Aggregate only where the bytes genuinely live somewhere other than this
    // row: chunk-evicted videos keep them in child rows, composites in a packed
    // chunk table. Aggregating a whole-evicted progressive video would sum an
    // empty set of children and report zero for a video that is in fact cached.
    if (entry->evictionGranularity == "chunk" || !entry->chunks.empty()) {
        return index_->aggregateParent(cacheKey);
    }

    // A whole-evicted video is filled in by streamed range writes, which update
    // coverage rather than the row's counters, so the row's own `cachedBytes`
    // only tracks whole-file downloads. Read the truth off the range map.
    if (!entry->evictionGranularity.empty()) {
        entry->cachedBytes = store_->getCachedBytes(cacheKey);
        entry->complete =
            (entry->totalSize > 0 && entry->cachedBytes >= entry->totalSize);
    }
    return entry;
}

std::vector<CacheEntry> MediaCache::listAll() const {
    return index_->getAllTopLevel();
}

std::vector<CacheEntry> MediaCache::listChunks(const std::string& cacheKey) const {
    return index_->getChunks(cacheKey);
}

std::vector<CacheEntry> MediaCache::listByTag(const std::string& tag) const {
    return index_->getByTag(tag);
}

std::vector<ByteRange> MediaCache::getBufferedRanges(const std::string& cacheKey) const {
    return store_->getRangeMap(cacheKey).getAll();
}

std::string MediaCache::strategy() const {
    return strategy_->strategy();
}

CacheMetrics MediaCache::getMetrics() const {
    CacheMetrics m = metrics_->getMetrics();
    // Derived rather than counted: records come and go by several routes
    // (recovery, sweep, the `maxEntries` bound, `invalidate`), and a counter
    // maintained at each of them would drift. The index is the truth.
    int64_t active = 0;
    for (const auto& [cacheKey, entry] : index_->entries()) {
        (void)cacheKey;
        if (entry.failure.has_value()) ++active;
    }
    m.activeFailures = active;
    return m;
}

void MediaCache::resetMetrics() {
    metrics_->reset();
}

SyncResult MediaCache::sync(std::optional<bool> removeOrphans) {
    // OpGuard, unlike before: this used to be the one public operation the
    // teardown barrier did not wait for, which was survivable only while every
    // caller was the host's own thread.
    OpGuard _op(*this);
    return sync_->sync(removeOrphans.value_or(config_.sync.removeOrphanedFiles));
}

bool MediaCache::waitForStartupSync(int64_t timeoutMs) {
    return sync_->waitForStartupSync(timeoutMs);
}

// --- Events ---

std::function<void()> MediaCache::on(EventType type, EventListener listener) {
    return events_->on(type, std::move(listener));
}

void MediaCache::flushIndex() { index_->persist(); }

// --- Sweep & Activity ---

void MediaCache::markActive() { eviction_->markActive(); }
int MediaCache::runProactiveSweep() { return eviction_->runProactiveSweep(); }
int MediaCache::runIdleSweep() { return eviction_->runIdleSweep(); }
int MediaCache::runBackgroundSweep() { return eviction_->runBackgroundSweep(); }

int64_t MediaCache::checkStoragePressure(int64_t deviceFreeBytes, bool signalled) {
    return eviction_->checkStoragePressure(deviceFreeBytes, signalled);
}

void MediaCache::setDeviceFreeBytesProvider(std::function<int64_t()> provider) {
    if (!provider) provider = volumeFreeBytesProbe(config_.basePath);
    eviction_->setDeviceFreeBytesProvider(std::move(provider));
}

void MediaCache::pin(const std::string& cacheKey) {
    index_->pin(cacheKey);
    index_->persist();
}

void MediaCache::unpin(const std::string& cacheKey) {
    index_->unpin(cacheKey);
    index_->persist();
}

bool MediaCache::setVideoEvictionMode(const std::string& cacheKey, VideoShape mode) {
    bool applied = false;
    index_->update(cacheKey, [&](CacheEntry& e) {
        if (mode == VideoShape::Chunk && !isChunkStored(e)) return;
        e.evictionGranularity = mode == VideoShape::Chunk ? "chunk" : "whole";
        applied = true;
    });
    if (applied) index_->persist();
    return applied;
}

// --- Downloads ---

void MediaCache::cancelDownload(const std::string& cacheKey) {
    // Unconditional: drop every registration for the key so a caller still
    // parked in `fetchAndStore` cannot later be mistaken for a reason to keep a
    // *new* download alive, then abort.
    strategy_->withdrawAllCallers(cacheKey);
    downloads_->cancel(cacheKey);
}

void MediaCache::cancelDownload(const std::string& cacheKey, uint64_t requestId) {
    if (!strategy_->withdrawCaller(cacheKey, requestId)) {
        // Someone else is still waiting for these bytes. The withdrawal itself
        // is the whole effect: this caller stops being a reason to keep the
        // transfer alive, and the last one out will abort it.
        MC_DEBUG(log_, MC_LOG_EVENT_DOWNLOAD_CANCEL_WITHHELD,
                 log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
                 log::reason("other-callers-waiting"));
        return;
    }
    downloads_->cancel(cacheKey);
}

void MediaCache::cancelAllDownloads() {
    downloads_->cancelAll();
}

void MediaCache::setPriority(const std::string& cacheKey, DownloadPriority priority) {
    downloads_->setPriority(cacheKey, priority);
}

// --- Subsystem access ---

RangeStore& MediaCache::rangeStore() { return *store_; }
CompositeStore& MediaCache::compositeStore() { return *composite_; }

std::unique_ptr<VideoMemberStore> MediaCache::createVideoMemberStore(
    VideoMemberStoreConfig config) {
    // Inherit the cache-level signed-URL resolver when the member store does not
    // specify its own (per-call > member-store > cache config), mirroring the
    // 3-tier inheritance used by get()/stream().
    if (!config.resolveSignedUrl) {
        config.resolveSignedUrl = config_.resolveSignedUrl;
    }
    config.timeouts = config.timeouts.over(config_.timeouts);
    if (config.strategy.empty()) config.strategy = strategy_->strategy();
    config.streaming = strategy_->streamingBehaviourFor(config.strategy);
    auto store = std::make_unique<VideoMemberStore>(*composite_, *store_,
                                                    config_.http, config);
    store->setLog(log_);
    // Stamp the parent entry's request defaults when its first member lands -
    // the native mirror of the web composite `onParent` hook. Capture a copy of
    // the config so the lambda owns the values independent of the store.
    store->setOnParentEstablished(
        [this, cfg = config](const std::string& parentCacheKey,
                             const std::string& url) {
            applyVideoParentEntry(parentCacheKey, url, cfg);
        });
    return store;
}

void MediaCache::applyVideoParentEntry(const std::string& parentCacheKey,
                                       const std::string& url,
                                       const VideoMemberStoreConfig& config) {
    if (parentCacheKey.empty()) return;
    auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
                   std::chrono::system_clock::now().time_since_epoch())
                   .count();

    if (!index_->has(parentCacheKey)) {
        CacheEntry entry;
        entry.cacheKey = parentCacheKey;
        entry.url = url;
        entry.createdAt = now;
        entry.lastAccessedAt = now;
        index_->put(entry);
    }
    auto entry = index_->get(parentCacheKey);
    if (!entry.has_value()) return;

    // Reuse the exact get()/stream() persisted-defaults path so the parent
    // entry obeys the same 3-tier inheritance (resolveFetchContext fills any
    // field left unset here from the cache config at fetch time).
    GetOptions opts;
    // The member store always carries a concrete strategy (it gates reads/
    // writes), so persist it explicitly on the entry.
    opts.strategy = config.strategy;
    if (config.prioritySet) {
        opts.priority = config.priority;
        opts.prioritySet = true;
    }
    opts.tags = config.tags;
    opts.version = config.version;
    opts.pinned = config.pinned;
    opts.retry = config.retry;
    opts.credentials = config.credentials;
    opts.ignoreServerHeadersTri = config.ignoreServerHeadersTri;
    opts.includeQueryString = config.includeQueryString ? 1 : 0;
    opts.headers = config.headers;

    // TTL: per-call > cache default (only when no expiry set yet) - mirrors
    // makeStreamingSession, 0 included. The ttlIsSet guards already exclude
    // absent, so plain arithmetic is right: a TTL of 0 lands on `now`, which
    // reads as expired. Note 0 means the opposite as an *expiresAt* - that is
    // the sentinel for no expiry - and conflating the two let a manifest cached
    // under `ttl: 0` outlive the revalidation it was meant to force.
    if (ttlIsSet(config.ttl)) {
        entry->expiresAt = now + config.ttl * 1000;
    } else if (ttlIsSet(config_.ttl) && entry->expiresAt == 0) {
        entry->expiresAt = now + config_.ttl * 1000;
    }

    applyRequestDefaultsToEntry(*entry, opts);

    // Mark the manifest format so listings can tell HLS/DASH apart.
    if (entry->chunkType.empty()) {
        entry->chunkType = config.format.empty() ? "composite" : config.format;
    }

    // What eviction reclaims (design §6.4) - item over cache, defaulting to the
    // whole video like every other entry. Storage shape is not part of the
    // resolution here: adaptive members are already separate objects, so the
    // parent is inherently chunk-stored and `Chunk` eviction is always
    // available (it drops individual segments via the packed chunk table).
    // Only set once - the first member registers the parent.
    if (entry->evictionGranularity.empty()) {
        const ResolvedVideoShape shape = resolveVideoShape(
            config_, VideoShape::Chunk, config.videoEvictionMode, 0);
        entry->evictionGranularity =
            shape.eviction == VideoShape::Chunk ? "chunk" : "whole";
    }

    // Seed cachedBytes + packed chunk table from current coverage: the first
    // member(s) were written before this entry existed (onCompositeCoverageChanged
    // fired with no parent row to update), so capture them now. Subsequent writes
    // flow through onCompositeCoverageChanged incrementally.
    entry->cachedBytes = store_->getCachedBytes(parentCacheKey);
    for (const auto& m : composite_->listMembers(parentCacheKey)) {
        if (!m.present) continue;
        auto& cm = entry->chunks[m.id];
        cm.offset = m.offset;
        cm.length = m.len;
        if (cm.createdAt == 0) cm.createdAt = now;
        if (cm.lastAccessedAt == 0) cm.lastAccessedAt = now;
    }

    index_->put(*entry);
}

void MediaCache::onCompositeCoverageChanged(const std::string& parentCacheKey,
                                            const CoverageChange& change) {
    if (parentCacheKey.empty()) return;
    auto entry = index_->get(parentCacheKey);
    if (!entry.has_value()) return;  // parent not registered yet - seeded later
    int64_t bytes = store_->getCachedBytes(parentCacheKey);

    // Maintain the packed chunk table incrementally (design §6): a write upserts
    // one record; an evict drops it. cachedBytes stays == Σ present chunk lengths
    // (== Layer-1 coverage). createdAt/lastAccessedAt initialise here; reads will
    // refresh recency/accessCount once chunk-level access routing lands (Phase 3).
    bool changed = (entry->cachedBytes != bytes);
    entry->cachedBytes = bytes;
    if (change.evicted) {
        changed |= (entry->chunks.erase(change.memberId) > 0);
    } else {
        auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
                       std::chrono::system_clock::now().time_since_epoch())
                       .count();
        auto& cm = entry->chunks[change.memberId];
        cm.offset = change.offset;
        cm.length = change.len;
        if (cm.createdAt == 0) cm.createdAt = now;
        cm.lastAccessedAt = now;
        changed = true;
    }
    if (!changed) return;

    index_->put(*entry);
    // Coalesced write-back (design §9.6): per-member updates to the whole-blob
    // index would otherwise rewrite it once per segment (O(segments²) over a
    // download). schedulePersist() batches the burst onto a debounced flush;
    // clean shutdown stays durable via MediaCache::~MediaCache → index_->persist()
    // and the CacheIndex destructor's final flush.
    index_->schedulePersist();

    // Composite coverage grew → surface it as CacheProgress for the parent.
    if (!change.evicted) {
        maybeEmitCacheProgress(parentCacheKey, change.offset, change.len);
    }
}

void MediaCache::maybeEmitCacheProgress(const std::string& cacheKey,
                                        int64_t fromBytes, int64_t rangeLength) {
    if (!events_) return;
    // Opt-in gate: no CacheProgress listener → do zero work (no index read, no
    // range-map walk, no coalescer bookkeeping).
    if (!events_->hasListenersFor(EventType::CacheProgress, cacheKey)) return;

    int64_t cachedBytes = store_->getCachedBytes(cacheKey);
    int64_t totalBytes = 0;
    if (auto entry = index_->get(cacheKey); entry.has_value()) {
        totalBytes = entry->totalSize;
    }
    bool terminal = (totalBytes > 0 && cachedBytes >= totalBytes);

    // Emit-side coalescing: rate-limit by interval + byte-delta, per key. The
    // terminal state always flushes so the final 100% is never dropped. The
    // interval / minBytes are resolved per emit from the subscription-driven
    // cadence registry (design §10): a live CacheProgress observer requesting a
    // finer rate retunes the stream; the configured default applies otherwise.
    int intervalMs;
    int64_t minBytes;
    cacheProgressCadence_.resolve(cacheKey, config_.cacheProgressIntervalMs,
                                  config_.cacheProgressMinBytes, intervalMs, minBytes);
    if (!cacheProgressGate_.shouldEmit(cacheKey, cachedBytes, intervalMs, minBytes, terminal)) {
        return;
    }

    CacheEvent ev{};
    ev.type = EventType::CacheProgress;
    ev.cacheKey = cacheKey;
    ev.bytesReceived = cachedBytes;
    ev.totalBytes = totalBytes;
    ev.percent = (totalBytes > 0)
        ? static_cast<double>(cachedBytes) / static_cast<double>(totalBytes) * 100.0
        : 0.0;
    ev.fromBytes = fromBytes;
    ev.rangeLength = rangeLength;
    // Attach the full merged range set only when a subscriber asked for it - the
    // scalars + delta above are always cheap; the range list is the only
    // variable-cost part (grows with seek fragmentation), so we build it lazily.
    if (events_->cacheKeyWantsRanges(cacheKey)) {
        ev.ranges = store_->getRangeMap(cacheKey).getAll();
    }
    events_->emit(ev);
}

void MediaCache::setProgressCadence(ProgressKind kind, const std::string& cacheKey,
                                    int intervalMs, int64_t minBytes) {
    if (kind == ProgressKind::Download) {
        if (downloads_) downloads_->setProgressCadence(cacheKey, intervalMs, minBytes);
    } else {
        cacheProgressCadence_.set(cacheKey, intervalMs, minBytes);
    }
}

void MediaCache::clearProgressCadence(ProgressKind kind, const std::string& cacheKey) {
    if (kind == ProgressKind::Download) {
        if (downloads_) downloads_->clearProgressCadence(cacheKey);
    } else {
        cacheProgressCadence_.clear(cacheKey);
    }
}

namespace {
enum class WarmKind { Hls, Dash, Unknown };

// Detect HLS vs DASH by file extension (path only), mirroring the JS
// `detectManifestKind` extension branch. Content sniffing is layered on top by
// the caller once the manifest bytes are in hand.
WarmKind detectKindFromUrl(const std::string& url) {
    std::string path = url;
    auto q = path.find_first_of("?#");
    if (q != std::string::npos) path = path.substr(0, q);
    std::transform(path.begin(), path.end(), path.begin(),
                   [](unsigned char c) { return std::tolower(c); });
    auto endsWith = [&](const char* suf) {
        size_t n = std::strlen(suf);
        return path.size() >= n && path.compare(path.size() - n, n, suf) == 0;
    };
    if (endsWith(".m3u8")) return WarmKind::Hls;
    if (endsWith(".mpd")) return WarmKind::Dash;
    return WarmKind::Unknown;
}
// Pick a variant index by bandwidth per the selector - the native mirror of the
// JS `selectVariantIndex` (highest / lowest / highest-at-or-below-cap, falling
// back to lowest when nothing is under the cap). Assumes a non-empty list.
size_t selectVariantByBandwidth(const std::vector<int64_t>& bandwidths,
                                MediaCache::VariantSelector sel) {
    size_t highest = 0, lowest = 0;
    for (size_t i = 1; i < bandwidths.size(); i++) {
        if (bandwidths[i] > bandwidths[highest]) highest = i;
        if (bandwidths[i] < bandwidths[lowest]) lowest = i;
    }
    switch (sel.preference) {
        case MediaCache::VariantPreference::Lowest:
            return lowest;
        case MediaCache::VariantPreference::BitrateCap: {
            bool found = false;
            size_t best = 0;
            for (size_t i = 0; i < bandwidths.size(); i++) {
                if (bandwidths[i] <= sel.maxBitrate &&
                    (!found || bandwidths[i] > bandwidths[best])) {
                    best = i;
                    found = true;
                }
            }
            return found ? best : lowest;
        }
        case MediaCache::VariantPreference::Highest:
        default:
            return highest;
    }
}

}  // namespace

bool MediaCache::tryPrefetchAdaptiveSection(const std::string& cacheKey,
                                            const std::string& url,
                                            const StreamingConfig& config,
                                            VariantSelector variant) {
    (void)cacheKey;  // adaptive identity comes from options.cacheKey (below) or the URL
    const WarmKind kind = detectKindFromUrl(url);
    if (kind == WarmKind::Unknown) return false;  // progressive → caller warms

    // Mirror the streaming session's entry policy onto the member store so the
    // warmed parent lands under the same key with the same TTL/tags/pin/… the
    // player's dataSourceFactory resolves - otherwise warm and playback would
    // diverge.
    const GetOptions& req = config.requestOptions;
    VideoMemberStoreConfig vmsCfg;
    vmsCfg.strategy = config.cacheStrategy;
    // Explicit cacheKey (options.cacheKey - the same knob get() uses) drives the
    // composite parent identity so distinct manifest URLs can share one video
    // entry; the URL is still used for fetches. Empty → store derives the parent
    // key from the manifest URL via normalizeUrl (legacy warm/playback parity).
    vmsCfg.cacheKey = req.cacheKey;
    vmsCfg.resolveSignedUrl = req.resolveSignedUrl;
    vmsCfg.headers = req.headers;
    vmsCfg.includeQueryString = req.includeQueryString != 0;
    vmsCfg.ttl = req.ttl;
    vmsCfg.tags = req.tags;
    vmsCfg.pinned = req.pinned;
    vmsCfg.priority = req.priority;
    vmsCfg.prioritySet = req.prioritySet;
    vmsCfg.retry = req.retry;
    vmsCfg.timeouts = req.timeouts;
    vmsCfg.credentials = req.credentials;
    vmsCfg.ignoreServerHeadersTri = req.ignoreServerHeadersTri;
    vmsCfg.version = req.version;
    // Adaptive parents are always chunk-stored - members are separate objects
    // at manifest-defined sizes, so the storage shape is not a caller choice
    // here and `videoStorageMode` is deliberately ignored. Only what eviction
    // reclaims is still up to the caller. Member offsets are packed rather than
    // grid-aligned, so reclaim lands at grid granularity rather than per
    // member.
    const ResolvedVideoShape shape =
        resolveVideoShape(config_, VideoShape::Chunk, config.videoEvictionMode,
                          config.chunkSizeBytes);
    vmsCfg.videoEvictionMode = shape.eviction;
    vmsCfg.storageMode = VideoStorageMode::Segmented;
    vmsCfg.segmentSize = shape.chunkSizeBytes;
    vmsCfg.format = (kind == WarmKind::Hls) ? "hls" : "dash";

    auto store = createVideoMemberStore(std::move(vmsCfg));

    // `prefetchSeconds` → warm the head window `[0, seconds)`; 0/unset → whole
    // video (fromSeconds < 0 warms every segment).
    const double toSeconds =
        config.prefetchSeconds > 0 ? static_cast<double>(config.prefetchSeconds)
                                   : -1.0;
    const double fromSeconds = config.prefetchSeconds > 0 ? 0.0 : -1.0;

    {
        std::lock_guard<std::mutex> lk(warmMutex_);
        if (shuttingDownWarms_) return true;  // dropped during teardown
        ++inflightPrefetchWarms_;
    }
    // Detached: feed-style prefetch must return immediately. The member store is
    // moved into the worker; the destructor waits for `inflightPrefetchWarms_`
    // to drain before the subsystems the store references are destroyed.
    std::thread([this, store = std::move(store), url, fromSeconds, toSeconds,
                 variant]() mutable {
        try {
            warmVideoSection(*store, url, fromSeconds, toSeconds, variant);
        } catch (const std::exception& e) {
            // Detached and best-effort by design: nobody is waiting on this, so
            // without a record a prefetch that never happened looks identical
            // to one that did.
            MC_WARN(log_, MC_LOG_EVENT_VIDEO_PREFETCH_FAILED, log::str(MC_LOG_FIELD_URL, url),
                    log::str(MC_LOG_FIELD_ERROR, e.what()), log::reason("warm-threw"));
        } catch (...) {
            MC_WARN(log_, MC_LOG_EVENT_VIDEO_PREFETCH_FAILED, log::str(MC_LOG_FIELD_URL, url),
                    log::reason("warm-threw"));
        }
        store.reset();
        {
            std::lock_guard<std::mutex> lk(warmMutex_);
            --inflightPrefetchWarms_;
        }
        warmCv_.notify_all();
    }).detach();
    return true;
}

MediaCache::WarmSectionResult MediaCache::warmVideoSection(
    VideoMemberStore& store, const std::string& manifestUrl, double fromSeconds,
    double toSeconds) {
    return warmVideoSection(store, manifestUrl, fromSeconds, toSeconds,
                            VariantSelector{});
}

MediaCache::WarmSectionResult MediaCache::warmVideoSection(
    VideoMemberStore& store, const std::string& manifestUrl, double fromSeconds,
    double toSeconds, VariantSelector variant) {
    OpGuard _op(*this);
    WarmSectionResult result;

    // The master manifest establishes the single parent key and is itself a
    // member (`"manifest"`), so an offline replay has the playlist on hand.
    store.note(manifestUrl, /*isManifest=*/true);
    result.parentCacheKey = store.parentCacheKey();

    std::vector<uint8_t> manifestBytes;
    try {
        manifestBytes = store.fetchThrough(manifestUrl, MemberKind::Manifest);
        result.membersWarmed++;
    } catch (const std::exception& e) {
        // Soft miss for web parity: the caller gets a result that says zero
        // members warmed and no reason at all.
        MC_WARN(log_, MC_LOG_EVENT_VIDEO_MEMBER_FAILED, log::str(MC_LOG_FIELD_URL, manifestUrl),
                log::str(MC_LOG_FIELD_ERROR, e.what()), log::reason("manifest-unreachable"));
        result.membersWarmed = 0;
        return result;
    }
    std::string text(manifestBytes.begin(), manifestBytes.end());

    WarmKind kind = detectKindFromUrl(manifestUrl);
    if (kind == WarmKind::Unknown) {
        if (text.find("#EXTM3U") != std::string::npos) kind = WarmKind::Hls;
        else if (text.find("<MPD") != std::string::npos ||
                 text.find(":MPD") != std::string::npos)
            kind = WarmKind::Dash;
    }

    const bool wantWindow = (fromSeconds >= 0.0 && toSeconds > fromSeconds);

    auto warmMember = [&](const std::string& url, MemberKind mk,
                          const std::optional<std::pair<int64_t, int64_t>>& br) {
        MemberFetchOptions opts;
        if (br) {
            MemberByteRange r;
            r.fromBytes = br->first;
            r.toBytes = br->first + br->second;
            r.hasToBytes = true;
            opts.range = r;
        }
        try {
            store.fetchThrough(url, mk, opts);
            result.membersWarmed++;
        } catch (const std::exception& e) {
            // One bad member is not fatal, but a warm that reports 200 warmed
            // and 40 failed should be able to say what the 40 had in common.
            result.membersFailed++;
            MC_WARN(log_, MC_LOG_EVENT_VIDEO_MEMBER_FAILED, log::str(MC_LOG_FIELD_URL, url),
                    log::str(MC_LOG_FIELD_ERROR, e.what()));
        }
    };

    if (kind == WarmKind::Hls) {
        result.format = "hls";
        HlsPlaylist media = hls_->parseManifest(text, manifestUrl);
        if (media.type == HlsPlaylist::Master) {
            if (media.variants.empty()) return result;
            std::vector<int64_t> bandwidths;
            bandwidths.reserve(media.variants.size());
            for (const auto& v : media.variants)
                bandwidths.push_back(static_cast<int64_t>(v.bandwidth));
            const size_t best = selectVariantByBandwidth(bandwidths, variant);
            const std::string mediaUrl = media.variants[best].uri;
            store.note(mediaUrl, /*isManifest=*/true);
            std::vector<uint8_t> mbytes;
            try {
                mbytes = store.fetchThrough(mediaUrl, MemberKind::Manifest);
                result.membersWarmed++;
            } catch (const std::exception& e) {
                MC_WARN(log_, MC_LOG_EVENT_VIDEO_MEMBER_FAILED, log::str(MC_LOG_FIELD_URL, mediaUrl),
                        log::str(MC_LOG_FIELD_ERROR, e.what()), log::reason("variant-manifest"));
                result.membersFailed++;
                return result;
            }
            media = hls_->parseManifest(
                std::string(mbytes.begin(), mbytes.end()), mediaUrl);
        }

        if (media.initSegment) {
            warmMember(media.initSegment->uri, MemberKind::Segment,
                       media.initSegment->byteRange);
        }

        std::set<std::string> seenKeys;
        double cursor = 0.0;
        for (const auto& s : media.segments) {
            const double fromBytes = cursor;
            const double toBytes = fromBytes + s.durationSeconds;
            cursor = toBytes;
            if (wantWindow && !(fromBytes < toSeconds && toBytes > fromSeconds)) continue;
            if (s.encryptionKeyUri &&
                seenKeys.insert(*s.encryptionKeyUri).second) {
                warmMember(*s.encryptionKeyUri, MemberKind::Key, std::nullopt);
            }
            warmMember(s.uri, MemberKind::Segment, s.byteRange);
        }
    } else if (kind == WarmKind::Dash) {
        result.format = "dash";
        DashManifest mpd = dash_->parseManifest(text, manifestUrl);

        std::vector<const DashRepresentation*> videoReps;
        std::vector<const DashRepresentation*> allReps;
        for (const auto& period : mpd.periods) {
            for (const auto& as : period.adaptationSets) {
                const bool isVideo =
                    as.contentType == "video" ||
                    as.mimeType.rfind("video", 0) == 0;
                for (const auto& rep : as.representations) {
                    allReps.push_back(&rep);
                    if (isVideo) videoReps.push_back(&rep);
                }
            }
        }
        const auto& pool = videoReps.empty() ? allReps : videoReps;
        if (pool.empty()) return result;
        std::vector<int64_t> bandwidths;
        bandwidths.reserve(pool.size());
        for (const auto* r : pool)
            bandwidths.push_back(static_cast<int64_t>(r->bandwidth));
        const DashRepresentation* best =
            pool[selectVariantByBandwidth(bandwidths, variant)];

        const std::string init =
            dash_->getInitializationUrl(mpd, best->id, manifestUrl);
        if (!init.empty()) {
            warmMember(init, MemberKind::Segment, std::nullopt);
        }
        for (const auto& s : dash_->getSegments(mpd, best->id, manifestUrl)) {
            const double segmentFromSeconds = s.startTime;
            const double segmentToSeconds = segmentFromSeconds + s.duration;
            if (wantWindow &&
                !(segmentFromSeconds < toSeconds && segmentToSeconds > fromSeconds))
                continue;
            warmMember(s.url, MemberKind::Segment, std::nullopt);
        }
    }

    return result;
}

CacheIndex& MediaCache::index() { return *index_; }
DownloadManager& MediaCache::downloadManager() { return *downloads_; }
BlockingReader& MediaCache::blockingReader() { return *reader_; }
EventEmitter& MediaCache::eventEmitter() { return *events_; }
TeeBuffer& MediaCache::teeBuffer() { return *teeBuffer_; }
int64_t MediaCache::maxInMemoryBodyBytes(const GetOptions& opts) const {
    return strategy_->maxInMemoryBodyBytes(opts);
}

}  // namespace mediacache
