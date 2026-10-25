#pragma once

// ─── ScalarConfig: typed-scalar parameter map for factory callbacks ────────
//
// Shared by the eviction-policy and cache-plugin factory registries. User
// code constructs concrete policies / plugins via a factory function:
//
//     auto factory = [](const mediacache::ScalarConfig& cfg)
//         -> std::shared_ptr<mediacache::CachePlugin> {
//         auto threshold = mediacache::configDouble(cfg, "threshold", 0.5);
//         auto mode      = mediacache::configString(cfg, "mode", "strict");
//         return std::make_shared<MyPlugin>(threshold, mode);
//     };
//
// and the host-language bridge (JNI, ObjC++, Capacitor, Flutter) populates
// the config from a JSON object / NSDictionary / ReadableMap before invoking
// the factory. Values are typed scalars (int64_t / double / std::string /
// bool) so nothing plugin-payload-sized ever crosses the bridge; only small
// configuration parameters do.
//
// ─── Why a class wrapping ``std::vector<std::pair<...>>``? ────────────────
//
// ``ScalarConfig`` lives at a hard ABI boundary: an SDK-built shared library
// (e.g. ``libmediacache_jni.so``, or ``libmediacache.a`` inside
// ``MediaCacheKit.framework``) constructs a config and hands it to a
// factory lambda defined in a *different* shared library - typically the
// app's own ``libtester_plugins.so`` on Android, a Capacitor plugin's
// framework on iOS, or anything a user drops into their native target.
//
// ``std::unordered_map`` was the original choice here. It turned out to be
// unsafe across this boundary: libc++'s internal ``__hash_table`` layout
// differs between hardening modes (release-built SDK AAR vs. debug-built
// app is the common failure mode). Iteration walks the intrusive node list
// and keeps working, but ``find()`` walks the bucket array - which needs
// the hardening metadata to be laid out the same way on both sides - and
// silently returns ``end()`` on keys that are present. That turned every
// plugin config into defaults with no diagnostic.
//
// ``std::vector<std::pair<std::string, ConfigValue>>`` has no such concern:
// three pointers + trivially-relocatable ``std::pair``s, with
// ``std::string`` / ``std::variant`` layouts guaranteed stable by libc++'s
// ABI policy. Lookups are O(n), but configs are single-digit entries and
// helpers run exactly once (at factory construction time), so the cost is
// invisible - and correctness is restored for every SDK/app build-type
// combination we ship.
//
// The public surface intentionally mirrors a subset of
// ``std::unordered_map`` (``operator[]``, ``find``, ``size``, ``empty``,
// iteration, ``count``, ``clear``) so existing user factories and bridge
// code compile against this type unchanged.

#include <cstdint>
#include <initializer_list>
#include <string>
#include <utility>
#include <variant>
#include <vector>

namespace mediacache {

using ConfigValue = std::variant<int64_t, double, std::string, bool>;

class ScalarConfig {
public:
    using value_type = std::pair<std::string, ConfigValue>;
    using container_type = std::vector<value_type>;
    using iterator = container_type::iterator;
    using const_iterator = container_type::const_iterator;

    ScalarConfig() = default;
    ScalarConfig(std::initializer_list<value_type> il)
        : entries_(il.begin(), il.end()) {}

    iterator begin() noexcept { return entries_.begin(); }
    iterator end() noexcept { return entries_.end(); }
    const_iterator begin() const noexcept { return entries_.begin(); }
    const_iterator end() const noexcept { return entries_.end(); }
    const_iterator cbegin() const noexcept { return entries_.cbegin(); }
    const_iterator cend() const noexcept { return entries_.cend(); }

    bool empty() const noexcept { return entries_.empty(); }
    std::size_t size() const noexcept { return entries_.size(); }
    void clear() noexcept { entries_.clear(); }

    iterator find(const std::string& key) noexcept {
        for (auto it = entries_.begin(); it != entries_.end(); ++it) {
            if (it->first == key) return it;
        }
        return entries_.end();
    }
    const_iterator find(const std::string& key) const noexcept {
        for (auto it = entries_.begin(); it != entries_.end(); ++it) {
            if (it->first == key) return it;
        }
        return entries_.end();
    }

    std::size_t count(const std::string& key) const noexcept {
        return find(key) == end() ? 0u : 1u;
    }

    // Insert-or-access. Matches ``std::unordered_map::operator[]`` for both
    // read and write: returns a reference that can be assigned to or
    // default-read. Missing keys append a default-constructed entry
    // (``ConfigValue{}`` - i.e. ``int64_t{0}``).
    ConfigValue& operator[](const std::string& key) {
        for (auto& e : entries_) {
            if (e.first == key) return e.second;
        }
        entries_.emplace_back(key, ConfigValue{});
        return entries_.back().second;
    }

private:
    container_type entries_;
};

// ─── Config helpers ──────────────────────────────────────────

inline double configDouble(const ScalarConfig& cfg,
                           const std::string& key, double def = 0.0) {
    auto it = cfg.find(key);
    if (it == cfg.end()) return def;
    if (auto* d = std::get_if<double>(&it->second)) return *d;
    if (auto* i = std::get_if<int64_t>(&it->second)) return static_cast<double>(*i);
    return def;
}

inline int64_t configInt(const ScalarConfig& cfg,
                         const std::string& key, int64_t def = 0) {
    auto it = cfg.find(key);
    if (it == cfg.end()) return def;
    if (auto* i = std::get_if<int64_t>(&it->second)) return *i;
    if (auto* d = std::get_if<double>(&it->second)) return static_cast<int64_t>(*d);
    return def;
}

inline std::string configString(const ScalarConfig& cfg,
                                const std::string& key,
                                const std::string& def = "") {
    auto it = cfg.find(key);
    if (it == cfg.end()) return def;
    if (auto* s = std::get_if<std::string>(&it->second)) return *s;
    return def;
}

inline bool configBool(const ScalarConfig& cfg,
                       const std::string& key, bool def = false) {
    auto it = cfg.find(key);
    if (it == cfg.end()) return def;
    if (auto* b = std::get_if<bool>(&it->second)) return *b;
    if (auto* i = std::get_if<int64_t>(&it->second)) return *i != 0;
    return def;
}

// Flatten a JSON object of scalars (`{"k": 1, "mode": "x", "on": true}`) into a
// ScalarConfig. Only scalar value types are forwarded (bool / int / double /
// string); nested objects/arrays are skipped. Empty/invalid input yields an
// empty config. Shared by the C ABI and every native SDK bridge so the adapter
// `*AdapterConfig` map is parsed identically everywhere - no bytes ever cross
// the boundary, only small typed params. (Implemented in storage_adapter.cpp so
// nlohmann stays out of this header.)
ScalarConfig scalarConfigFromJson(const std::string& json);

// The inverse, for factories on the far side of the C ABI. Always an object;
// a non-finite double, which JSON cannot hold, becomes null.
std::string scalarConfigToJson(const ScalarConfig& config);

}  // namespace mediacache
