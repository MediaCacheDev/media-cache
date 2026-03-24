#pragma once
#include <jsi/jsi.h>
#include <mediacache/media_cache.h>
#include <mediacache/streaming_session.h>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>

namespace mediacachern {

class MediaCacheHostObject : public facebook::jsi::HostObject {
public:
    MediaCacheHostObject(mediacache::MediaCacheConfig config);
    ~MediaCacheHostObject() override;

    facebook::jsi::Value get(facebook::jsi::Runtime& rt,
                             const facebook::jsi::PropNameID& name) override;
    std::vector<facebook::jsi::PropNameID> getPropertyNames(facebook::jsi::Runtime& rt) override;

private:
    mediacache::MediaCache cache_;

    std::mutex listenerMutex_;
    int nextListenerId_ = 1;
    std::unordered_map<int, std::function<void()>> unsubscribers_;

    facebook::jsi::Value makeGetFunction(facebook::jsi::Runtime& rt);
    facebook::jsi::Value makeHasFunction(facebook::jsi::Runtime& rt);
    facebook::jsi::Value makeInvalidateFunction(facebook::jsi::Runtime& rt);
    facebook::jsi::Value makeInvalidateByTagFunction(facebook::jsi::Runtime& rt);
    facebook::jsi::Value makeClearFunction(facebook::jsi::Runtime& rt);
    facebook::jsi::Value makeStatsFunction(facebook::jsi::Runtime& rt);
    facebook::jsi::Value makeMetricsFunction(facebook::jsi::Runtime& rt);
    facebook::jsi::Value makeResetMetricsFunction(facebook::jsi::Runtime& rt);
    facebook::jsi::Value makeListAllFunction(facebook::jsi::Runtime& rt);
    facebook::jsi::Value makeSyncFunction(facebook::jsi::Runtime& rt);
    facebook::jsi::Value makeCancelDownloadFunction(facebook::jsi::Runtime& rt);
    facebook::jsi::Value makeCancelAllDownloadsFunction(facebook::jsi::Runtime& rt);
    facebook::jsi::Value makeCreateVideoSourceFunction(facebook::jsi::Runtime& rt);
    facebook::jsi::Value makeOnFunction(facebook::jsi::Runtime& rt);
    facebook::jsi::Value makeRemoveListenerFunction(facebook::jsi::Runtime& rt);
    facebook::jsi::Value makeDestroyFunction(facebook::jsi::Runtime& rt);

    facebook::jsi::Value makeCreateStreamingSessionFunction(facebook::jsi::Runtime& rt);
    facebook::jsi::Value makeDestroyStreamingSessionFunction(facebook::jsi::Runtime& rt);
    facebook::jsi::Value makeGetBufferedRangesFunction(facebook::jsi::Runtime& rt);
    facebook::jsi::Value makeGetTotalSizeFunction(facebook::jsi::Runtime& rt);
    facebook::jsi::Value makeRequestRangeFunction(facebook::jsi::Runtime& rt);
    facebook::jsi::Value makeSessionPlayerIdleFunction(facebook::jsi::Runtime& rt);

    std::mutex sessionMutex_;
    int nextSessionId_ = 1;
    std::unordered_map<int, std::shared_ptr<mediacache::StreamingSession>> sessions_;
};

/**
 * Callback that resolves (name, location) into a filesystem base path.
 * location is one of: "cache", "files", "documents".
 */
using PathResolver = std::function<std::string(const std::string& name, const std::string& location)>;

/**
 * Registers `global.__createMediaCache(config)` — a JS-callable factory
 * that creates a new MediaCacheHostObject per invocation.
 *
 * @param rt        JSI Runtime
 * @param resolver  Platform-specific path resolver
 * @param http      PlatformHttp implementation shared across instances
 */
void installMediaCacheFactory(facebook::jsi::Runtime& rt,
                              PathResolver resolver,
                              std::shared_ptr<mediacache::PlatformHttp> http);

}  // namespace mediacachern
