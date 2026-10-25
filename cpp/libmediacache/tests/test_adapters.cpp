// Tests for the host-swappable persistence backends (design §11):
//   - IIndexAdapter / IStorageAdapter factory registries
//   - the example SQLite adapters ("sqlite") from tester-plugins/ - NOT bundled
//     in the core; compiled into this binary only when the example is enabled
//   - MediaCache config injection (index + storage), incl. persistence across
//     reopen and the "unknown type → throw" contract
//   - a user-authored custom C++ index adapter selected by type name
//
// SQLite-specific cases are guarded by MEDIACACHE_SQLITE_EXAMPLE (set by
// -DMC_BUILD_SQLITE_EXAMPLE_TESTS=ON after scripts/fetch_sqlite.sh); the
// custom-adapter and factory-registry contract tests run regardless. The
// example's __attribute__((constructor)) registers the "sqlite" factories at
// startup, so no explicit registration call is needed here.

#include <gtest/gtest.h>
#include <functional>
#include <stdexcept>
#include <cstring>
#include <cstdint>
#include <mediacache/media_cache.h>
#include <mediacache/mediacache.h>  // C ABI
#include <mediacache/log_events.h>
#include <mediacache/platform_http.h>
#include <mediacache/index_adapter.h>
#include <mediacache/storage_adapter.h>
#include <mediacache/cache_index.h>

#include <atomic>
#include <chrono>
#include <filesystem>
#include <memory>
#include <thread>
#include <unordered_map>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {
fs::path makeTmpDir(const std::string& tag) {
    auto p = fs::temp_directory_path() /
             ("mc_adapters_" + tag + "_" +
              std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    fs::create_directories(p);
    return p;
}
}  // namespace

// ─── Factory registry contract (always) ─────────────────────────────────────

TEST(AdapterFactoryTest, UnknownTypeReturnsNull) {
    EXPECT_EQ(createIndexAdapterFromFactory("does-not-exist"), nullptr);
    EXPECT_EQ(createStorageAdapterFromFactory("does-not-exist"), nullptr);
    EXPECT_FALSE(hasIndexAdapterFactory("does-not-exist"));
    EXPECT_FALSE(hasStorageAdapterFactory("does-not-exist"));
}

// The two built-in backends are registered like anything else, which is what
// gives them a name to be asked for, reported, or replaced by. They used to be
// constructed directly by `CacheIndex` / `RangeStore`, making them the only
// backends unreachable through the mechanism every other backend uses.
TEST(AdapterFactoryTest, BuiltInFilesystemBackendsAreRegisteredByName) {
    EXPECT_TRUE(hasIndexAdapterFactory("filesystem"));
    EXPECT_TRUE(hasStorageAdapterFactory("filesystem"));
    EXPECT_STREQ(FilesystemIndexAdapter::kTypeName, "filesystem");
    EXPECT_STREQ(FilesystemStorageAdapter::kTypeName, "filesystem");
}

TEST(AdapterFactoryTest, DefaultBackendsAreSelectableByNameExplicitly) {
    // Naming the default has to be equivalent to leaving it unset - otherwise
    // the name is decoration rather than the route the core actually takes.
    auto tmp = makeTmpDir("explicit_default");
    MediaCacheConfig config;
    config.basePath = tmp.string();
    config.http = std::make_shared<MockPlatformHttp>();
    config.indexAdapterType = "filesystem";
    config.storageAdapterType = "filesystem";
    EXPECT_NO_THROW({ MediaCache c(config); });
    fs::remove_all(tmp);
}

TEST(AdapterFactoryTest, FilesystemStorageFactoryTakesDataDirOrBasePath) {
    auto tmp = makeTmpDir("storage_factory");

    ScalarConfig byDataDir;
    byDataDir["dataDir"] = (tmp / "bytes").string();
    auto a = createStorageAdapterFromFactory("filesystem", byDataDir);
    ASSERT_TRUE(a != nullptr);
    EXPECT_TRUE(a->caps().mmap);

    ScalarConfig byBase;
    byBase["basePath"] = tmp.string();
    EXPECT_TRUE(createStorageAdapterFromFactory("filesystem", byBase) != nullptr);

    fs::remove_all(tmp);
}

// A factory can only be handed a ScalarConfig, and the layout policy is not
// expressible as one - resolving a key under `mirror` depends on the filename a
// download actually landed under, which RangeStore learns at runtime. So the
// adapter is built without a resolver and given one after, and until then it
// must degrade rather than crash.
TEST(AdapterFactoryTest, FilesystemStorageWithoutAResolverDegradesQuietly) {
    auto tmp = makeTmpDir("no_resolver");
    ScalarConfig cfg;
    cfg["dataDir"] = tmp.string();
    auto adapter = createStorageAdapterFromFactory("filesystem", cfg);
    ASSERT_TRUE(adapter != nullptr);

    const uint8_t byte = 7;
    EXPECT_NO_THROW(adapter->writeAt("k", 0, &byte, 1));
    EXPECT_EQ(adapter->size("k"), -1);
    EXPECT_FALSE(adapter->filePath("k").has_value());
    EXPECT_NO_THROW(adapter->remove("k"));

    // And once the policy arrives it is a working store.
    adapter->attachPathResolver([&](std::string_view physKey) {
        return std::optional<fs::path>(tmp / (std::string(physKey) + ".bin"));
    });
    adapter->writeAt("k", 0, &byte, 1);
    EXPECT_EQ(adapter->size("k"), 1);
    ASSERT_TRUE(adapter->filePath("k").has_value());

    fs::remove_all(tmp);
}

TEST(AdapterFactoryTest, UnknownAdapterTypeThrowsAtConstruction) {
    auto tmp = makeTmpDir("unknown");
    MediaCacheConfig config;
    config.basePath = tmp.string();
    config.http = std::make_shared<MockPlatformHttp>();
    config.indexAdapterType = "no-such-backend";
    EXPECT_THROW({ MediaCache c(config); }, std::invalid_argument);
    fs::remove_all(tmp);
}

// ─── Custom user-authored C++ index adapter (always) ────────────────────────
//
// Demonstrates the §11.6 mechanism: an app registers a factory by type name and
// selects it from config - exactly how a host would drop in an encrypted/shared
// backend. Here it is a counting in-memory store so the test can assert the core
// actually routed persistence through it.

namespace {
struct CountingMemoryIndexAdapter : IIndexAdapter {
    static std::atomic<int> puts;
    std::unordered_map<std::string, std::string> store;
    std::string meta;

    std::optional<std::string> getEntry(std::string_view cacheKey) override {
        auto it = store.find(std::string(cacheKey));
        if (it == store.end()) return std::nullopt;
        return it->second;
    }
    void putEntry(std::string_view cacheKey, std::string_view rec) override {
        store[std::string(cacheKey)] = std::string(rec);
        ++puts;
    }
    void removeEntry(std::string_view cacheKey) override { store.erase(std::string(cacheKey)); }
    void iterate(const std::function<void(std::string_view, std::string_view)>& fn) override {
        for (auto& [k, v] : store) fn(k, v);
    }
    std::optional<std::string> getMeta() override {
        return meta.empty() ? std::nullopt : std::optional<std::string>(meta);
    }
    void putMeta(std::string_view j) override { meta = std::string(j); }
};
std::atomic<int> CountingMemoryIndexAdapter::puts{0};
}  // namespace

TEST(CustomIndexAdapterTest, RegisteredFactoryIsUsedByMediaCache) {
    registerIndexAdapterFactory(
        "counting-mem", [](const ScalarConfig&) -> std::shared_ptr<IIndexAdapter> {
            return std::make_shared<CountingMemoryIndexAdapter>();
        });
    EXPECT_TRUE(hasIndexAdapterFactory("counting-mem"));

    CountingMemoryIndexAdapter::puts = 0;
    auto tmp = makeTmpDir("custom");
    auto http = std::make_shared<MockPlatformHttp>();

    MediaCacheConfig config;
    config.basePath = tmp.string();
    config.http = http;
    config.indexAdapterType = "counting-mem";
    auto cache = std::make_unique<MediaCache>(config);

    std::vector<uint8_t> data = {1, 2, 3, 4, 5};
    std::string cacheKey = cache->put("https://cdn.example.com/a.bin", data.data(), data.size());
    EXPECT_TRUE(cache->has(cacheKey));

    cache.reset();  // flush
    EXPECT_GT(CountingMemoryIndexAdapter::puts.load(), 0);
    fs::remove_all(tmp);
}

// ─── Tier-2 granular chunk rows (always) ────────────────────────────────────
//
// A minimal in-memory adapter that advertises granularChunks. It proves the
// core routing (design §9.4): composite chunk tables are persisted as their own
// rows (parent record carries no packed "chunks"), only *changed* chunks are
// rewritten on flush, and load reattaches them. No SQLite needed.

namespace {
struct GranularMemIndexAdapter : IIndexAdapter {
    std::unordered_map<std::string, std::string> entries;  // key -> record
    std::unordered_map<std::string, std::string> chunks;   // "parent\x01id" -> record
    std::string meta;
    int putChunkCalls = 0;
    int removeChunkCalls = 0;

    static std::string ck(std::string_view p, std::string_view id) {
        return std::string(p) + '\x01' + std::string(id);
    }
    std::optional<std::string> getEntry(std::string_view cacheKey) override {
        auto it = entries.find(std::string(cacheKey));
        return it == entries.end() ? std::nullopt : std::optional<std::string>(it->second);
    }
    void putEntry(std::string_view cacheKey, std::string_view rec) override {
        entries[std::string(cacheKey)] = std::string(rec);
    }
    void removeEntry(std::string_view cacheKey) override { entries.erase(std::string(cacheKey)); }
    void iterate(const std::function<void(std::string_view, std::string_view)>& fn) override {
        for (auto& [k, v] : entries) fn(k, v);
    }
    std::optional<std::string> getMeta() override {
        return meta.empty() ? std::nullopt : std::optional<std::string>(meta);
    }
    void putMeta(std::string_view j) override { meta = std::string(j); }

    void putChunk(std::string_view p, std::string_view id, std::string_view rec) override {
        chunks[ck(p, id)] = std::string(rec);
        ++putChunkCalls;
    }
    void removeChunk(std::string_view p, std::string_view id) override {
        if (chunks.erase(ck(p, id))) ++removeChunkCalls;
    }
    void removeChunks(std::string_view p) override {
        std::string prefix = std::string(p) + '\x01';
        for (auto it = chunks.begin(); it != chunks.end();) {
            if (it->first.rfind(prefix, 0) == 0) { it = chunks.erase(it); ++removeChunkCalls; }
            else ++it;
        }
    }
    void iterateChunks(
        const std::function<void(std::string_view, std::string_view, std::string_view)>& fn) override {
        for (auto& [k, v] : chunks) {
            auto sep = k.find('\x01');
            fn(std::string_view(k).substr(0, sep), std::string_view(k).substr(sep + 1), v);
        }
    }
    Caps caps() const override { return Caps{/*granularChunks*/ true, /*query*/ false, /*atomic*/ false}; }
};

CacheEntry makeComposite(const std::string& cacheKey, int nChunks, int64_t segLen) {
    CacheEntry p;
    p.cacheKey = cacheKey;
    p.url = "https://cdn.example.com/" + cacheKey + ".m3u8";
    p.chunkType = "hls";
    p.evictionGranularity = "video";
    int64_t off = 0;
    for (int i = 0; i < nChunks; ++i) {
        ChunkMeta cm;
        cm.offset = off;
        cm.length = segLen;
        cm.createdAt = 1000 + i;
        cm.lastAccessedAt = 1000 + i;
        p.chunks["seg" + std::to_string(i)] = cm;
        off += segLen;
    }
    p.cachedBytes = off;
    return p;
}
}  // namespace

TEST(GranularChunksIndexTest, ChunksStoredAsRowsNotPackedAndReattachedOnLoad) {
    auto adapter = std::make_shared<GranularMemIndexAdapter>();
    {
        CacheIndex idx(adapter);
        idx.put(makeComposite("vidX", 5, 32));
        idx.persist();  // synchronous full-snapshot flush
    }

    // The parent record must NOT carry a packed chunk table…
    ASSERT_TRUE(adapter->entries.count("vidX"));
    EXPECT_EQ(adapter->entries["vidX"].find("\"chunks\""), std::string::npos);
    // …and every chunk lives in its own row.
    EXPECT_EQ(adapter->chunks.size(), 5u);
    EXPECT_TRUE(adapter->chunks.count(GranularMemIndexAdapter::ck("vidX", "seg0")));

    // Reload over the same backing store: chunks reattach to the parent.
    {
        CacheIndex idx2(adapter);
        idx2.load();
        auto e = idx2.get("vidX");
        ASSERT_TRUE(e.has_value());
        EXPECT_EQ(e->chunks.size(), 5u);
        EXPECT_EQ(e->cachedBytes, 5 * 32);
        EXPECT_EQ(e->chunks.at("seg3").offset, 3 * 32);
    }
}

TEST(GranularChunksIndexTest, OnlyChangedChunksRewrittenAndRemovalsPropagate) {
    auto adapter = std::make_shared<GranularMemIndexAdapter>();
    CacheIndex idx(adapter);
    idx.put(makeComposite("vidY", 5, 16));
    idx.persist();
    ASSERT_EQ(adapter->putChunkCalls, 5);  // initial: all five written

    // Mutate one chunk, add one, drop one - then flush again.
    auto e = idx.get("vidY").value();
    e.chunks["seg2"].accessCount = 99;           // changed
    ChunkMeta add; add.offset = 80; add.length = 16; add.createdAt = 2000;
    e.chunks["seg5"] = add;                       // added
    e.chunks.erase("seg0");                       // removed
    e.cachedBytes = 5 * 16;                        // -16 +16
    idx.put(e);
    idx.persist();

    // Only the changed + added chunk rows are rewritten (not all five again).
    EXPECT_EQ(adapter->putChunkCalls, 5 + 2);
    EXPECT_EQ(adapter->removeChunkCalls, 1);
    EXPECT_FALSE(adapter->chunks.count(GranularMemIndexAdapter::ck("vidY", "seg0")));
    EXPECT_TRUE(adapter->chunks.count(GranularMemIndexAdapter::ck("vidY", "seg5")));

    // Removing the parent drops all of its chunk rows.
    idx.remove("vidY");
    idx.persist();
    EXPECT_EQ(adapter->chunks.size(), 0u);
}

#ifdef MEDIACACHE_SQLITE_EXAMPLE

// ─── Example SQLite adapters via the factory directly ───────────────────────

class SqliteAdapterDirectTest : public ::testing::Test {
protected:
    fs::path tmp;
    void SetUp() override {
        // The example's __attribute__((constructor)) already registered "sqlite".
        tmp = makeTmpDir("sqlite_direct");
    }
    void TearDown() override { fs::remove_all(tmp); }
};

TEST_F(SqliteAdapterDirectTest, IndexRoundTrip) {
    ScalarConfig cfg;
    cfg["basePath"] = tmp.string();
    auto idx = createIndexAdapterFromFactory("sqlite", cfg);
    ASSERT_NE(idx, nullptr);

    idx->putEntry("k1", R"({"cacheKey":"k1","v":1})");
    idx->putEntry("k2", R"({"cacheKey":"k2","v":2})");
    auto r1 = idx->getEntry("k1");
    ASSERT_TRUE(r1.has_value());
    EXPECT_NE(r1->find("\"v\":1"), std::string::npos);

    int seen = 0;
    idx->iterate([&](std::string_view k, std::string_view) { (void)k; ++seen; });
    EXPECT_EQ(seen, 2);

    idx->removeEntry("k1");
    EXPECT_FALSE(idx->getEntry("k1").has_value());

    idx->putMeta(R"({"lastActiveAt":123})");
    auto m = idx->getMeta();
    ASSERT_TRUE(m.has_value());
    EXPECT_NE(m->find("123"), std::string::npos);

    EXPECT_TRUE(idx->caps().atomic);
}

TEST_F(SqliteAdapterDirectTest, Tier2ChunkRows) {
    ScalarConfig cfg;
    cfg["basePath"] = tmp.string();
    auto idx = createIndexAdapterFromFactory("sqlite", cfg);
    ASSERT_NE(idx, nullptr);
    EXPECT_TRUE(idx->caps().granularChunks);  // the example advertises tier-2

    idx->putChunk("vid", "seg0", R"({"o":0,"l":10})");
    idx->putChunk("vid", "seg1", R"({"o":10,"l":20})");
    idx->putChunk("other", "segA", R"({"o":0,"l":5})");

    auto countChunks = [&]() {
        int n = 0;
        idx->iterateChunks([&](std::string_view, std::string_view, std::string_view) { ++n; });
        return n;
    };
    EXPECT_EQ(countChunks(), 3);

    // Upsert replaces, doesn't duplicate (PRIMARY KEY(parent,id)).
    idx->putChunk("vid", "seg0", R"({"o":0,"l":99})");
    EXPECT_EQ(countChunks(), 3);

    idx->removeChunk("vid", "seg0");
    EXPECT_EQ(countChunks(), 2);

    idx->removeChunks("vid");   // drops the rest of vid's chunks, leaves "other"
    EXPECT_EQ(countChunks(), 1);
}

TEST_F(SqliteAdapterDirectTest, StorageRoundTripSparseAndSegments) {
    ScalarConfig cfg;
    cfg["basePath"] = tmp.string();
    auto st = createStorageAdapterFromFactory("sqlite", cfg);
    ASSERT_NE(st, nullptr);

    // Sparse-style key with a gap (zero-extension) then an overwrite.
    std::vector<uint8_t> a = {1, 2, 3, 4};
    st->writeAt("vid", 0, a.data(), a.size());
    std::vector<uint8_t> b = {9, 9};
    st->writeAt("vid", 8, b.data(), b.size());  // gap [4,8) zero-filled
    EXPECT_EQ(st->size("vid"), 10);

    uint8_t buf[10] = {0};
    EXPECT_EQ(st->readAt("vid", 0, 10, buf), 10);
    EXPECT_EQ(buf[0], 1);
    EXPECT_EQ(buf[3], 4);
    EXPECT_EQ(buf[4], 0);  // gap
    EXPECT_EQ(buf[8], 9);

    // Segmented-style physical keys are just independent rows.
    std::vector<uint8_t> s0 = {7, 7, 7};
    st->writeAt("vid#seg0", 0, s0.data(), s0.size());
    EXPECT_EQ(st->size("vid#seg0"), 3);

    EXPECT_EQ(st->totalBytes(), 13);  // 10 + 3

    st->remove("vid");
    EXPECT_EQ(st->size("vid"), -1);
    EXPECT_EQ(st->readAt("vid", 0, 4, buf), -1);
    EXPECT_EQ(st->totalBytes(), 3);

    EXPECT_FALSE(st->caps().mmap);
}

// ─── End-to-end MediaCache on SQLite (both surfaces) ─────────────────────────

// End-to-end: a download caches its bytes + index record through the SQLite
// backends, both survive a process restart, and the index is loaded back from
// the SQLite file on reopen. Storage durability is asserted by reading the
// bytes straight back out of the persisted data.sqlite (independent of the
// separate, pre-existing coverage-rehydration-on-restart path, which behaves
// identically on the filesystem default).
TEST(SqliteMediaCacheTest, GetCachesThroughSqliteAndPersists) {
    auto tmp = makeTmpDir("sqlite_e2e");
    auto http = std::make_shared<MockPlatformHttp>();

    std::string url = "https://cdn.example.com/movie.bin";
    std::vector<uint8_t> body = {11, 22, 33, 44, 55, 66, 77, 88};
    {
        HttpResponse resp;
        resp.statusCode = 200;
        resp.body = body;
        resp.headers["content-length"] = std::to_string(body.size());
        http->setResponse(url, resp);
    }

    auto makeConfig = [&]() {
        MediaCacheConfig config;
        config.basePath = tmp.string();
        config.http = http;
        config.indexAdapterType = "sqlite";
        config.storageAdapterType = "sqlite";
        return config;
    };

    std::string cacheKey;
    {
        auto cache = std::make_unique<MediaCache>(makeConfig());
        auto r = cache->get(url);  // downloads through the mock + caches via SQLite
        ASSERT_TRUE(r.error.empty()) << r.error;
        cacheKey = r.cacheKey;
        ASSERT_TRUE(cache->has(cacheKey));
        auto bytes = cache->readBlocking(cacheKey, 0, 8, std::chrono::milliseconds(2000));
        ASSERT_TRUE(bytes.has_value());
        ASSERT_EQ(bytes->size(), 8u);
        EXPECT_EQ((*bytes)[0], 11);
        EXPECT_EQ((*bytes)[7], 88);
        cache.reset();  // flush index + close DBs
    }

    // The on-disk SQLite files must exist after a clean shutdown.
    EXPECT_TRUE(fs::exists(tmp / "index.sqlite"));
    EXPECT_TRUE(fs::exists(tmp / "data.sqlite"));

    // Index durability: the entry record is loaded back from index.sqlite.
    {
        auto cache = std::make_unique<MediaCache>(makeConfig());
        EXPECT_TRUE(cache->has(cacheKey));
        auto meta = cache->getMetadata(cacheKey);
        ASSERT_TRUE(meta.has_value());
        EXPECT_EQ(meta->totalSize, 8);
    }

    // Storage durability: the bytes are still in data.sqlite (sparse key == the
    // cache key, written at offset 0 by the full-body download).
    {
        ScalarConfig cfg;
        cfg["basePath"] = tmp.string();
        auto st = createStorageAdapterFromFactory("sqlite", cfg);
        ASSERT_NE(st, nullptr);
        EXPECT_EQ(st->size(cacheKey), 8);
        uint8_t buf[8] = {0};
        EXPECT_EQ(st->readAt(cacheKey, 0, 8, buf), 8);
        EXPECT_EQ(buf[0], 11);
        EXPECT_EQ(buf[7], 88);
    }

    fs::remove_all(tmp);
}

// ─── C ABI: select SQLite by type name + JSON scalar config ─────────────────

TEST(SqliteCapiTest, CreateWithSqliteAdaptersAndRoundTrip) {
    auto tmp = makeTmpDir("sqlite_capi");
    mc_config_t cfg;
    std::memset(&cfg, 0, sizeof(cfg));
    std::string base = tmp.string();
    cfg.base_path = base.c_str();
    cfg.ttl = MC_TTL_UNSET;
    cfg.index_adapter_type = "sqlite";
    cfg.storage_adapter_type = "sqlite";
    cfg.storage_adapter_config_json = "{\"someParam\":1}";  // flattened, ignored by sqlite

    mc_cache_t cache = mc_create(&cfg);
    ASSERT_NE(cache, nullptr);

    std::vector<uint8_t> data(64);
    for (size_t i = 0; i < data.size(); ++i) data[i] = static_cast<uint8_t>(i);
    mc_composite_write_member(cache, "vid", "seg0", data.data(),
                              static_cast<int64_t>(data.size()), MC_TTL_UNSET);
    EXPECT_EQ(mc_composite_has_member(cache, "vid", "seg0"), 1);

    std::vector<uint8_t> buf(64);
    int n = mc_composite_read_member(cache, "vid", "seg0", buf.data(), buf.size());
    ASSERT_EQ(n, 64);
    EXPECT_EQ(buf, data);

    mc_destroy(cache);
    EXPECT_TRUE(fs::exists(tmp / "index.sqlite"));
    EXPECT_TRUE(fs::exists(tmp / "data.sqlite"));
    fs::remove_all(tmp);
}

TEST(SqliteCapiTest, UnknownAdapterTypeReturnsNull) {
    auto tmp = makeTmpDir("capi_unknown");
    mc_config_t cfg;
    std::memset(&cfg, 0, sizeof(cfg));
    std::string base = tmp.string();
    cfg.base_path = base.c_str();
    cfg.ttl = MC_TTL_UNSET;
    cfg.index_adapter_type = "definitely-not-registered";
    EXPECT_EQ(mc_create(&cfg), nullptr);
    EXPECT_STREQ(mc_last_error_code(), MC_ERROR_CONFIG_ERROR);
    fs::remove_all(tmp);
}

#endif  // MEDIACACHE_SQLITE_EXAMPLE
