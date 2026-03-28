#include <mediacache/media_cache.h>
#include <filesystem>

namespace mediacache {

MediaCache::MediaCache(const MediaCacheConfig& config) : config_(config) {
    std::filesystem::create_directories(config.basePath);

    events_ = std::make_unique<EventEmitter>();

    index_ = std::make_unique<CacheIndex>(config.basePath + "/index.json");
    index_->load();

    store_ = std::make_unique<RangeStore>(config.basePath + "/data");
    teeBuffer_ = std::make_unique<TeeBuffer>(TEE_DEFAULT_CAPACITY);

    downloads_ = std::make_unique<DownloadManager>(
        *store_, *teeBuffer_, config.http, config.maxConcurrentDownloads,
        config.retryPolicy, config.connectivity.get());

    {
        EvictionConfig ecfg;
        ecfg.maxCacheSize = config.maxCacheSize;
        ecfg.cleanupIntervalMs = config.cleanupIntervalMs;
        ecfg.lazyTTLCheck = true;
        ecfg.policy = config.evictionPolicy;
        ecfg.proactiveSweep = config.proactiveSweep;
        ecfg.idleCacheDecay = config.idleCacheDecay;
        eviction_ = std::make_unique<EvictionManager>(*index_, *store_, ecfg);
    }

    // Startup catch-up: run sweeps before markActive() resets the idle budget
    eviction_->runBackgroundSweep();

    invalidation_ = std::make_unique<InvalidationEngine>(
        *index_, *store_, *events_);

    strategy_ = std::make_unique<StrategyEngine>(
        *index_, *store_, *downloads_, *eviction_, events_.get());
    strategy_->setDefaultStrategy(config.defaultStrategy);
    strategy_->setDefaultTTL(config.defaultTTL);

    reader_ = std::make_unique<BlockingReader>(*store_, *teeBuffer_);

    metrics_ = std::make_unique<MetricsCollector>(*events_);

    sync_ = std::make_unique<CacheSyncEngine>(*index_, *store_, *events_);

    hls_ = std::make_unique<HlsManager>();
    dash_ = std::make_unique<DashManager>();

    downloads_->setDataAvailableCallback([this]() {
        reader_->notifyDataAvailable();
    });

    downloads_->setTotalSizeCallback([this](const std::string& key, int64_t totalSize) {
        auto entry = index_->get(key);
        if (entry.has_value() && entry->totalSize <= 0 && totalSize > 0) {
            entry->totalSize = totalSize;
            index_->put(*entry);
        }
    });

    downloads_->start();
    eviction_->startBackgroundCleanup();
}

MediaCache::~MediaCache() {
    eviction_->stopBackgroundCleanup();
    sync_->stopPeriodicSync();
    downloads_->stop();
    index_->persist();
}

// --- Main API ---

GetResult MediaCache::get(const std::string& url, const GetOptions& opts) {
    return strategy_->get(url, opts);
}

void MediaCache::getAsync(const std::string& url, const GetOptions& opts,
                          std::function<void(GetResult)> onComplete,
                          std::function<void(std::string)> onError) {
    strategy_->getAsync(url, opts, std::move(onComplete), std::move(onError));
}

bool MediaCache::has(const std::string& key) {
    return index_->has(key);
}

void MediaCache::prefetch(const std::vector<std::string>& urls,
                          DownloadPriority priority) {
    strategy_->prefetch(urls, priority);
}

// --- Invalidation ---

void MediaCache::invalidate(const std::string& key, InvalidationMode mode) {
    invalidation_->invalidateByKey(key, mode);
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

// --- Streaming ---

std::shared_ptr<StreamingSession> MediaCache::createStreamingSession(
    const std::string& key, const std::string& url, StreamingConfig config) {
    return std::make_shared<StreamingSession>(
        key, url, *store_, *downloads_, *events_, config);
}

std::optional<std::vector<uint8_t>> MediaCache::readBlocking(
    const std::string& key, int64_t start, int64_t end,
    std::chrono::milliseconds timeout) {
    return reader_->readBlocking(key, start, end, timeout);
}

int MediaCache::readBlockingInto(
    const std::string& key, int64_t start, int64_t end,
    uint8_t* dest, size_t destSize,
    std::chrono::milliseconds timeout) {
    return reader_->readBlockingInto(key, start, end, dest, destSize, timeout);
}

// --- Query & Audit ---

MediaCache::CacheStats MediaCache::stats() const {
    CacheStats s;
    s.totalSize = index_->getTotalCachedSize();
    s.maxSize = eviction_->maxCacheSize();
    s.entryCount = index_->getEntryCount();
    s.usagePercent = eviction_->usagePercent();
    auto qs = downloads_->getQueueState();
    s.activeDownloads = qs.active;
    s.queuedDownloads = qs.queued;
    return s;
}

std::optional<CacheEntry> MediaCache::getMetadata(const std::string& key) const {
    return index_->get(key);
}

std::vector<CacheEntry> MediaCache::listAll() const {
    return index_->getAll();
}

std::vector<CacheEntry> MediaCache::listByTag(const std::string& tag) const {
    return index_->getByTag(tag);
}

std::vector<ByteRange> MediaCache::getBufferedRanges(const std::string& key) const {
    return store_->getRangeMap(key).getAll();
}

CacheMetrics MediaCache::getMetrics() const {
    return metrics_->getMetrics();
}

void MediaCache::resetMetrics() {
    metrics_->reset();
}

SyncResult MediaCache::sync(bool removeOrphans) {
    return sync_->sync(removeOrphans);
}

// --- Events ---

std::function<void()> MediaCache::on(EventType type, EventListener listener) {
    return events_->on(type, std::move(listener));
}

// --- Sweep & Activity ---

void MediaCache::markActive() { eviction_->markActive(); }
int MediaCache::runProactiveSweep() { return eviction_->runProactiveSweep(); }
int MediaCache::runIdleSweep() { return eviction_->runIdleSweep(); }
int MediaCache::runBackgroundSweep() { return eviction_->runBackgroundSweep(); }

void MediaCache::pin(const std::string& key) {
    index_->pin(key);
    index_->persist();
}

void MediaCache::unpin(const std::string& key) {
    index_->unpin(key);
    index_->persist();
}

// --- Downloads ---

void MediaCache::cancelDownload(const std::string& key) {
    downloads_->cancel(key);
}

void MediaCache::cancelAllDownloads() {
    downloads_->cancelAll();
}

void MediaCache::setPriority(const std::string& key, DownloadPriority priority) {
    downloads_->setPriority(key, priority);
}

// --- Subsystem access ---

RangeStore& MediaCache::rangeStore() { return *store_; }
CacheIndex& MediaCache::index() { return *index_; }
DownloadManager& MediaCache::downloadManager() { return *downloads_; }
BlockingReader& MediaCache::blockingReader() { return *reader_; }
EventEmitter& MediaCache::eventEmitter() { return *events_; }
TeeBuffer& MediaCache::teeBuffer() { return *teeBuffer_; }

}  // namespace mediacache
