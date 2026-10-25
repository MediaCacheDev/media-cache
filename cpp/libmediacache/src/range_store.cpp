#include <limits>
#include <cstdint>
#include <mediacache/range_store.h>
#include <mediacache/cache_key.h>
#include <nlohmann/json.hpp>
#include <fstream>
#include <sstream>
#include <iomanip>
#include <algorithm>
#include <cctype>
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

// Iterative mkdir -p using POSIX - std::filesystem::create_directories can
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
// segments never include the filename - that is appended by the caller.
static std::vector<std::string> mirrorSegments(const std::string& cacheKey) {
    std::string stripped = cacheKey;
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
//     `<base>/cdn.com/team/img.png` - matching the JS Node
//     `FilesystemStorageAdapter`. Falls back to `data.bin` only when the
//     key has no path segments at all (e.g. URL-less custom key).
static std::filesystem::path mirrorRelPath(const std::string& cacheKey,
                                           const std::string& filename) {
    auto segments = mirrorSegments(cacheKey);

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
    // Always-on adapter model (mirrors CacheIndex + IIndexAdapter): the default
    // byte backend is the filesystem, resolved by name through the same factory
    // registry a host's own adapter goes through, so nothing here holds a
    // reference to a particular implementation.
    ScalarConfig cfg;
    cfg["dataDir"] = baseDir_.string();
    storageAdapter_ = createStorageAdapterFromFactory(FilesystemStorageAdapter::kTypeName, cfg);
    // The layout/filename policy stays here - it depends on per-key state this
    // class accumulates at runtime, so it is not expressible as config - and is
    // offered to the adapter, which takes it or ignores it. A custom backend
    // swaps the adapter out wholesale and keys blobs directly.
    attachPathResolverTo(*storageAdapter_);
}

void RangeStore::attachPathResolverTo(IStorageAdapter& adapter) {
    adapter.attachPathResolver(
        [this](std::string_view physKey) { return resolvePhysicalPath(physKey); });
}

RangeStore::RangeStore(std::filesystem::path baseDir)
    : RangeStore(std::move(baseDir), StorageLayout::Mirror) {}

std::string RangeStore::hashKey(const std::string& cacheKey) const {
    uint64_t h = fnv1a64(cacheKey);
    std::ostringstream oss;
    oss << std::hex << std::setfill('0') << std::setw(16) << h;
    return oss.str();
}

std::string RangeStore::physSegKey(const std::string& cacheKey, int64_t segIndex) {
    return cacheKey + "#seg" + std::to_string(segIndex);
}

std::optional<std::filesystem::path> RangeStore::resolvePhysicalPath(
    std::string_view physKey) const {
    // Reverse physSegKey: `<key>#seg<N>` → segment file; anything else → the
    // sparse data file. Only treat the suffix as a segment index when it is
    // exactly `#seg` followed by digits, so a key that legitimately contains
    // `#seg…` (non-numeric) is not misread.
    std::string pk(physKey);
    auto pos = pk.rfind("#seg");
    if (pos != std::string::npos && pos + 4 < pk.size()) {
        bool allDigits = true;
        for (size_t i = pos + 4; i < pk.size(); ++i) {
            if (!std::isdigit(static_cast<unsigned char>(pk[i]))) {
                allDigits = false;
                break;
            }
        }
        if (allDigits) {
            std::string cacheKey = pk.substr(0, pos);
            int64_t seg = std::stoll(pk.substr(pos + 4));
            return segmentPath(cacheKey, seg);
        }
    }
    return dataPath(pk);
}

std::optional<MappedFile> RangeStore::mapWholeLocked(const std::string& cacheKey) {
    if (!storageAdapter_->caps().mmap) return std::nullopt;
    auto fp = storageAdapter_->filePath(cacheKey);
    if (!fp) return std::nullopt;
    MappedFile mf(*fp);
    if (!mf.valid()) return std::nullopt;
    return mf;
}

int64_t RangeStore::readViaAdapter(const std::string& cacheKey, int64_t segSize,
                                   int64_t fromBytes, int64_t toBytes, uint8_t* dest) {
    if (segSize > 0) {
        int64_t off = fromBytes;
        int64_t done = 0;
        const int64_t want = toBytes - fromBytes;
        while (done < want) {
            int64_t segIdx = off / segSize;
            int64_t segBase = segIdx * segSize;
            int64_t take = std::min(segBase + segSize - off, want - done);
            int64_t n = storageAdapter_->readAt(physSegKey(cacheKey, segIdx),
                                                off - segBase, take, dest + done);
            if (n != take) return -1;
            off += take;
            done += take;
        }
        return done;
    }
    return storageAdapter_->readAt(cacheKey, fromBytes, toBytes - fromBytes, dest);
}

std::filesystem::path RangeStore::keyDir(const std::string& cacheKey) const {
    switch (layout_) {
        case StorageLayout::Flat:
            // Flat layout shares one directory across every entry. The
            // payload itself differentiates by filename; index.json gets a
            // per-key sibling name (see indexPath).
            return baseDir_;
        case StorageLayout::Hashed:
            return baseDir_ / hashKey(cacheKey);
        case StorageLayout::Mirror:
        default:
            // Mirror layout's keyDir is the *parent* of the data file.
            return (baseDir_ / mirrorRelPath(cacheKey, lookupFilename(cacheKey))).parent_path();
    }
}

std::string RangeStore::lookupFilename(const std::string& cacheKey) const {
    auto it = filenames_.find(cacheKey);
    if (it != filenames_.end() && !it->second.empty()) return it->second;
    return std::string{};
}

std::filesystem::path RangeStore::dataPath(const std::string& cacheKey) const {
    std::string filename = lookupFilename(cacheKey);

    switch (layout_) {
        case StorageLayout::Flat:
            // Flat layout has no per-key isolation, so when no filename has
            // been set we mint a deterministic per-key default (`<hash>.bin`)
            // rather than letting every entry collide on `data.bin`.
            return baseDir_ / sanitizeSegment(
                filename.empty() ? hashKey(cacheKey) + ".bin" : filename);
        case StorageLayout::Hashed:
            return baseDir_ / hashKey(cacheKey) /
                   sanitizeSegment(filename.empty() ? "data.bin" : filename);
        case StorageLayout::Mirror:
        default:
            // Mirror layout uses the URL basename when filename is unset
            // (handled inside mirrorRelPath). For URL-less keys with no
            // path segments and no explicit filename, mirrorRelPath falls
            // back to `data.bin`.
            return baseDir_ / mirrorRelPath(cacheKey, filename);
    }
}

std::filesystem::path RangeStore::indexPath(const std::string& cacheKey) const {
    switch (layout_) {
        case StorageLayout::Hashed:
            // Hashed layout: keep `index.json` next to the data file inside
            // the per-entry hashed dir (back-compat with pre-`layout` shape).
            return baseDir_ / hashKey(cacheKey) / "index.json";
        case StorageLayout::Flat:
        case StorageLayout::Mirror:
        default:
            // For Flat and Mirror the data file's location depends on the
            // filename - which is itself persisted in the index. Storing
            // the index next to the data would mean loadIndex couldn't
            // find it without knowing the filename first (chicken-and-egg).
            // Instead, namespace every entry's index by its key hash under
            // a dedicated `.index/` folder, so index lookup is
            // deterministic from the key alone.
            return baseDir_ / ".index" / (hashKey(cacheKey) + ".json");
    }
}

// --- Segmented-storage helpers ---

int64_t RangeStore::segmentSizeFor(const std::string& cacheKey) const {
    auto it = segmentSizes_.find(cacheKey);
    if (it != segmentSizes_.end() && it->second > 0) return it->second;
    return 0;
}

std::filesystem::path RangeStore::segmentPath(const std::string& cacheKey,
                                              int64_t segIndex) const {
    // Segment files are siblings of the (unused-in-segmented-mode) sparse data
    // path, namespaced by the data basename: `<data>.seg.<N>`. This keeps them
    // co-located with the entry under every layout and unambiguous to clean up.
    std::filesystem::path p = dataPath(cacheKey);
    p += (".seg." + std::to_string(segIndex));
    return p;
}

void RangeStore::setStorageMode(const std::string& cacheKey, VideoStorageMode mode,
                                int64_t segmentSize) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (mode != VideoStorageMode::Segmented) {
        segmentSizes_.erase(cacheKey);
        return;
    }
    // A non-positive size falls back to the same default `chunkSizeBytes`
    // carries; otherwise honour the caller's size, which comes from that
    // config, so the file count is bounded there rather than here.
    segmentSizes_[cacheKey] = segmentSize > 0 ? segmentSize : (4 * 1024 * 1024);
}

VideoStorageMode RangeStore::getStorageMode(const std::string& cacheKey) const {
    std::lock_guard<std::mutex> lock(mutex_);
    return segmentSizeFor(cacheKey) > 0 ? VideoStorageMode::Segmented
                                   : VideoStorageMode::Sparse;
}

void RangeStore::writeRange(const std::string& cacheKey, int64_t fromBytes,
                            const uint8_t* data, size_t length) {
    if (!data || length == 0) return;

    std::lock_guard<std::mutex> lock(mutex_);
    hydrateLocked(cacheKey);

    int64_t segSize = segmentSizeFor(cacheKey);

    // Route bytes through the storage adapter using physical keys; the RangeMap
    // coverage stays here. The FS default resolves those keys back to on-disk
    // paths (mmap/pwrite); a custom backend keeps them opaque.
    if (segSize > 0) {
        int64_t off = fromBytes;
        const uint8_t* p = data;
        size_t remaining = length;
        while (remaining > 0) {
            int64_t segIdx = off / segSize;
            int64_t segBase = segIdx * segSize;
            int64_t take = std::min(segBase + segSize - off,
                                    static_cast<int64_t>(remaining));
            storageAdapter_->writeAt(physSegKey(cacheKey, segIdx), off - segBase,
                                     p, static_cast<size_t>(take));
            off += take;
            p += take;
            remaining -= static_cast<size_t>(take);
        }
    } else {
        storageAdapter_->writeAt(cacheKey, fromBytes, data, length);
    }
    indices_[cacheKey].add(fromBytes, fromBytes + static_cast<int64_t>(length));
}

int64_t RangeStore::installFile(const std::string& cacheKey,
                                const std::filesystem::path& srcPath,
                                bool move) {
    std::error_code ec;

    // Reject sources that already live inside the cache tree - moving / copying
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

    // Use the adapter's installFile fast path when it advertises it (the FS
    // default does - rename(2)); otherwise stream the source through writeAt.
    indices_.erase(cacheKey);
    int64_t installed = -1;
    if (storageAdapter_->caps().installFile) {
        installed = storageAdapter_->installFile(cacheKey, srcPath, move);
    }
    if (installed < 0) {
        std::ifstream in(srcPath, std::ios::binary);
        if (!in) return -1;
        int64_t segSize = segmentSizeFor(cacheKey);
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
                    storageAdapter_->writeAt(physSegKey(cacheKey, segIdx), o - segBase,
                                             p, static_cast<size_t>(take));
                    o += take;
                    p += take;
                    rem -= take;
                }
            } else {
                storageAdapter_->writeAt(cacheKey, off, buf.data(),
                                         static_cast<size_t>(got));
            }
            off += static_cast<int64_t>(got);
        }
        if (off != static_cast<int64_t>(fileSize)) return -1;
        installed = static_cast<int64_t>(fileSize);
        if (move) std::filesystem::remove(srcPath, ec);
    }
    indices_[cacheKey].add(0, installed);
    return installed;
}

std::optional<std::vector<uint8_t>> RangeStore::readRange(
    const std::string& cacheKey, int64_t fromBytes, int64_t toBytes) {
    if (fromBytes >= toBytes) return std::vector<uint8_t>{};

    std::lock_guard<std::mutex> lock(mutex_);
    hydrateLocked(cacheKey);

    auto it = indices_.find(cacheKey);
    if (it == indices_.end() || !it->second.contains(fromBytes, toBytes))
        return std::nullopt;

    int64_t len = toBytes - fromBytes;
    int64_t segSize = segmentSizeFor(cacheKey);

    // Zero-copy fast path: mmap the whole object (sparse FS, or any backend that
    // advertises caps().mmap + a filePath). Segmented / non-mmap backends fall
    // through to the readAt-based copy path.
    if (auto mf = mapWholeLocked(cacheKey)) {
        if (static_cast<size_t>(fromBytes + len) > mf->size()) {
            // Coverage claims bytes past the toBytes of the file, so no read of them
            // can ever succeed. Returning nullopt alone makes this an ordinary
            // miss that refetches and then records the same impossible coverage
            // again. Truncating the map to the file's real length is the repair:
            // the refetch now has somewhere to land. Same idea as
            // StrategyEngine::canServeCachedOrSelfHeal, one level down.
            const int64_t fileSize = static_cast<int64_t>(mf->size());
            MC_WARN(log_, MC_LOG_EVENT_STORAGE_CORRUPT, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
                    log::i64(MC_LOG_FIELD_FROM_BYTES, fromBytes),
                    log::i64(MC_LOG_FIELD_RANGE_LENGTH, len),
                    log::i64(MC_LOG_FIELD_TOTAL_BYTES, fileSize),
                    log::reason("coverage-exceeds-file"));
            indices_[cacheKey].remove(fileSize, std::numeric_limits<int64_t>::max());
            persistIndexLocked(cacheKey);
            return std::nullopt;
        }
        return std::vector<uint8_t>(mf->data() + fromBytes, mf->data() + fromBytes + len);
    }

    std::vector<uint8_t> out(static_cast<size_t>(len));
    if (readViaAdapter(cacheKey, segSize, fromBytes, toBytes, out.data()) != len) {
        MC_WARN(log_, MC_LOG_EVENT_STORAGE_READ_FAILED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
                log::i64(MC_LOG_FIELD_FROM_BYTES, fromBytes),
                log::i64(MC_LOG_FIELD_RANGE_LENGTH, len), log::reason("short-read"));
        return std::nullopt;
    }
    return out;
}

int RangeStore::readRangeInto(const std::string& cacheKey, int64_t fromBytes, int64_t toBytes,
                              uint8_t* dest, size_t destSize) {
    if (fromBytes >= toBytes || !dest) return -1;

    std::lock_guard<std::mutex> lock(mutex_);
    hydrateLocked(cacheKey);

    auto it = indices_.find(cacheKey);
    if (it == indices_.end() || !it->second.contains(fromBytes, toBytes))
        return -1;

    int64_t len = toBytes - fromBytes;
    size_t copyLen = std::min(static_cast<size_t>(len), destSize);

    int64_t segSize = segmentSizeFor(cacheKey);

    // Zero-copy fast path: memcpy straight out of the mmap'd whole object.
    if (auto mf = mapWholeLocked(cacheKey)) {
        if (static_cast<size_t>(fromBytes + len) > mf->size()) return -1;
        std::memcpy(dest, mf->data() + fromBytes, copyLen);
        return static_cast<int>(copyLen);
    }

    if (readViaAdapter(cacheKey, segSize, fromBytes,
                       fromBytes + static_cast<int64_t>(copyLen), dest)
        != static_cast<int64_t>(copyLen))
        return -1;
    return static_cast<int>(copyLen);
}

RangeStore::PartialRead RangeStore::readAvailable(
    const std::string& cacheKey, int64_t fromBytes, int64_t toBytes) {
    PartialRead result;
    if (fromBytes >= toBytes) return result;

    std::lock_guard<std::mutex> lock(mutex_);
    hydrateLocked(cacheKey);

    auto it = indices_.find(cacheKey);
    if (it == indices_.end()) return result;

    auto allRanges = it->second.getAll();

    int64_t segSize = segmentSizeFor(cacheKey);

    // Zero-copy fast path: copy each covered range straight from the mmap.
    if (auto mf = mapWholeLocked(cacheKey)) {
        for (const auto& r : allRanges) {
            if (r.toBytes <= fromBytes || r.fromBytes >= toBytes) continue;
            int64_t overlapStart = std::max(r.fromBytes, fromBytes);
            int64_t overlapEnd = std::min(r.toBytes, toBytes);
            if (static_cast<size_t>(overlapEnd) > mf->size()) continue;
            result.data.insert(result.data.end(),
                               mf->data() + overlapStart,
                               mf->data() + overlapEnd);
            result.coveredRanges.push_back(ByteRange{overlapStart, overlapEnd});
        }
        return result;
    }

    // Segmented / non-mmap backend: pull each range through the adapter.
    for (const auto& r : allRanges) {
        if (r.toBytes <= fromBytes || r.fromBytes >= toBytes) continue;
        int64_t overlapStart = std::max(r.fromBytes, fromBytes);
        int64_t overlapEnd = std::min(r.toBytes, toBytes);
        size_t prev = result.data.size();
        result.data.resize(prev + static_cast<size_t>(overlapEnd - overlapStart));
        if (readViaAdapter(cacheKey, segSize, overlapStart, overlapEnd,
                           result.data.data() + prev)
            != overlapEnd - overlapStart) {
            result.data.resize(prev);  // drop the partial read
            // The gap is invisible in the result: the caller gets fewer covered
            // ranges than the coverage map promised, and a player reading them
            // hears silence where these bytes should be.
            MC_WARN(log_, MC_LOG_EVENT_VIDEO_GAP_SERVED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
                    log::i64(MC_LOG_FIELD_FROM_BYTES, overlapStart),
                    log::i64(MC_LOG_FIELD_RANGE_LENGTH, overlapEnd - overlapStart),
                    log::reason("range-read-failed"));
            continue;
        }
        result.coveredRanges.push_back(ByteRange{overlapStart, overlapEnd});
    }

    return result;
}

RangeMap RangeStore::getRangeMap(const std::string& cacheKey) {
    std::lock_guard<std::mutex> lock(mutex_);
    hydrateLocked(cacheKey);
    return indices_[cacheKey];
}

std::vector<ByteRange> RangeStore::getMissing(
    const std::string& cacheKey, int64_t fromBytes, int64_t toBytes) {
    std::lock_guard<std::mutex> lock(mutex_);
    hydrateLocked(cacheKey);
    return indices_[cacheKey].getMissing(fromBytes, toBytes);
}

bool RangeStore::isComplete(const std::string& cacheKey, int64_t totalSize) {
    if (totalSize <= 0) return false;
    std::lock_guard<std::mutex> lock(mutex_);
    hydrateLocked(cacheKey);
    return indices_[cacheKey].contains(0, totalSize);
}

int64_t RangeStore::getCachedBytes(const std::string& cacheKey) {
    std::lock_guard<std::mutex> lock(mutex_);
    hydrateLocked(cacheKey);
    return indices_[cacheKey].getTotalBytes();
}

bool RangeStore::hasPhysicalData(const std::string& cacheKey) {
    std::lock_guard<std::mutex> lock(mutex_);
    // Pure *physical* probe (ignores coverage on purpose - the caller uses this
    // to detect a phantom where coverage claims bytes but the blob is gone).
    // Deliberately conservative: only a path/mmap backend with a single sparse
    // data file can be cheaply + reliably checked. Segmented (multi-object) and
    // opaque backends return true (assume present) so a caller never deletes data
    // it cannot verify.
    if (!storageAdapter_->caps().mmap) return true;
    if (segmentSizeFor(cacheKey) > 0) return true;  // segmented → many objects, skip
    auto p = resolvePhysicalPath(cacheKey);
    if (!p) return true;                        // unresolvable → don't claim gone
    std::error_code ec;
    bool exists = std::filesystem::exists(*p, ec);
    if (ec) return true;                        // stat error → assume present (safe)
    if (!exists) return false;                  // confirmed absent
    auto sz = std::filesystem::file_size(*p, ec);
    if (ec) return true;
    return sz > 0;
}

std::optional<std::filesystem::path> RangeStore::wholeFile(
    const std::string& cacheKey, int64_t totalSize) {
    std::lock_guard<std::mutex> lock(mutex_);

    if (totalSize <= 0) return std::nullopt;
    hydrateLocked(cacheKey);
    auto it = indices_.find(cacheKey);
    if (it == indices_.end() || !it->second.contains(0, totalSize))
        return std::nullopt;
    if (segmentSizeFor(cacheKey) > 0 || !storageAdapter_->caps().mmap) return std::nullopt;
    return storageAdapter_->filePath(cacheKey);
}

void RangeStore::deleteAll(const std::string& cacheKey) {
    std::lock_guard<std::mutex> lock(mutex_);

    std::error_code ec;

    // Remove the physical object(s) via the adapter. For a segmented key that's
    // each `<key>#seg<N>` object (indices derived from the present ranges - the
    // exact files we created); for a sparse key it's `<key>`. The FS default
    // resolves these to on-disk files and unlinks them; a custom backend deletes
    // its own objects. Path/temp cleanup below is FS-only and a harmless no-op
    // for non-FS backends (those paths never exist).
    int64_t segSize = segmentSizeFor(cacheKey);
    if (segSize > 0) {
        auto rit = indices_.find(cacheKey);
        if (rit != indices_.end()) {
            int64_t lastEnd = 0;
            for (const auto& r : rit->second.getAll()) lastEnd = std::max(lastEnd, r.toBytes);
            int64_t maxSeg = lastEnd > 0 ? (lastEnd - 1) / segSize : -1;
            for (int64_t s = 0; s <= maxSeg; ++s) {
                storageAdapter_->remove(physSegKey(cacheKey, s));
            }
        }
    } else {
        storageAdapter_->remove(cacheKey);
    }

    // For `Hashed` layout each entry owns its own dir - clean it up so empty
    // hashed dirs don't accumulate. MUST run before filenames_.erase (keyDir is
    // filename-independent for Hashed, but keep the order tidy). For `Mirror`
    // and `Flat` we MUST NOT touch keyDir - it may hold siblings:
    //   - Mirror:  `team1/img1.png` and `team1/img2.png` share `team1/`.
    //   - Flat:    every entry shares `baseDir_`.
    if (layout_ == StorageLayout::Hashed) {
        std::filesystem::remove_all(keyDir(cacheKey), ec);
    }

    segmentSizes_.erase(cacheKey);
    indices_.erase(cacheKey);
    filenames_.erase(cacheKey);
    if (indexStore_) {
        indexStore_->erase(cacheKey);
    } else {
        std::filesystem::remove(indexPath(cacheKey), ec);
    }
}

void RangeStore::resetKey(const std::string& cacheKey) {
    std::lock_guard<std::mutex> lock(mutex_);
    hydrateLocked(cacheKey);

    // Remove the physical object(s). Segment indices come from the coverage we
    // are about to clear, so this has to happen first. The sparse remove runs
    // unconditionally: a file left behind by a crashed process has no coverage
    // to find it by, and it is exactly the stale tail this call exists to
    // prevent.
    int64_t segSize = segmentSizeFor(cacheKey);
    if (segSize > 0) {
        auto it = indices_.find(cacheKey);
        if (it != indices_.end()) {
            int64_t lastEnd = 0;
            for (const auto& r : it->second.getAll()) lastEnd = std::max(lastEnd, r.toBytes);
            int64_t maxSeg = lastEnd > 0 ? (lastEnd - 1) / segSize : -1;
            for (int64_t s = 0; s <= maxSeg; ++s) {
                storageAdapter_->remove(physSegKey(cacheKey, s));
            }
        }
    } else {
        storageAdapter_->remove(cacheKey);
    }

    int64_t droppedBytes = 0;
    for (const auto& r : indices_[cacheKey].getAll()) droppedBytes += r.toBytes - r.fromBytes;
    const bool hadCoverage = !indices_[cacheKey].empty();
    // Assign rather than erase: an empty-but-present map is what stops
    // `hydrateLocked` from reloading the coverage we just dropped.
    indices_[cacheKey] = RangeMap{};

    if (hadCoverage) {
        // The one destructive step in a refetch, and the only record of it.
        // Without this, an asset that was cached and complete before a
        // replacement died mid-body is simply gone, with the log showing a
        // download that failed and nothing explaining why the previous copy did
        // not survive it. Emitted before the persist below, which can throw:
        // the bytes are already gone by this line, so the record is owed
        // whether or not the coverage write lands.
        MC_DEBUG(log_, MC_LOG_EVENT_CACHE_REPLACED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
                 log::i64(MC_LOG_FIELD_BYTES, droppedBytes));

        // Only touch the persisted record when there was something recorded to
        // contradict. A cold key's reset is two adapter calls and nothing else.
        persistIndexLocked(cacheKey);
    }
}

void RangeStore::deleteAllData() {
    std::lock_guard<std::mutex> lock(mutex_);

    // The adapter has no bulk-wipe in its contract, so remove each known object
    // (segment-aware) through it before clearing the in-memory coverage. For the
    // FS default this unlinks the data/segment files; the directory sweep below
    // then clears any FS temps/empty dirs (and is a harmless no-op of leftover
    // scratch for a non-FS backend, whose bytes already went via remove()).
    for (const auto& [cacheKey, rm] : indices_) {
        int64_t segSize = segmentSizeFor(cacheKey);
        if (segSize > 0) {
            int64_t lastEnd = 0;
            for (const auto& r : rm.getAll()) lastEnd = std::max(lastEnd, r.toBytes);
            int64_t maxSeg = lastEnd > 0 ? (lastEnd - 1) / segSize : -1;
            for (int64_t s = 0; s <= maxSeg; ++s) {
                storageAdapter_->remove(physSegKey(cacheKey, s));
            }
        } else {
            storageAdapter_->remove(cacheKey);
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

void RangeStore::deleteRange(const std::string& cacheKey, int64_t fromBytes, int64_t toBytes) {
    if (fromBytes >= toBytes) return;
    std::lock_guard<std::mutex> lock(mutex_);
    hydrateLocked(cacheKey);
    auto& rm = indices_[cacheKey];
    rm.remove(fromBytes, toBytes);

    int64_t segSize = segmentSizeFor(cacheKey);
    if (segSize <= 0) return;  // Sparse: index-only (legacy behaviour).

    // Segmented: reclaim any segment object that no longer holds *any* present
    // bytes after the removal - real disk reclaim via the adapter. A segment
    // that still overlaps a surviving range is kept (partial-eviction case).
    // Using "no present bytes left" rather than "fully covered by [fromBytes,toBytes)"
    // correctly handles the trailing partial segment and unaligned ranges. The
    // FS default resolves each physSegKey to its file and unlinks it.
    int64_t firstSeg = fromBytes / segSize;
    int64_t lastSeg = (toBytes - 1) / segSize;
    for (int64_t s = firstSeg; s <= lastSeg; ++s) {
        int64_t segStart = s * segSize;
        int64_t segEnd = segStart + segSize;
        auto gaps = rm.getMissing(segStart, segEnd);
        int64_t gapBytes = 0;
        for (const auto& g : gaps) gapBytes += g.toBytes - g.fromBytes;
        if (gapBytes == segEnd - segStart) {
            storageAdapter_->remove(physSegKey(cacheKey, s));
        }
    }
}

void RangeStore::setFilename(const std::string& cacheKey, const std::string& filename) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (filename.empty()) return;
    // The filename feeds the FS layout, so for the filesystem default the data
    // file's path changes with it - move the existing payload to the new path.
    // For a logical-key backend (SQLite/custom) `dataPath` is a phantom FS path
    // that never exists, so the move short-circuits at the existence check below
    // and only the in-memory filename record is updated. Either way this stays a
    // best-effort metadata pump (a failed move degrades to a re-fetchable miss).
    auto oldPath = dataPath(cacheKey);
    filenames_[cacheKey] = filename;
    auto newPath = dataPath(cacheKey);
    if (oldPath == newPath) return;

    std::error_code ec;
    // Move existing payload to the new path. We tolerate every plausible
    // failure mode without throwing because callers (including the
    // download-completion path) treat `setFilename` as a best-effort
    // metadata pump. A failed rename means the next read will reach for
    // the new path and miss - which the cache layer recovers from by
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
    if (ec) {
        // The store now believes the payload lives at newPath. It does not, so
        // every later read for this key misses on a file that is right there.
        MC_ERROR(log_, MC_LOG_EVENT_STORAGE_WRITE_FAILED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
                 log::str(MC_LOG_FIELD_PATH, newPath.filename().string()),
                 log::reason("rename-failed"), log::str(MC_LOG_FIELD_ERROR, ec.message()),
                 log::code(MC_ERROR_STORAGE_ERROR));
    }
}

std::string RangeStore::getFilename(const std::string& cacheKey) const {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = filenames_.find(cacheKey);
    if (it != filenames_.end()) return it->second;
    return "data.bin";
}

std::filesystem::path RangeStore::getFilePath(const std::string& cacheKey) const {
    std::lock_guard<std::mutex> lock(mutex_);
    // Path-based backend (FS default, caps.mmap): the object's would-be on-disk
    // path. Deliberately NOT existence-checked - callers (e.g. strategy engine)
    // probe this for the sparse data file before the first write, and expect the
    // deterministic `<layout>/<filename>` path. A backend that keeps no files
    // (§11.4) has no path to give: empty.
    if (storageAdapter_->caps().mmap) {
        if (auto p = resolvePhysicalPath(cacheKey)) return *p;
    }
    return {};
}

std::optional<std::filesystem::path> RangeStore::exclusiveKeyDir(
    const std::string& cacheKey) const {
    std::lock_guard<std::mutex> lock(mutex_);
    // Only the Hashed layout gives each key its own directory (baseDir/<hash>),
    // so it's the only one where a whole directory can be attributed to (and
    // reclaimed for) a single key. Flat/Mirror share dirs across keys → nullopt.
    if (layout_ != StorageLayout::Hashed) return std::nullopt;
    return baseDir_ / hashKey(cacheKey);
}

std::filesystem::path RangeStore::metadataPath(const std::string& cacheKey,
                                               const std::string& name) const {
    switch (layout_) {
        case StorageLayout::Hashed:
            // Mirrors indexPath: keep the sidecar inside the per-entry hashed
            // dir alongside `index.json` and the data file.
            return baseDir_ / hashKey(cacheKey) / (name + ".json");
        case StorageLayout::Flat:
        case StorageLayout::Mirror:
        default:
            // Same rationale as indexPath: namespace by key hash under `.index/`
            // so the lookup is deterministic from the key alone (the data
            // file's location depends on the filename, which the index owns).
            return baseDir_ / ".index" / (hashKey(cacheKey) + "." + name + ".json");
    }
}

void RangeStore::writeMetadata(const std::string& cacheKey, const std::string& name,
                               const std::string& json) {
    if (metadataStore_) {
        metadataStore_->save(cacheKey, name, json);
        return;
    }
    auto path = metadataPath(cacheKey, name);
    std::error_code ec;
    std::filesystem::create_directories(path.parent_path(), ec);
    std::ofstream out(path);
    out << json;
}

std::optional<std::string> RangeStore::readMetadata(const std::string& cacheKey,
                                                    const std::string& name) {
    if (metadataStore_) {
        return metadataStore_->load(cacheKey, name);
    }
    auto path = metadataPath(cacheKey, name);
    std::ifstream in(path);
    if (!in) return std::nullopt;
    std::string content((std::istreambuf_iterator<char>(in)),
                        std::istreambuf_iterator<char>());
    return content;
}

void RangeStore::eraseMetadata(const std::string& cacheKey, const std::string& name) {
    if (metadataStore_) {
        metadataStore_->erase(cacheKey, name);
        return;
    }
    std::error_code ec;
    std::filesystem::remove(metadataPath(cacheKey, name), ec);
}

void RangeStore::persistIndex(const std::string& cacheKey) {
    std::lock_guard<std::mutex> lock(mutex_);
    persistIndexLocked(cacheKey);
}

void RangeStore::persistIndexLocked(const std::string& cacheKey) {
    // Injected coverage store (design §6.5 / p8): route the record into the
    // index instead of a per-key `.index/<hash>.json` file.
    if (indexStore_) {
        RangeIndexRecord rec;
        rec.rangesJson = indices_[cacheKey].toJSON();
        auto fit = filenames_.find(cacheKey);
        if (fit != filenames_.end()) rec.filename = fit->second;
        rec.segmentSize = segmentSizeFor(cacheKey);
        indexStore_->save(cacheKey, rec);
        return;
    }

    auto idx = indexPath(cacheKey);
    // The index file lives next to the data file for Mirror/Hashed but in a
    // dedicated `.index/` subdir for Flat, so always make the index's *own*
    // parent rather than `keyDir`.
    mkdirs(idx.parent_path().string());

    nlohmann::json j;
    j["cacheKey"] = cacheKey;
    j["ranges"] = nlohmann::json::parse(indices_[cacheKey].toJSON());
    auto fit = filenames_.find(cacheKey);
    if (fit != filenames_.end() && !fit->second.empty()) {
        j["filename"] = fit->second;
    }
    // Persist the segment size so the segmented physical shape (and thus the
    // per-segment read/write/reclaim paths) survives a reload.
    int64_t segSize = segmentSizeFor(cacheKey);
    if (segSize > 0) {
        j["segmentSize"] = segSize;
    }

    std::ofstream file(idx);
    file << j.dump(2);
}

void RangeStore::loadIndex(const std::string& cacheKey) {
    std::lock_guard<std::mutex> lock(mutex_);
    loadIndexLocked(cacheKey);
}

void RangeStore::hydrateLocked(const std::string& cacheKey) {
    if (indices_.find(cacheKey) != indices_.end()) return;
    loadIndexLocked(cacheKey);
    // Mark the attempt (possibly with an empty map) so a truly-cold key only
    // ever touches the persisted record once per process.
    indices_.emplace(cacheKey, RangeMap{});
}

void RangeStore::loadIndexLocked(const std::string& cacheKey) {
    // Injected coverage store (design §6.5 / p8): hydrate from the index record.
    if (indexStore_) {
        auto rec = indexStore_->load(cacheKey);
        if (!rec) return;
        if (!rec->rangesJson.empty()) {
            indices_[cacheKey] = RangeMap::fromJSON(rec->rangesJson);
        }
        if (!rec->filename.empty()) filenames_[cacheKey] = rec->filename;
        if (rec->segmentSize > 0) segmentSizes_[cacheKey] = rec->segmentSize;
        return;
    }

    auto path = indexPath(cacheKey);
    if (!std::filesystem::exists(path)) return;

    std::ifstream file(path);
    std::string content((std::istreambuf_iterator<char>(file)),
                        std::istreambuf_iterator<char>());

    auto j = nlohmann::json::parse(content, nullptr, false);
    if (j.is_discarded()) {
        // Coverage lost, bytes still on disk: the key reads as completely
        // uncached and gets downloaded again over the top of itself.
        MC_WARN(log_, MC_LOG_EVENT_STORAGE_CORRUPT, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
                log::reason("coverage-manifest"));
        return;
    }

    if (j.contains("ranges")) {
        indices_[cacheKey] = RangeMap::fromJSON(j["ranges"].dump());
    }
    if (j.contains("filename")) {
        filenames_[cacheKey] = j["filename"].get<std::string>();
    }
    if (j.contains("segmentSize") && j["segmentSize"].is_number_integer()) {
        int64_t seg = j["segmentSize"].get<int64_t>();
        if (seg > 0) segmentSizes_[cacheKey] = seg;
    }
}

}  // namespace mediacache
