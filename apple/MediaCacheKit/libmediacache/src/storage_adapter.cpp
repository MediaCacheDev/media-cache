#include <mediacache/storage_adapter.h>
#include <mediacache/scalar_config.h>

#include <nlohmann/json.hpp>
#include <unordered_map>
#include <system_error>

#ifndef _WIN32
#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>
#endif

namespace mediacache {

// ─── Default filesystem storage adapter ─────────────────────────────────────
//
// Byte-surface mirror of FilesystemIndexAdapter. All path *policy* comes from
// the RangeStore-supplied resolver; this class only performs the raw I/O, so it
// reproduces the former inline RangeStore filesystem path verbatim.

namespace {

// Iterative POSIX mkdir -p (matches range_store.cpp's helper — std::filesystem
// create_directories misbehaves on some Apple toolchains).
bool mkParentDirs(const std::filesystem::path& filePath) {
    auto parent = filePath.parent_path();
    if (parent.empty()) return true;
#ifdef _WIN32
    std::error_code ec;
    std::filesystem::create_directories(parent, ec);
    return !ec;
#else
    std::string path = parent.string();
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
#endif
}

}  // namespace

FilesystemStorageAdapter::FilesystemStorageAdapter(PathResolver resolver,
                                                   std::filesystem::path baseDir)
    : resolve_(std::move(resolver)), baseDir_(std::move(baseDir)) {}

void FilesystemStorageAdapter::writeAt(std::string_view key, int64_t off,
                                       const uint8_t* data, size_t n) {
    if (!data || n == 0) return;
    auto path = resolve_ ? resolve_(key) : std::nullopt;
    if (!path) return;
    if (!mkParentDirs(*path)) return;
#ifndef _WIN32
    int fd = ::open(path->c_str(), O_WRONLY | O_CREAT, 0644);
    if (fd < 0) return;
    ::pwrite(fd, data, n, off);
    ::close(fd);
#endif
}

int64_t FilesystemStorageAdapter::readAt(std::string_view key, int64_t off,
                                         int64_t len, uint8_t* dst) {
    if (!dst || len <= 0) return -1;
    auto path = resolve_ ? resolve_(key) : std::nullopt;
    if (!path) return -1;
#ifndef _WIN32
    int fd = ::open(path->c_str(), O_RDONLY);
    if (fd < 0) return -1;
    auto n = ::pread(fd, dst, static_cast<size_t>(len), off);
    ::close(fd);
    return n < 0 ? -1 : static_cast<int64_t>(n);
#else
    return -1;
#endif
}

int64_t FilesystemStorageAdapter::size(std::string_view key) {
    auto path = resolve_ ? resolve_(key) : std::nullopt;
    if (!path) return -1;
    std::error_code ec;
    auto sz = std::filesystem::file_size(*path, ec);
    if (ec) return -1;
    return static_cast<int64_t>(sz);
}

void FilesystemStorageAdapter::remove(std::string_view key) {
    auto path = resolve_ ? resolve_(key) : std::nullopt;
    if (!path) return;
    std::error_code ec;
    std::filesystem::remove(*path, ec);
}

int64_t FilesystemStorageAdapter::totalBytes() {
    // Best-effort sum of every regular file under the storage root. Unused by
    // the core (disk accounting flows through the index) — provided for
    // completeness / parity with the interface contract.
    std::error_code ec;
    int64_t total = 0;
    for (auto it = std::filesystem::recursive_directory_iterator(baseDir_, ec);
         !ec && it != std::filesystem::recursive_directory_iterator();
         it.increment(ec)) {
        std::error_code fec;
        if (it->is_regular_file(fec) && !fec) {
            auto sz = it->file_size(fec);
            if (!fec) total += static_cast<int64_t>(sz);
        }
    }
    return total;
}

std::optional<std::filesystem::path> FilesystemStorageAdapter::filePath(
    std::string_view key) {
    auto path = resolve_ ? resolve_(key) : std::nullopt;
    if (!path) return std::nullopt;
    std::error_code ec;
    if (!std::filesystem::exists(*path, ec) || ec) return std::nullopt;
    return path;
}

int64_t FilesystemStorageAdapter::installFile(std::string_view key,
                                              const std::filesystem::path& srcPath,
                                              bool move) {
    auto dest = resolve_ ? resolve_(key) : std::nullopt;
    if (!dest) return -1;

    std::error_code ec;
    auto fileSize = std::filesystem::file_size(srcPath, ec);
    if (ec) return -1;

    if (!mkParentDirs(*dest)) return -1;

    // Same-key replace: drop any prior payload first.
    std::filesystem::remove(*dest, ec);

    if (move) {
        std::filesystem::rename(srcPath, *dest, ec);
        if (ec) {
            // EXDEV (cross-filesystem) is the common rename(2) failure; fall
            // back to copy + unlink so the caller still gets move semantics.
            ec.clear();
            std::filesystem::copy_file(
                srcPath, *dest, std::filesystem::copy_options::overwrite_existing, ec);
            if (ec) return -1;
            std::filesystem::remove(srcPath, ec);  // source-removal failure non-fatal
        }
    } else {
        std::filesystem::copy_file(
            srcPath, *dest, std::filesystem::copy_options::overwrite_existing, ec);
        if (ec) return -1;
    }
    return static_cast<int64_t>(fileSize);
}

ScalarConfig scalarConfigFromJson(const std::string& json) {
    ScalarConfig cfg;
    if (json.empty()) return cfg;
    auto j = nlohmann::json::parse(json, nullptr, false);
    if (j.is_discarded() || !j.is_object()) return cfg;
    for (auto it = j.begin(); it != j.end(); ++it) {
        const auto& v = it.value();
        if (v.is_boolean()) cfg[it.key()] = v.get<bool>();
        else if (v.is_number_integer()) cfg[it.key()] = static_cast<int64_t>(v.get<int64_t>());
        else if (v.is_number_unsigned()) cfg[it.key()] = static_cast<int64_t>(v.get<uint64_t>());
        else if (v.is_number_float()) cfg[it.key()] = v.get<double>();
        else if (v.is_string()) cfg[it.key()] = v.get<std::string>();
    }
    return cfg;
}

// ─── Custom storage-adapter factory registry ────────────────────────────────
// Mirrors the index-adapter / eviction-policy / cache-plugin registries.

static std::unordered_map<std::string, StorageAdapterFactory>& storageFactoryRegistry() {
    static std::unordered_map<std::string, StorageAdapterFactory> registry;
    return registry;
}

void registerStorageAdapterFactory(const std::string& typeName, StorageAdapterFactory factory) {
    if (!typeName.empty() && factory) {
        storageFactoryRegistry()[typeName] = factory;
    }
}

std::shared_ptr<IStorageAdapter> createStorageAdapterFromFactory(const std::string& typeName,
                                                                 const ScalarConfig& config) {
    auto& reg = storageFactoryRegistry();
    auto it = reg.find(typeName);
    if (it == reg.end()) return nullptr;
    return it->second(config);
}

bool hasStorageAdapterFactory(const std::string& typeName) {
    return storageFactoryRegistry().count(typeName) != 0;
}

}  // namespace mediacache
