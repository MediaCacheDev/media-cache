#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/signed_url.h>
#include <chrono>
#include <ctime>

using namespace mediacache;

// ── parseSignedUrlExpiry ─────────────────────────────────────────

TEST(ParseSignedUrlExpiry, AwsS3) {
    std::string url =
        "https://bucket.s3.amazonaws.com/file.jpg"
        "?X-Amz-Date=20231215T120000Z&X-Amz-Expires=3600&X-Amz-Signature=abc";

    int64_t expiry = parseSignedUrlExpiry(url);

    struct tm t = {};
    t.tm_year = 2023 - 1900; t.tm_mon = 11; t.tm_mday = 15;
    t.tm_hour = 12; t.tm_min = 0; t.tm_sec = 0;
    int64_t expected = static_cast<int64_t>(timegm(&t)) * 1000 + 3600 * 1000;

    EXPECT_EQ(expiry, expected);
}

TEST(ParseSignedUrlExpiry, GoogleCloudStorage) {
    std::string url =
        "https://storage.googleapis.com/bucket/file.jpg"
        "?X-Goog-Date=20231215T120000Z&X-Goog-Expires=7200";

    int64_t expiry = parseSignedUrlExpiry(url);

    struct tm t = {};
    t.tm_year = 2023 - 1900; t.tm_mon = 11; t.tm_mday = 15;
    t.tm_hour = 12; t.tm_min = 0; t.tm_sec = 0;
    int64_t expected = static_cast<int64_t>(timegm(&t)) * 1000 + 7200 * 1000;

    EXPECT_EQ(expiry, expected);
}

TEST(ParseSignedUrlExpiry, AzureSasToken) {
    std::string url =
        "https://account.blob.core.windows.net/container/file.jpg"
        "?se=2023-12-15T13:00:00Z&sig=abc";

    int64_t expiry = parseSignedUrlExpiry(url);

    struct tm t = {};
    t.tm_year = 2023 - 1900; t.tm_mon = 11; t.tm_mday = 15;
    t.tm_hour = 13; t.tm_min = 0; t.tm_sec = 0;
    int64_t expected = static_cast<int64_t>(timegm(&t)) * 1000;

    EXPECT_EQ(expiry, expected);
}

TEST(ParseSignedUrlExpiry, CloudflareGenericExp) {
    std::string url = "https://cdn.example.com/file.jpg?exp=1702648800";
    int64_t expiry = parseSignedUrlExpiry(url);
    EXPECT_EQ(expiry, 1702648800LL * 1000);
}

TEST(ParseSignedUrlExpiry, NoExpiryInfo) {
    EXPECT_EQ(parseSignedUrlExpiry("https://cdn.example.com/file.jpg"), 0);
}

TEST(ParseSignedUrlExpiry, NoQueryString) {
    EXPECT_EQ(parseSignedUrlExpiry("https://cdn.example.com/path/to/file"), 0);
}

TEST(ParseSignedUrlExpiry, InvalidUrl) {
    EXPECT_EQ(parseSignedUrlExpiry("not-a-url"), 0);
}

// ── isSignedUrlExpired ───────────────────────────────────────────

static int64_t nowMs() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
}

TEST(IsSignedUrlExpired, ZeroMeansNotExpired) {
    EXPECT_FALSE(isSignedUrlExpired(0));
}

TEST(IsSignedUrlExpired, FarFuture) {
    EXPECT_FALSE(isSignedUrlExpired(nowMs() + 600'000));
}

TEST(IsSignedUrlExpired, InThePast) {
    EXPECT_TRUE(isSignedUrlExpired(nowMs() - 1000));
}

TEST(IsSignedUrlExpired, Within30sBuffer) {
    EXPECT_TRUE(isSignedUrlExpired(nowMs() + 15'000));
}

TEST(IsSignedUrlExpired, JustBeyond30sBuffer) {
    EXPECT_FALSE(isSignedUrlExpired(nowMs() + 60'000));
}

// ── normalizeSignedUrlResult ─────────────────────────────────────

TEST(NormalizeSignedUrlResult, PreservesExplicitExpiresAt) {
    SignedUrlResult input{"https://cdn.example.com/file.jpg", 999999};
    auto result = normalizeSignedUrlResult(input);
    EXPECT_EQ(result.url, "https://cdn.example.com/file.jpg");
    EXPECT_EQ(result.expiresAt, 999999);
}

TEST(NormalizeSignedUrlResult, AutoParsesFromAwsUrl) {
    std::string url =
        "https://bucket.s3.amazonaws.com/file.jpg"
        "?X-Amz-Date=20231215T120000Z&X-Amz-Expires=3600";

    SignedUrlResult input{url, 0};
    auto result = normalizeSignedUrlResult(input);

    struct tm t = {};
    t.tm_year = 2023 - 1900; t.tm_mon = 11; t.tm_mday = 15;
    t.tm_hour = 12; t.tm_min = 0; t.tm_sec = 0;
    int64_t expected = static_cast<int64_t>(timegm(&t)) * 1000 + 3600 * 1000;

    EXPECT_EQ(result.expiresAt, expected);
}

TEST(NormalizeSignedUrlResult, ExplicitTakesPriorityOverParsed) {
    std::string url =
        "https://bucket.s3.amazonaws.com/file.jpg"
        "?X-Amz-Date=20231215T120000Z&X-Amz-Expires=3600";

    SignedUrlResult input{url, 42};
    auto result = normalizeSignedUrlResult(input);
    EXPECT_EQ(result.expiresAt, 42);
}

TEST(NormalizeSignedUrlResult, PlainUrlWithoutParams) {
    SignedUrlResult input{"https://cdn.example.com/file.jpg", 0};
    auto result = normalizeSignedUrlResult(input);
    EXPECT_EQ(result.expiresAt, 0);
}
