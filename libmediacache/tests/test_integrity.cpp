#include <gtest/gtest.h>
#include <mediacache/integrity.h>
#include <filesystem>
#include <fstream>

namespace fs = std::filesystem;
using namespace mediacache;

class IntegrityTest : public ::testing::Test {
protected:
    fs::path tmpDir;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() / "mc_integrity_test";
        fs::create_directories(tmpDir);
    }

    void TearDown() override {
        fs::remove_all(tmpDir);
    }

    fs::path writeFile(const std::string& name, const std::vector<uint8_t>& data) {
        auto path = tmpDir / name;
        std::ofstream out(path, std::ios::binary);
        out.write(reinterpret_cast<const char*>(data.data()), data.size());
        return path;
    }

    fs::path writeFile(const std::string& name, const std::string& content) {
        auto path = tmpDir / name;
        std::ofstream out(path, std::ios::binary);
        out.write(content.data(), content.size());
        return path;
    }
};

// --- SHA-256 ---

TEST_F(IntegrityTest, Sha256EmptyInput) {
    auto hash = sha256(nullptr, 0);
    EXPECT_EQ(hash.size(), 32u);
    // SHA-256 of empty input is e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
    EXPECT_EQ(hash[0], 0xe3);
    EXPECT_EQ(hash[1], 0xb0);
    EXPECT_EQ(hash[31], 0x55);
}

TEST_F(IntegrityTest, Sha256KnownInput) {
    // SHA-256("hello") = 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
    std::string input = "hello";
    auto hash = sha256(reinterpret_cast<const uint8_t*>(input.data()), input.size());
    EXPECT_EQ(hash.size(), 32u);
    EXPECT_EQ(hash[0], 0x2c);
    EXPECT_EQ(hash[1], 0xf2);
}

TEST_F(IntegrityTest, Sha256FileMatchesBuffer) {
    std::string content = "test file content for sha256";
    auto path = writeFile("test.bin", content);

    auto bufHash = sha256(reinterpret_cast<const uint8_t*>(content.data()), content.size());
    auto fileHash = sha256File(path.string());

    EXPECT_EQ(bufHash, fileHash);
}

TEST_F(IntegrityTest, Sha256FileNonExistent) {
    auto hash = sha256File("/nonexistent/path/file.bin");
    EXPECT_TRUE(hash.empty());
}

// --- Base64 ---

TEST_F(IntegrityTest, Base64EncodeEmpty) {
    EXPECT_EQ(base64Encode({}), "");
}

TEST_F(IntegrityTest, Base64EncodeKnown) {
    // base64("hello") = "aGVsbG8="
    std::vector<uint8_t> data = {'h', 'e', 'l', 'l', 'o'};
    EXPECT_EQ(base64Encode(data), "aGVsbG8=");
}

TEST_F(IntegrityTest, Base64EncodeSingleByte) {
    std::vector<uint8_t> data = {'A'};
    EXPECT_EQ(base64Encode(data), "QQ==");
}

TEST_F(IntegrityTest, Base64EncodeTwoBytes) {
    std::vector<uint8_t> data = {'A', 'B'};
    EXPECT_EQ(base64Encode(data), "QUI=");
}

// --- verifyIntegrity ---

TEST_F(IntegrityTest, EmptySriAlwaysPasses) {
    auto path = writeFile("any.bin", "whatever content");
    EXPECT_TRUE(verifyIntegrity(path.string(), ""));
}

TEST_F(IntegrityTest, CorrectSriPasses) {
    std::string content = "hello";
    auto path = writeFile("hello.bin", content);

    // Compute the correct SRI
    auto hash = sha256(reinterpret_cast<const uint8_t*>(content.data()), content.size());
    std::string sri = "sha256-" + base64Encode(hash);

    EXPECT_TRUE(verifyIntegrity(path.string(), sri));
}

TEST_F(IntegrityTest, WrongSriFails) {
    auto path = writeFile("data.bin", "some data");
    EXPECT_FALSE(verifyIntegrity(path.string(), "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="));
}

TEST_F(IntegrityTest, UnknownAlgorithmFails) {
    auto path = writeFile("data.bin", "some data");
    EXPECT_FALSE(verifyIntegrity(path.string(), "md5-somehash"));
}

TEST_F(IntegrityTest, NonExistentFileFails) {
    EXPECT_FALSE(verifyIntegrity("/nonexistent/file.bin", "sha256-abc"));
}
