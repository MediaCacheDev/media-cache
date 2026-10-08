// The tester-plugins "xor-fs" example: an encrypting storage adapter over the
// default filesystem layout. Bytes on disk are sealed, reads through the cache
// come back plain, and no plaintext file is ever handed out or left behind.
#include <gtest/gtest.h>
#include <mediacache/media_cache.h>
#include <mediacache/platform_http.h>

#include "xor_fs_adapter_example.h"

#include <chrono>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <memory>
#include <string>
#include <vector>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

std::vector<uint8_t> readFile(const fs::path& path) {
    std::ifstream f(path, std::ios::binary);
    return {std::istreambuf_iterator<char>(f), std::istreambuf_iterator<char>()};
}

class XorFsAdapterTest : public ::testing::Test {
protected:
    const std::string url = "https://cdn.example.com/secret.bin";
    std::vector<uint8_t> body;

    fs::path tmpDir;
    std::shared_ptr<MockPlatformHttp> http = std::make_shared<MockPlatformHttp>();
    std::unique_ptr<MediaCache> cache;

    void SetUp() override {
        for (int i = 0; i < 4096; ++i) body.push_back(static_cast<uint8_t>('a' + i % 26));
        tmpDir = fs::temp_directory_path() /
                 ("mc_xor_fs_" +
                  std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
        fs::create_directories(tmpDir);

        http->setRangeResponse(url, body);

        mc_xor_fs_example_reset_counters();
        open("");
    }

    void TearDown() override {
        cache.reset();
        fs::remove_all(tmpDir);
    }

    void open(const std::string& key) {
        cache.reset();
        MediaCacheConfig config;
        config.basePath = tmpDir.string();
        config.http = http;
        config.storageAdapterType = "xor-fs";
        if (!key.empty()) config.storageAdapterConfig["key"] = key;
        cache = std::make_unique<MediaCache>(config);
    }

    std::vector<fs::path> filesUnder(const fs::path& dir) {
        std::vector<fs::path> out;
        if (!fs::exists(dir)) return out;
        for (const auto& e : fs::recursive_directory_iterator(dir)) {
            if (e.is_regular_file()) out.push_back(e.path());
        }
        return out;
    }

    // The body sits sealed under `<basePath>/data`, and nowhere in the cache
    // is there a plaintext copy of it.
    void expectBodySealedOnDisk() {
        bool sealedCopy = false;
        for (const auto& path : filesUnder(tmpDir / "data")) {
            if (fs::file_size(path) == body.size()) sealedCopy = true;
        }
        EXPECT_TRUE(sealedCopy) << "no body-sized file under " << tmpDir / "data";
        for (const auto& path : filesUnder(tmpDir)) {
            EXPECT_NE(path.filename(), ".assembled") << path;
            EXPECT_NE(readFile(path), body) << "plaintext body at " << path;
        }
    }
};

}  // namespace

TEST_F(XorFsAdapterTest, FactoryIsRegisteredAndSelected) {
    EXPECT_EQ(mc_xor_fs_example_loaded(), 1);
    EXPECT_EQ(mc_xor_fs_example_created_count(), 1);
}

TEST_F(XorFsAdapterTest, StoredBytesAreSealedAndReadsComeBackPlain) {
    auto miss = cache->get(url);
    ASSERT_TRUE(miss.error.empty()) << miss.error;
    EXPECT_FALSE(miss.fromCache);
    EXPECT_TRUE(miss.uri.empty());

    auto hit = cache->get(url);
    ASSERT_TRUE(hit.error.empty()) << hit.error;
    EXPECT_TRUE(hit.fromCache);
    EXPECT_TRUE(hit.uri.empty());
    EXPECT_EQ(hit.sizeBytes, static_cast<int64_t>(body.size()));
    EXPECT_EQ(http->getRequestCount(url), 1);

    auto read = cache->readBlocking(hit.cacheKey, 0, static_cast<int64_t>(body.size()),
                                    std::chrono::milliseconds(100));
    ASSERT_TRUE(read.has_value());
    EXPECT_EQ(*read, body);
    EXPECT_FALSE(cache->mapFile(hit.cacheKey).has_value());
    expectBodySealedOnDisk();
}

TEST_F(XorFsAdapterTest, ReadsAtAnyOffsetDecryptWhatWritesAtAnyOffsetSealed) {
    GetOptions window;
    window.fromBytes = 1000;
    window.toBytes = 3001;
    auto ranged = cache->get(url, window);
    ASSERT_TRUE(ranged.error.empty()) << ranged.error;
    (void)cache->get(url);

    auto cacheKey = cache->get(url).cacheKey;
    auto slice = cache->readBlocking(cacheKey, 1501, 2777, std::chrono::milliseconds(100));
    ASSERT_TRUE(slice.has_value());
    EXPECT_EQ(*slice, std::vector<uint8_t>(body.begin() + 1501, body.begin() + 2777));
    expectBodySealedOnDisk();
}

TEST_F(XorFsAdapterTest, TheSameKeyReadsTheBodyAfterReopenAndAnotherKeyDoesNot) {
    auto cacheKey = cache->get(url).cacheKey;
    const auto size = static_cast<int64_t>(body.size());

    open("");
    auto sameKey = cache->readBlocking(cacheKey, 0, size, std::chrono::milliseconds(100));
    ASSERT_TRUE(sameKey.has_value());
    EXPECT_EQ(*sameKey, body);

    open("a different key");
    auto otherKey = cache->readBlocking(cacheKey, 0, size, std::chrono::milliseconds(100));
    ASSERT_TRUE(otherKey.has_value());
    EXPECT_NE(*otherKey, body);
}
