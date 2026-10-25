// A storage adapter that keeps no files (caps().mmap false - SQLite, an
// encrypting store) must never have its bytes copied out to disk. A get()
// result then has no path; the bytes are read through the cache by key, and
// plugin hooks see them through the context rather than a file.
#include <gtest/gtest.h>
#include <mediacache/cache_plugin.h>
#include <mediacache/media_cache.h>
#include <mediacache/platform_http.h>
#include <mediacache/storage_adapter.h>

#include <chrono>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

class MemoryStorageAdapter final : public IStorageAdapter {
public:
    void writeAt(std::string_view cacheKey, int64_t off, const uint8_t* data, size_t n) override {
        std::lock_guard<std::mutex> lock(mutex_);
        auto& blob = blobs_[std::string(cacheKey)];
        if (blob.size() < static_cast<size_t>(off) + n) blob.resize(static_cast<size_t>(off) + n);
        std::copy(data, data + n, blob.begin() + off);
    }
    int64_t readAt(std::string_view cacheKey, int64_t off, int64_t len, uint8_t* dst) override {
        std::lock_guard<std::mutex> lock(mutex_);
        auto it = blobs_.find(std::string(cacheKey));
        if (it == blobs_.end() || off >= static_cast<int64_t>(it->second.size())) return -1;
        const int64_t n = std::min<int64_t>(len, static_cast<int64_t>(it->second.size()) - off);
        std::copy(it->second.begin() + off, it->second.begin() + off + n, dst);
        return n;
    }
    int64_t size(std::string_view cacheKey) override {
        std::lock_guard<std::mutex> lock(mutex_);
        auto it = blobs_.find(std::string(cacheKey));
        return it == blobs_.end() ? -1 : static_cast<int64_t>(it->second.size());
    }
    void remove(std::string_view cacheKey) override {
        std::lock_guard<std::mutex> lock(mutex_);
        blobs_.erase(std::string(cacheKey));
    }
    int64_t totalBytes() override {
        std::lock_guard<std::mutex> lock(mutex_);
        int64_t total = 0;
        for (const auto& [_, blob] : blobs_) total += static_cast<int64_t>(blob.size());
        return total;
    }

private:
    std::mutex mutex_;
    std::map<std::string, std::vector<uint8_t>> blobs_;
};

std::shared_ptr<IStorageAdapter> createMemoryStorage(const ScalarConfig&) {
    return std::make_shared<MemoryStorageAdapter>();
}

struct SeenBody {
    std::string filePath;
    int64_t sizeBytes = -1;
    std::optional<std::vector<uint8_t>> bytes;
};

class BodyRecordingPlugin final : public CachePlugin {
public:
    std::string name() const override { return "body-recording"; }
    void cacheWillWrite(const PluginContext& ctx, const std::string& filePath) override {
        writes.push_back(see(ctx, filePath));
    }
    void cacheWillRead(const PluginContext& ctx, const std::string& filePath) override {
        reads.push_back(see(ctx, filePath));
    }
    std::vector<SeenBody> writes;
    std::vector<SeenBody> reads;

private:
    static SeenBody see(const PluginContext& ctx, const std::string& filePath) {
        return {filePath, ctx.sizeBytes, ctx.readRange ? ctx.readRange(0, ctx.sizeBytes) : std::nullopt};
    }
};

class FilelessStorageTest : public ::testing::Test {
protected:
    const std::string url = "https://cdn.example.com/secret.bin";
    const std::vector<uint8_t> body = {11, 22, 33, 44, 55, 66, 77, 88};

    fs::path tmpDir;
    std::shared_ptr<MockPlatformHttp> http = std::make_shared<MockPlatformHttp>();
    std::shared_ptr<BodyRecordingPlugin> plugin = std::make_shared<BodyRecordingPlugin>();
    std::unique_ptr<MediaCache> cache;

    void SetUp() override {
        registerStorageAdapterFactory("test-memory", createMemoryStorage);
        tmpDir = fs::temp_directory_path() /
                 ("mc_fileless_" +
                  std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
        fs::create_directories(tmpDir);

        HttpResponse resp;
        resp.statusCode = 200;
        resp.body = body;
        resp.headers["content-length"] = std::to_string(body.size());
        http->setResponse(url, resp);

        MediaCacheConfig config;
        config.basePath = tmpDir.string();
        config.http = http;
        config.storageAdapterType = "test-memory";
        config.plugins = {plugin};
        cache = std::make_unique<MediaCache>(config);
    }

    void TearDown() override {
        cache.reset();
        fs::remove_all(tmpDir);
    }

    // No file anywhere under the cache holds the body: nothing was copied out.
    void expectBodyNowhereOnDisk() {
        for (const auto& e : fs::recursive_directory_iterator(tmpDir)) {
            EXPECT_NE(e.path().filename(), ".assembled") << e.path();
            if (!e.is_regular_file()) continue;
            std::ifstream f(e.path(), std::ios::binary);
            std::vector<uint8_t> contents((std::istreambuf_iterator<char>(f)),
                                          std::istreambuf_iterator<char>());
            EXPECT_NE(contents, body) << "body copied to " << e.path();
        }
    }
};

}  // namespace

TEST_F(FilelessStorageTest, WholeFileGetHasNoPathAndReadsThroughTheAdapter) {
    auto miss = cache->get(url);
    ASSERT_TRUE(miss.error.empty()) << miss.error;
    EXPECT_FALSE(miss.fromCache);
    EXPECT_TRUE(miss.uri.empty());
    EXPECT_EQ(miss.sizeBytes, 8);

    auto hit = cache->get(url);
    ASSERT_TRUE(hit.error.empty()) << hit.error;
    EXPECT_TRUE(hit.fromCache);
    EXPECT_TRUE(hit.uri.empty());
    EXPECT_EQ(hit.sizeBytes, 8);
    EXPECT_EQ(http->getRequestCount(url), 1);

    auto read = cache->readBlocking(hit.cacheKey, 0, 8, std::chrono::milliseconds(100));
    ASSERT_TRUE(read.has_value());
    EXPECT_EQ(*read, body);
    EXPECT_FALSE(cache->mapFile(hit.cacheKey).has_value());
    expectBodyNowhereOnDisk();
}

TEST_F(FilelessStorageTest, PluginHooksSeeTheBodyWithoutAFile) {
    (void)cache->get(url);
    (void)cache->get(url);

    ASSERT_EQ(plugin->writes.size(), 1u);
    EXPECT_TRUE(plugin->writes[0].filePath.empty());
    EXPECT_EQ(plugin->writes[0].sizeBytes, 8);
    EXPECT_EQ(plugin->writes[0].bytes, body);

    ASSERT_EQ(plugin->reads.size(), 1u);
    EXPECT_TRUE(plugin->reads[0].filePath.empty());
    EXPECT_EQ(plugin->reads[0].sizeBytes, 8);
    EXPECT_EQ(plugin->reads[0].bytes, body);
}

TEST_F(FilelessStorageTest, ByteRangeGetHasNoPath) {
    (void)cache->get(url);

    GetOptions window;
    window.fromBytes = 2;
    window.toBytes = 6;
    auto r = cache->get(url, window);
    ASSERT_TRUE(r.error.empty()) << r.error;
    EXPECT_TRUE(r.fromCache);
    EXPECT_TRUE(r.uri.empty());
    EXPECT_EQ(r.sizeBytes, 4);

    auto read = cache->readBlocking(r.cacheKey, 2, 6, std::chrono::milliseconds(100));
    ASSERT_TRUE(read.has_value());
    EXPECT_EQ(*read, std::vector<uint8_t>(body.begin() + 2, body.begin() + 6));
    expectBodyNowhereOnDisk();
}
