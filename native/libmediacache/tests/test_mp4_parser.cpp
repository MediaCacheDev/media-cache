#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/mp4_parser.h>
#include <cstring>
#include <vector>

using namespace mediacache;

// Helpers to build synthetic MP4 box data

static void writeU32BE(std::vector<uint8_t>& buf, uint32_t val) {
    buf.push_back(static_cast<uint8_t>((val >> 24) & 0xFF));
    buf.push_back(static_cast<uint8_t>((val >> 16) & 0xFF));
    buf.push_back(static_cast<uint8_t>((val >> 8) & 0xFF));
    buf.push_back(static_cast<uint8_t>(val & 0xFF));
}

static void writeU64BE(std::vector<uint8_t>& buf, uint64_t val) {
    writeU32BE(buf, static_cast<uint32_t>(val >> 32));
    writeU32BE(buf, static_cast<uint32_t>(val & 0xFFFFFFFF));
}

static void writeType(std::vector<uint8_t>& buf, const char* type) {
    for (int i = 0; i < 4; i++) buf.push_back(static_cast<uint8_t>(type[i]));
}

static void writeBox(std::vector<uint8_t>& buf, const char* type, size_t payloadSize) {
    writeU32BE(buf, static_cast<uint32_t>(payloadSize + 8));
    writeType(buf, type);
    buf.resize(buf.size() + payloadSize, 0);
}

static void writeBoxWithContent(std::vector<uint8_t>& buf, const char* type,
                                const std::vector<uint8_t>& content) {
    writeU32BE(buf, static_cast<uint32_t>(content.size() + 8));
    writeType(buf, type);
    buf.insert(buf.end(), content.begin(), content.end());
}

// --- detectLayout tests ---

TEST(Mp4ParserTest, DetectLayoutFtypMoovMdat) {
    std::vector<uint8_t> data;
    writeBox(data, "ftyp", 4);
    writeBox(data, "moov", 16);
    writeBox(data, "mdat", 100);

    auto layout = detectLayout(data.data(), data.size());
    ASSERT_EQ(layout.boxes.size(), 3u);
    EXPECT_EQ(layout.boxes[0].type, "ftyp");
    EXPECT_EQ(layout.boxes[1].type, "moov");
    EXPECT_EQ(layout.boxes[2].type, "mdat");
    EXPECT_TRUE(layout.ftyp.has_value());
    EXPECT_TRUE(layout.moov.has_value());
    EXPECT_TRUE(layout.mdat.has_value());
    EXPECT_TRUE(layout.moovFirst);
}

TEST(Mp4ParserTest, DetectLayoutFtypMdatMoov) {
    std::vector<uint8_t> data;
    writeBox(data, "ftyp", 4);
    writeBox(data, "mdat", 100);
    writeBox(data, "moov", 16);

    auto layout = detectLayout(data.data(), data.size());
    ASSERT_EQ(layout.boxes.size(), 3u);
    EXPECT_FALSE(layout.moovFirst);
}

TEST(Mp4ParserTest, DetectLayoutExtendedBoxSize) {
    std::vector<uint8_t> data;
    // Extended size box: size32 = 1, then 8-byte extended size
    writeU32BE(data, 1);
    writeType(data, "mdat");
    writeU64BE(data, 24); // total box size = 24 (16 header + 8 payload)
    data.resize(24, 0);

    auto layout = detectLayout(data.data(), data.size());
    ASSERT_EQ(layout.boxes.size(), 1u);
    EXPECT_EQ(layout.boxes[0].type, "mdat");
    EXPECT_EQ(layout.boxes[0].size, 24);
}

TEST(Mp4ParserTest, IsFastStartPositive) {
    std::vector<uint8_t> data;
    writeBox(data, "ftyp", 4);
    writeBox(data, "moov", 16);
    writeBox(data, "mdat", 100);
    EXPECT_TRUE(isFastStart(data.data(), data.size()));
}

TEST(Mp4ParserTest, IsFastStartNegative) {
    std::vector<uint8_t> data;
    writeBox(data, "ftyp", 4);
    writeBox(data, "mdat", 100);
    writeBox(data, "moov", 16);
    EXPECT_FALSE(isFastStart(data.data(), data.size()));
}

TEST(Mp4ParserTest, EmptyDataReturnsEmptyLayout) {
    auto layout = detectLayout(nullptr, 0);
    EXPECT_TRUE(layout.boxes.empty());
    EXPECT_FALSE(layout.ftyp.has_value());
    EXPECT_FALSE(layout.moov.has_value());
    EXPECT_FALSE(layout.mdat.has_value());
}

TEST(Mp4ParserTest, ShortDataReturnsEmptyLayout) {
    uint8_t data[4] = {0, 0, 0, 8};
    auto layout = detectLayout(data, 4);
    EXPECT_TRUE(layout.boxes.empty());
}

TEST(Mp4ParserTest, DetectLayoutBoxOffsets) {
    std::vector<uint8_t> data;
    writeBox(data, "ftyp", 4);   // offset 0, size 12
    writeBox(data, "free", 0);   // offset 12, size 8
    writeBox(data, "moov", 16);  // offset 20, size 24

    auto layout = detectLayout(data.data(), data.size());
    ASSERT_EQ(layout.boxes.size(), 3u);
    EXPECT_EQ(layout.boxes[0].offset, 0);
    EXPECT_EQ(layout.boxes[0].size, 12);
    EXPECT_EQ(layout.boxes[1].offset, 12);
    EXPECT_EQ(layout.boxes[1].size, 8);
    EXPECT_EQ(layout.boxes[2].offset, 20);
    EXPECT_EQ(layout.boxes[2].size, 24);
}

// --- parseMoov tests ---

static std::vector<uint8_t> buildFullBox(const char* type, uint8_t version,
                                          const std::vector<uint8_t>& content) {
    std::vector<uint8_t> box;
    uint32_t totalSize = 8 + 4 + static_cast<uint32_t>(content.size());
    writeU32BE(box, totalSize);
    writeType(box, type);
    box.push_back(version);
    box.push_back(0); box.push_back(0); box.push_back(0); // flags
    box.insert(box.end(), content.begin(), content.end());
    return box;
}

static std::vector<uint8_t> buildContainerBox(const char* type,
                                               const std::vector<std::vector<uint8_t>>& children) {
    std::vector<uint8_t> content;
    for (const auto& child : children) {
        content.insert(content.end(), child.begin(), child.end());
    }
    std::vector<uint8_t> box;
    writeU32BE(box, 8 + static_cast<uint32_t>(content.size()));
    writeType(box, type);
    box.insert(box.end(), content.begin(), content.end());
    return box;
}

TEST(Mp4ParserTest, ParseMoovMinimalTrack) {
    // Build mdhd v0: creation(4) + modification(4) + timescale(4) + duration(4)
    std::vector<uint8_t> mdhdContent;
    writeU32BE(mdhdContent, 0); // creation
    writeU32BE(mdhdContent, 0); // modification
    writeU32BE(mdhdContent, 1000); // timescale
    writeU32BE(mdhdContent, 5000); // duration (5 seconds)
    auto mdhd = buildFullBox("mdhd", 0, mdhdContent);

    // Build stsz: sample_size(4) + sample_count(4) + per-sample sizes
    std::vector<uint8_t> stszContent;
    writeU32BE(stszContent, 0); // sample_size = 0 (variable)
    writeU32BE(stszContent, 3); // sample_count = 3
    writeU32BE(stszContent, 1000); // sample 1 size
    writeU32BE(stszContent, 2000); // sample 2 size
    writeU32BE(stszContent, 1500); // sample 3 size
    auto stsz = buildFullBox("stsz", 0, stszContent);

    // Build stss: entry_count(4) + entries (sync samples, 1-based)
    std::vector<uint8_t> stssContent;
    writeU32BE(stssContent, 2); // 2 keyframes
    writeU32BE(stssContent, 1); // sample 1
    writeU32BE(stssContent, 3); // sample 3
    auto stss = buildFullBox("stss", 0, stssContent);

    // Build stco: entry_count(4) + chunk offsets
    std::vector<uint8_t> stcoContent;
    writeU32BE(stcoContent, 1); // 1 chunk
    writeU32BE(stcoContent, 48); // offset
    auto stco = buildFullBox("stco", 0, stcoContent);

    auto stbl = buildContainerBox("stbl", {stsz, stss, stco});
    auto minf = buildContainerBox("minf", {stbl});
    auto mdia = buildContainerBox("mdia", {mdhd, minf});
    auto trak = buildContainerBox("trak", {mdia});
    auto moov = buildContainerBox("moov", {trak});

    auto tracks = parseMoov(moov.data(), moov.size());
    ASSERT_EQ(tracks.size(), 1u);
    EXPECT_EQ(tracks[0].timescale, 1000);
    EXPECT_EQ(tracks[0].duration, 5000);
    EXPECT_EQ(tracks[0].sampleCount, 3);
    ASSERT_EQ(tracks[0].sampleSizes.size(), 3u);
    EXPECT_EQ(tracks[0].sampleSizes[0], 1000);
    EXPECT_EQ(tracks[0].sampleSizes[1], 2000);
    EXPECT_EQ(tracks[0].sampleSizes[2], 1500);
    ASSERT_EQ(tracks[0].keyframes.size(), 2u);
    EXPECT_EQ(tracks[0].keyframes[0].sampleIndex, 1);
    EXPECT_EQ(tracks[0].keyframes[1].sampleIndex, 3);
    ASSERT_EQ(tracks[0].chunkOffsets.size(), 1u);
    EXPECT_EQ(tracks[0].chunkOffsets[0], 48);
}

TEST(Mp4ParserTest, ParseMoovConstantSampleSize) {
    std::vector<uint8_t> mdhdContent;
    writeU32BE(mdhdContent, 0);
    writeU32BE(mdhdContent, 0);
    writeU32BE(mdhdContent, 44100);
    writeU32BE(mdhdContent, 88200);
    auto mdhd = buildFullBox("mdhd", 0, mdhdContent);

    // stsz with constant size
    std::vector<uint8_t> stszContent;
    writeU32BE(stszContent, 512); // constant sample size
    writeU32BE(stszContent, 4);   // 4 samples
    auto stsz = buildFullBox("stsz", 0, stszContent);

    auto stbl = buildContainerBox("stbl", {stsz});
    auto minf = buildContainerBox("minf", {stbl});
    auto mdia = buildContainerBox("mdia", {mdhd, minf});
    auto trak = buildContainerBox("trak", {mdia});
    auto moov = buildContainerBox("moov", {trak});

    auto tracks = parseMoov(moov.data(), moov.size());
    ASSERT_EQ(tracks.size(), 1u);
    EXPECT_EQ(tracks[0].sampleCount, 4);
    ASSERT_EQ(tracks[0].sampleSizes.size(), 4u);
    for (int s : tracks[0].sampleSizes) {
        EXPECT_EQ(s, 512);
    }
}

TEST(Mp4ParserTest, ParseMoovEmptyData) {
    auto tracks = parseMoov(nullptr, 0);
    EXPECT_TRUE(tracks.empty());
}

TEST(Mp4ParserTest, ParseMoovCo64) {
    std::vector<uint8_t> mdhdContent;
    writeU32BE(mdhdContent, 0);
    writeU32BE(mdhdContent, 0);
    writeU32BE(mdhdContent, 48000);
    writeU32BE(mdhdContent, 96000);
    auto mdhd = buildFullBox("mdhd", 0, mdhdContent);

    // co64 with 64-bit offsets
    std::vector<uint8_t> co64Content;
    writeU32BE(co64Content, 2);
    writeU64BE(co64Content, 0x100000000ULL); // > 4GB offset
    writeU64BE(co64Content, 0x200000000ULL);
    auto co64 = buildFullBox("co64", 0, co64Content);

    auto stbl = buildContainerBox("stbl", {co64});
    auto minf = buildContainerBox("minf", {stbl});
    auto mdia = buildContainerBox("mdia", {mdhd, minf});
    auto trak = buildContainerBox("trak", {mdia});
    auto moov = buildContainerBox("moov", {trak});

    auto tracks = parseMoov(moov.data(), moov.size());
    ASSERT_EQ(tracks.size(), 1u);
    ASSERT_EQ(tracks[0].chunkOffsets.size(), 2u);
    EXPECT_EQ(tracks[0].chunkOffsets[0], 0x100000000LL);
    EXPECT_EQ(tracks[0].chunkOffsets[1], 0x200000000LL);
}

// --- findNearestKeyframe tests ---

TEST(Mp4ParserTest, FindNearestKeyframeBasic) {
    Mp4TrackInfo track;
    track.timescale = 1000;
    track.duration = 10000;
    track.keyframes = {
        {1, 0.0, 0},
        {30, 1000.0, 50000},
        {60, 2000.0, 100000},
        {90, 3000.0, 150000},
    };

    auto kf = findNearestKeyframe({track}, 950.0);
    ASSERT_TRUE(kf.has_value());
    EXPECT_EQ(kf->sampleIndex, 30);

    kf = findNearestKeyframe({track}, 0.0);
    ASSERT_TRUE(kf.has_value());
    EXPECT_EQ(kf->sampleIndex, 1);

    kf = findNearestKeyframe({track}, 5000.0);
    ASSERT_TRUE(kf.has_value());
    EXPECT_EQ(kf->sampleIndex, 90);
}

TEST(Mp4ParserTest, FindNearestKeyframeEmptyTracks) {
    auto kf = findNearestKeyframe({}, 1000.0);
    EXPECT_FALSE(kf.has_value());
}

TEST(Mp4ParserTest, FindNearestKeyframeNoKeyframes) {
    Mp4TrackInfo track;
    track.timescale = 1000;
    auto kf = findNearestKeyframe({track}, 1000.0);
    EXPECT_FALSE(kf.has_value());
}

TEST(Mp4ParserTest, FindNearestKeyframeMidpoint) {
    Mp4TrackInfo track;
    track.keyframes = {
        {1, 0.0, 0},
        {2, 2000.0, 1000},
    };

    // Exactly at midpoint (1000ms), should pick the first one (dist 1000 == 1000)
    auto kf = findNearestKeyframe({track}, 1000.0);
    ASSERT_TRUE(kf.has_value());
    // Either is acceptable at exact midpoint; just verify it returns one
    EXPECT_TRUE(kf->sampleIndex == 1 || kf->sampleIndex == 2);
}
