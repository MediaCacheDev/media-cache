// Implementation of the example "xor-fs" encrypting storage adapter. See
// xor_fs_adapter_example.h for the contract.
//
// ┌─ COPYING THIS INTO A REAL APP? ────────────────────────────────────────────┐
// │ You need ONLY: the `XorFsStorageAdapter` class + the                        │
// │ `__attribute__((constructor)) registerXorFsExampleAdapter()` registration,  │
// │ with `apply` replaced by a real cipher. Everything tagged "TEST-ONLY" -     │
// │ the header include, the counters and the `extern "C"` block - exists only   │
// │ so the e2e tests can assert the adapter was exercised.                      │
// └─────────────────────────────────────────────────────────────────────────────┘

#include "xor_fs_adapter_example.h"  // TEST-ONLY (declares the counter C API)

#if __has_include(<CMediaCache/mediacache/storage_adapter.h>)
#   include <CMediaCache/mediacache/storage_adapter.h>
#else
#   include <mediacache/storage_adapter.h>
#endif

#include <atomic>
#include <filesystem>
#include <string>
#include <vector>

namespace xor_fs_example {
namespace {

std::atomic<int> g_created{0};  // TEST-ONLY

constexpr const char* kDefaultKey = "media-cache-xor-fs-demo";

class XorFsStorageAdapter final : public mediacache::IStorageAdapter {
public:
    XorFsStorageAdapter(std::filesystem::path dataDir, std::string key)
        : files_(std::move(dataDir)), key_(key.empty() ? kDefaultKey : std::move(key)) {}

    // The files keep the default layout, so the policy that names them is
    // passed straight to the filesystem adapter underneath.
    void attachPathResolver(PathResolver resolver) override {
        files_.attachPathResolver(std::move(resolver));
    }
    void attachLog(const mediacache::log::Logger& log) override { files_.attachLog(log); }

    void writeAt(std::string_view cacheKey, int64_t off, const uint8_t* data, size_t n) override {
        if (!data || n == 0) return;
        std::vector<uint8_t> sealed(data, data + n);
        apply(sealed.data(), n, off);
        files_.writeAt(cacheKey, off, sealed.data(), n);
    }

    int64_t readAt(std::string_view cacheKey, int64_t off, int64_t len, uint8_t* dst) override {
        int64_t n = files_.readAt(cacheKey, off, len, dst);
        if (n > 0) apply(dst, static_cast<size_t>(n), off);
        return n;
    }

    int64_t size(std::string_view cacheKey) override { return files_.size(cacheKey); }
    void remove(std::string_view cacheKey) override { files_.remove(cacheKey); }
    int64_t totalBytes() override { return files_.totalBytes(); }

    // Neither fast path: mapping the file, or adopting a downloaded one by
    // rename, would hand over ciphertext as the body, or store plaintext.
    Caps caps() const override { return Caps{/*mmap=*/false, /*installFile=*/false}; }

private:
    // Keyed by the absolute byte offset, so a range read decrypts the same
    // bytes a range write sealed, whatever the chunking on either side.
    void apply(uint8_t* bytes, size_t n, int64_t off) const {
        const size_t keyLen = key_.size();
        for (size_t i = 0; i < n; ++i) {
            bytes[i] ^= static_cast<uint8_t>(key_[(static_cast<size_t>(off) + i) % keyLen]);
        }
    }

    mediacache::FilesystemStorageAdapter files_;
    std::string key_;
};

std::atomic<bool> g_loaded{false};  // TEST-ONLY

__attribute__((constructor))
void registerXorFsExampleAdapter() {
    mediacache::registerStorageAdapterFactory(
        "xor-fs",
        [](const mediacache::ScalarConfig& cfg)
            -> std::shared_ptr<mediacache::IStorageAdapter> {
            g_created.fetch_add(1, std::memory_order_relaxed);  // TEST-ONLY
            // The same byte root the default filesystem adapter uses.
            std::string base = mediacache::configString(cfg, "basePath", ".");
            return std::make_shared<XorFsStorageAdapter>(
                std::filesystem::path(base) / "data",
                mediacache::configString(cfg, "key", ""));
        });
    g_loaded.store(true, std::memory_order_release);  // TEST-ONLY
}

}  // namespace
}  // namespace xor_fs_example

// ─── TEST-ONLY: exported counter C API ──────────────────────────────────────

extern "C" int mc_xor_fs_example_loaded(void) {
    return xor_fs_example::g_loaded.load(std::memory_order_acquire) ? 1 : 0;
}

extern "C" int mc_xor_fs_example_created_count(void) {
    return xor_fs_example::g_created.load(std::memory_order_relaxed);
}

extern "C" void mc_xor_fs_example_reset_counters(void) {
    xor_fs_example::g_created.store(0, std::memory_order_relaxed);
}
