#include <mediacache/boundary.h>
#include <mediacache/cache_strategy.h>
#include <mediacache/extension.h>
#include <mediacache/factory_registry.h>
#include <mediacache/log_events.h>

#include "ext_policy_entry.h"

#include <algorithm>
#include <cstddef>
#include <deque>
#include <exception>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

struct mc_strategy_result {
    mediacache::GetResult result;
    /** The block threw; rethrown when the strategy returns this result. */
    std::exception_ptr thrown;
};

struct mc_strategy_handler {
    /** Null once `handle` has returned. */
    mediacache::StrategyHandler* blocks;
    mediacache::log::Logger log;
    /** Stable addresses: the host holds pointers into it for the call. */
    std::deque<mc_strategy_result> results;
    /** Behind the `tags` of the last `mc_handler_entry` view. */
    mutable std::vector<mc_str_t> entryTags;
};

namespace mediacache::ext {
namespace {

using Vtable = mc_cache_strategy_vtable_t;

constexpr const char* kKind = "cache-strategy";
constexpr size_t kRequiredSize = offsetof(Vtable, handle) + sizeof(Vtable::handle);

Rejection validate(const Vtable* source, Vtable& out) {
    if (source == nullptr) return {"null-vtable", {}};
    if (!copyVtable(source, kRequiredSize, out)) {
        return {"struct-too-small", "struct_size " + std::to_string(source->struct_size) +
                                        ", needs at least " + std::to_string(kRequiredSize)};
    }
    if ((out.flags & MC_EXT_DEFERS) != 0) return {"sync-only-kind", "a strategy answers before handle returns"};
    if (out.flags != 0) return {"unknown-flags", {}};
    if (out.handle == nullptr) return {"missing-method", "handle"};
    if (out.streaming < MC_STREAMING_CACHE_FIRST || out.streaming > MC_STREAMING_NETWORK_ONLY) {
        return {"unknown-streaming", std::to_string(out.streaming)};
    }
    return {};
}

StreamingBehaviour streamingOf(int streaming) {
    switch (streaming) {
        case MC_STREAMING_NETWORK_FIRST: return StreamingBehaviour::NetworkFirst;
        case MC_STREAMING_CACHE_ONLY: return StreamingBehaviour::CacheOnly;
        case MC_STREAMING_NETWORK_ONLY: return StreamingBehaviour::NetworkOnly;
        default: return StreamingBehaviour::CacheFirst;
    }
}

const mc_strategy_result_t* keep(mc_strategy_handler_t& handler, GetResult result,
                                 std::exception_ptr thrown = nullptr) {
    return &handler.results.emplace_back(mc_strategy_result{std::move(result), std::move(thrown)});
}

// Runs one building block. An exception must not unwind through the host's
// frames, so it becomes a failed result the strategy can inspect - and is
// rethrown if the strategy hands that result back.
template <typename Block>
const mc_strategy_result_t* run(mc_strategy_handler_t* handler, Block&& block) {
    if (handler == nullptr || handler->blocks == nullptr) return nullptr;
    try {
        std::optional<GetResult> result = block(*handler->blocks);
        return result ? keep(*handler, std::move(*result)) : nullptr;
    } catch (const std::exception& e) {
        GetResult failure = handler->blocks->miss(e.what());
        return keep(*handler, std::move(failure), std::current_exception());
    } catch (...) {
        GetResult failure = handler->blocks->miss("unknown error");
        return keep(*handler, std::move(failure), std::current_exception());
    }
}

/** A C vtable behind `ICacheStrategy`. */
class CCacheStrategy final : public ICacheStrategy {
public:
    CCacheStrategy(const Vtable& vtable, void* self, std::string typeName,
                   std::shared_ptr<const FactoryData> origin)
        : vt_(vtable), self_(self), typeName_(std::move(typeName)), origin_(std::move(origin)) {
        if (vt_.attach != nullptr) vt_.attach(self_, &host_);
    }

    ~CCacheStrategy() override {
        if (vt_.destroy != nullptr) vt_.destroy(self_);
    }

    std::string type() const override { return typeName_; }
    void attachLog(const log::Logger& log) override { host_.setLog(log); }
    StreamingBehaviour streaming() const override { return streamingOf(vt_.streaming); }

    GetResult handle(StrategyHandler& blocks) override {
        mc_strategy_handler handler{&blocks, host_.log(), {}, {}};
        const mc_strategy_result_t* returned = vt_.handle(self_, &handler);
        handler.blocks = nullptr;

        const auto produced = std::find_if(handler.results.begin(), handler.results.end(),
                                           [returned](const mc_strategy_result& r) { return &r == returned; });
        if (produced == handler.results.end()) {
            GetResult invalid = blocks.miss("strategy \"" + typeName_ +
                                            "\" returned a result no building block produced for this call");
            invalid.errorCode = MC_ERROR_STRATEGY_RESULT_INVALID;
            return invalid;
        }
        if (produced->thrown) std::rethrow_exception(produced->thrown);
        return produced->result;
    }

private:
    const Vtable vt_;
    void* const self_;
    const std::string typeName_;
    /** Keeps the factory data alive while an instance it built exists. */
    const std::shared_ptr<const FactoryData> origin_;
    mc_ext_host host_;
};

}  // namespace
}  // namespace mediacache::ext

using namespace mediacache;

extern "C" {

mc_str_t mc_handler_url(const mc_strategy_handler_t* handler) {
    if (handler == nullptr || handler->blocks == nullptr) return {};
    return ext::borrowed(handler->blocks->url());
}

mc_str_t mc_handler_cache_key(const mc_strategy_handler_t* handler) {
    if (handler == nullptr || handler->blocks == nullptr) return {};
    return ext::borrowed(handler->blocks->cacheKey());
}

int mc_handler_freshness(const mc_strategy_handler_t* handler) {
    if (handler == nullptr || handler->blocks == nullptr) return MC_FRESHNESS_MISSING;
    switch (handler->blocks->freshness()) {
        case Freshness::Fresh: return MC_FRESHNESS_FRESH;
        case Freshness::Stale: return MC_FRESHNESS_STALE;
        case Freshness::Expired: return MC_FRESHNESS_EXPIRED;
        case Freshness::Missing: return MC_FRESHNESS_MISSING;
    }
    return MC_FRESHNESS_MISSING;
}

int mc_handler_entry(const mc_strategy_handler_t* handler, mc_policy_entry_t* out) {
    if (handler == nullptr || handler->blocks == nullptr || out == nullptr) return 0;
    const std::optional<CacheEntry>& entry = handler->blocks->entry();
    if (!entry) return 0;
    auto& tags = handler->entryTags;
    tags = ext::tagsOf(*entry);
    *out = ext::viewOf(handler->blocks->cacheKey(), *entry, tags.empty() ? nullptr : tags.data(),
                       ext::borrowed);
    return 1;
}

const mc_strategy_result_t* mc_handler_cache_match(mc_strategy_handler_t* handler, int accept_stale,
                                                   int accept_must_revalidate) {
    CacheMatchOptions match;
    match.acceptStale = accept_stale != 0;
    match.acceptMustRevalidate = accept_must_revalidate != 0;
    return ext::run(handler, [match](StrategyHandler& blocks) { return blocks.cacheMatch(match); });
}

const mc_strategy_result_t* mc_handler_fetch_and_cache_put(mc_strategy_handler_t* handler,
                                                           int64_t deadline_ms) {
    return ext::run(handler, [deadline_ms](StrategyHandler& blocks) {
        return std::optional<GetResult>(blocks.fetchAndCachePut(deadline_ms < 0 ? -1 : deadline_ms));
    });
}

const mc_strategy_result_t* mc_handler_fetch(mc_strategy_handler_t* handler) {
    return ext::run(handler, [](StrategyHandler& blocks) { return std::optional<GetResult>(blocks.fetch()); });
}

const mc_strategy_result_t* mc_handler_serve_stale(mc_strategy_handler_t* handler) {
    return ext::run(handler, [](StrategyHandler& blocks) { return blocks.serveStale(); });
}

int mc_handler_revalidate(mc_strategy_handler_t* handler) {
    if (handler == nullptr || handler->blocks == nullptr) return -1;
    try {
        handler->blocks->revalidate();
        return 0;
    } catch (const std::exception& e) {
        MC_WARN(handler->log, MC_LOG_EVENT_REVALIDATE_FAILED,
                log::str(MC_LOG_FIELD_CACHE_KEY, handler->blocks->cacheKey()),
                log::str(MC_LOG_FIELD_ERROR, e.what()), log::code(boundary::codeForException(e)));
    } catch (...) {
        MC_WARN(handler->log, MC_LOG_EVENT_REVALIDATE_FAILED,
                log::str(MC_LOG_FIELD_CACHE_KEY, handler->blocks->cacheKey()),
                log::str(MC_LOG_FIELD_ERROR, "unknown error"));
    }
    return -1;
}

const mc_strategy_result_t* mc_handler_miss(mc_strategy_handler_t* handler, const char* message) {
    const std::string text = message != nullptr ? message : "";
    return ext::run(handler, [&text](StrategyHandler& blocks) { return std::optional<GetResult>(blocks.miss(text)); });
}

int mc_strategy_result_ok(const mc_strategy_result_t* result) {
    return result != nullptr && result->result.error.empty() ? 1 : 0;
}

mc_str_t mc_strategy_result_error(const mc_strategy_result_t* result) {
    if (result == nullptr) return {};
    return ext::borrowed(result->result.error);
}

int mc_register_cache_strategy(const char* type_name, const mc_cache_strategy_vtable_t* vtable,
                               mc_ext_create_fn create, void* factory_data, mc_ext_release_fn release) {
    MC_CAPI_ENTER();
    constexpr const char* fn = "mc_register_cache_strategy";
    ext::Rejection rejection;
    mc_cache_strategy_vtable_t vt{};
    if (type_name == nullptr || *type_name == '\0') rejection = {"empty-type-name", {}};
    else if (isBuiltInStrategyType(type_name)) rejection = {"builtin-type", type_name};
    else if (create == nullptr) rejection = {"null-create", {}};
    else rejection = ext::validate(vtable, vt);
    if (rejection) {
        ext::reportRejection(fn, ext::kKind, type_name, rejection);
        return -1;
    }
    auto data = std::make_shared<const ext::FactoryData>(factory_data, release);
    const std::string name = type_name;
    cacheStrategyFactories().add(
        name, [vt, create, data, name](const ScalarConfig& config) -> std::shared_ptr<ICacheStrategy> {
            void* self = ext::createInstance(create, *data, ext::kKind, name, scalarConfigToJson(config));
            return std::make_shared<ext::CCacheStrategy>(vt, self, name, data);
        });
    return 0;
    MC_CAPI_EXIT("mc_register_cache_strategy", -1);
}

int mc_unregister_cache_strategy(const char* type_name) {
    MC_CAPI_ENTER();
    if (type_name == nullptr) return 0;
    return unregisterCacheStrategyFactory(type_name) ? 1 : 0;
    MC_CAPI_EXIT("mc_unregister_cache_strategy", 0);
}

int mc_has_cache_strategy_factory(const char* type_name) {
    MC_CAPI_ENTER();
    if (type_name == nullptr) return 0;
    return hasCacheStrategyFactory(type_name) ? 1 : 0;
    MC_CAPI_EXIT("mc_has_cache_strategy_factory", 0);
}

}  // extern "C"
