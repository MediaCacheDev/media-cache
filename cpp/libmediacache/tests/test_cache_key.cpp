#include <gtest/gtest.h>
#include <cstdint>
#include <fstream>
#include <mediacache/cache_key.h>
#include <nlohmann/json.hpp>

using namespace mediacache;

// --- conformance/cache-keys.json, shared with the JS and Dart tests ---

TEST(CacheKey, MatchesTheSharedConformanceCases) {
    std::ifstream in(MC_CONFORMANCE_DIR "/cache-keys.json");
    ASSERT_TRUE(in.good()) << "missing " MC_CONFORMANCE_DIR "/cache-keys.json";
    auto cases = nlohmann::json::parse(in).at("cases");
    ASSERT_FALSE(cases.empty());
    for (const auto& c : cases) {
        auto url = c.at("url").get<std::string>();
        auto cacheKey = c.at("cacheKey").get<std::string>();
        auto cacheKeyWithoutQuery = c.value("cacheKeyWithoutQuery", cacheKey);
        EXPECT_EQ(normalizeUrl(url, true), cacheKey) << c.at("name").get<std::string>();
        EXPECT_EQ(normalizeUrl(url, false), cacheKeyWithoutQuery) << c.at("name").get<std::string>();
        EXPECT_EQ(normalizeUrl(cacheKey, true), cacheKey) << "not idempotent: " << c.at("name").get<std::string>();
    }
}

// --- normalizeUrl ---

TEST(CacheKey, StripsQueryParametersByDefault) {
    EXPECT_EQ(normalizeUrl("https://cdn.example.com/hero.jpg?token=abc123"),
              "https://cdn.example.com/hero.jpg");
}

TEST(CacheKey, StripsFragmentIdentifiers) {
    EXPECT_EQ(normalizeUrl("https://cdn.example.com/page.html#section"),
              "https://cdn.example.com/page.html");
}

TEST(CacheKey, PreservesPath) {
    EXPECT_EQ(normalizeUrl("https://cdn.example.com/images/photo.jpg"),
              "https://cdn.example.com/images/photo.jpg");
}

TEST(CacheKey, HandlesInvalidUrlsGracefully) {
    EXPECT_EQ(normalizeUrl("not-a-url"), "not-a-url");
}

TEST(CacheKey, IncludesQueryStringWhenOptedIn) {
    EXPECT_EQ(normalizeUrl("https://cdn.example.com/img.jpg?width=800&format=webp", true),
              "https://cdn.example.com/img.jpg?format=webp&width=800");
}

TEST(CacheKey, SortsQueryParametersForStability) {
    auto a = normalizeUrl("https://cdn.example.com/img.jpg?z=1&a=2", true);
    auto b = normalizeUrl("https://cdn.example.com/img.jpg?a=2&z=1", true);
    EXPECT_EQ(a, b);
}

TEST(CacheKey, StripsQueryAndFragment) {
    EXPECT_EQ(normalizeUrl("https://cdn.example.com/v.mp4?sig=abc#t=10"),
              "https://cdn.example.com/v.mp4");
}

TEST(CacheKey, HandlesUrlWithoutPath) {
    EXPECT_EQ(normalizeUrl("https://cdn.example.com"),
              "https://cdn.example.com/");
}

TEST(CacheKey, HandlesUrlWithPort) {
    EXPECT_EQ(normalizeUrl("https://cdn.example.com:8080/file.mp4?x=1"),
              "https://cdn.example.com:8080/file.mp4");
}

TEST(CacheKey, PreservesHttpScheme) {
    EXPECT_EQ(normalizeUrl("http://cdn.example.com/file.mp4"),
              "http://cdn.example.com/file.mp4");
}

TEST(CacheKey, EmptyQueryStringOmitsQuestionMark) {
    EXPECT_EQ(normalizeUrl("https://cdn.example.com/img.jpg?", true),
              "https://cdn.example.com/img.jpg");
}

TEST(CacheKey, DifferentQueryStringsProduceDifferentKeys) {
    auto key1 = normalizeUrl("https://cdn.example.com/list?page=1", true);
    auto key2 = normalizeUrl("https://cdn.example.com/list?page=2", true);
    EXPECT_NE(key1, key2);
}

TEST(CacheKey, SameUrlWithAndWithoutQueryAreDifferentWhenIncluded) {
    auto noQuery = normalizeUrl("https://cdn.example.com/img.jpg", true);
    auto withQuery = normalizeUrl("https://cdn.example.com/img.jpg?v=1", true);
    EXPECT_NE(noQuery, withQuery);
}

// --- fnv1a64 ---

TEST(CacheKey, Fnv1aDeterministic) {
    auto h1 = fnv1a64("https://example.com/test.mp4");
    auto h2 = fnv1a64("https://example.com/test.mp4");
    EXPECT_EQ(h1, h2);
}

TEST(CacheKey, Fnv1aDifferentInputsDifferentHashes) {
    auto h1 = fnv1a64("https://example.com/a.mp4");
    auto h2 = fnv1a64("https://example.com/b.mp4");
    EXPECT_NE(h1, h2);
}

TEST(CacheKey, Fnv1aEmptyString) {
    EXPECT_EQ(fnv1a64(""), 14695981039346656037ULL);
}

TEST(CacheKey, Fnv1aKnownValue) {
    // FNV-1a 64-bit hash of "foobar" is a well-known constant
    uint64_t h = fnv1a64("foobar");
    EXPECT_EQ(h, 0x85944171f73967e8ULL);
}
