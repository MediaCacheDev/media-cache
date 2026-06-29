#include <mediacache/storage_adapter.h>
#include <mediacache/scalar_config.h>

#include <nlohmann/json.hpp>
#include <unordered_map>

namespace mediacache {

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
