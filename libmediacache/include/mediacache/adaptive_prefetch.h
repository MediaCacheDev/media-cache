#pragma once
#include "streaming_session.h"
#include "download_manager.h"
#include "event_emitter.h"

namespace mediacache {

enum class PrefetchPhase {
    Initial,
    Streaming,
    Paused,
    Seeking
};

struct AdaptivePrefetchConfig {
    int64_t initialChunkSize = 512 * 1024;
    int64_t prefetchWindowMs = 10000;
    bool pauseOnPause = true;
};

class AdaptivePrefetchStrategy {
public:
    AdaptivePrefetchStrategy(StreamingSession& session,
                              DownloadManager& downloads,
                              EventEmitter& events,
                              AdaptivePrefetchConfig config = {});

    void startInitialPrefetch();
    void onPlay(double currentTimeMs);
    void onPause();
    void onSeek(double targetTimeMs);
    void onBufferFull();

    PrefetchPhase currentPhase() const;
    bool isInitialChunkReady() const;

private:
    StreamingSession& session_;
    DownloadManager& downloads_;
    EventEmitter& events_;
    AdaptivePrefetchConfig config_;
    PrefetchPhase phase_ = PrefetchPhase::Initial;
    double playheadMs_ = 0;
    bool initialReady_ = false;
    mutable std::mutex mutex_;

    void advanceStreamingWindow();
    void reprioritiseForSeek(double targetTimeMs);
};

}  // namespace mediacache
