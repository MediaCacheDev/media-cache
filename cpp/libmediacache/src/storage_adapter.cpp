#include <mediacache/storage_adapter.h>
#include <mediacache/factory_registry.h>
#include <cstdint>
#include <mediacache/scalar_config.h>

#include <nlohmann/json.hpp>
#include <cerrno>
#include <cstring>
#include <string>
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

// Iterative POSIX mkdir -p (matches range_store.cpp's helper - std::filesystem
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

FilesystemStorageAdapter::FilesystemStorageAdapter(std::filesystem::path baseDir)
    : baseDir_(std::move(baseDir)) {}

FilesystemStorageAdapter::FilesystemStorageAdapter(PathResolver resolver,
                                                   std::filesystem::path baseDir)
    : resolve_(std::move(resolver)), baseDir_(std::move(baseDir)) {}

// Paths are logged relative to the storage root: an absolute one carries the
// username on desktop and the app container UUID on iOS, neither of which
// belongs in a log the host may ship somewhere.
std::string FilesystemStorageAdapter::relativePath(const std::filesystem::path& path) const {
    std::error_code ec;
    auto rel = std::filesystem::relative(path, baseDir_, ec);
    if (ec || rel.empty()) return path.filename().string();
    return rel.string();
}

void FilesystemStorageAdapter::writeAt(std::string_view cacheKey, int64_t off,
                                       const uint8_t* data, size_t n) {
    if (!data || n == 0) return;
    const std::string cacheKeyStr(cacheKey);
    // Every failure below is silent to the caller - the interface returns void,
    // and the RangeStore marks the range covered regardless. The index then
    // claims bytes that are not on disk, and the symptom appears much later as
    // a read that returns nothing. These records are the only warning.
    auto path = resolve_ ? resolve_(cacheKey) : std::nullopt;
    if (!path) {
        MC_ERROR(log_, MC_LOG_EVENT_STORAGE_WRITE_FAILED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKeyStr),
                 log::i64(MC_LOG_FIELD_BYTES, n), log::reason("unresolvable-key"),
                 log::code(MC_ERROR_STORAGE_ERROR));
        return;
    }
    if (!mkParentDirs(*path)) {
        MC_ERROR(log_, MC_LOG_EVENT_STORAGE_WRITE_FAILED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKeyStr),
                 log::str(MC_LOG_FIELD_PATH, relativePath(*path)),
                 log::i64(MC_LOG_FIELD_BYTES, n), log::reason("mkdir-failed"),
                 log::str(MC_LOG_FIELD_ERROR, std::strerror(errno)),
                 log::code(MC_ERROR_STORAGE_ERROR));
        return;
    }
#ifndef _WIN32
    int fd = ::open(path->c_str(), O_WRONLY | O_CREAT, 0644);
    if (fd < 0) {
        MC_ERROR(log_, MC_LOG_EVENT_STORAGE_WRITE_FAILED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKeyStr),
                 log::str(MC_LOG_FIELD_PATH, relativePath(*path)),
                 log::i64(MC_LOG_FIELD_BYTES, n), log::reason("open-failed"),
                 log::str(MC_LOG_FIELD_ERROR, std::strerror(errno)),
                 log::code(MC_ERROR_STORAGE_ERROR));
        return;
    }
    const auto written = ::pwrite(fd, data, n, off);
    ::close(fd);
    // A short write is the one that produces a file of the right length with
    // the wrong contents, so it is worth distinguishing from a failed one.
    if (written < 0 || static_cast<size_t>(written) != n) {
        MC_ERROR(log_, MC_LOG_EVENT_STORAGE_WRITE_FAILED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKeyStr),
                 log::str(MC_LOG_FIELD_PATH, relativePath(*path)),
                 log::i64(MC_LOG_FIELD_BYTES, n),
                 log::i64(MC_LOG_FIELD_FROM_BYTES, off),
                 log::reason(written < 0 ? "write-failed" : "short-write"),
                 log::str(MC_LOG_FIELD_ERROR, written < 0 ? std::strerror(errno) : nullptr),
                 log::code(MC_ERROR_STORAGE_ERROR));
    }
#endif
}

int64_t FilesystemStorageAdapter::readAt(std::string_view cacheKey, int64_t off,
                                         int64_t len, uint8_t* dst) {
    if (!dst || len <= 0) return -1;
    auto path = resolve_ ? resolve_(cacheKey) : std::nullopt;
    if (!path) return -1;
#ifndef _WIN32
    int fd = ::open(path->c_str(), O_RDONLY);
    if (fd < 0) {
        // Absent is normal - a miss, or bytes evicted between the index lookup
        // and the read. Anything else means the file is there and unreadable,
        // which the caller cannot distinguish and would report as a miss.
        const int level = errno == ENOENT ? MC_LOG_DEBUG : MC_LOG_WARN;
        MC_LOG(log_, level, MC_LOG_EVENT_STORAGE_READ_FAILED,
               log::str(MC_LOG_FIELD_CACHE_KEY, std::string(cacheKey)),
               log::str(MC_LOG_FIELD_PATH, relativePath(*path)), log::reason("open-failed"),
               log::str(MC_LOG_FIELD_ERROR, std::strerror(errno)));
        return -1;
    }
    auto n = ::pread(fd, dst, static_cast<size_t>(len), off);
    ::close(fd);
    if (n < 0) {
        MC_WARN(log_, MC_LOG_EVENT_STORAGE_READ_FAILED,
                log::str(MC_LOG_FIELD_CACHE_KEY, std::string(cacheKey)),
                log::str(MC_LOG_FIELD_PATH, relativePath(*path)), log::reason("read-failed"),
                log::i64(MC_LOG_FIELD_FROM_BYTES, off), log::i64(MC_LOG_FIELD_RANGE_LENGTH, len),
                log::str(MC_LOG_FIELD_ERROR, std::strerror(errno)));
        return -1;
    }
    return static_cast<int64_t>(n);
#else
    return -1;
#endif
}

int64_t FilesystemStorageAdapter::size(std::string_view cacheKey) {
    auto path = resolve_ ? resolve_(cacheKey) : std::nullopt;
    if (!path) return -1;
    std::error_code ec;
    auto sz = std::filesystem::file_size(*path, ec);
    if (ec) return -1;
    return static_cast<int64_t>(sz);
}

void FilesystemStorageAdapter::remove(std::string_view cacheKey) {
    auto path = resolve_ ? resolve_(cacheKey) : std::nullopt;
    if (!path) return;
    std::error_code ec;
    std::filesystem::remove(*path, ec);
    if (ec) {
        // The index has already forgotten these bytes, so nothing will try
        // again: the space stays used and the cache runs above its budget.
        MC_WARN(log_, MC_LOG_EVENT_STORAGE_DELETE_FAILED,
                log::str(MC_LOG_FIELD_CACHE_KEY, std::string(cacheKey)),
                log::str(MC_LOG_FIELD_PATH, relativePath(*path)), log::reason("remove-failed"),
                log::str(MC_LOG_FIELD_ERROR, ec.message()));
    }
}

int64_t FilesystemStorageAdapter::totalBytes() {
    // Best-effort sum of every regular file under the storage root. Unused by
    // the core (disk accounting flows through the index) - provided for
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
    std::string_view cacheKey) {
    auto path = resolve_ ? resolve_(cacheKey) : std::nullopt;
    if (!path) return std::nullopt;
    std::error_code ec;
    if (!std::filesystem::exists(*path, ec) || ec) return std::nullopt;
    return path;
}

int64_t FilesystemStorageAdapter::installFile(std::string_view cacheKey,
                                              const std::filesystem::path& srcPath,
                                              bool move) {
    auto dest = resolve_ ? resolve_(cacheKey) : std::nullopt;
    if (!dest) return -1;

    std::error_code ec;
    auto fileSize = std::filesystem::file_size(srcPath, ec);
    if (ec) {
        MC_ERROR(log_, MC_LOG_EVENT_STORAGE_WRITE_FAILED,
                 log::str(MC_LOG_FIELD_CACHE_KEY, std::string(cacheKey)), log::reason("source-unreadable"),
                 log::str(MC_LOG_FIELD_ERROR, ec.message()), log::code(MC_ERROR_STORAGE_ERROR));
        return -1;
    }

    if (!mkParentDirs(*dest)) {
        MC_ERROR(log_, MC_LOG_EVENT_STORAGE_WRITE_FAILED,
                 log::str(MC_LOG_FIELD_CACHE_KEY, std::string(cacheKey)),
                 log::str(MC_LOG_FIELD_PATH, relativePath(*dest)), log::reason("mkdir-failed"),
                 log::code(MC_ERROR_STORAGE_ERROR));
        return -1;
    }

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
            if (ec) {
                MC_ERROR(log_, MC_LOG_EVENT_STORAGE_WRITE_FAILED,
                         log::str(MC_LOG_FIELD_CACHE_KEY, std::string(cacheKey)),
                         log::str(MC_LOG_FIELD_PATH, relativePath(*dest)),
                         log::i64(MC_LOG_FIELD_BYTES, static_cast<int64_t>(fileSize)),
                         log::reason("copy-failed"), log::str(MC_LOG_FIELD_ERROR, ec.message()),
                         log::code(MC_ERROR_STORAGE_ERROR));
                return -1;
            }
            std::filesystem::remove(srcPath, ec);
            if (ec) {
                // The bytes are installed, so the caller succeeded; what is left
                // is a temp file nobody will ever delete.
                MC_WARN(log_, MC_LOG_EVENT_STORAGE_DELETE_FAILED,
                        log::str(MC_LOG_FIELD_CACHE_KEY, std::string(cacheKey)),
                        log::reason("source-not-removed"),
                        log::str(MC_LOG_FIELD_ERROR, ec.message()));
                ec.clear();
            }
        }
    } else {
        std::filesystem::copy_file(
            srcPath, *dest, std::filesystem::copy_options::overwrite_existing, ec);
        if (ec) {
            MC_ERROR(log_, MC_LOG_EVENT_STORAGE_WRITE_FAILED,
                     log::str(MC_LOG_FIELD_CACHE_KEY, std::string(cacheKey)),
                     log::str(MC_LOG_FIELD_PATH, relativePath(*dest)),
                     log::i64(MC_LOG_FIELD_BYTES, static_cast<int64_t>(fileSize)),
                     log::reason("copy-failed"), log::str(MC_LOG_FIELD_ERROR, ec.message()),
                     log::code(MC_ERROR_STORAGE_ERROR));
            return -1;
        }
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

std::string scalarConfigToJson(const ScalarConfig& config) {
    nlohmann::json j = nlohmann::json::object();
    for (const auto& [key, value] : config) {
        std::visit([&j, &k = key](const auto& v) { j[k] = v; }, value);
    }
    return j.dump();
}

// ─── Custom storage-adapter factory registry ────────────────────────────────
// Mirrors the index-adapter / eviction-policy / cache-plugin registries.

/**
 * The filesystem backend is registered here like any other, rather than being
 * reached by a special case in `RangeStore`. That is what gives it a name
 * callers can ask for (`storageAdapterType = "filesystem"`), see reported by
 * `hasStorageAdapterFactory`, and - the reason it matters - override, since a
 * host registering its own `"filesystem"` factory now replaces the default
 * instead of having no way to reach it.
 *
 * The layout policy is not passed here; it arrives via `attachPathResolver`
 * once `RangeStore` has one to give (see the class docs for why it cannot be
 * configuration).
 */
FactoryRegistry<IStorageAdapter>& storageAdapterFactories() {
    static auto* registry = new FactoryRegistry<IStorageAdapter>(
        "storage-adapter",
        {{FilesystemStorageAdapter::kTypeName,
          [](const ScalarConfig& config) -> std::shared_ptr<IStorageAdapter> {
              // `dataDir` names the byte root outright; `basePath` is the cache
              // root, whose data lives in a `data` subdirectory. Either is enough.
              std::string dir = configString(config, "dataDir", "");
              if (dir.empty()) {
                  const std::string basePath = configString(config, "basePath", "");
                  dir = basePath.empty() ? "." : basePath + "/data";
              }
              return std::make_shared<FilesystemStorageAdapter>(std::filesystem::path(dir));
          }}});
    return *registry;
}

void registerStorageAdapterFactory(const std::string& typeName, StorageAdapterFactory factory) {
    if (factory != nullptr) storageAdapterFactories().add(typeName, factory);
}

std::shared_ptr<IStorageAdapter> createStorageAdapterFromFactory(const std::string& typeName,
                                                                 const ScalarConfig& config) {
    return storageAdapterFactories().create(typeName, config);
}

bool hasStorageAdapterFactory(const std::string& typeName) {
    return storageAdapterFactories().has(typeName);
}

bool unregisterStorageAdapterFactory(const std::string& typeName) {
    return storageAdapterFactories().remove(typeName);
}

}  // namespace mediacache
