#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/media_cache.h>

using namespace mediacache;

namespace {

Mp4TrackInfo makeTrack(int64_t duration, int timescale) {
    Mp4TrackInfo t;
    t.duration = duration;
    t.timescale = timescale;
    return t;
}

}  // namespace

TEST(PrefetchSecondsResolver, ReturnsZeroWhenNoTracks) {
    std::vector<Mp4TrackInfo> tracks;
    EXPECT_EQ(resolvePrefetchSecondsToBytes(3, 1'000'000, tracks), 0);
}

TEST(PrefetchSecondsResolver, ReturnsZeroWhenTotalSizeNonPositive) {
    auto tracks = std::vector<Mp4TrackInfo>{makeTrack(30'000, 1000)};  // 30s
    EXPECT_EQ(resolvePrefetchSecondsToBytes(3, 0, tracks), 0);
    EXPECT_EQ(resolvePrefetchSecondsToBytes(3, -1, tracks), 0);
}

TEST(PrefetchSecondsResolver, ReturnsZeroWhenTrackDurationInvalid) {
    auto tracks = std::vector<Mp4TrackInfo>{makeTrack(0, 1000)};
    EXPECT_EQ(resolvePrefetchSecondsToBytes(3, 1'000'000, tracks), 0);
    tracks[0] = makeTrack(30'000, 0);
    EXPECT_EQ(resolvePrefetchSecondsToBytes(3, 1'000'000, tracks), 0);
}

TEST(PrefetchSecondsResolver, ReturnsZeroWhenSecondsNotPositive) {
    auto tracks = std::vector<Mp4TrackInfo>{makeTrack(30'000, 1000)};
    EXPECT_EQ(resolvePrefetchSecondsToBytes(0, 1'000'000, tracks), 0);
    EXPECT_EQ(resolvePrefetchSecondsToBytes(-5, 1'000'000, tracks), 0);
}

TEST(PrefetchSecondsResolver, ComputesLinearByteRatio) {
    // 30s video, 1MB total, 3s target → 10% → 100_000 bytes
    auto tracks = std::vector<Mp4TrackInfo>{makeTrack(30'000, 1000)};
    const int64_t bytes = resolvePrefetchSecondsToBytes(3, 1'000'000, tracks);
    EXPECT_EQ(bytes, 100'000);
}

TEST(PrefetchSecondsResolver, CapsAtTotalSizeWhenSecondsExceedDuration) {
    // 30s video, 1MB total, 60s target → cap at 1MB
    auto tracks = std::vector<Mp4TrackInfo>{makeTrack(30'000, 1000)};
    EXPECT_EQ(resolvePrefetchSecondsToBytes(60, 1'000'000, tracks), 1'000'000);
}

TEST(PrefetchSecondsResolver, CapsAtTotalSizeWhenSecondsEqualsDuration) {
    auto tracks = std::vector<Mp4TrackInfo>{makeTrack(30'000, 1000)};
    EXPECT_EQ(resolvePrefetchSecondsToBytes(30, 1'000'000, tracks), 1'000'000);
}

TEST(PrefetchSecondsResolver, UsesFirstTrackOnly) {
    // 30s first track, 60s second track - first wins
    auto tracks = std::vector<Mp4TrackInfo>{
        makeTrack(30'000, 1000),
        makeTrack(60'000, 1000),
    };
    // 3s of 30s = 10% = 100_000
    EXPECT_EQ(resolvePrefetchSecondsToBytes(3, 1'000'000, tracks), 100'000);
}

TEST(PrefetchSecondsResolver, HandlesNonIntegerRatioWithTruncation) {
    // 30s video, 1s target, 1_000_001 bytes total → 1/30 * 1_000_001 ≈ 33333.36 → trunc 33333
    auto tracks = std::vector<Mp4TrackInfo>{makeTrack(30'000, 1000)};
    EXPECT_EQ(resolvePrefetchSecondsToBytes(1, 1'000'001, tracks), 33333);
}
