#pragma once
#include "range_store.h"
#include "tee_buffer.h"
#include "platform_http.h"
#include "retry_policy.h"
#include "connectivity_observer.h"
#include <string>
#include <functional>
#include <memory>
#include <queue>
#include <thread>
#include <mutex>
#include <condition_variable>
#include <atomic>
#include <unordered_map>
#include <vector>

namespace mediacache {

enum class DownloadPriority { High = 0, Normal = 1, Low = 2, Background = 3 };

struct DownloadRequest {
    std::string key;
    std::string url;
    int64_t rangeStart = -1;
    int64_t rangeEnd = -1;
    DownloadPriority priority = DownloadPriority::Normal;
    std::unordered_map<std::string, std::string> headers;
};

struct DownloadProgress {
    std::string key;
    int64_t bytesReceived = 0;
    int64_t totalBytes = 0;
    double percent = 0;
};

struct DownloadResult {
    std::string key;
    bool success = false;
    int httpStatus = 0;
    int64_t bytesDownloaded = 0;
    int64_t totalSize = -1;
    std::string errorMessage;
    std::unordered_map<std::string, std::string> responseHeaders;
};

using ProgressCallback = std::function<void(const DownloadProgress&)>;
using CompletionCallback = std::function<void(const DownloadResult&)>;

class DownloadManager {
public:
    DownloadManager(RangeStore& store, TeeBuffer& teeBuffer,
                    std::shared_ptr<PlatformHttp> http, int maxConcurrent = 6,
                    RetryPolicy retryPolicy = {},
                    ConnectivityObserver* connectivity = nullptr);
    ~DownloadManager();

    void enqueue(const DownloadRequest& request,
                 ProgressCallback onProgress = nullptr,
                 CompletionCallback onComplete = nullptr);

    void cancel(const std::string& key);
    void clearCancel(const std::string& key);
    void cancelAll();

    void setPriority(const std::string& key, DownloadPriority priority);

    PlatformHttp& http() { return *http_; }

    struct QueueState {
        int active = 0;
        int queued = 0;
        int byPriorityHigh = 0;
        int byPriorityNormal = 0;
        int byPriorityLow = 0;
        int byPriorityBackground = 0;
    };
    QueueState getQueueState() const;

    void downloadMissing(const std::string& key, const std::string& url,
                         int64_t start, int64_t end,
                         DownloadPriority priority = DownloadPriority::Normal,
                         ProgressCallback onProgress = nullptr,
                         CompletionCallback onComplete = nullptr);

    void start();
    void stop();

    using DataAvailableCallback = std::function<void()>;
    void setDataAvailableCallback(DataAvailableCallback cb);

    using TotalSizeCallback = std::function<void(const std::string& key, int64_t totalSize)>;
    void setTotalSizeCallback(TotalSizeCallback cb);

    using DataWrittenCallback = std::function<void(const std::string& key, int64_t offset, size_t length)>;
    void setDataWrittenCallback(DataWrittenCallback cb);

    void setRetryCallback(std::function<void()> cb);

private:
    struct QueueEntry {
        DownloadRequest request;
        ProgressCallback onProgress;
        CompletionCallback onComplete;
        bool operator>(const QueueEntry& other) const {
            return static_cast<int>(request.priority) > static_cast<int>(other.request.priority);
        }
    };

    RangeStore& store_;
    TeeBuffer& teeBuffer_;
    std::shared_ptr<PlatformHttp> http_;
    int maxConcurrent_;
    RetryPolicy retryPolicy_;
    ConnectivityObserver* connectivity_ = nullptr;

    mutable std::mutex mutex_;
    std::condition_variable cv_;
    std::priority_queue<QueueEntry, std::vector<QueueEntry>, std::greater<QueueEntry>> queue_;
    std::unordered_map<std::string, bool> cancelled_;
    std::unordered_map<std::string, DownloadPriority> priorityOverrides_;
    std::unordered_map<std::string, std::string> activeUrls_;
    int activeCount_ = 0;

    struct InFlightEntry {
        int subscribers = 1;
        std::string baseKey;
        std::vector<ProgressCallback> progressCallbacks;
        std::vector<CompletionCallback> completionCallbacks;
    };
    std::unordered_map<std::string, InFlightEntry> inFlight_;

    static std::string makeInFlightKey(const std::string& key,
                                       int64_t rangeStart, int64_t rangeEnd) {
        return key + "|" + std::to_string(rangeStart) + "|" + std::to_string(rangeEnd);
    }
    std::vector<std::thread> workers_;
    std::atomic<bool> running_{false};
    DataAvailableCallback dataAvailableCb_;
    TotalSizeCallback totalSizeCb_;
    DataWrittenCallback dataWrittenCb_;
    std::function<void()> retryCb_;

    void workerLoop();
    void executeDownload(QueueEntry entry);
    DownloadResult executeSingleAttempt(QueueEntry& entry);
    bool shouldRetry(int attempt, int httpStatus, const std::string& errorMsg) const;
    int64_t parseTotalSizeFromHeaders(const std::unordered_map<std::string, std::string>& headers,
                                       int statusCode) const;
};

}  // namespace mediacache
