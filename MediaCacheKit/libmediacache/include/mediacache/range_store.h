#pragma once
#include "range_map.h"
#include <string>
#include <optional>
#include <filesystem>
#include <unordered_map>
#include <mutex>
#include <cstdint>

namespace mediacache {

class MappedFile {
public:
    explicit MappedFile(const std::filesystem::path& path);
    ~MappedFile();

    MappedFile(const MappedFile&) = delete;
    MappedFile& operator=(const MappedFile&) = delete;
    MappedFile(MappedFile&& other) noexcept;
    MappedFile& operator=(MappedFile&& other) noexcept;

    const uint8_t* data() const;
    size_t size() const;
    bool valid() const { return addr_ != nullptr; }

private:
    void* addr_ = nullptr;
    size_t length_ = 0;
    int fd_ = -1;
};

class RangeStore {
public:
    explicit RangeStore(std::filesystem::path baseDir);

    void writeRange(const std::string& key, int64_t start, const uint8_t* data, size_t length);
    std::optional<std::vector<uint8_t>> readRange(const std::string& key, int64_t start, int64_t end);

    // Zero-copy read: copies from mmap directly into caller-provided buffer.
    // Returns bytes copied, or -1 if range not available.
    int readRangeInto(const std::string& key, int64_t start, int64_t end,
                      uint8_t* dest, size_t destSize);

    struct PartialRead {
        std::vector<uint8_t> data;
        std::vector<ByteRange> coveredRanges;
    };
    PartialRead readAvailable(const std::string& key, int64_t start, int64_t end);

    RangeMap getRangeMap(const std::string& key);
    std::vector<ByteRange> getMissing(const std::string& key, int64_t start, int64_t end);
    bool isComplete(const std::string& key, int64_t totalSize);
    int64_t getCachedBytes(const std::string& key);

    std::optional<std::filesystem::path> assembleFile(const std::string& key, int64_t totalSize);

    void deleteAll(const std::string& key);
    void deleteAllData();  // wipes every key's data from disk + memory
    void deleteRange(const std::string& key, int64_t start, int64_t end);

    void persistIndex(const std::string& key);
    void loadIndex(const std::string& key);

    std::filesystem::path getBaseDir() const { return baseDir_; }

    void setFilename(const std::string& key, const std::string& filename);
    std::string getFilename(const std::string& key) const;
    std::filesystem::path getFilePath(const std::string& key) const;

private:
    std::filesystem::path baseDir_;
    mutable std::mutex mutex_;
    std::unordered_map<std::string, RangeMap> indices_;
    std::unordered_map<std::string, std::string> filenames_;  // key -> actual filename

    std::string hashKey(const std::string& key) const;
    std::filesystem::path keyDir(const std::string& key) const;
    std::filesystem::path dataPath(const std::string& key) const;
    std::filesystem::path indexPath(const std::string& key) const;
};

}  // namespace mediacache
