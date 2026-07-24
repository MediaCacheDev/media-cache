#include <gtest/gtest.h>
#include <mediacache/hls_manager.h>
#include <cmath>

using namespace mediacache;

class HlsManagerTest : public ::testing::Test {
protected:
    HlsManager hls;
};

TEST_F(HlsManagerTest, ParseMasterPlaylist) {
    std::string m3u8 =
        "#EXTM3U\n"
        "#EXT-X-STREAM-INF:BANDWIDTH=1280000,RESOLUTION=1280x720,CODECS=\"avc1.64001f,mp4a.40.2\"\n"
        "720p.m3u8\n"
        "#EXT-X-STREAM-INF:BANDWIDTH=2560000,RESOLUTION=1920x1080,CODECS=\"avc1.640028,mp4a.40.2\"\n"
        "1080p.m3u8\n"
        "#EXT-X-STREAM-INF:BANDWIDTH=640000,RESOLUTION=640x360\n"
        "360p.m3u8\n";

    auto playlist = hls.parseManifest(m3u8, "https://cdn.example.com/stream/master.m3u8");
    EXPECT_EQ(playlist.type, HlsPlaylist::Master);
    ASSERT_EQ(playlist.variants.size(), 3u);

    EXPECT_EQ(playlist.variants[0].bandwidth, 1280000);
    EXPECT_EQ(playlist.variants[0].width, 1280);
    EXPECT_EQ(playlist.variants[0].height, 720);
    EXPECT_EQ(playlist.variants[0].codecs, "avc1.64001f,mp4a.40.2");
    EXPECT_EQ(playlist.variants[0].uri, "https://cdn.example.com/stream/720p.m3u8");

    EXPECT_EQ(playlist.variants[1].bandwidth, 2560000);
    EXPECT_EQ(playlist.variants[1].width, 1920);
    EXPECT_EQ(playlist.variants[1].height, 1080);
    EXPECT_EQ(playlist.variants[1].uri, "https://cdn.example.com/stream/1080p.m3u8");

    EXPECT_EQ(playlist.variants[2].bandwidth, 640000);
    EXPECT_EQ(playlist.variants[2].width, 640);
    EXPECT_EQ(playlist.variants[2].height, 360);
}

TEST_F(HlsManagerTest, ParseMediaPlaylist) {
    std::string m3u8 =
        "#EXTM3U\n"
        "#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-MEDIA-SEQUENCE:0\n"
        "#EXTINF:9.009,\n"
        "segment0.ts\n"
        "#EXTINF:9.009,\n"
        "segment1.ts\n"
        "#EXTINF:3.003,\n"
        "segment2.ts\n"
        "#EXT-X-ENDLIST\n";

    auto playlist = hls.parseManifest(m3u8, "https://cdn.example.com/vod/playlist.m3u8");
    EXPECT_EQ(playlist.type, HlsPlaylist::Media);
    EXPECT_FALSE(playlist.isLive);
    EXPECT_EQ(playlist.targetDuration, 10);
    EXPECT_EQ(playlist.mediaSequence, 0);
    ASSERT_EQ(playlist.segments.size(), 3u);

    EXPECT_EQ(playlist.segments[0].uri, "https://cdn.example.com/vod/segment0.ts");
    EXPECT_DOUBLE_EQ(playlist.segments[0].durationSeconds, 9.009);
    EXPECT_EQ(playlist.segments[0].sequenceNumber, 0);

    EXPECT_EQ(playlist.segments[1].uri, "https://cdn.example.com/vod/segment1.ts");
    EXPECT_EQ(playlist.segments[1].sequenceNumber, 1);

    EXPECT_EQ(playlist.segments[2].uri, "https://cdn.example.com/vod/segment2.ts");
    EXPECT_DOUBLE_EQ(playlist.segments[2].durationSeconds, 3.003);

    EXPECT_NEAR(playlist.totalDuration, 21.021, 0.001);
}

TEST_F(HlsManagerTest, ParseLivePlaylist) {
    std::string m3u8 =
        "#EXTM3U\n"
        "#EXT-X-TARGETDURATION:6\n"
        "#EXT-X-MEDIA-SEQUENCE:2680\n"
        "#EXTINF:5.5,\n"
        "https://live.example.com/seg2680.ts\n"
        "#EXTINF:5.5,\n"
        "https://live.example.com/seg2681.ts\n"
        "#EXTINF:5.5,\n"
        "https://live.example.com/seg2682.ts\n";

    auto playlist = hls.parseManifest(m3u8, "https://live.example.com/live.m3u8");
    EXPECT_TRUE(playlist.isLive);
    EXPECT_EQ(playlist.mediaSequence, 2680);
    ASSERT_EQ(playlist.segments.size(), 3u);
    EXPECT_EQ(playlist.segments[0].sequenceNumber, 2680);
    EXPECT_EQ(playlist.segments[1].sequenceNumber, 2681);
    EXPECT_EQ(playlist.segments[2].sequenceNumber, 2682);
    EXPECT_EQ(playlist.segments[0].uri, "https://live.example.com/seg2680.ts");
}

TEST_F(HlsManagerTest, ParsePlaylistWithByteRanges) {
    std::string m3u8 =
        "#EXTM3U\n"
        "#EXT-X-TARGETDURATION:10\n"
        "#EXTINF:10.0,\n"
        "#EXT-X-BYTERANGE:50000@0\n"
        "video.mp4\n"
        "#EXTINF:10.0,\n"
        "#EXT-X-BYTERANGE:60000@50000\n"
        "video.mp4\n"
        "#EXTINF:10.0,\n"
        "#EXT-X-BYTERANGE:55000\n"
        "video.mp4\n"
        "#EXT-X-ENDLIST\n";

    auto playlist = hls.parseManifest(m3u8, "https://cdn.example.com/video/playlist.m3u8");
    ASSERT_EQ(playlist.segments.size(), 3u);

    ASSERT_TRUE(playlist.segments[0].byteRange.has_value());
    EXPECT_EQ(playlist.segments[0].byteRange->first, 0);
    EXPECT_EQ(playlist.segments[0].byteRange->second, 50000);

    ASSERT_TRUE(playlist.segments[1].byteRange.has_value());
    EXPECT_EQ(playlist.segments[1].byteRange->first, 50000);
    EXPECT_EQ(playlist.segments[1].byteRange->second, 60000);

    // Third segment has no explicit offset — should continue from previous
    ASSERT_TRUE(playlist.segments[2].byteRange.has_value());
    EXPECT_EQ(playlist.segments[2].byteRange->first, 110000);
    EXPECT_EQ(playlist.segments[2].byteRange->second, 55000);
}

TEST_F(HlsManagerTest, ParsePlaylistWithEncryptionKeys) {
    std::string m3u8 =
        "#EXTM3U\n"
        "#EXT-X-TARGETDURATION:10\n"
        "#EXT-X-KEY:METHOD=AES-128,URI=\"keys/key1.bin\"\n"
        "#EXTINF:10.0,\n"
        "seg1.ts\n"
        "#EXTINF:10.0,\n"
        "seg2.ts\n"
        "#EXT-X-KEY:METHOD=NONE\n"
        "#EXTINF:10.0,\n"
        "seg3.ts\n"
        "#EXT-X-ENDLIST\n";

    auto playlist = hls.parseManifest(m3u8, "https://cdn.example.com/enc/playlist.m3u8");
    ASSERT_EQ(playlist.segments.size(), 3u);

    ASSERT_TRUE(playlist.segments[0].encryptionKeyUri.has_value());
    EXPECT_EQ(*playlist.segments[0].encryptionKeyUri, "https://cdn.example.com/enc/keys/key1.bin");

    ASSERT_TRUE(playlist.segments[1].encryptionKeyUri.has_value());
    EXPECT_EQ(*playlist.segments[1].encryptionKeyUri, "https://cdn.example.com/enc/keys/key1.bin");

    // After METHOD=NONE, encryption should be cleared
    EXPECT_FALSE(playlist.segments[2].encryptionKeyUri.has_value());
}

TEST_F(HlsManagerTest, GetSegmentUrls) {
    std::string m3u8 =
        "#EXTM3U\n"
        "#EXT-X-TARGETDURATION:10\n"
        "#EXTINF:10.0,\n"
        "seg1.ts\n"
        "#EXTINF:10.0,\n"
        "seg2.ts\n"
        "#EXTINF:10.0,\n"
        "seg3.ts\n"
        "#EXT-X-ENDLIST\n";

    auto playlist = hls.parseManifest(m3u8, "https://cdn.example.com/vod/playlist.m3u8");
    auto urls = hls.getSegmentUrls(playlist);
    ASSERT_EQ(urls.size(), 3u);
    EXPECT_EQ(urls[0], "https://cdn.example.com/vod/seg1.ts");
    EXPECT_EQ(urls[1], "https://cdn.example.com/vod/seg2.ts");
    EXPECT_EQ(urls[2], "https://cdn.example.com/vod/seg3.ts");
}

TEST_F(HlsManagerTest, RelativeUriResolution) {
    std::string m3u8 =
        "#EXTM3U\n"
        "#EXT-X-STREAM-INF:BANDWIDTH=500000\n"
        "../low/stream.m3u8\n"
        "#EXT-X-STREAM-INF:BANDWIDTH=1500000\n"
        "/absolute/high/stream.m3u8\n"
        "#EXT-X-STREAM-INF:BANDWIDTH=3000000\n"
        "https://other.cdn.com/ultra/stream.m3u8\n";

    auto playlist = hls.parseManifest(m3u8, "https://cdn.example.com/content/master.m3u8");
    ASSERT_EQ(playlist.variants.size(), 3u);
    EXPECT_EQ(playlist.variants[0].uri, "https://cdn.example.com/content/../low/stream.m3u8");
    EXPECT_EQ(playlist.variants[1].uri, "https://cdn.example.com/absolute/high/stream.m3u8");
    EXPECT_EQ(playlist.variants[2].uri, "https://other.cdn.com/ultra/stream.m3u8");
}

TEST_F(HlsManagerTest, EmptyManifest) {
    auto playlist = hls.parseManifest("", "https://example.com/playlist.m3u8");
    EXPECT_EQ(playlist.segments.size(), 0u);
    EXPECT_EQ(playlist.variants.size(), 0u);
}

TEST_F(HlsManagerTest, InvalidManifest) {
    auto playlist = hls.parseManifest("not a valid m3u8", "https://example.com/playlist.m3u8");
    EXPECT_EQ(playlist.segments.size(), 0u);
    EXPECT_EQ(playlist.variants.size(), 0u);
}

TEST_F(HlsManagerTest, MasterPlaylistWithAbsoluteVariantUris) {
    std::string m3u8 =
        "#EXTM3U\n"
        "#EXT-X-STREAM-INF:BANDWIDTH=800000\n"
        "https://different-cdn.example.com/720p/index.m3u8\n";

    auto playlist = hls.parseManifest(m3u8, "https://cdn.example.com/master.m3u8");
    ASSERT_EQ(playlist.variants.size(), 1u);
    EXPECT_EQ(playlist.variants[0].uri, "https://different-cdn.example.com/720p/index.m3u8");
}

TEST_F(HlsManagerTest, MediaSequenceAffectsSegmentNumbers) {
    std::string m3u8 =
        "#EXTM3U\n"
        "#EXT-X-TARGETDURATION:5\n"
        "#EXT-X-MEDIA-SEQUENCE:100\n"
        "#EXTINF:5.0,\n"
        "seg100.ts\n"
        "#EXTINF:5.0,\n"
        "seg101.ts\n"
        "#EXT-X-ENDLIST\n";

    auto playlist = hls.parseManifest(m3u8, "https://cdn.example.com/stream.m3u8");
    ASSERT_EQ(playlist.segments.size(), 2u);
    EXPECT_EQ(playlist.segments[0].sequenceNumber, 100);
    EXPECT_EQ(playlist.segments[1].sequenceNumber, 101);
}
