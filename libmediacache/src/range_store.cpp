#include <mediacache/range_store.h>
#include <mediacache/cache_key.h>
#include <nlohmann/json.hpp>
#include <fstream>
#include <sstream>
#include <iomanip>
#include <algorithm>
#include <cstring>

#ifdef _WIN32
#include <windows.h>
#else
#include <sys/mman.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>
#endif

namespace mediacache {

// Iterative mkdir -p using POSIX — std::filesystem::create_directories can
// silently fail or report spurious errors on some Apple toolchains.
static bool mkdirs(const std::string& path) {
    if (path.empty() || path[0] != '/') return false;
    std::string built;
    built.reserve(path.size());
    for (size_t i = 0; i < path.size(); ++i) {
        built += path[i];
        if (path[i] == '/' || i == path.size() - 1) {
            struct stat st;
            if (::stat(built.c_str(), &st) == 0) {
                if (!S_ISDIR(st.st_mode)) return false;
                continue;
            }
            if (::mkdir(built.c_str(), 0755) != 0 && errno != EEXIST) return false;
        }
    }
    return true;
}

// --- MappedFile ---

#ifdef _WIN32

MappedFile::MappedFile(const std::filesystem::path& path) {}
MappedFile::~MappedFile() {}
MappedFile::MappedFile(MappedFile&& o) noexcept
    : addr_(o.addr_), length_(o.length_), fd_(o.fd_) {
    o.addr_ = nullptr; o.length_ = 0; o.fd_ = -1;
}
MappedFile& MappedFile::operator=(MappedFile&& o) noexcept {
    if (this != &o) { addr_ = o.addr_; length_ = o.length_; fd_ = o.fd_;
        o.addr_ = nullptr; o.length_ = 0; o.fd_ = -1; }
    return *this;
}
const uint8_t* MappedFile::data() const { return nullptr; }
size_t MappedFile::size() const { return 0; }

#else

MappedFile::MappedFile(const std::filesystem::path& path) {
    fd_ = ::open(path.c_str(), O_RDONLY);
    if (fd_ < 0) return;

    struct stat st;
    if (::fstat(fd_, &st) != 0 || st.st_size == 0) {
        ::close(fd_);
        fd_ = -1;
        return;
    }

    length_ = static_cast<size_t>(st.st_size);
    addr_ = ::mmap(nullptr, length_, PROT_READ, MAP_PRIVATE, fd_, 0);
    if (addr_ == MAP_FAILED) {
        addr_ = nullptr;
        length_ = 0;
        ::close(fd_);
        fd_ = -1;
    }
}

MappedFile::~MappedFile() {
    if (addr_) {
        ::munmap(addr_, length_);
    }
    if (fd_ >= 0) {
        ::close(fd_);
    }
}

MappedFile::MappedFile(MappedFile&& o) noexcept
    : addr_(o.addr_), length_(o.length_), fd_(o.fd_) {
    o.addr_ = nullptr;
    o.length_ = 0;
    o.fd_ = -1;
}

MappedFile& MappedFile::operator=(MappedFile&& o) noexcept {
    if (this != &o) {
        if (addr_) ::munmap(addr_, length_);
        if (fd_ >= 0) ::close(fd_);
        addr_ = o.addr_;
        length_ = o.length_;
        fd_ = o.fd_;
        o.addr_ = nullptr;
        o.length_ = 0;
        o.fd_ = -1;
    }
    return *this;
}

const uint8_t* MappedFile::data() const {
    return static_cast<const uint8_t*>(addr_);
}

size_t MappedFile::size() const {
    return length_;
}

#endif

// --- RangeStore ---

RangeStore::RangeStore(std::filesystem::path baseDir)
    : baseDir_(std::move(baseDir)) {
    mkdirs(baseDir_.string());
}

std::string RangeStore::hashKey(const std::string& key) const {
    uint64_t h = fnv1a64(key);
    std::ostringstream oss;
    oss << std::hex << std::setfill('0') << std::setw(16) << h;
    return oss.str();
}

std::filesystem::path RangeStore::keyDir(const std::string& key) const {
    return baseDir_ / hashKey(key);
}

std::filesystem::path RangeStore::dataPath(const std::string& key) const {
    auto it = filenames_.find(key);
    if (it != filenames_.end() && !it->second.empty()) {
        return keyDir(key) / it->second;
    }
    return keyDir(key) / "data.bin";
}

std::filesystem::path RangeStore::indexPath(const std::string& key) const {
    return keyDir(key) / "index.json";
}

void RangeStore::writeRange(const std::string& key, int64_t start,
                            const uint8_t* data, size_t length) {
    if (!data || length == 0) return;

    std::lock_guard<std::mutex> lock(mutex_);

    auto dir = keyDir(key);
    if (!mkdirs(dir.string())) return;

    auto path = dataPath(key);

    int fd = ::open(path.c_str(), O_WRONLY | O_CREAT, 0644);
    if (fd < 0) return;

    auto written = ::pwrite(fd, data, length, start);
    ::close(fd);
    if (written < 0 || static_cast<size_t>(written) != length) return;

    indices_[key].add(start, start + static_cast<int64_t>(length));
}

int64_t RangeStore::installFile(const std::string& key,
                                const std::filesystem::path& srcPath,
                                bool move) {
    std::error_code ec;

    // Reject sources that already live inside the cache tree — moving / copying
    // a file onto itself (or a sibling under the same key dir) would leave the
    // index pointing at a deleted/overwritten payload.
    auto absSrc = std::filesystem::weakly_canonical(srcPath, ec);
    if (ec) absSrc = srcPath;
    auto absBase = std::filesystem::weakly_canonical(baseDir_, ec);
    if (!ec) {
        auto baseStr = absBase.string();
        auto srcStr = absSrc.string();
        if (!baseStr.empty() && srcStr.rfind(baseStr, 0) == 0) {
            return -1;
        }
    }

    if (!std::filesystem::is_regular_file(srcPath, ec) || ec) return -1;
    auto fileSize = std::filesystem::file_size(srcPath, ec);
    if (ec) return -1;

    std::lock_guard<std::mutex> lock(mutex_);

    auto dir = keyDir(key);
    if (!mkdirs(dir.string())) return -1;

    auto destPath = dataPath(key);

    // Same-key replace: drop any prior payload + range index. We do this
    // unconditionally so a partial range from an earlier writeRange() can't
    // mask the freshly installed file's range coverage.
    std::filesystem::remove(destPath, ec);
    indices_.erase(key);

    if (move) {
        std::filesystem::rename(srcPath, destPath, ec);
        if (ec) {
            // EXDEV (cross-filesystem) is the common failure for rename(2);
            // fall back to copy + unlink so the caller still gets move semantics.
            ec.clear();
            std::filesystem::copy_file(srcPath, destPath,
                std::filesystem::copy_options::overwrite_existing, ec);
            if (ec) return -1;
            std::filesystem::remove(srcPath, ec);
            // Source-removal failure is non-fatal — the file is in the cache;
            // the caller may need to clean up the source separately, but the
            // put itself succeeded.
        }
    } else {
        std::filesystem::copy_file(srcPath, destPath,
            std::filesystem::copy_options::overwrite_existing, ec);
        if (ec) return -1;
    }

    indices_[key].add(0, static_cast<int64_t>(fileSize));
    return static_cast<int64_t>(fileSize);
}

std::optional<std::vector<uint8_t>> RangeStore::readRange(
    const std::string& key, int64_t start, int64_t end) {
    if (start >= end) return std::vector<uint8_t>{};

    std::lock_guard<std::mutex> lock(mutex_);

    auto it = indices_.find(key);
    if (it == indices_.end() || !it->second.contains(start, end))
        return std::nullopt;

    auto path = dataPath(key);
    MappedFile mf(path);
    if (!mf.valid()) return std::nullopt;

    int64_t len = end - start;
    if (static_cast<size_t>(start + len) > mf.size()) return std::nullopt;

    return std::vector<uint8_t>(mf.data() + start, mf.data() + start + len);
}

int RangeStore::readRangeInto(const std::string& key, int64_t start, int64_t end,
                              uint8_t* dest, size_t destSize) {
    if (start >= end || !dest) return -1;

    std::lock_guard<std::mutex> lock(mutex_);

    auto it = indices_.find(key);
    if (it == indices_.end() || !it->second.contains(start, end))
        return -1;

    auto path = dataPath(key);
    MappedFile mf(path);
    if (!mf.valid()) return -1;

    int64_t len = end - start;
    if (static_cast<size_t>(start + len) > mf.size()) return -1;

    size_t copyLen = std::min(static_cast<size_t>(len), destSize);
    std::memcpy(dest, mf.data() + start, copyLen);
    return static_cast<int>(copyLen);
}

RangeStore::PartialRead RangeStore::readAvailable(
    const std::string& key, int64_t start, int64_t end) {
    PartialRead result;
    if (start >= end) return result;

    std::lock_guard<std::mutex> lock(mutex_);

    auto it = indices_.find(key);
    if (it == indices_.end()) return result;

    auto allRanges = it->second.getAll();
    auto path = dataPath(key);
    MappedFile mf(path);
    if (!mf.valid()) return result;

    for (const auto& r : allRanges) {
        if (r.end <= start || r.start >= end) continue;

        int64_t overlapStart = std::max(r.start, start);
        int64_t overlapEnd = std::min(r.end, end);

        if (static_cast<size_t>(overlapEnd) > mf.size()) continue;

        result.data.insert(result.data.end(),
                           mf.data() + overlapStart,
                           mf.data() + overlapEnd);
        result.coveredRanges.push_back(ByteRange{overlapStart, overlapEnd});
    }

    return result;
}

RangeMap RangeStore::getRangeMap(const std::string& key) {
    std::lock_guard<std::mutex> lock(mutex_);
    return indices_[key];
}

std::vector<ByteRange> RangeStore::getMissing(
    const std::string& key, int64_t start, int64_t end) {
    std::lock_guard<std::mutex> lock(mutex_);
    return indices_[key].getMissing(start, end);
}

bool RangeStore::isComplete(const std::string& key, int64_t totalSize) {
    if (totalSize <= 0) return false;
    std::lock_guard<std::mutex> lock(mutex_);
    return indices_[key].contains(0, totalSize);
}

int64_t RangeStore::getCachedBytes(const std::string& key) {
    std::lock_guard<std::mutex> lock(mutex_);
    return indices_[key].getTotalBytes();
}

std::optional<std::filesystem::path> RangeStore::assembleFile(
    const std::string& key, int64_t totalSize) {
    std::lock_guard<std::mutex> lock(mutex_);

    if (totalSize <= 0) return std::nullopt;
    auto it = indices_.find(key);
    if (it == indices_.end() || !it->second.contains(0, totalSize))
        return std::nullopt;

    auto path = dataPath(key);
    if (!std::filesystem::exists(path)) return std::nullopt;

    return path;
}

void RangeStore::deleteAll(const std::string& key) {
    std::lock_guard<std::mutex> lock(mutex_);
    indices_.erase(key);
    filenames_.erase(key);
    auto dir = keyDir(key);
    std::filesystem::remove_all(dir);
}

void RangeStore::deleteAllData() {
    std::lock_guard<std::mutex> lock(mutex_);
    indices_.clear();
    filenames_.clear();
    for (auto& entry : std::filesystem::directory_iterator(baseDir_)) {
        std::filesystem::remove_all(entry.path());
    }
}

void RangeStore::deleteRange(const std::string& key, int64_t start, int64_t end) {
    if (start >= end) return;
    std::lock_guard<std::mutex> lock(mutex_);
    indices_[key].remove(start, end);
}

void RangeStore::setFilename(const std::string& key, const std::string& filename) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (filename.empty()) return;
    auto oldPath = dataPath(key);
    filenames_[key] = filename;
    auto newPath = dataPath(key);
    // Rename existing file if it exists and paths differ
    if (oldPath != newPath && std::filesystem::exists(oldPath)) {
        std::filesystem::rename(oldPath, newPath);
    }
}

std::string RangeStore::getFilename(const std::string& key) const {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = filenames_.find(key);
    if (it != filenames_.end()) return it->second;
    return "data.bin";
}

std::filesystem::path RangeStore::getFilePath(const std::string& key) const {
    std::lock_guard<std::mutex> lock(mutex_);
    return dataPath(key);
}

void RangeStore::persistIndex(const std::string& key) {
    std::lock_guard<std::mutex> lock(mutex_);

    mkdirs(keyDir(key).string());

    nlohmann::json j;
    j["key"] = key;
    j["ranges"] = nlohmann::json::parse(indices_[key].toJSON());
    auto fit = filenames_.find(key);
    if (fit != filenames_.end() && !fit->second.empty()) {
        j["filename"] = fit->second;
    }

    std::ofstream file(indexPath(key));
    file << j.dump(2);
}

void RangeStore::loadIndex(const std::string& key) {
    std::lock_guard<std::mutex> lock(mutex_);

    auto path = indexPath(key);
    if (!std::filesystem::exists(path)) return;

    std::ifstream file(path);
    std::string content((std::istreambuf_iterator<char>(file)),
                        std::istreambuf_iterator<char>());

    auto j = nlohmann::json::parse(content, nullptr, false);
    if (j.is_discarded()) return;

    if (j.contains("ranges")) {
        indices_[key] = RangeMap::fromJSON(j["ranges"].dump());
    }
    if (j.contains("filename")) {
        filenames_[key] = j["filename"].get<std::string>();
    }
}

}  // namespace mediacache
