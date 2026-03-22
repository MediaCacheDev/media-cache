#pragma once
#include <jsi/jsi.h>
#include <mediacache/media_cache.h>
#include <memory>
#include <mutex>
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
};

void installMediaCache(facebook::jsi::Runtime& rt, const std::string& basePath,
                       int64_t maxSize, std::shared_ptr<mediacache::PlatformHttp> http);

}  // namespace mediacachern
