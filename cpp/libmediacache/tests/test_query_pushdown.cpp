// Tier-3 query pushdown (tier3-query-pushdown-design.md):
//
// - A query-capable index adapter (caps().query) ranks eviction candidates
//   with its own backend query instead of the core sorting every entry.
// - Freshness §2.4: the core flushes dirty keys to the adapter BEFORE each
//   query round - every test here relies on it (entries are put() but never
//   explicitly persisted).
// - Host-side re-checks §2.5/§2.6: raced deletes/pins and the in-flight
//   keyProtected_ predicate are post-filtered against the live index.
// - Fallback matrix §6: chunk-granularity parents, null descriptors, and
//   adapter throws (latched) all fall back to the in-memory path.
#include <gtest/gtest.h>
#include <functional>
#include <stdexcept>
#include <cstdint>
#include <mediacache/eviction_manager.h>
#include <mediacache/eviction_policy.h>
#include <mediacache/cache_index.h>
#include <mediacache/range_store.h>
#include <nlohmann/json.hpp>
#include <algorithm>
#include <cmath>
#include <filesystem>
#include <memory>
#include <string>
#include <vector>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {
constexpr int64_t KB = 1024;

/**
 * In-memory tier-1 + tier-3 adapter - ranks like a real SQL backend would:
 * WHERE pinned = 0 ORDER BY <field> LIMIT <count>, over its own stored rows
 * (parsed from the core-owned recordJson).
 */
class QueryIndexAdapter : public IIndexAdapter {
public:
    std::optional<std::string> getEntry(std::string_view cacheKey) override {
        auto it = records_.find(std::string(cacheKey));
        if (it == records_.end()) return std::nullopt;
        return it->second;
    }
    void putEntry(std::string_view cacheKey, std::string_view recordJson) override {
        records_[std::string(cacheKey)] = std::string(recordJson);
    }
    void removeEntry(std::string_view cacheKey) override { records_.erase(std::string(cacheKey)); }
    void iterate(const std::function<void(std::string_view, std::string_view)>& fn) override {
        for (const auto& [k, v] : records_) fn(k, v);
    }
    std::optional<std::string> getMeta() override {
        return meta_.empty() ? std::nullopt : std::make_optional(meta_);
    }
    void putMeta(std::string_view json) override { meta_ = std::string(json); }

    Caps caps() const override {
        Caps c;
        c.query = queryCap;
        return c;
    }

    std::vector<std::string> evictionCandidates(
        const IndexQueryDescriptor& descriptor, int count,
        const IndexEvictionFilters& filters) override {
        if (failQueries) throw std::runtime_error("backend query failed");
        ++queryCalls;
        lastDescriptor = descriptor;

        struct Row { std::string cacheKey; double rank; };
        std::vector<Row> rows;
        for (const auto& [cacheKey, record] : records_) {
            auto j = nlohmann::json::parse(record, nullptr, false);
            if (j.is_discarded()) continue;
            if (!ignorePinnedFilter && filters.excludePinned &&
                j.value("pinned", false)) continue;
            double rank = 0.0;
            if (descriptor.orderBy == "decayRank") {
                double lambda = configDouble(descriptor.params, "lambda", 0.0);
                double score = j.value("score", 0.0);
                rank = score <= 0.0
                    ? -1e308
                    : std::log(score) +
                      lambda * static_cast<double>(j.value("lastAccessedAt", int64_t{0}));
            } else if (descriptor.orderBy == "lastAccessedAt") {
                rank = static_cast<double>(j.value("lastAccessedAt", int64_t{0}));
            } else if (descriptor.orderBy == "accessCount") {
                rank = static_cast<double>(j.value("accessCount", int64_t{0}));
            } else {
                return {};  // unrecognised orderBy → core falls back
            }
            rows.push_back({cacheKey, rank});
        }
        std::sort(rows.begin(), rows.end(), [&](const Row& a, const Row& b) {
            return descriptor.ascending ? a.rank < b.rank : a.rank > b.rank;
        });

        std::vector<std::string> cacheKeys = injectCacheKeys;
        for (const auto& r : rows) cacheKeys.push_back(r.cacheKey);
        if (static_cast<int>(cacheKeys.size()) > count) cacheKeys.resize(count);
        return cacheKeys;
    }

    bool queryCap = true;
    bool failQueries = false;
    bool ignorePinnedFilter = false;
    std::vector<std::string> injectCacheKeys;
    int queryCalls = 0;
    IndexQueryDescriptor lastDescriptor;

private:
    std::unordered_map<std::string, std::string> records_;
    std::string meta_;
};

}  // namespace

class QueryPushdownTest : public ::testing::Test {
protected:
    fs::path testDir_;
    std::shared_ptr<QueryIndexAdapter> adapter_;
    std::unique_ptr<CacheIndex> index_;
    std::unique_ptr<RangeStore> store_;

    void SetUp() override {
        testDir_ = fs::temp_directory_path() / "mediacache_test_query_pushdown";
        fs::remove_all(testDir_);
        fs::create_directories(testDir_);
        adapter_ = std::make_shared<QueryIndexAdapter>();
        index_ = std::make_unique<CacheIndex>(adapter_);
        store_ = std::make_unique<RangeStore>(testDir_ / "data");
    }

    void TearDown() override { fs::remove_all(testDir_); }

    void addEntry(const std::string& cacheKey, int64_t bytes, int64_t lastAccessed,
                  int64_t accessCount = 1, bool pinned = false) {
        CacheEntry e;
        e.cacheKey = cacheKey;
        e.url = "https://example.com/" + cacheKey;
        e.totalSize = bytes;
        e.cachedBytes = bytes;
        e.createdAt = 1000;
        e.lastAccessedAt = lastAccessed;
        e.accessCount = accessCount;
        e.complete = true;
        e.pinned = pinned;
        index_->put(e);
        std::vector<uint8_t> data(static_cast<size_t>(bytes), 0xAB);
        store_->writeRange(cacheKey, 0, data.data(), data.size());
    }

    EvictionManager makeManager(std::shared_ptr<IEvictionPolicy> policy,
                                int64_t maxSizeBytes) {
        EvictionConfig cfg;
        cfg.maxSizeBytes = maxSizeBytes;
        cfg.policy = std::move(policy);
        return EvictionManager(*index_, *store_, cfg);
    }
};

// ── The query path ──────────────────────────────────────────────────────

TEST_F(QueryPushdownTest, EligibleCacheRanksViaBackendInLruOrder) {
    // 5×10KB over a 25KB budget → the three oldest go, newest two stay.
    addEntry("a", 10 * KB, 100);
    addEntry("b", 10 * KB, 200);
    addEntry("c", 10 * KB, 300);
    addEntry("d", 10 * KB, 400);
    addEntry("e", 10 * KB, 500);
    auto em = makeManager(createEvictionPolicy(EvictionPolicyType::LRU), 25 * KB);

    em.enforceSizeLimit();

    EXPECT_GT(adapter_->queryCalls, 0);
    EXPECT_EQ(adapter_->lastDescriptor.orderBy, "lastAccessedAt");
    EXPECT_FALSE(index_->has("a"));
    EXPECT_FALSE(index_->has("b"));
    EXPECT_FALSE(index_->has("c"));
    EXPECT_TRUE(index_->has("d"));
    EXPECT_TRUE(index_->has("e"));
}

TEST_F(QueryPushdownTest, LfuDescriptorRanksByAccessCount) {
    addEntry("rare", 10 * KB, 900, /*accessCount=*/1);
    addEntry("often", 10 * KB, 100, /*accessCount=*/50);
    auto em = makeManager(createEvictionPolicy(EvictionPolicyType::LFU), 10 * KB);

    em.enforceSizeLimit();

    EXPECT_EQ(adapter_->lastDescriptor.orderBy, "accessCount");
    EXPECT_FALSE(index_->has("rare"));   // fewest hits loses despite recency
    EXPECT_TRUE(index_->has("often"));
}

// Every pushdown test implicitly exercises flush-before-query (§2.4): entries
// are put() into the coalesced dirty set and never explicitly persisted, yet
// the adapter ranks them - queryEvictionCandidates flushed them first. This
// test pins it explicitly at the CacheIndex level.
TEST_F(QueryPushdownTest, FlushesDirtyKeysToBackendBeforeQuerying) {
    addEntry("a", 10 * KB, 100);
    addEntry("b", 10 * KB, 200);
    EXPECT_FALSE(adapter_->getEntry("a").has_value());  // still only dirty

    IndexQueryDescriptor d{"lastAccessedAt", true, {}};
    auto cacheKeys = index_->queryEvictionCandidates(d, 10, IndexEvictionFilters{});

    ASSERT_EQ(cacheKeys.size(), 2u);
    EXPECT_EQ(cacheKeys[0], "a");
    EXPECT_EQ(cacheKeys[1], "b");
    EXPECT_TRUE(adapter_->getEntry("a").has_value());  // flushed by the query
}

// ── Host-side re-checks (§2.5/§2.6) ─────────────────────────────────────

TEST_F(QueryPushdownTest, SkipsKeysTheCoreNoLongerKnows) {
    adapter_->injectCacheKeys = {"ghost-key"};
    addEntry("a", 10 * KB, 100);
    addEntry("b", 10 * KB, 200);
    auto em = makeManager(createEvictionPolicy(EvictionPolicyType::LRU), 10 * KB);

    em.enforceSizeLimit();

    EXPECT_GT(adapter_->queryCalls, 0);
    EXPECT_FALSE(index_->has("a"));
    EXPECT_TRUE(index_->has("b"));
}

TEST_F(QueryPushdownTest, RechecksPinnedEvenWhenBackendFailsToFilter) {
    adapter_->ignorePinnedFilter = true;  // simulates a raced/broken backend
    addEntry("precious", 10 * KB, 100, 1, /*pinned=*/true);  // oldest, pinned
    addEntry("b", 10 * KB, 200);
    addEntry("c", 10 * KB, 300);
    auto em = makeManager(createEvictionPolicy(EvictionPolicyType::LRU), 10 * KB);

    em.enforceSizeLimit();

    EXPECT_TRUE(index_->has("precious"));
    EXPECT_FALSE(index_->has("b"));
    EXPECT_FALSE(index_->has("c"));
}

TEST_F(QueryPushdownTest, ProtectedKeysArePostFiltered) {
    addEntry("inflight", 10 * KB, 100);  // oldest → backend ranks it first
    addEntry("b", 10 * KB, 200);
    addEntry("c", 10 * KB, 300);
    auto em = makeManager(createEvictionPolicy(EvictionPolicyType::LRU), 10 * KB);
    em.setCacheKeyProtectedPredicate(
        [](const std::string& k) { return k == "inflight"; });

    em.enforceSizeLimit();

    EXPECT_TRUE(index_->has("inflight"));
    EXPECT_FALSE(index_->has("b"));
    EXPECT_FALSE(index_->has("c"));
}

// ── Fallback matrix (§6) ────────────────────────────────────────────────

TEST_F(QueryPushdownTest, ChunkGranularityParentDisablesPushdown) {
    addEntry("a", 10 * KB, 100);
    addEntry("b", 10 * KB, 200);
    // A chunk-granularity composite parent - candidates must be synthesized
    // from its packed table, which the backend can't rank.
    CacheEntry video;
    video.cacheKey = "video";
    video.url = "https://example.com/video";
    video.cachedBytes = 10 * KB;
    video.evictionGranularity = "chunk";
    ChunkMeta cm;
    cm.offset = 0;
    cm.length = 10 * KB;
    cm.lastAccessedAt = 50;
    video.chunks["0-10239"] = cm;
    index_->put(video);
    auto em = makeManager(createEvictionPolicy(EvictionPolicyType::LRU), 15 * KB);

    em.enforceSizeLimit();

    EXPECT_EQ(adapter_->queryCalls, 0);  // in-memory path (chunk synthesis)
    EXPECT_LT(index_->getTotalCachedSize(), 30 * KB);  // …but eviction worked
}

TEST_F(QueryPushdownTest, NullDescriptorPolicyNeverQueries) {
    class FIFOPolicy : public IEvictionPolicy {
    public:
        std::string type() const override { return "fifo"; }
        void onAccess(CacheEntry& e, int64_t now) override { e.lastAccessedAt = now; }
        std::vector<std::string> getEvictionCandidates(
            const std::unordered_map<std::string, CacheEntry>& entries,
            int count) override {
            std::vector<const CacheEntry*> sorted;
            for (const auto& [k, v] : entries) sorted.push_back(&v);
            std::sort(sorted.begin(), sorted.end(),
                      [](auto* a, auto* b) { return a->createdAt < b->createdAt; });
            std::vector<std::string> cacheKeys;
            for (int i = 0; i < count && i < static_cast<int>(sorted.size()); ++i)
                cacheKeys.push_back(sorted[i]->cacheKey);
            return cacheKeys;
        }
        // No queryDescriptor override → nullopt → in-memory only.
    };
    addEntry("a", 10 * KB, 100);
    addEntry("b", 10 * KB, 200);
    auto em = makeManager(std::make_shared<FIFOPolicy>(), 10 * KB);

    em.enforceSizeLimit();

    EXPECT_EQ(adapter_->queryCalls, 0);
    EXPECT_EQ(index_->getTotalCachedSize(), 10 * KB);  // eviction still worked
}

TEST_F(QueryPushdownTest, QueryFalseCapNeverQueries) {
    adapter_->queryCap = false;
    addEntry("a", 10 * KB, 100);
    addEntry("b", 10 * KB, 200);
    auto em = makeManager(createEvictionPolicy(EvictionPolicyType::LRU), 10 * KB);

    em.enforceSizeLimit();

    EXPECT_EQ(adapter_->queryCalls, 0);
    EXPECT_EQ(index_->getTotalCachedSize(), 10 * KB);
}

TEST_F(QueryPushdownTest, AdapterThrowSuspendsPushdownWithoutLosingEviction) {
    adapter_->failQueries = true;
    addEntry("a", 10 * KB, 100);
    addEntry("b", 10 * KB, 200);
    addEntry("c", 10 * KB, 300);
    auto em = makeManager(createEvictionPolicy(EvictionPolicyType::LRU), 20 * KB);

    em.enforceSizeLimit();  // fallback evicts despite the broken backend
    EXPECT_EQ(index_->getTotalCachedSize(), 20 * KB);
    EXPECT_FALSE(index_->has("a"));

    // Suspended, not latched: the backend is not asked again while it is in
    // cooldown, so a throwing adapter is not hammered once per sweep.
    adapter_->failQueries = false;
    IndexQueryDescriptor d{"lastAccessedAt", true, {}};
    EXPECT_TRUE(index_->queryEvictionCandidates(d, 10, IndexEvictionFilters{}).empty());
    EXPECT_EQ(adapter_->queryCalls, 0);
}

TEST_F(QueryPushdownTest, PushdownReturnsAfterTheCooldown) {
    adapter_->failQueries = true;
    addEntry("a", 10 * KB, 100);
    addEntry("b", 10 * KB, 200);
    IndexQueryDescriptor d{"lastAccessedAt", true, {}};
    EXPECT_TRUE(index_->queryEvictionCandidates(d, 10, IndexEvictionFilters{}).empty());
    EXPECT_EQ(adapter_->queryCalls, 0);

    // A locked database file or one I/O fault should cost backend ranking for a
    // while, not for the life of the process - the old behaviour meant a single
    // transient throw permanently changed how eviction performs.
    index_->setPushdownRetryAtForTest(0);
    adapter_->failQueries = false;
    EXPECT_FALSE(index_->queryEvictionCandidates(d, 10, IndexEvictionFilters{}).empty());
    EXPECT_EQ(adapter_->queryCalls, 1);
}

TEST_F(QueryPushdownTest, RepeatedFailuresBackOffAndSuccessResets) {
    adapter_->failQueries = true;
    addEntry("a", 10 * KB, 100);
    IndexQueryDescriptor d{"lastAccessedAt", true, {}};

    index_->queryEvictionCandidates(d, 10, IndexEvictionFilters{});
    const int64_t first = index_->pushdownRetryDelayForTest();
    index_->setPushdownRetryAtForTest(0);
    index_->queryEvictionCandidates(d, 10, IndexEvictionFilters{});
    EXPECT_GT(index_->pushdownRetryDelayForTest(), first);

    // One good answer puts it back to the base delay, so a cache that recovers
    // does not carry an hour-long cooldown from yesterday's outage.
    index_->setPushdownRetryAtForTest(0);
    adapter_->failQueries = false;
    index_->queryEvictionCandidates(d, 10, IndexEvictionFilters{});
    adapter_->failQueries = true;
    index_->queryEvictionCandidates(d, 10, IndexEvictionFilters{});
    EXPECT_EQ(index_->pushdownRetryDelayForTest(), first);
}

// ── Storage pressure reuses the pushdown path ───────────────────────────

TEST_F(QueryPushdownTest, StoragePressurePolicyPhaseUsesQueryPath) {
    addEntry("a", 10 * KB, 100);
    addEntry("b", 10 * KB, 200);
    addEntry("c", 10 * KB, 300);
    EvictionConfig cfg;
    cfg.maxSizeBytes = 100 * KB;
    cfg.policy = createEvictionPolicy(EvictionPolicyType::LRU);
    cfg.storagePressure.enabled = true;
    cfg.storagePressure.thresholdBytes = 1024 * KB;
    cfg.storagePressure.targetFreeBytes = 1024 * KB;
    cfg.storagePressure.minBudgetBytes = 0;
    cfg.storagePressure.aggressiveness = StoragePressureAggressiveness::Aggressive;
    EvictionManager em(*index_, *store_, cfg);

    int64_t evicted = em.checkStoragePressure(10 * KB, /*signalled=*/true);

    EXPECT_GT(evicted, 0);
    EXPECT_GT(adapter_->queryCalls, 0);  // evictByPolicy took the query path
}

// ── Descriptor shapes + decay-rank equivalence ──────────────────────────

TEST(QueryDescriptorShapes, BuiltInPolicies) {
    auto lru = LRUEvictionPolicy().queryDescriptor();
    ASSERT_TRUE(lru.has_value());
    EXPECT_EQ(lru->orderBy, "lastAccessedAt");
    EXPECT_TRUE(lru->ascending);

    auto lfu = LFUEvictionPolicy().queryDescriptor();
    ASSERT_TRUE(lfu.has_value());
    EXPECT_EQ(lfu->orderBy, "accessCount");

    auto decay = DecayEvictionPolicy().queryDescriptor();
    ASSERT_TRUE(decay.has_value());
    EXPECT_EQ(decay->orderBy, "decayRank");
    EXPECT_GT(configDouble(decay->params, "lambda", 0.0), 0.0);

    DecayConfig weighted;
    weighted.sizeWeight = 0.5;
    EXPECT_FALSE(DecayEvictionPolicy(weighted).queryDescriptor().has_value());
    DecayConfig aged;
    aged.ageWeight = 0.1;
    EXPECT_FALSE(DecayEvictionPolicy(aged).queryDescriptor().has_value());
}

// The log-domain identity (§2.3): ordering by ln(score) + λ·lastAccessedAt is
// exactly the in-memory effectiveScore ordering (zero-score rows first).
TEST(DecayRankEquivalence, MatchesInMemoryDecayOrdering) {
    DecayConfig cfg;  // defaults, no weights
    DecayEvictionPolicy policy(cfg);
    const double lambda = std::log(2.0) / static_cast<double>(cfg.decayHalfLifeMs);
    const int64_t now = 1'700'000'000'000;

    // Deterministic pseudo-random spread, including score-0 seeds.
    uint64_t seed = 42;
    auto rand01 = [&]() {
        seed = seed * 6364136223846793005ULL + 1442695040888963407ULL;
        return static_cast<double>(seed >> 11) / 9007199254740992.0;
    };
    std::unordered_map<std::string, CacheEntry> entries;
    int zeroCount = 0;
    for (int i = 0; i < 200; ++i) {
        CacheEntry e;
        e.cacheKey = "e" + std::to_string(i);
        e.cachedBytes = 1000;
        e.score = (i % 17 == 0) ? 0.0 : rand01() * 50.0;
        if (e.score <= 0.0) ++zeroCount;
        e.lastAccessedAt = now - static_cast<int64_t>(rand01() * 90.0 * 86'400'000.0);
        e.createdAt = e.lastAccessedAt;
        entries[e.cacheKey] = e;
    }

    auto inMemory = policy.getEvictionCandidates(entries, 200);

    std::vector<std::string> rankOrder;
    for (const auto& [k, v] : entries) rankOrder.push_back(k);
    std::sort(rankOrder.begin(), rankOrder.end(),
              [&](const std::string& a, const std::string& b) {
                  auto rank = [&](const CacheEntry& e) {
                      return e.score <= 0.0
                          ? -1e308
                          : std::log(e.score) +
                            lambda * static_cast<double>(e.lastAccessedAt);
                  };
                  return rank(entries.at(a)) < rank(entries.at(b));
              });

    // Zero-score entries are mutually tied; compare the non-zero sequences
    // exactly and require every zero-score key to precede them in both.
    auto isZero = [&](const std::string& k) { return entries.at(k).score <= 0.0; };
    std::vector<std::string> nzInMemory, nzRank;
    for (const auto& k : inMemory) if (!isZero(k)) nzInMemory.push_back(k);
    for (const auto& k : rankOrder) if (!isZero(k)) nzRank.push_back(k);
    EXPECT_EQ(nzInMemory, nzRank);
    for (int i = 0; i < zeroCount; ++i) {
        EXPECT_TRUE(isZero(inMemory[static_cast<size_t>(i)]));
        EXPECT_TRUE(isZero(rankOrder[static_cast<size_t>(i)]));
    }
}

// ── Gated integration: the reference SQLite adapter (§5.5) ──────────────
// Build with -DMC_BUILD_SQLITE_EXAMPLE_TESTS=ON (after scripts/fetch_sqlite.sh)
// to run the real generated-columns + ORDER BY implementation end-to-end.
#ifdef MEDIACACHE_SQLITE_EXAMPLE

class SqlitePushdownTest : public ::testing::Test {
protected:
    fs::path testDir_;
    std::shared_ptr<IIndexAdapter> adapter_;
    std::unique_ptr<CacheIndex> index_;
    std::unique_ptr<RangeStore> store_;

    void SetUp() override {
        testDir_ = fs::temp_directory_path() / "mediacache_test_sqlite_pushdown";
        fs::remove_all(testDir_);
        fs::create_directories(testDir_);
        ScalarConfig cfg;
        cfg["basePath"] = testDir_.string();
        adapter_ = createIndexAdapterFromFactory("sqlite", cfg);
        ASSERT_NE(adapter_, nullptr);
        ASSERT_TRUE(adapter_->caps().query);  // the example advertises tier-3
        index_ = std::make_unique<CacheIndex>(adapter_);
        store_ = std::make_unique<RangeStore>(testDir_ / "data");
    }

    void TearDown() override { fs::remove_all(testDir_); }

    void addEntry(const std::string& cacheKey, int64_t bytes, int64_t lastAccessed,
                  int64_t accessCount, double score, bool pinned = false) {
        CacheEntry e;
        e.cacheKey = cacheKey;
        e.url = "https://example.com/" + cacheKey;
        e.totalSize = bytes;
        e.cachedBytes = bytes;
        e.createdAt = 1000;
        e.lastAccessedAt = lastAccessed;
        e.accessCount = accessCount;
        e.score = score;
        e.complete = true;
        e.pinned = pinned;
        index_->put(e);
        std::vector<uint8_t> data(static_cast<size_t>(bytes), 0xAB);
        store_->writeRange(cacheKey, 0, data.data(), data.size());
    }
};

TEST_F(SqlitePushdownTest, LruEvictionMatchesInMemoryOrdering) {
    addEntry("oldest", 10 * KB, 100, 1, 1.0);
    addEntry("mid", 10 * KB, 500, 1, 1.0);
    addEntry("newest", 10 * KB, 900, 1, 1.0);
    addEntry("pinned-old", 10 * KB, 50, 1, 1.0, /*pinned=*/true);

    EvictionConfig cfg;
    cfg.maxSizeBytes = 20 * KB;
    cfg.policy = createEvictionPolicy(EvictionPolicyType::LRU);
    EvictionManager em(*index_, *store_, cfg);

    em.enforceSizeLimit();

    EXPECT_TRUE(index_->has("pinned-old"));  // WHERE pinned = 0 held
    EXPECT_FALSE(index_->has("oldest"));
    EXPECT_FALSE(index_->has("mid"));
    EXPECT_TRUE(index_->has("newest"));
}

TEST_F(SqlitePushdownTest, DescriptorOrderingsMatchPoliciesOnRandomData) {
    // Random spread including score-0 seeds; compare the adapter's SQL
    // ordering to each built-in policy's in-memory ordering on the same rows.
    uint64_t seed = 7;
    auto rand01 = [&]() {
        seed = seed * 6364136223846793005ULL + 1442695040888963407ULL;
        return static_cast<double>(seed >> 11) / 9007199254740992.0;
    };
    const int64_t now = 1'700'000'000'000;
    for (int i = 0; i < 60; ++i) {
        addEntry("e" + std::to_string(i), 1 * KB,
                 now - static_cast<int64_t>(rand01() * 90.0 * 86'400'000.0),
                 static_cast<int64_t>(rand01() * 100.0),
                 (i % 13 == 0) ? 0.0 : rand01() * 50.0);
    }

    std::vector<std::shared_ptr<IEvictionPolicy>> policies = {
        std::make_shared<LRUEvictionPolicy>(),
        std::make_shared<LFUEvictionPolicy>(),
        std::make_shared<DecayEvictionPolicy>(),
    };
    for (const auto& policy : policies) {
        auto descriptor = policy->queryDescriptor();
        ASSERT_TRUE(descriptor.has_value()) << policy->type();

        auto sqlCacheKeys = index_->queryEvictionCandidates(
            *descriptor, 60, IndexEvictionFilters{});
        auto memCacheKeys = policy->getEvictionCandidates(index_->entries(), 60);
        ASSERT_EQ(sqlCacheKeys.size(), memCacheKeys.size()) << policy->type();

        // Ties (equal sort keys - e.g. the score-0 group under decay) may
        // legitimately order differently between SQLite and std::sort. Compare
        // rank-by-rank on the policy's own comparable, not key-by-key.
        auto rankOf = [&](const std::string& cacheKey) -> double {
            const auto& e = index_->entries().at(cacheKey);
            if (descriptor->orderBy == "lastAccessedAt")
                return static_cast<double>(e.lastAccessedAt);
            if (descriptor->orderBy == "accessCount")
                return static_cast<double>(e.accessCount);
            double lambda = configDouble(descriptor->params, "lambda", 0.0);
            return e.score <= 0.0
                ? -1e308
                : std::log(e.score) + lambda * static_cast<double>(e.lastAccessedAt);
        };
        for (size_t i = 0; i < sqlCacheKeys.size(); ++i) {
            EXPECT_DOUBLE_EQ(rankOf(sqlCacheKeys[i]), rankOf(memCacheKeys[i]))
                << policy->type() << " diverged at rank " << i;
        }
    }
}

#endif  // MEDIACACHE_SQLITE_EXAMPLE
