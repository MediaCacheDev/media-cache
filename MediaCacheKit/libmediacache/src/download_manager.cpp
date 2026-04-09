#include "mediacache/download_manager.h"
#include <sstream>
#include <atomic>
#include <chrono>
#include <thread>

namespace mediacache {

namespace {
template<typename T, typename Container, typename Compare>
const Container& pqContainer(const std::priority_queue<T, Container, Compare>& pq) {
    struct Accessor : std::priority_queue<T, Container, Compare> {
        static const Container& get(const std::priority_queue<T, Container, Compare>& pq) {
            return pq.*&Accessor::c;
        }
    };
    return Accessor::get(pq);
}
}  // namespace

DownloadManager::DownloadManager(RangeStore& store, TeeBuffer& teeBuffer,
                                 std::shared_ptr<PlatformHttp> http, int maxConcurrent,
                                 RetryPolicy retryPolicy,
                                 ConnectivityObserver* connectivity)
    : store_(store)
    , teeBuffer_(teeBuffer)
    , http_(std::move(http))
    , maxConcurrent_(maxConcurrent)
    , retryPolicy_(std::move(retryPolicy))
    , connectivity_(connectivity)
{}

DownloadManager::~DownloadManager() {
    stop();
}

void DownloadManager::start() {
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (running_) return;
        running_ = true;
    }
    workers_.reserve(maxConcurrent_);
    for (int i = 0; i < maxConcurrent_; i++) {
        workers_.emplace_back(&DownloadManager::workerLoop, this);
    }
}

void DownloadManager::stop() {
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (!running_) return;
        running_ = false;
    }
    cv_.notify_all();
    for (auto& t : workers_) {
        if (t.joinable()) t.join();
    }
    workers_.clear();
}

void DownloadManager::workerLoop() {
    while (true) {
        QueueEntry entry;
        {
            std::unique_lock<std::mutex> lock(mutex_);
            cv_.wait(lock, [this] { return !queue_.empty() || !running_; });
            if (!running_) return;

            entry = std::move(const_cast<QueueEntry&>(queue_.top()));
            queue_.pop();

            auto ovIt = priorityOverrides_.find(entry.request.key);
            if (ovIt != priorityOverrides_.end()) {
                entry.request.priority = ovIt->second;
                priorityOverrides_.erase(ovIt);
            }

            activeCount_++;
            activeUrls_[entry.request.key] = entry.request.url;
        }

        executeDownload(entry);

        {
            std::lock_guard<std::mutex> lock(mutex_);
            activeCount_--;
            activeUrls_.erase(entry.request.key);
        }
    }
}

void DownloadManager::executeDownload(QueueEntry entry) {
    {
        bool cancelledAtTop = false;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            auto it = cancelled_.find(entry.request.key);
            if (it != cancelled_.end() && it->second) {
                cancelled_.erase(it);
                cancelledAtTop = true;
            }
        }
        if (cancelledAtTop) {
            if (entry.onComplete) {
                DownloadResult result;
                result.key = entry.request.key;
                result.errorMessage = "Cancelled";
                entry.onComplete(result);
            }
            return;
        }
    }

    int maxAttempts = retryPolicy_.enabled ? (retryPolicy_.maxRetries + 1) : 1;

    for (int attempt = 0; attempt < maxAttempts; attempt++) {
        if (attempt > 0 && retryPolicy_.retryOnReconnect && connectivity_) {
            if (!connectivity_->isOnline()) {
                auto waitResult = connectivity_->waitForOnline(
                    std::chrono::milliseconds(30000), &running_);
                if (waitResult == ConnectivityObserver::WaitResult::Aborted) return;
                if (waitResult == ConnectivityObserver::WaitResult::Timeout) {
                    break;
                }
            }
        }

        {
            bool wasCancelled = false;
            {
                std::lock_guard<std::mutex> lock(mutex_);
                auto it = cancelled_.find(entry.request.key);
                if (it != cancelled_.end() && it->second) {
                    cancelled_.erase(it);
                    wasCancelled = true;
                }
            }
            if (wasCancelled) {
                if (entry.onComplete) {
                    DownloadResult result;
                    result.key = entry.request.key;
                    result.errorMessage = "Cancelled";
                    entry.onComplete(result);
                }
                return;
            }
        }

        DownloadResult dr = executeSingleAttempt(entry);

        if (dr.success) {
            if (entry.onProgress) {
                DownloadProgress progress;
                progress.key = entry.request.key;
                progress.bytesReceived = dr.bytesDownloaded;
                progress.totalBytes = (dr.totalSize > 0) ? dr.totalSize : dr.bytesDownloaded;
                progress.percent = 100.0;
                entry.onProgress(progress);
            }
            if (entry.onComplete) {
                entry.onComplete(dr);
            }
            return;
        }

        if (dr.errorMessage == "Cancelled") {
            if (entry.onComplete) entry.onComplete(dr);
            return;
        }

        if (!shouldRetry(attempt, dr.httpStatus, dr.errorMessage)) {
            if (entry.onComplete) entry.onComplete(dr);
            return;
        }

        {
            std::function<void()> cb;
            {
                std::lock_guard<std::mutex> lk(mutex_);
                cb = retryCb_;
            }
            if (cb) cb();
        }

        // Backoff delay before next attempt
        if (attempt < maxAttempts - 1) {
            int64_t delayMs = computeBackoffDelay(attempt, retryPolicy_, dr.httpStatus);
            std::this_thread::sleep_for(std::chrono::milliseconds(delayMs));
        }
    }

    // All retries exhausted
    if (entry.onComplete) {
        DownloadResult result;
        result.key = entry.request.key;
        result.errorMessage = "All retry attempts exhausted";
        entry.onComplete(result);
    }
}

DownloadResult DownloadManager::executeSingleAttempt(QueueEntry& entry) {
    if (!http_) {
        DownloadResult result;
        result.key = entry.request.key;
        result.errorMessage = "No HTTP implementation configured";
        return result;
    }

    HttpRequest httpReq;
    httpReq.url = entry.request.url;
    httpReq.method = "GET";
    httpReq.headers = entry.request.headers;

    if (entry.request.rangeStart >= 0) {
        std::ostringstream rangeVal;
        rangeVal << "bytes=" << entry.request.rangeStart;
        if (entry.request.rangeEnd > 0) {
            rangeVal << "-" << (entry.request.rangeEnd - 1);
        } else {
            rangeVal << "-";
        }
        httpReq.headers["Range"] = rangeVal.str();
    }

    int64_t writeOffset = (entry.request.rangeStart >= 0) ? entry.request.rangeStart : 0;
    std::atomic<int64_t> totalReceived{0};
    std::atomic<bool> wasCancelled{false};
    std::atomic<bool> earlyTotalFired{false};
    DownloadResult finalResult;
    finalResult.key = entry.request.key;

    http_->executeStreaming(httpReq,
        [&](const uint8_t* data, size_t length) {
            {
                std::lock_guard<std::mutex> lock(mutex_);
                auto it = cancelled_.find(entry.request.key);
                if (it != cancelled_.end() && it->second) {
                    wasCancelled.store(true);
                    return;
                }
            }
            if (wasCancelled.load()) return;

            int64_t chunkOffset = writeOffset + totalReceived.load();
            store_.writeRange(entry.request.key, chunkOffset, data, length);
            teeBuffer_.write(entry.request.key, chunkOffset, data, length);

            DataWrittenCallback dwCb;
            {
                std::lock_guard<std::mutex> lk2(mutex_);
                dwCb = dataWrittenCb_;
            }
            if (dwCb) dwCb(entry.request.key, chunkOffset, length);

            totalReceived.fetch_add(static_cast<int64_t>(length));

            DataAvailableCallback cb;
            {
                std::lock_guard<std::mutex> lock(mutex_);
                cb = dataAvailableCb_;
            }
            if (cb) cb();

            if (entry.onProgress) {
                DownloadProgress progress;
                progress.key = entry.request.key;
                progress.bytesReceived = totalReceived.load();
                progress.totalBytes = -1;
                progress.percent = -1.0;
                entry.onProgress(progress);
            }
        },
        [&](const HttpResponse& finalResponse) {
            if (wasCancelled.load()) {
                std::lock_guard<std::mutex> lock(mutex_);
                cancelled_.erase(entry.request.key);
                finalResult.errorMessage = "Cancelled";
                return;
            }

            finalResult.responseHeaders = finalResponse.headers;

            if (finalResponse.statusCode == 304) {
                finalResult.success = true;
                finalResult.httpStatus = 304;
                finalResult.bytesDownloaded = 0;
                finalResult.totalSize = -1;
            } else if (finalResponse.statusCode == 200 || finalResponse.statusCode == 206) {
                int64_t detectedTotal = parseTotalSizeFromHeaders(
                    finalResponse.headers, finalResponse.statusCode);

                if (detectedTotal > 0 && !earlyTotalFired.load()) {
                    TotalSizeCallback cb;
                    {
                        std::lock_guard<std::mutex> lk(mutex_);
                        cb = totalSizeCb_;
                    }
                    if (cb) cb(entry.request.key, detectedTotal);
                }

                finalResult.success = true;
                finalResult.httpStatus = finalResponse.statusCode;
                finalResult.bytesDownloaded = totalReceived.load();
                finalResult.totalSize = detectedTotal;
            } else {
                finalResult.httpStatus = finalResponse.statusCode;
                finalResult.errorMessage = finalResponse.error.empty()
                    ? ("HTTP " + std::to_string(finalResponse.statusCode))
                    : finalResponse.error;
            }
        },
        [&](int statusCode, const std::unordered_map<std::string, std::string>& headers) {
            int64_t detectedTotal = parseTotalSizeFromHeaders(headers, statusCode);
            if (detectedTotal > 0) {
                earlyTotalFired.store(true);
                TotalSizeCallback cb;
                {
                    std::lock_guard<std::mutex> lk(mutex_);
                    cb = totalSizeCb_;
                }
                if (cb) cb(entry.request.key, detectedTotal);
            }
        }
    );

    return finalResult;
}

bool DownloadManager::shouldRetry(int attempt, int httpStatus, const std::string& errorMsg) const {
    if (!retryPolicy_.enabled) return false;
    if (errorMsg == "Cancelled") return false;

    int maxForStatus = maxRetriesForStatus(httpStatus, retryPolicy_);
    if (attempt >= maxForStatus) return false;

    if (httpStatus > 0) {
        return isRetryableStatus(httpStatus, retryPolicy_);
    }

    // Transport-level failure (no HTTP status) — retryable
    return true;
}

void DownloadManager::enqueue(const DownloadRequest& request,
                               ProgressCallback onProgress,
                               CompletionCallback onComplete) {
    {
        std::lock_guard<std::mutex> lock(mutex_);

        std::string ifKey = makeInFlightKey(request.key, request.rangeStart, request.rangeEnd);

        // Deduplication: same key AND same range → subscribe to existing
        auto it = inFlight_.find(ifKey);
        if (it != inFlight_.end()) {
            it->second.subscribers++;
            if (onProgress) it->second.progressCallbacks.push_back(onProgress);
            if (onComplete) it->second.completionCallbacks.push_back(onComplete);
            return;
        }

        // Register as new in-flight entry
        InFlightEntry ife;
        ife.subscribers = 1;
        ife.baseKey = request.key;
        if (onProgress) ife.progressCallbacks.push_back(onProgress);
        if (onComplete) ife.completionCallbacks.push_back(onComplete);
        inFlight_[ifKey] = std::move(ife);

        // Fan-out callbacks that notify all subscribers
        auto fanOutProgress = [this, ifKey](const DownloadProgress& p) {
            std::vector<ProgressCallback> cbs;
            {
                std::lock_guard<std::mutex> lk(mutex_);
                auto fit = inFlight_.find(ifKey);
                if (fit != inFlight_.end()) {
                    cbs = fit->second.progressCallbacks;
                }
            }
            for (auto& cb : cbs) {
                if (cb) cb(p);
            }
        };

        auto fanOutComplete = [this, ifKey](const DownloadResult& r) {
            std::vector<CompletionCallback> cbs;
            {
                std::lock_guard<std::mutex> lk(mutex_);
                auto fit = inFlight_.find(ifKey);
                if (fit != inFlight_.end()) {
                    cbs = fit->second.completionCallbacks;
                    inFlight_.erase(fit);
                }
            }
            for (auto& cb : cbs) {
                if (cb) cb(r);
            }
        };

        QueueEntry entry;
        entry.request = request;
        entry.onProgress = std::move(fanOutProgress);
        entry.onComplete = std::move(fanOutComplete);
        queue_.push(std::move(entry));
    }
    cv_.notify_one();
}

void DownloadManager::cancel(const std::string& key) {
    std::string url;
    {
        std::lock_guard<std::mutex> lock(mutex_);

        // Decrement subscribers for all in-flight entries matching this base key.
        // Erase any whose subscriber count drops to zero.
        std::string prefix = key + "|";
        for (auto it = inFlight_.begin(); it != inFlight_.end(); ) {
            if (it->second.baseKey == key) {
                it->second.subscribers--;
                if (it->second.subscribers <= 0) {
                    it = inFlight_.erase(it);
                } else {
                    ++it;
                }
            } else {
                ++it;
            }
        }

        cancelled_[key] = true;
        auto it = activeUrls_.find(key);
        if (it != activeUrls_.end()) {
            url = it->second;
        }
    }
    if (!url.empty()) {
        http_->cancel(url);
    }
}

void DownloadManager::clearCancel(const std::string& key) {
    std::lock_guard<std::mutex> lock(mutex_);
    cancelled_.erase(key);
}

void DownloadManager::cancelAll() {
    std::vector<QueueEntry> drained;
    std::unordered_map<std::string, std::string> urlsToCancel;

    {
        std::lock_guard<std::mutex> lock(mutex_);

        while (!queue_.empty()) {
            auto entry = std::move(const_cast<QueueEntry&>(queue_.top()));
            queue_.pop();
            cancelled_[entry.request.key] = true;
            drained.push_back(std::move(entry));
        }

        for (const auto& [key, url] : activeUrls_) {
            cancelled_[key] = true;
        }
        urlsToCancel = activeUrls_;
    }

    for (const auto& [key, url] : urlsToCancel) {
        http_->cancel(url);
    }

    for (auto& entry : drained) {
        if (entry.onComplete) {
            DownloadResult result;
            result.key = entry.request.key;
            result.errorMessage = "Cancelled";
            entry.onComplete(result);
        }
    }
}

void DownloadManager::setPriority(const std::string& key, DownloadPriority priority) {
    std::lock_guard<std::mutex> lock(mutex_);
    priorityOverrides_[key] = priority;
}

DownloadManager::QueueState DownloadManager::getQueueState() const {
    std::lock_guard<std::mutex> lock(mutex_);
    QueueState state;
    state.active = activeCount_;

    const auto& container = pqContainer(queue_);
    state.queued = static_cast<int>(container.size());

    for (const auto& entry : container) {
        switch (entry.request.priority) {
            case DownloadPriority::High:       state.byPriorityHigh++; break;
            case DownloadPriority::Normal:     state.byPriorityNormal++; break;
            case DownloadPriority::Low:        state.byPriorityLow++; break;
            case DownloadPriority::Background: state.byPriorityBackground++; break;
        }
    }

    return state;
}

void DownloadManager::downloadMissing(const std::string& key, const std::string& url,
                                       int64_t start, int64_t end,
                                       DownloadPriority priority,
                                       ProgressCallback onProgress,
                                       CompletionCallback onComplete) {
    auto missing = store_.getMissing(key, start, end);

    if (missing.empty()) {
        if (onComplete) {
            DownloadResult result;
            result.key = key;
            result.success = true;
            onComplete(result);
        }
        return;
    }

    auto remaining = std::make_shared<std::atomic<int>>(static_cast<int>(missing.size()));
    auto totalBytes = std::make_shared<std::atomic<int64_t>>(0);
    auto anyFailed = std::make_shared<std::atomic<bool>>(false);
    auto lastError = std::make_shared<std::string>();
    auto errorMtx = std::make_shared<std::mutex>();

    for (const auto& range : missing) {
        DownloadRequest req;
        req.key = key;
        req.url = url;
        req.rangeStart = range.start;
        req.rangeEnd = range.end;
        req.priority = priority;

        auto subComplete = [=](const DownloadResult& sub) {
            totalBytes->fetch_add(sub.bytesDownloaded);
            if (!sub.success) {
                anyFailed->store(true);
                std::lock_guard<std::mutex> lk(*errorMtx);
                *lastError = sub.errorMessage;
            }
            if (remaining->fetch_sub(1) == 1) {
                if (onComplete) {
                    DownloadResult result;
                    result.key = key;
                    result.success = !anyFailed->load();
                    result.bytesDownloaded = totalBytes->load();
                    if (!result.success) {
                        std::lock_guard<std::mutex> lk(*errorMtx);
                        result.errorMessage = *lastError;
                    }
                    onComplete(result);
                }
            }
        };

        enqueue(req, onProgress, subComplete);
    }
}

void DownloadManager::setDataAvailableCallback(DataAvailableCallback cb) {
    std::lock_guard<std::mutex> lock(mutex_);
    dataAvailableCb_ = std::move(cb);
}

void DownloadManager::setTotalSizeCallback(TotalSizeCallback cb) {
    std::lock_guard<std::mutex> lock(mutex_);
    totalSizeCb_ = std::move(cb);
}

void DownloadManager::setDataWrittenCallback(DataWrittenCallback cb) {
    std::lock_guard<std::mutex> lock(mutex_);
    dataWrittenCb_ = std::move(cb);
}

void DownloadManager::setRetryCallback(std::function<void()> cb) {
    std::lock_guard<std::mutex> lock(mutex_);
    retryCb_ = std::move(cb);
}

int64_t DownloadManager::parseTotalSizeFromHeaders(
    const std::unordered_map<std::string, std::string>& headers, int statusCode) const {
    if (statusCode == 206) {
        auto it = headers.find("content-range");
        if (it != headers.end()) {
            // Format: bytes 0-5242879/158008374
            auto slash = it->second.rfind('/');
            if (slash != std::string::npos) {
                std::string totalStr = it->second.substr(slash + 1);
                if (totalStr != "*") {
                    try { return std::stoll(totalStr); } catch (...) {}
                }
            }
        }
    } else if (statusCode == 200) {
        auto it = headers.find("content-length");
        if (it != headers.end()) {
            try { return std::stoll(it->second); } catch (...) {}
        }
    }
    return -1;
}

}  // namespace mediacache
