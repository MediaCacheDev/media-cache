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

// Sanitise a single path segment so it is safe on every platform's
// filesystem. Mirrors the JS `sanitizeKeySegment` in
// `packages/media-cache/src/cache-key.ts` so the on-disk layout is
// byte-for-byte identical between the C++ engine and the JS Node adapter.
static std::string sanitizeSegment(const std::string& seg) {
    if (seg.empty()) return "_";
    std::string out;
    out.reserve(seg.size());
    for (unsigned char ch : seg) {
        // Windows reserved + POSIX null + DEL + control chars + path separators.
        bool reserved = ch == '<' || ch == '>' || ch == ':' || ch == '"' ||
                        ch == '|' || ch == '?' || ch == '*' || ch == '\\' ||
                        ch < 0x20 || ch == 0x7f;
        out.push_back(reserved ? '_' : static_cast<char>(ch));
    }
    if (out == "." || out == "..") out = "_";
    return out;
}

// Tokenise a cacheKey into mirror-layout path segments. Strips `http(s)://`
// and leading slashes, splits on `/`, sanitises each segment. Returned
// segments never include the filename — that is appended by the caller.
static std::vector<std::string> mirrorSegments(const std::string& key) {
    std::string stripped = key;
    auto eraseAfter = [&](const std::string& prefix) {
        if (stripped.size() >= prefix.size() &&
            stripped.compare(0, prefix.size(), prefix) == 0) {
            stripped.erase(0, prefix.size());
        }
    };
    eraseAfter("https://");
    eraseAfter("http://");
    while (!stripped.empty() && stripped.front() == '/') stripped.erase(0, 1);

    std::vector<std::string> segments;
    std::string buf;
    for (char c : stripped) {
        if (c == '/') {
            if (!buf.empty()) { segments.push_back(sanitizeSegment(buf)); buf.clear(); }
        } else {
            buf.push_back(c);
        }
    }
    if (!buf.empty()) segments.push_back(sanitizeSegment(buf));
    return segments;
}

// Mirror-layout key + filename -> relative path under the base dir.
//
// Behaviour:
//   - URL-shaped key: scheme stripped; each path segment becomes a folder.
//   - The chosen `filename` is appended unless the key's last segment
//     equals it (avoids `team1/img.png/img.png`).
//   - When `filename` is empty the URL's last segment is used as the file
//     name itself, so `cdn.com/team/img.png` lands at
//     `<base>/cdn.com/team/img.png` — matching the JS Node
//     `FilesystemStorageAdapter`. Falls back to `data.bin` only when the
//     key has no path segments at all (e.g. URL-less custom key).
static std::filesystem::path mirrorRelPath(const std::string& key,
                                           const std::string& filename) {
    auto segments = mirrorSegments(key);

    if (segments.empty()) {
        return std::filesystem::path(sanitizeSegment(
            filename.empty() ? "data.bin" : filename));
    }

    // Build the parent path from all-but-last segments; the last segment
    // is the URL basename which is REPLACED (not nested inside) when the
    // caller picks a custom filename. This mirrors the JS helper exactly.
    std::filesystem::path rel;
    for (size_t i = 0; i + 1 < segments.size(); ++i) {
        rel = rel.empty() ? std::filesystem::path(segments[i]) : rel / segments[i];
    }
    const std::string& urlBasename = segments.back();
    std::string safeName = filename.empty()
        ? urlBasename
        : sanitizeSegment(filename);
    rel = rel.empty() ? std::filesystem::path(safeName) : rel / safeName;
    return rel;
}

RangeStore::RangeStore(std::filesystem::path baseDir, StorageLayout layout)
    : baseDir_(std::move(baseDir)), layout_(layout) {
    mkdirs(baseDir_.string());
}

RangeStore::RangeStore(std::filesystem::path baseDir)
    : RangeStore(std::move(baseDir), StorageLayout::Mirror) {}

std::string RangeStore::hashKey(const std::string& key) const {
    uint64_t h = fnv1a64(key);
    std::ostringstream oss;
    oss << std::hex << std::setfill('0') << std::setw(16) << h;
    return oss.str();
}

std::string RangeStore::physSegKey(const std::string& key, int64_t segIndex) {
    return key + "#seg" + std::to_string(segIndex);
}

std::filesystem::path RangeStore::assembledPath(const std::string& key) const {
    return baseDir_ / ".assembled" / (hashKey(key) + ".assembled");
}

int64_t RangeStore::readViaAdapter(const std::string& key, int64_t segSize,
                                   int64_t start, int64_t end, uint8_t* dest) {
    if (segSize > 0) {
        int64_t off = start;
        int64_t done = 0;
        const int64_t want = end - start;
        while (done < want) {
            int64_t segIdx = off / segSize;
            int64_t segBase = segIdx * segSize;
            int64_t take = std::min(segBase + segSize - off, want - done);
            int64_t n = storageAdapter_->readAt(physSegKey(key, segIdx),
                                                off - segBase, take, dest + done);
            if (n != take) return -1;
            off += take;
            done += take;
        }
        return done;
    }
    return storageAdapter_->readAt(key, start, end - start, dest);
}

std::filesystem::path RangeStore::keyDir(const std::string& key) const {
    switch (layout_) {
        case StorageLayout::Flat:
            // Flat layout shares one directory across every entry. The
            // payload itself differentiates by filename; index.json gets a
            // per-key sibling name (see indexPath).
            return baseDir_;
        case StorageLayout::Hashed:
            return baseDir_ / hashKey(key);
        case StorageLayout::Mirror:
        default:
            // Mirror layout's keyDir is the *parent* of the data file.
            return (baseDir_ / mirrorRelPath(key, lookupFilename(key))).parent_path();
    }
}

std::string RangeStore::lookupFilename(const std::string& key) const {
    auto it = filenames_.find(key);
    if (it != filenames_.end() && !it->second.empty()) return it->second;
    return std::string{};
}

std::filesystem::path RangeStore::dataPath(const std::string& key) const {
    std::string filename = lookupFilename(key);

    switch (layout_) {
        case StorageLayout::Flat:
            // Flat layout has no per-key isolation, so when no filename has
            // been set we mint a deterministic per-key default (`<hash>.bin`)
            // rather than letting every entry collide on `data.bin`.
            return baseDir_ / sanitizeSegment(
                filename.empty() ? hashKey(key) + ".bin" : filename);
        case StorageLayout::Hashed:
            return baseDir_ / hashKey(key) /
                   sanitizeSegment(filename.empty() ? "data.bin" : filename);
        case StorageLayout::Mirror:
        default:
            // Mirror layout uses the URL basename when filename is unset
            // (handled inside mirrorRelPath). For URL-less keys with no
            // path segments and no explicit filename, mirrorRelPath falls
            // back to `data.bin`.
            return baseDir_ / mirrorRelPath(key, filename);
    }
}

std::filesystem::path RangeStore::indexPath(const std::string& key) const {
    switch (layout_) {
        case StorageLayout::Hashed:
            // Hashed layout: keep `index.json` next to the data file inside
            // the per-entry hashed dir (back-compat with pre-`layout` shape).
            return baseDir_ / hashKey(key) / "index.json";
        case StorageLayout::Flat:
        case StorageLayout::Mirror:
        default:
            // For Flat and Mirror the data file's location depends on the
            // filename — which is itself persisted in the index. Storing
            // the index next to the data would mean loadIndex couldn't
            // find it without knowing the filename first (chicken-and-egg).
            // Instead, namespace every entry's index by its key hash under
            // a dedicated `.index/` folder, so index lookup is
            // deterministic from the key alone.
            return baseDir_ / ".index" / (hashKey(key) + ".json");
    }
}

// --- Segmented-storage helpers ---

int64_t RangeStore::segmentSizeFor(const std::string& key) const {
    auto it = segmentSizes_.find(key);
    if (it != segmentSizes_.end() && it->second > 0) return it->second;
    return 0;
}

std::filesystem::path RangeStore::segmentPath(const std::string& key,
                                              int64_t segIndex) const {
    // Segment files are siblings of the (unused-in-segmented-mode) sparse data
    // path, namespaced by the data basename: `<data>.seg.<N>`. This keeps them
    // co-located with the entry under every layout and unambiguous to clean up.
    std::filesystem::path p = dataPath(key);
    p += (".seg." + std::to_string(segIndex));
    return p;
}

int64_t RangeStore::readSegmented(const std::string& key, int64_t segSize,
                                  int64_t start, int64_t end,
                                  uint8_t* dest) const {
    int64_t off = start;
    int64_t done = 0;
    const int64_t want = end - start;
    while (done < want) {
        int64_t segIdx = off / segSize;
        int64_t segBase = segIdx * segSize;
        int64_t take = std::min(segBase + segSize - off, want - done);
        auto sp = segmentPath(key, segIdx);
        int fd = ::open(sp.c_str(), O_RDONLY);
        if (fd < 0) return -1;
        auto n = ::pread(fd, dest + done, static_cast<size_t>(take), off - segBase);
        ::close(fd);
        if (n < 0 || static_cast<int64_t>(n) != take) return -1;
        off += take;
        done += take;
    }
    return done;
}

void RangeStore::setStorageMode(const std::string& key, VideoStorageMode mode,
                                int64_t segmentSize) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (mode != VideoStorageMode::Segmented) {
        segmentSizes_.erase(key);
        return;
    }
    // A non-positive size falls back to the 2 MiB default; otherwise honour the
    // caller's size (it comes from `videoChunking.segmentSizeBytes` /
    // `chunkSizeBytes`, so the file count is bounded by config, not here).
    segmentSizes_[key] = segmentSize > 0 ? segmentSize : (2 * 1024 * 1024);
}

VideoStorageMode RangeStore::getStorageMode(const std::string& key) const {
    std::lock_guard<std::mutex> lock(mutex_);
    return segmentSizeFor(key) > 0 ? VideoStorageMode::Segmented
                                   : VideoStorageMode::Sparse;
}

void RangeStore::writeRange(const std::string& key, int64_t start,
                            const uint8_t* data, size_t length) {
    if (!data || length == 0) return;

    std::lock_guard<std::mutex> lock(mutex_);

    int64_t segSize = segmentSizeFor(key);

    // Host storage backend (design §11.2): route bytes through the adapter using
    // physical keys; the RangeMap coverage stays here. No filesystem paths.
    if (storageAdapter_) {
        if (segSize > 0) {
            int64_t off = start;
            const uint8_t* p = data;
            size_t remaining = length;
            while (remaining > 0) {
                int64_t segIdx = off / segSize;
                int64_t segBase = segIdx * segSize;
                int64_t take = std::min(segBase + segSize - off,
                                        static_cast<int64_t>(remaining));
                storageAdapter_->writeAt(physSegKey(key, segIdx), off - segBase,
                                         p, static_cast<size_t>(take));
                off += take;
                p += take;
                remaining -= static_cast<size_t>(take);
            }
        } else {
            storageAdapter_->writeAt(key, start, data, length);
        }
        indices_[key].add(start, start + static_cast<int64_t>(length));
        return;
    }

    auto dir = keyDir(key);
    if (!mkdirs(dir.string())) return;

    if (segSize > 0) {
        // Segmented: fan the write across the segment files it spans, writing
        // at the segment-local offset in each.
        int64_t off = start;
        const uint8_t* p = data;
        size_t remaining = length;
        while (remaining > 0) {
            int64_t segIdx = off / segSize;
            int64_t segBase = segIdx * segSize;
            int64_t take = std::min(segBase + segSize - off,
                                    static_cast<int64_t>(remaining));
            auto sp = segmentPath(key, segIdx);
            int fd = ::open(sp.c_str(), O_WRONLY | O_CREAT, 0644);
            if (fd < 0) return;
            auto written = ::pwrite(fd, p, static_cast<size_t>(take), off - segBase);
            ::close(fd);
            if (written < 0 || static_cast<int64_t>(written) != take) return;
            off += take;
            p += take;
            remaining -= static_cast<size_t>(take);
        }
        indices_[key].add(start, start + static_cast<int64_t>(length));
        return;
    }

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

    // Host storage backend (design §11.2): use the adapter's installFile fast
    // path when it advertises it; otherwise stream the source through writeAt.
    if (storageAdapter_) {
        indices_.erase(key);
        int64_t installed = -1;
        if (storageAdapter_->caps().installFile) {
            installed = storageAdapter_->installFile(key, srcPath, move);
        }
        if (installed < 0) {
            std::ifstream in(srcPath, std::ios::binary);
            if (!in) return -1;
            int64_t segSize = segmentSizeFor(key);
            std::vector<uint8_t> buf(1 << 20);
            int64_t off = 0;
            while (in) {
                in.read(reinterpret_cast<char*>(buf.data()),
                        static_cast<std::streamsize>(buf.size()));
                std::streamsize got = in.gcount();
                if (got <= 0) break;
                if (segSize > 0) {
                    int64_t o = off;
                    const uint8_t* p = buf.data();
                    int64_t rem = static_cast<int64_t>(got);
                    while (rem > 0) {
                        int64_t segIdx = o / segSize;
                        int64_t segBase = segIdx * segSize;
                        int64_t take = std::min(segBase + segSize - o, rem);
                        storageAdapter_->writeAt(physSegKey(key, segIdx), o - segBase,
                                                 p, static_cast<size_t>(take));
                        o += take;
                        p += take;
                        rem -= take;
                    }
                } else {
                    storageAdapter_->writeAt(key, off, buf.data(),
                                             static_cast<size_t>(got));
                }
                off += static_cast<int64_t>(got);
            }
            if (off != static_cast<int64_t>(fileSize)) return -1;
            installed = static_cast<int64_t>(fileSize);
            if (move) std::filesystem::remove(srcPath, ec);
        }
        indices_[key].add(0, installed);
        return installed;
    }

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

    int64_t len = end - start;

    int64_t segSize = segmentSizeFor(key);

    if (storageAdapter_) {
        std::vector<uint8_t> out(static_cast<size_t>(len));
        if (readViaAdapter(key, segSize, start, end, out.data()) != len)
            return std::nullopt;
        return out;
    }

    if (segSize > 0) {
        std::vector<uint8_t> out(static_cast<size_t>(len));
        if (readSegmented(key, segSize, start, end, out.data()) != len)
            return std::nullopt;
        return out;
    }

    auto path = dataPath(key);
    MappedFile mf(path);
    if (!mf.valid()) return std::nullopt;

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

    int64_t len = end - start;
    size_t copyLen = std::min(static_cast<size_t>(len), destSize);

    int64_t segSize = segmentSizeFor(key);

    if (storageAdapter_) {
        if (readViaAdapter(key, segSize, start,
                           start + static_cast<int64_t>(copyLen), dest)
            != static_cast<int64_t>(copyLen))
            return -1;
        return static_cast<int>(copyLen);
    }

    if (segSize > 0) {
        if (readSegmented(key, segSize, start,
                          start + static_cast<int64_t>(copyLen), dest)
            != static_cast<int64_t>(copyLen))
            return -1;
        return static_cast<int>(copyLen);
    }

    auto path = dataPath(key);
    MappedFile mf(path);
    if (!mf.valid()) return -1;

    if (static_cast<size_t>(start + len) > mf.size()) return -1;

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

    int64_t segSize = segmentSizeFor(key);

    if (storageAdapter_) {
        for (const auto& r : allRanges) {
            if (r.end <= start || r.start >= end) continue;
            int64_t overlapStart = std::max(r.start, start);
            int64_t overlapEnd = std::min(r.end, end);
            size_t prev = result.data.size();
            result.data.resize(prev + static_cast<size_t>(overlapEnd - overlapStart));
            if (readViaAdapter(key, segSize, overlapStart, overlapEnd,
                               result.data.data() + prev)
                != overlapEnd - overlapStart) {
                result.data.resize(prev);  // drop the partial read
                continue;
            }
            result.coveredRanges.push_back(ByteRange{overlapStart, overlapEnd});
        }
        return result;
    }

    if (segSize > 0) {
        for (const auto& r : allRanges) {
            if (r.end <= start || r.start >= end) continue;
            int64_t overlapStart = std::max(r.start, start);
            int64_t overlapEnd = std::min(r.end, end);
            size_t prev = result.data.size();
            result.data.resize(prev + static_cast<size_t>(overlapEnd - overlapStart));
            if (readSegmented(key, segSize, overlapStart, overlapEnd,
                              result.data.data() + prev)
                != overlapEnd - overlapStart) {
                result.data.resize(prev);  // drop the partial read
                continue;
            }
            result.coveredRanges.push_back(ByteRange{overlapStart, overlapEnd});
        }
        return result;
    }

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

    int64_t segSize = segmentSizeFor(key);

    // Host storage backend (design §11.2): prefer a real backing file when the
    // adapter exposes one (FS-like); otherwise materialise a contiguous temp by
    // reading the bytes back through the adapter so callers still get one file.
    if (storageAdapter_) {
        if (auto fp = storageAdapter_->filePath(key)) {
            std::error_code ec;
            if (std::filesystem::exists(*fp, ec)) return *fp;
        }
        auto assembled = assembledPath(key);
        std::error_code ec;
        bool fresh = !std::filesystem::exists(assembled, ec) ||
                     std::filesystem::file_size(assembled, ec) !=
                         static_cast<uintmax_t>(totalSize);
        if (fresh) {
            mkdirs(assembled.parent_path().string());
            int out = ::open(assembled.c_str(), O_WRONLY | O_CREAT | O_TRUNC, 0644);
            if (out < 0) return std::nullopt;
            int64_t chunk = segSize > 0 ? segSize : (1 << 20);
            std::vector<uint8_t> buf(static_cast<size_t>(std::min<int64_t>(chunk, totalSize)));
            int64_t off = 0;
            bool ok = true;
            while (off < totalSize) {
                int64_t take = std::min<int64_t>(static_cast<int64_t>(buf.size()), totalSize - off);
                if (readViaAdapter(key, segSize, off, off + take, buf.data()) != take) {
                    ok = false;
                    break;
                }
                if (::pwrite(out, buf.data(), static_cast<size_t>(take), off) != take) {
                    ok = false;
                    break;
                }
                off += take;
            }
            ::close(out);
            if (!ok) {
                std::filesystem::remove(assembled, ec);
                return std::nullopt;
            }
        }
        return assembled;
    }

    if (segSize > 0) {
        // Segmented entries have no single backing file. Stitch the segments
        // into a sibling `<data>.assembled` once and hand that back — the
        // download-tier (`assembleFile`) caller wants one playable file.
        auto path = dataPath(key);
        auto assembled = path;
        assembled += ".assembled";
        std::error_code ec;
        bool fresh = !std::filesystem::exists(assembled, ec) ||
                     std::filesystem::file_size(assembled, ec) !=
                         static_cast<uintmax_t>(totalSize);
        if (fresh) {
            mkdirs(assembled.parent_path().string());
            int out = ::open(assembled.c_str(), O_WRONLY | O_CREAT | O_TRUNC, 0644);
            if (out < 0) return std::nullopt;
            std::vector<uint8_t> buf(static_cast<size_t>(std::min<int64_t>(segSize, totalSize)));
            int64_t off = 0;
            bool ok = true;
            while (off < totalSize) {
                int64_t take = std::min<int64_t>(static_cast<int64_t>(buf.size()), totalSize - off);
                if (readSegmented(key, segSize, off, off + take, buf.data()) != take) {
                    ok = false;
                    break;
                }
                if (::pwrite(out, buf.data(), static_cast<size_t>(take), off) != take) {
                    ok = false;
                    break;
                }
                off += take;
            }
            ::close(out);
            if (!ok) {
                std::filesystem::remove(assembled, ec);
                return std::nullopt;
            }
        }
        return assembled;
    }

    auto path = dataPath(key);
    if (!std::filesystem::exists(path)) return std::nullopt;

    return path;
}

void RangeStore::deleteAll(const std::string& key) {
    std::lock_guard<std::mutex> lock(mutex_);

    std::error_code ec;

    // Host storage backend (design §11.2): remove the physical object(s) via the
    // adapter instead of unlinking files; coverage routing is unchanged.
    if (storageAdapter_) {
        int64_t segSize = segmentSizeFor(key);
        if (segSize > 0) {
            auto rit = indices_.find(key);
            if (rit != indices_.end()) {
                int64_t lastEnd = 0;
                for (const auto& r : rit->second.getAll()) lastEnd = std::max(lastEnd, r.end);
                int64_t maxSeg = lastEnd > 0 ? (lastEnd - 1) / segSize : -1;
                for (int64_t s = 0; s <= maxSeg; ++s) {
                    storageAdapter_->remove(physSegKey(key, s));
                }
            }
        } else {
            storageAdapter_->remove(key);
        }
        std::filesystem::remove(assembledPath(key), ec);
        segmentSizes_.erase(key);
        indices_.erase(key);
        filenames_.erase(key);
        if (indexStore_) {
            indexStore_->erase(key);
        } else {
            std::filesystem::remove(indexPath(key), ec);
        }
        return;
    }

    auto data = dataPath(key);
    auto idx = indexPath(key);

    // Segmented: remove every segment file backing the key. Derive the segment
    // indices from the present ranges (covers exactly the files we created).
    int64_t segSize = segmentSizeFor(key);
    if (segSize > 0) {
        auto rit = indices_.find(key);
        if (rit != indices_.end()) {
            int64_t lastEnd = 0;
            for (const auto& r : rit->second.getAll()) lastEnd = std::max(lastEnd, r.end);
            int64_t maxSeg = lastEnd > 0 ? (lastEnd - 1) / segSize : -1;
            for (int64_t s = 0; s <= maxSeg; ++s) {
                std::filesystem::remove(segmentPath(key, s), ec);
            }
        }
        // Also drop a stitched assembly artefact if one was ever produced.
        auto assembled = data;
        assembled += ".assembled";
        std::filesystem::remove(assembled, ec);
    }
    segmentSizes_.erase(key);

    indices_.erase(key);
    filenames_.erase(key);

    std::filesystem::remove(data, ec);
    if (indexStore_) {
        indexStore_->erase(key);
    } else {
        std::filesystem::remove(idx, ec);
    }

    // For `Hashed` layout, each entry owns its own dir — clean it up so
    // empty hashed dirs don't accumulate on disk. For `Mirror` and `Flat`
    // we MUST NOT touch `keyDir` because it may contain siblings:
    //   - Mirror:  `team1/img1.png` and `team1/img2.png` share `team1/`.
    //   - Flat:    every entry shares `baseDir_`.
    if (layout_ == StorageLayout::Hashed) {
        std::filesystem::remove_all(keyDir(key), ec);
    }
}

void RangeStore::deleteAllData() {
    std::lock_guard<std::mutex> lock(mutex_);

    // Host storage backend (design §11.2): the adapter has no bulk-wipe in its
    // contract, so remove each known object (segment-aware) before clearing the
    // in-memory coverage. Filesystem temps under baseDir_ are still swept.
    if (storageAdapter_) {
        for (const auto& [key, rm] : indices_) {
            int64_t segSize = segmentSizeFor(key);
            if (segSize > 0) {
                int64_t lastEnd = 0;
                for (const auto& r : rm.getAll()) lastEnd = std::max(lastEnd, r.end);
                int64_t maxSeg = lastEnd > 0 ? (lastEnd - 1) / segSize : -1;
                for (int64_t s = 0; s <= maxSeg; ++s) {
                    storageAdapter_->remove(physSegKey(key, s));
                }
            } else {
                storageAdapter_->remove(key);
            }
        }
    }

    indices_.clear();
    filenames_.clear();
    std::error_code ec;
    for (auto it = std::filesystem::directory_iterator(baseDir_, ec);
         !ec && it != std::filesystem::directory_iterator(); it.increment(ec)) {
        std::error_code rmEc;
        std::filesystem::remove_all(it->path(), rmEc);
    }
}

void RangeStore::deleteRange(const std::string& key, int64_t start, int64_t end) {
    if (start >= end) return;
    std::lock_guard<std::mutex> lock(mutex_);
    auto& rm = indices_[key];
    rm.remove(start, end);

    int64_t segSize = segmentSizeFor(key);
    if (segSize <= 0) return;  // Sparse: index-only (legacy behaviour).

    // Host storage backend (design §11.2): reclaim now-empty segment objects via
    // the adapter (same "no present bytes left" rule as the filesystem path).
    if (storageAdapter_) {
        int64_t firstSegA = start / segSize;
        int64_t lastSegA = (end - 1) / segSize;
        for (int64_t s = firstSegA; s <= lastSegA; ++s) {
            int64_t segStart = s * segSize;
            int64_t segEnd = segStart + segSize;
            auto gaps = rm.getMissing(segStart, segEnd);
            int64_t gapBytes = 0;
            for (const auto& g : gaps) gapBytes += g.end - g.start;
            if (gapBytes == segEnd - segStart) {
                storageAdapter_->remove(physSegKey(key, s));
            }
        }
        return;
    }

    // Segmented: unlink any segment file that no longer holds *any* present
    // bytes after the removal — that's real disk reclaim. A segment that still
    // overlaps a surviving range is kept (partial-eviction case). Using
    // "no present bytes left" rather than "fully covered by [start,end)"
    // correctly handles the trailing partial segment and unaligned ranges.
    int64_t firstSeg = start / segSize;
    int64_t lastSeg = (end - 1) / segSize;
    for (int64_t s = firstSeg; s <= lastSeg; ++s) {
        int64_t segStart = s * segSize;
        int64_t segEnd = segStart + segSize;
        auto gaps = rm.getMissing(segStart, segEnd);
        int64_t gapBytes = 0;
        for (const auto& g : gaps) gapBytes += g.end - g.start;
        if (gapBytes == segEnd - segStart) {
            std::error_code ec;
            std::filesystem::remove(segmentPath(key, s), ec);
        }
    }
}

void RangeStore::setFilename(const std::string& key, const std::string& filename) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (filename.empty()) return;
    // Host storage backend keys by the logical key, not a filesystem path, so a
    // filename is pure metadata here — record it without moving any bytes.
    if (storageAdapter_) {
        filenames_[key] = filename;
        return;
    }
    auto oldPath = dataPath(key);
    filenames_[key] = filename;
    auto newPath = dataPath(key);
    if (oldPath == newPath) return;

    std::error_code ec;
    // Move existing payload to the new path. We tolerate every plausible
    // failure mode without throwing because callers (including the
    // download-completion path) treat `setFilename` as a best-effort
    // metadata pump. A failed rename means the next read will reach for
    // the new path and miss — which the cache layer recovers from by
    // re-fetching, the standard "cache miss" code path. Cases handled:
    //   - oldPath doesn't exist (typical: filename set before first write)
    //   - newPath already exists (clobber it; same-key replace is fine)
    //   - oldPath is a directory or newPath's parent doesn't exist
    if (!std::filesystem::exists(oldPath, ec)) return;
    if (std::filesystem::is_directory(oldPath, ec)) return;

    auto parent = newPath.parent_path();
    if (!parent.empty()) {
        std::filesystem::create_directories(parent, ec);
        ec.clear();
    }

    std::filesystem::remove(newPath, ec);
    ec.clear();
    std::filesystem::rename(oldPath, newPath, ec);
}

std::string RangeStore::getFilename(const std::string& key) const {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = filenames_.find(key);
    if (it != filenames_.end()) return it->second;
    return "data.bin";
}

std::filesystem::path RangeStore::getFilePath(const std::string& key) const {
    std::lock_guard<std::mutex> lock(mutex_);
    // Host storage backend: return the adapter's own backing file when it has
    // one (FS-like, caps.mmap); otherwise the materialised assembly temp (a
    // non-FS backend should use Segmented mode, where this path is unused —
    // §11.4). Falls back to the inline filesystem path when no adapter is set.
    if (storageAdapter_) {
        if (auto fp = storageAdapter_->filePath(key)) return *fp;
        return assembledPath(key);
    }
    return dataPath(key);
}

std::filesystem::path RangeStore::metadataPath(const std::string& key,
                                               const std::string& name) const {
    switch (layout_) {
        case StorageLayout::Hashed:
            // Mirrors indexPath: keep the sidecar inside the per-entry hashed
            // dir alongside `index.json` and the data file.
            return baseDir_ / hashKey(key) / (name + ".json");
        case StorageLayout::Flat:
        case StorageLayout::Mirror:
        default:
            // Same rationale as indexPath: namespace by key hash under `.index/`
            // so the lookup is deterministic from the key alone (the data
            // file's location depends on the filename, which the index owns).
            return baseDir_ / ".index" / (hashKey(key) + "." + name + ".json");
    }
}

void RangeStore::writeMetadata(const std::string& key, const std::string& name,
                               const std::string& json) {
    if (metadataStore_) {
        metadataStore_->save(key, name, json);
        return;
    }
    auto path = metadataPath(key, name);
    std::error_code ec;
    std::filesystem::create_directories(path.parent_path(), ec);
    std::ofstream out(path);
    out << json;
}

std::optional<std::string> RangeStore::readMetadata(const std::string& key,
                                                    const std::string& name) {
    if (metadataStore_) {
        return metadataStore_->load(key, name);
    }
    auto path = metadataPath(key, name);
    std::ifstream in(path);
    if (!in) return std::nullopt;
    std::string content((std::istreambuf_iterator<char>(in)),
                        std::istreambuf_iterator<char>());
    return content;
}

void RangeStore::eraseMetadata(const std::string& key, const std::string& name) {
    if (metadataStore_) {
        metadataStore_->erase(key, name);
        return;
    }
    std::error_code ec;
    std::filesystem::remove(metadataPath(key, name), ec);
}

void RangeStore::persistIndex(const std::string& key) {
    std::lock_guard<std::mutex> lock(mutex_);

    // Injected coverage store (design §6.5 / p8): route the record into the
    // index instead of a per-key `.index/<hash>.json` file.
    if (indexStore_) {
        RangeIndexRecord rec;
        rec.rangesJson = indices_[key].toJSON();
        auto fit = filenames_.find(key);
        if (fit != filenames_.end()) rec.filename = fit->second;
        rec.segmentSize = segmentSizeFor(key);
        indexStore_->save(key, rec);
        return;
    }

    auto idx = indexPath(key);
    // The index file lives next to the data file for Mirror/Hashed but in a
    // dedicated `.index/` subdir for Flat, so always make the index's *own*
    // parent rather than `keyDir`.
    mkdirs(idx.parent_path().string());

    nlohmann::json j;
    j["key"] = key;
    j["ranges"] = nlohmann::json::parse(indices_[key].toJSON());
    auto fit = filenames_.find(key);
    if (fit != filenames_.end() && !fit->second.empty()) {
        j["filename"] = fit->second;
    }
    // Persist the segment size so the segmented physical shape (and thus the
    // per-segment read/write/reclaim paths) survives a reload.
    int64_t segSize = segmentSizeFor(key);
    if (segSize > 0) {
        j["segmentSize"] = segSize;
    }

    std::ofstream file(idx);
    file << j.dump(2);
}

void RangeStore::loadIndex(const std::string& key) {
    std::lock_guard<std::mutex> lock(mutex_);

    // Injected coverage store (design §6.5 / p8): hydrate from the index record.
    if (indexStore_) {
        auto rec = indexStore_->load(key);
        if (!rec) return;
        if (!rec->rangesJson.empty()) {
            indices_[key] = RangeMap::fromJSON(rec->rangesJson);
        }
        if (!rec->filename.empty()) filenames_[key] = rec->filename;
        if (rec->segmentSize > 0) segmentSizes_[key] = rec->segmentSize;
        return;
    }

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
    if (j.contains("segmentSize") && j["segmentSize"].is_number_integer()) {
        int64_t seg = j["segmentSize"].get<int64_t>();
        if (seg > 0) segmentSizes_[key] = seg;
    }
}

}  // namespace mediacache
