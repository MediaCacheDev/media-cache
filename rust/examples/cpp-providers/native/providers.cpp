// The app's own extensions, in C++ against the core's interfaces. Rust
// selects them by the names registered here.

#include <mediacache/cache_plugin.h>

#include <memory>
#include <stdexcept>
#include <string>

namespace {

/** Refuses every request to one host. */
class RefuseHost final : public mediacache::CachePlugin {
public:
    explicit RefuseHost(std::string host) : host_(std::move(host)) {}

    std::string name() const override { return "example-refuse-host"; }

    void requestWillStart(const mediacache::PluginContext& ctx) override {
        if (!host_.empty() && ctx.url.find("://" + host_ + "/") != std::string::npos) {
            throw std::runtime_error("example-refuse-host: " + host_ + " is refused");
        }
    }

private:
    std::string host_;
};

}  // namespace

// Called from Rust before any cache is created. A static constructor would
// do the same, but the linker drops an object nobody references from a
// static library, constructor and all.
extern "C" void example_register_providers() {
    mediacache::registerCachePluginFactory(
        "example-refuse-host",
        [](const mediacache::ScalarConfig& config) -> std::shared_ptr<mediacache::CachePlugin> {
            return std::make_shared<RefuseHost>(mediacache::configString(config, "host", ""));
        });
}
