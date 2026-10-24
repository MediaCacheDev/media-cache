#include <mediacache/boundary.h>
#include <mediacache/ext_instances.h>
#include <mediacache/extension.h>
#include <mediacache/factory_registry.h>

#include <cstddef>
#include <memory>
#include <string>
#include <utility>

struct mc_storage_adapter {
    std::shared_ptr<mediacache::IStorageAdapter> adapter;
};

namespace mediacache::ext {
namespace {

using Vtable = mc_storage_adapter_vtable_t;

constexpr const char* kKind = "storage-adapter";
constexpr size_t kRequiredSize = offsetof(Vtable, remove) + sizeof(Vtable::remove);

Rejection validate(const Vtable* source, Vtable& out) {
    if (source == nullptr) return {"null-vtable", {}};
    if (!copyVtable(source, kRequiredSize, out)) {
        return {"struct-too-small", "struct_size " + std::to_string(source->struct_size) +
                                        ", needs at least " + std::to_string(kRequiredSize)};
    }
    if ((out.flags & ~MC_EXT_DEFERS) != 0) return {"unknown-flags", {}};
    if (out.write_at == nullptr) return {"missing-method", "write_at"};
    if (out.read_at == nullptr) return {"missing-method", "read_at"};
    if (out.remove == nullptr) return {"missing-method", "remove"};
    return {};
}

/** A C vtable behind `IStorageAdapter`. */
class CStorageAdapter final : public IStorageAdapter {
public:
    CStorageAdapter(const Vtable& vtable, void* self, std::string typeName,
                    std::shared_ptr<const FactoryData> origin)
        : vt_(vtable), self_(self), typeName_(std::move(typeName)), origin_(std::move(origin)) {
        if (vt_.attach != nullptr) vt_.attach(self_, &host_);
    }

    ~CStorageAdapter() override {
        if (vt_.destroy != nullptr) vt_.destroy(self_);
    }

    void attachLog(const log::Logger& log) override { host_.setLog(log); }
    void attachPathResolver(PathResolver resolve) override { host_.setResolver(std::move(resolve)); }

    void writeAt(std::string_view cacheKey, int64_t off, const uint8_t* data, size_t n) override {
        Call call = start("write_at");
        vt_.write_at(self_, call.input(cacheKey), off, call.input(data, n), n, call.get());
        const Result& result = call.wait();
        if (result.status != MC_CALL_OK) call.unexpected(result.status);
    }

    int64_t readAt(std::string_view cacheKey, int64_t off, int64_t len, uint8_t* dst) override {
        if (len <= 0) return 0;
        Call call = start("read_at");
        uint8_t* out = call.output(dst, static_cast<size_t>(len));
        vt_.read_at(self_, call.input(cacheKey), off, out, static_cast<size_t>(len), call.get());
        const Result& result = call.wait();
        if (result.status == MC_CALL_NOT_FOUND) return -1;
        if (result.status == MC_CALL_UNSUPPORTED) {
            call.fail(MC_ERROR_STORAGE_UNREADABLE, "this adapter cannot read its bytes back");
        }
        if (!result.hasInt || result.intValue < 0 || result.intValue > len) {
            call.fail(MC_ERROR_EXTENSION_FAILED,
                      "completed without a byte count between 0 and " + std::to_string(len));
        }
        return result.intValue;
    }

    int64_t size(std::string_view cacheKey) override {
        if (vt_.size == nullptr) return -1;
        Call call = start("size");
        vt_.size(self_, call.input(cacheKey), call.get());
        return intOrAbsent(call, call.wait());
    }

    void remove(std::string_view cacheKey) override {
        Call call = start("remove");
        vt_.remove(self_, call.input(cacheKey), call.get());
        const Result& result = call.wait();
        if (result.status != MC_CALL_OK && result.status != MC_CALL_NOT_FOUND) {
            call.unexpected(result.status);
        }
    }

    int64_t totalBytes() override {
        if (vt_.total_bytes == nullptr) return 0;
        Call call = start("total_bytes");
        vt_.total_bytes(self_, call.get());
        const int64_t total = intOrAbsent(call, call.wait());
        return total < 0 ? 0 : total;
    }

    Caps caps() const override {
        return Caps{/*mmap=*/vt_.file_path != nullptr, /*installFile=*/vt_.install_file != nullptr};
    }

    std::optional<std::filesystem::path> filePath(std::string_view cacheKey) override {
        if (vt_.file_path == nullptr) return std::nullopt;
        Call call = start("file_path");
        vt_.file_path(self_, call.input(cacheKey), call.get());
        const Result& result = call.wait();
        if (result.status != MC_CALL_OK) return std::nullopt;
        if (!result.hasBytes) call.fail(MC_ERROR_EXTENSION_FAILED, "completed without a path");
        return std::filesystem::path(result.bytes);
    }

    int64_t installFile(std::string_view cacheKey, const std::filesystem::path& srcPath,
                        bool move) override {
        if (vt_.install_file == nullptr) return -1;
        Call call = start("install_file");
        const std::string src = srcPath.string();
        vt_.install_file(self_, call.input(cacheKey), call.input(src), move ? 1 : 0, call.get());
        return intOrAbsent(call, call.wait());
    }

private:
    Call start(const char* method) const {
        return Call(policyFor(vt_.flags, vt_.call_timeout_ms, host_.log()),
                    Site{kKind, typeName_, method});
    }

    // OK carries a count; NOT_FOUND and UNSUPPORTED are the interface's -1.
    static int64_t intOrAbsent(const Call& call, const Result& result) {
        if (result.status != MC_CALL_OK) return -1;
        if (!result.hasInt) call.fail(MC_ERROR_EXTENSION_FAILED, "completed without a value");
        return result.intValue;
    }

    const Vtable vt_;
    void* const self_;
    const std::string typeName_;
    const std::shared_ptr<const FactoryData> origin_;
    mc_ext_host host_;
};

}  // namespace

std::shared_ptr<IStorageAdapter> takeStorageAdapter(mc_storage_adapter_t handle) {
    if (handle == nullptr) return nullptr;
    std::shared_ptr<IStorageAdapter> adapter = std::move(handle->adapter);
    delete handle;
    return adapter;
}

}  // namespace mediacache::ext

using namespace mediacache;

extern "C" {

int mc_register_storage_adapter(const char* type_name, const mc_storage_adapter_vtable_t* vtable,
                                mc_ext_create_fn create, void* factory_data,
                                mc_ext_release_fn release) {
    MC_CAPI_ENTER();
    constexpr const char* fn = "mc_register_storage_adapter";
    ext::Rejection rejection;
    mc_storage_adapter_vtable_t vt{};
    if (type_name == nullptr || *type_name == '\0') rejection = {"empty-type-name", {}};
    else if (create == nullptr) rejection = {"null-create", {}};
    else rejection = ext::validate(vtable, vt);
    if (rejection) {
        ext::reportRejection(fn, ext::kKind, type_name, rejection);
        return -1;
    }
    auto data = std::make_shared<const ext::FactoryData>(factory_data, release);
    const std::string name = type_name;
    storageAdapterFactories().add(
        name, [vt, create, data, name](const ScalarConfig& config) -> std::shared_ptr<IStorageAdapter> {
            void* self = ext::createInstance(create, *data, ext::kKind, name, scalarConfigToJson(config));
            return std::make_shared<ext::CStorageAdapter>(vt, self, name, data);
        });
    return 0;
    MC_CAPI_EXIT("mc_register_storage_adapter", -1);
}

int mc_unregister_storage_adapter(const char* type_name) {
    MC_CAPI_ENTER();
    if (type_name == nullptr) return 0;
    return unregisterStorageAdapterFactory(type_name) ? 1 : 0;
    MC_CAPI_EXIT("mc_unregister_storage_adapter", 0);
}

mc_storage_adapter_t mc_storage_adapter_wrap(const mc_storage_adapter_vtable_t* vtable, void* self) {
    MC_CAPI_ENTER();
    mc_storage_adapter_vtable_t vt{};
    if (const ext::Rejection rejection = ext::validate(vtable, vt)) {
        ext::reportRejection("mc_storage_adapter_wrap", ext::kKind, nullptr, rejection);
        return nullptr;
    }
    auto handle = std::make_unique<mc_storage_adapter>();
    handle->adapter = std::make_shared<ext::CStorageAdapter>(vt, self, std::string(), nullptr);
    return handle.release();
    MC_CAPI_EXIT("mc_storage_adapter_wrap", nullptr);
}

void mc_storage_adapter_release(mc_storage_adapter_t adapter) { delete adapter; }

}  // extern "C"
