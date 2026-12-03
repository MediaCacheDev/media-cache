#include "mediacache/download_manager.h"
#include <functional>
#include <cstdint>
#include <algorithm>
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
    // Treat <= 0 as "unlimited" - clamp to the safety ceiling so the worker
    // pool stays bounded (mobile-friendly) and a 0 value never deadlocks the
    // queue with no workers spawned. See header doc for kUnlimitedConcurrencyCap.
    int effective = maxConcurrent_ > 0 ? maxConcurrent_ : kUnlimitedConcurrencyCap;
    workers_.reserve(effective);
    for (int i = 0; i < effective; i++) {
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
    retryCv_.notify_all();
    if (connectivity_) connectivity_->wakeWaiters();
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

            auto ovIt = priorityOverrides_.find(entry.request.cacheKey);
            if (ovIt != priorityOverrides_.end()) {
                entry.request.priority = ovIt->second;
                priorityOverrides_.erase(ovIt);
            }

            activeCount_++;
            activeUrls_[entry.request.cacheKey] = entry.request.url;
        }

        // The slot is given back before the outcome is delivered, not after
        // executeDownload returns: whoever hears it (a resolved get(), a
        // DownloadCompleted listener) may read stats() at once, and nothing
        // follows the last completion to correct a read that still counted it.
        auto released = std::make_shared<std::atomic<bool>>(false);
        auto releaseSlot = [this, released] {
            if (released->exchange(true)) return;
            std::lock_guard<std::mutex> lock(mutex_);
            activeCount_--;
        };
        if (entry.onComplete) {
            entry.onComplete = [releaseSlot, deliver = std::move(entry.onComplete)](const DownloadResult& r) {
                releaseSlot();
                deliver(r);
            };
        }

        executeDownload(entry);

        releaseSlot();
        {
            std::lock_guard<std::mutex> lock(mutex_);
            activeUrls_.erase(entry.request.cacheKey);
            pruneCancelEpochLocked(entry.request.cacheKey);
        }
    }
}

uint64_t DownloadManager::cancelEpochLocked(const std::string& cacheKey) const {
    auto it = cancelEpoch_.find(cacheKey);
    return it != cancelEpoch_.end() ? it->second : 0;
}

void DownloadManager::pruneCancelEpochLocked(const std::string& cacheKey) {
    // A key's counter only has to outlive the transfers it cancelled. Once
    // nothing for the key is queued or on the wire, drop it: the next request
    // starts from zero with nothing behind it. Otherwise one entry per
    // cancelled key would accumulate for the life of the cache - small, but
    // with no upper bound in a feed that cancels as it scrolls. The lookup is a
    // single hash hit for the overwhelmingly common never-cancelled key.
    auto it = cancelEpoch_.find(cacheKey);
    if (it == cancelEpoch_.end()) return;
    for (const auto& [inFlightCacheKey, inFlightEntry] : inFlight_) {
        if (inFlightEntry.baseKey == cacheKey) return;
    }
    for (const auto& queued : pqContainer(queue_)) {
        if (queued.request.cacheKey == cacheKey) return;
    }
    cancelEpoch_.erase(it);
}

bool DownloadManager::isEntryCancelledLocked(const QueueEntry& entry) const {
    return cancelEpochLocked(entry.request.cacheKey) > entry.cancelEpoch;
}

bool DownloadManager::isEntryCancelled(const QueueEntry& entry) const {
    std::lock_guard<std::mutex> lock(mutex_);
    return isEntryCancelledLocked(entry);
}

bool DownloadManager::interruptibleSleep(const QueueEntry& entry, int64_t ms) {
    if (ms <= 0) return true;
    std::unique_lock<std::mutex> lock(mutex_);
    retryCv_.wait_for(lock, std::chrono::milliseconds(ms), [this, &entry] {
        return !running_.load() || isEntryCancelledLocked(entry);
    });
    if (!running_.load()) return false;
    return !isEntryCancelledLocked(entry);
}

void DownloadManager::emitRetryEvent(const RetryEvent& ev) {
    // Every retry decision in both lanes funnels through here, so this is the
    // one place that has to describe them - a retried download is invisible to
    // the caller, which sees only a request that took longer than it should
    // have, or eventually failed.
    switch (ev.kind) {
        case RetryEventKind::Scheduled:
            MC_WARN(log_, MC_LOG_EVENT_DOWNLOAD_RETRY, log::str(MC_LOG_FIELD_CACHE_KEY, ev.cacheKey),
                    log::str(MC_LOG_FIELD_URL, ev.url), log::i64(MC_LOG_FIELD_ATTEMPT, ev.attempt),
                    log::i64(MC_LOG_FIELD_MAX_ATTEMPTS, ev.maxAttempts),
                    log::i64(MC_LOG_FIELD_DELAY_MS, ev.delayMs),
                    log::i64(MC_LOG_FIELD_HTTP_STATUS, ev.httpStatus),
                    log::str(MC_LOG_FIELD_ERROR, ev.errorMessage), log::reason(ev.lane.c_str()));
            break;
        case RetryEventKind::ReconnectWaiting:
            MC_WARN(log_, MC_LOG_EVENT_DOWNLOAD_OFFLINE, log::str(MC_LOG_FIELD_CACHE_KEY, ev.cacheKey),
                    log::str(MC_LOG_FIELD_URL, ev.url), log::i64(MC_LOG_FIELD_ATTEMPT, ev.attempt),
                    log::i64(MC_LOG_FIELD_DELAY_MS, ev.delayMs), log::reason("waiting"),
                    log::str(MC_LOG_FIELD_ERROR, ev.errorMessage));
            break;
        case RetryEventKind::ReconnectResumed:
            MC_INFO(log_, MC_LOG_EVENT_DOWNLOAD_OFFLINE, log::str(MC_LOG_FIELD_CACHE_KEY, ev.cacheKey),
                    log::i64(MC_LOG_FIELD_ATTEMPT, ev.attempt), log::reason("resumed"));
            break;
        case RetryEventKind::ReconnectTimeout:
            MC_WARN(log_, MC_LOG_EVENT_DOWNLOAD_OFFLINE, log::str(MC_LOG_FIELD_CACHE_KEY, ev.cacheKey),
                    log::i64(MC_LOG_FIELD_DELAY_MS, ev.delayMs), log::reason("timeout"),
                    log::str(MC_LOG_FIELD_ERROR, ev.errorMessage));
            break;
        case RetryEventKind::Exhausted:
            // Nothing here: the attempt budget running out is not itself the
            // outcome, and the download.failed record that follows carries the
            // attempt count. Two records for one failure is how a log stops
            // being readable.
            break;
    }

    RetryEventCallback cb;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        cb = retryEventCb_;
    }
    if (cb) cb(ev);
}

void DownloadManager::executeDownload(QueueEntry entry) {
    // Bytes sitting in the store from the most recent attempt. Carried into the
    // cancelled result so the caller can tell whether there is anything to clean
    // up - a cancel during the backoff between attempts happens after bytes have
    // already landed, and reporting zero there would strand them.
    int64_t bytesLanded = 0;

    // Surface the cancellation as a first-class event (parity across cores):
    // gated on a live listener, snapshot the emitter under the lock. Shared by
    // both cancel exits - the one below, which catches a cancel between
    // attempts, and `finish`, which is where a cancel that landed mid-body ends
    // up. That second path is the common one (a player moving on mid-transfer),
    // and it used to log the cancellation without emitting it, so the event was
    // missing from exactly the case observers care about.
    auto emitCancelledEvent = [&]() {
        EventEmitter* emitter;
        {
            std::lock_guard<std::mutex> lk(mutex_);
            emitter = eventEmitter_;
        }
        if (emitter && emitter->hasListenersFor(EventType::DownloadCancelled,
                                                entry.request.cacheKey)) {
            CacheEvent ev{};
            ev.type = EventType::DownloadCancelled;
            ev.cacheKey = entry.request.cacheKey;
            emitter->emit(ev);
        }
    };

    auto fireCancelled = [&]() {
        emitCancelledEvent();
        MC_DEBUG(log_, MC_LOG_EVENT_DOWNLOAD_CANCELLED,
                 log::str(MC_LOG_FIELD_CACHE_KEY, entry.request.cacheKey), log::reason("cancelled"));
        if (entry.onComplete) {
            DownloadResult result;
            result.cacheKey = entry.request.cacheKey;
            result.errorMessage = "Cancelled";
            result.bytesDownloaded = bytesLanded;
            entry.onComplete(result);
        }
    };

    // Fast-path cancel check at dequeue.
    if (isEntryCancelled(entry)) {
        fireCancelled();
        return;
    }

    const auto startedAt = std::chrono::steady_clock::now();
    MC_DEBUG(log_, MC_LOG_EVENT_DOWNLOAD_START, log::str(MC_LOG_FIELD_CACHE_KEY, entry.request.cacheKey),
             log::str(MC_LOG_FIELD_URL, entry.request.url),
             log::i64(MC_LOG_FIELD_FROM_BYTES, entry.request.fromBytes),
             log::i64(MC_LOG_FIELD_RANGE_LENGTH,
                      entry.request.toBytes > entry.request.fromBytes
                          ? entry.request.toBytes - entry.request.fromBytes
                          : 0));

    // Every exit from the retry loop below goes through here, so that a
    // download reports its outcome exactly once however many lanes and
    // attempts it passed through on the way.
    auto finish = [&](const DownloadResult& dr, int attempts) {
        const auto elapsedMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                                   std::chrono::steady_clock::now() - startedAt)
                                   .count();
        if (dr.success) {
            MC_DEBUG(log_, MC_LOG_EVENT_DOWNLOAD_COMPLETE,
                     log::str(MC_LOG_FIELD_CACHE_KEY, dr.cacheKey),
                     log::i64(MC_LOG_FIELD_BYTES, dr.bytesDownloaded),
                     log::i64(MC_LOG_FIELD_DURATION_MS, static_cast<int64_t>(elapsedMs)),
                     log::i64(MC_LOG_FIELD_ATTEMPT, attempts));
        } else if (dr.errorMessage == "Cancelled") {
            emitCancelledEvent();
            // A cancelled download is a decision, not a failure - usually a
            // player that moved on. Reporting it at error level would train
            // people to ignore the level.
            MC_DEBUG(log_, MC_LOG_EVENT_DOWNLOAD_CANCELLED,
                     log::str(MC_LOG_FIELD_CACHE_KEY, dr.cacheKey), log::reason("cancelled"));
        } else {
            MC_ERROR(log_, MC_LOG_EVENT_DOWNLOAD_FAILED, log::str(MC_LOG_FIELD_CACHE_KEY, dr.cacheKey),
                     log::str(MC_LOG_FIELD_URL, entry.request.url),
                     log::i64(MC_LOG_FIELD_HTTP_STATUS, dr.httpStatus),
                     log::str(MC_LOG_FIELD_ERROR, dr.errorMessage),
                     // How far it got before dying separates "never connected"
                     // from "lost the socket at 90%", and the second one is the
                     // shape a mid-body failure takes.
                     log::i64(MC_LOG_FIELD_BYTES, dr.bytesDownloaded),
                     log::reason(dr.bodyFailed ? "body-failed" : "request-failed"),
                     log::i64(MC_LOG_FIELD_ATTEMPT, attempts),
                     log::i64(MC_LOG_FIELD_DURATION_MS, static_cast<int64_t>(elapsedMs)),
                     log::code(dr.httpStatus > 0 ? MC_ERROR_HTTP_ERROR : MC_ERROR_NETWORK_TIMEOUT));
        }
        if (entry.onComplete) entry.onComplete(dr);
    };

    // Resolve the effective retry policy for this request.
    const RetryPolicy& policy = entry.request.retryOverride.has_value()
        ? *entry.request.retryOverride
        : retryPolicy_;

    // Two independent attempt counters - HTTP-error retries and
    // transport/reconnect retries have separate budgets.
    int httpAttempt = 0;
    int transportAttempt = 0;

    DownloadResult lastResult;
    lastResult.cacheKey = entry.request.cacheKey;

    while (true) {
        // Per-iteration cancel gate. `fireCancelled` takes `mutex_` itself (and
        // then runs app callbacks), so the decision is made under the lock and
        // acted on outside it - the same shape as the dequeue fast path above.
        // Calling it here while holding the lock self-deadlocks the worker, and
        // the destructor then blocks behind it forever.
        bool cancelledNow = false;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            if (isEntryCancelledLocked(entry)) {
                cancelledNow = true;
            } else if (!running_.load()) {
                return;
            }
        }
        if (cancelledNow) {
            fireCancelled();
            return;
        }

        DownloadResult dr = executeSingleAttempt(entry);
        lastResult = dr;
        // Not a running total: a whole-asset attempt resets the object before
        // its first byte, so what is on disk is whatever this attempt wrote.
        bytesLanded = dr.bytesDownloaded;

        if (dr.success) {
            if (entry.onProgress) {
                DownloadProgress progress;
                progress.cacheKey = entry.request.cacheKey;
                progress.bytesReceived = dr.bytesDownloaded;
                progress.totalBytes = (dr.totalSize > 0) ? dr.totalSize : dr.bytesDownloaded;
                progress.percent = 100.0;
                entry.onProgress(progress);
            }
            finish(dr, httpAttempt + transportAttempt + 1);
            return;
        }

        if (dr.errorMessage == "Cancelled") {
            finish(dr, httpAttempt + transportAttempt + 1);
            return;
        }

        // A transfer that died because we cancelled it is not a failure to
        // retry. The platform reports our own `http_->cancel(url)` as an
        // ordinary transport error - URLSession calls it "cancelled", OkHttp
        // "Socket closed" - and the streaming path only recognises it as a
        // cancel when a chunk happens to arrive after the flag is set, which a
        // promptly-killed socket never delivers. Retrying then resurrects a
        // download the caller has already walked away from: the request goes
        // out again a backoff later, with nobody left to receive it, and runs
        // to the toBytes of the file.
        if (isEntryCancelled(entry)) {
            DownloadResult cancelledResult;
            cancelledResult.cacheKey = entry.request.cacheKey;
            cancelledResult.errorMessage = "Cancelled";
            cancelledResult.bytesDownloaded = bytesLanded;
            finish(cancelledResult, httpAttempt + transportAttempt + 1);
            return;
        }

        // ── HTTP-error lane ──────────────────────────────────────
        // A body that died under a 2xx carries that 2xx in `httpStatus`, but
        // it is a transport failure - retrying it against the status table
        // would ask "is 200 retryable?" and give up. It falls through.
        if (dr.httpStatus > 0 && !dr.bodyFailed) {
            if (!policy.http.enabled) {
                finish(dr, httpAttempt + transportAttempt + 1);
                return;
            }
            if (!isRetryableStatus(dr.httpStatus, policy.http)) {
                emitRetryEvent({entry.request.cacheKey, entry.request.url,
                                RetryEventKind::Exhausted, httpAttempt,
                                maxRetriesForStatus(dr.httpStatus, policy.http),
                                0, dr.httpStatus, dr.errorMessage, "http"});
                finish(dr, httpAttempt + transportAttempt + 1);
                return;
            }

            int maxForStatus = maxRetriesForStatus(dr.httpStatus, policy.http);
            if (httpAttempt >= maxForStatus) {
                emitRetryEvent({entry.request.cacheKey, entry.request.url,
                                RetryEventKind::Exhausted, httpAttempt,
                                maxForStatus, 0, dr.httpStatus,
                                dr.errorMessage, "http"});
                finish(dr, httpAttempt + transportAttempt + 1);
                return;
            }

            int64_t delayMs = computeBackoffDelay(httpAttempt, policy.http, dr.httpStatus);

            emitRetryEvent({entry.request.cacheKey, entry.request.url,
                            RetryEventKind::Scheduled, httpAttempt + 1,
                            maxForStatus, delayMs, dr.httpStatus,
                            dr.errorMessage, "http"});

            // Legacy metrics hook.
            {
                std::function<void()> cb;
                {
                    std::lock_guard<std::mutex> lk(mutex_);
                    cb = retryCb_;
                }
                if (cb) cb();
            }

            if (!interruptibleSleep(entry, delayMs)) {
                // Interrupted - honour cancel / shutdown.
                if (!running_.load()) return;
                fireCancelled();
                return;
            }
            httpAttempt++;
            continue;
        }

        // ── Transport / reconnect lane (httpStatus == 0) ─────────
        //
        // Gated by `transport.enabled`, always bounded by
        // `transport.maxRetries` (default 3). The flag
        // `transport.waitForReconnect` + a wired `ConnectivityObserver`
        // additionally insert a wait-for-online step before each retry when
        // the device is offline. Without those, we just sleep the backoff
        // curve and try again - bounded by the same cap.
        //
        // Semantics matrix (transportAttempt < transport.maxRetries assumed):
        //   waitForReconnect=true  + observer + offline → wait-for-online + backoff + retry
        //   waitForReconnect=true  + observer + online  → backoff + retry
        //   waitForReconnect=true  + no observer        → backoff + retry
        //   waitForReconnect=false                      → backoff + retry (no online-wait)
        //   transport.enabled = false                   → fail fast, single attempt
        //   transport.maxRetries = 0                    → fail fast, single attempt
        //   transport.maxRetries = -1                   → unbounded transport retries
        if (!policy.transport.enabled) {
            finish(dr, httpAttempt + transportAttempt + 1);
            return;
        }
        if (policy.transport.maxRetries == 0) {
            emitRetryEvent({entry.request.cacheKey, entry.request.url,
                            RetryEventKind::Exhausted, transportAttempt,
                            0, 0, 0, dr.errorMessage, "transport"});
            finish(dr, httpAttempt + transportAttempt + 1);
            return;
        }
        if (policy.transport.maxRetries > 0 &&
            transportAttempt >= policy.transport.maxRetries) {
            emitRetryEvent({entry.request.cacheKey, entry.request.url,
                            RetryEventKind::Exhausted, transportAttempt,
                            policy.transport.maxRetries, 0, 0,
                            dr.errorMessage, "transport"});
            finish(dr, httpAttempt + transportAttempt + 1);
            return;
        }

        // Optional wait-for-online phase. We park here only when the user
        // opted in (`waitForReconnect`), an observer is wired, and the
        // device reports offline. Otherwise this is a no-op and we fall
        // through to the backoff sleep below.
        if (policy.transport.waitForReconnect && connectivity_ &&
            !connectivity_->isOnline()) {
            emitRetryEvent({entry.request.cacheKey, entry.request.url,
                            RetryEventKind::ReconnectWaiting, transportAttempt + 1,
                            policy.transport.maxRetries, policy.transport.reconnectWaitMs,
                            0, dr.errorMessage, "transport"});

            // Cancel-aware predicate. Also wakes when the observer is
            // externally notified via wakeWaiters() on per-key cancel.
            auto shouldAbort = [this, &entry]() {
                if (!running_.load()) return true;
                return isEntryCancelled(entry);
            };

            auto waitResult = connectivity_->waitForOnline(
                policy.transport.reconnectWaitMs, shouldAbort);

            if (waitResult == ConnectivityObserver::WaitResult::Aborted) {
                if (!running_.load()) return;
                fireCancelled();
                return;
            }
            if (waitResult == ConnectivityObserver::WaitResult::Timeout) {
                emitRetryEvent({entry.request.cacheKey, entry.request.url,
                                RetryEventKind::ReconnectTimeout, transportAttempt,
                                policy.transport.maxRetries, policy.transport.reconnectWaitMs,
                                0, dr.errorMessage, "transport"});
                finish(dr, httpAttempt + transportAttempt + 1);
                return;
            }

            emitRetryEvent({entry.request.cacheKey, entry.request.url,
                            RetryEventKind::ReconnectResumed, transportAttempt + 1,
                            policy.transport.maxRetries, 0, 0,
                            dr.errorMessage, "transport"});
        }

        // Backoff sleep. Applied even after a reconnect to avoid thundering,
        // and serves as the only delay between retries when there is no
        // online-wait phase. Uses the transport lane's own curve + counter.
        int64_t delayMs = computeBackoffDelay(transportAttempt, policy.transport);
        if (delayMs > 0) {
            emitRetryEvent({entry.request.cacheKey, entry.request.url,
                            RetryEventKind::Scheduled, transportAttempt + 1,
                            policy.transport.maxRetries, delayMs, 0,
                            dr.errorMessage, "transport"});
        }
        {
            std::function<void()> cb;
            {
                std::lock_guard<std::mutex> lk(mutex_);
                cb = retryCb_;
            }
            if (cb) cb();
        }
        if (!interruptibleSleep(entry, delayMs)) {
            if (!running_.load()) return;
            fireCancelled();
            return;
        }
        transportAttempt++;
    }
}

DownloadResult DownloadManager::executeSingleAttempt(QueueEntry& entry) {
    if (!http_) {
        DownloadResult result;
        result.cacheKey = entry.request.cacheKey;
        result.errorMessage = "No HTTP implementation configured";
        return result;
    }

    HttpRequest httpReq;
    httpReq.url = entry.request.url;
    httpReq.method = "GET";
    httpReq.headers = entry.request.headers;
    httpReq.applyTimeouts(entry.request.timeouts.over(defaultTimeouts_));

    if (entry.request.fromBytes >= 0) {
        std::ostringstream rangeVal;
        rangeVal << "bytes=" << entry.request.fromBytes;
        if (entry.request.toBytes > 0) {
            rangeVal << "-" << (entry.request.toBytes - 1);
        } else {
            rangeVal << "-";
        }
        httpReq.headers["Range"] = rangeVal.str();
    }

    int64_t writeOffset = (entry.request.fromBytes >= 0) ? entry.request.fromBytes : 0;
    // A whole-asset transfer replaces the key's contents; a ranged one adds to
    // them. Everything downstream that differs between the two - the reset
    // below, whether coverage is worth persisting on a failure - keys off this.
    const bool wholeAsset = entry.request.fromBytes < 0;
    const std::shared_ptr<DownloadSink> sink = entry.request.sink;
    const auto reportTotal = [&](int64_t total) {
        if (sink) {
            sink->onTotalSize(total);
            return;
        }
        TotalSizeCallback cb;
        {
            std::lock_guard<std::mutex> lk(mutex_);
            cb = totalSizeCb_;
        }
        if (cb) cb(entry.request.cacheKey, total);
    };
    std::atomic<bool> didReset{false};
    std::atomic<int64_t> totalReceived{0};
    std::atomic<bool> wasCancelled{false};
    std::atomic<bool> earlyTotalFired{false};
    // Status gate: only commit body bytes to the store/index once we know the
    // response is a 2xx/206. Defaults to `true` so platform HTTP impls that
    // never invoke the headers callback behave as before; `onHeaders` flips it
    // to false on a non-2xx (e.g. a 403 error body or a 304), so an error
    // payload never corrupts the cached range - leaving any prior bytes intact.
    std::atomic<bool> writable{true};
    // Captured in `onHeaders` so per-chunk progress emits can carry totalBytes/percent.
    // 0 means "unknown" (server omitted Content-Length / chunked transfer encoding).
    std::atomic<int64_t> contentLength{0};
    DownloadResult finalResult;
    finalResult.cacheKey = entry.request.cacheKey;

    // Nothing may escape the three callbacks below. The platform HTTP layer
    // invokes them from inside a C frame (libcurl's write callback) or a
    // platform delegate thread, and an exception unwinding through those is
    // undefined behaviour - in practice a crash whose stack names none of this.
    // The store, the tee and the host's own progress/data callbacks are all
    // reachable from in there, so "it cannot throw" is not something this code
    // gets to assume. A throw is recorded, the attempt is failed once
    // `executeStreaming` returns, and the transfer stops writing.
    std::atomic<bool> callbackThrew{false};
    std::mutex callbackErrorMutex;
    std::string callbackError;
    auto recordCallbackThrow = [&](const char* stage, const char* what) noexcept {
        try {
            if (!callbackThrew.exchange(true)) {
                std::lock_guard<std::mutex> lk(callbackErrorMutex);
                callbackError = std::string("Callback threw during ") + stage + ": " + what;
            }
            MC_ERROR(log_, MC_LOG_EVENT_DOWNLOAD_CALLBACK_THREW,
                     log::str(MC_LOG_FIELD_CACHE_KEY, entry.request.cacheKey),
                     log::i64(MC_LOG_FIELD_BYTES, totalReceived.load()),
                     log::reason(stage), log::str(MC_LOG_FIELD_ERROR, what));
        } catch (...) {
            // The log sink is host code as well, and this is the last frame
            // before the C boundary. There is nowhere left to report to.
        }
    };
    auto guarded = [&](const char* stage, auto&& fn) {
        return [&, stage, fn](auto&&... args) {
            try {
                fn(std::forward<decltype(args)>(args)...);
            } catch (const std::exception& e) {
                recordCallbackThrow(stage, e.what());
            } catch (...) {
                recordCallbackThrow(stage, "unknown exception");
            }
        };
    };

    auto onChunk =
        [&](const uint8_t* data, size_t length) {
            {
                std::lock_guard<std::mutex> lock(mutex_);
                if (isEntryCancelledLocked(entry)) {
                    wasCancelled.store(true);
                    return;
                }
            }
            if (wasCancelled.load()) return;
            // A previous chunk already threw. Whatever is wrong with the store
            // is not going to be better this chunk, and the attempt is failed
            // regardless, so stop feeding it.
            if (callbackThrew.load()) return;

            // Non-2xx (error body / 304): do not write it to the store, index,
            // or tee. The existing cached bytes + range index stay untouched.
            if (!writable.load()) return;

            int64_t chunkOffset = writeOffset + totalReceived.load();
            if (sink) {
                sink->write(chunkOffset, data, length);
            } else {
                // First body byte of a replacement: drop what the key held
                // before overwriting it. Deferred to here rather than done
                // up-front so a 403/500/304 - which never reaches this line -
                // leaves the cached copy intact for stale-if-error to serve.
                if (wholeAsset && !didReset.exchange(true)) {
                    store_.resetKey(entry.request.cacheKey);
                }
                store_.writeRange(entry.request.cacheKey, chunkOffset, data, length);
                teeBuffer_.write(entry.request.cacheKey, chunkOffset, data, length);

                DataWrittenCallback dwCb;
                {
                    std::lock_guard<std::mutex> lk2(mutex_);
                    dwCb = dataWrittenCb_;
                }
                if (dwCb) dwCb(entry.request.cacheKey, chunkOffset, length);
            }

            totalReceived.fetch_add(static_cast<int64_t>(length));

            DataAvailableCallback cb;
            {
                std::lock_guard<std::mutex> lock(mutex_);
                cb = dataAvailableCb_;
            }
            if (cb) cb();

            if (entry.onProgress) {
                DownloadProgress progress;
                progress.cacheKey = entry.request.cacheKey;
                progress.bytesReceived = totalReceived.load();
                progress.totalBytes = -1;
                progress.percent = -1.0;
                entry.onProgress(progress);
            }

            // Per HTTP chunk - hundreds to thousands per second on a fast
            // link. The level check inside the macro is the whole reason this
            // is affordable: below trace, nothing here is evaluated.
            MC_TRACE(log_, MC_LOG_EVENT_DOWNLOAD_PROGRESS,
                     log::str(MC_LOG_FIELD_CACHE_KEY, entry.request.cacheKey),
                     log::i64(MC_LOG_FIELD_BYTES, totalReceived.load()),
                     log::i64(MC_LOG_FIELD_TOTAL_BYTES, contentLength.load()));

            // EventEmitter fan-out - gated on `hasListenersFor` so the
            // per-chunk `CacheEvent` allocation never happens when nobody is
            // subscribed (the common case). The lookup is a single hash hit
            // against the cache-level + per-key indexes.
            EventEmitter* emitter;
            {
                std::lock_guard<std::mutex> lk(mutex_);
                emitter = eventEmitter_;
            }
            if (emitter && emitter->hasListenersFor(EventType::DownloadProgress, entry.request.cacheKey)) {
                const int64_t received = totalReceived.load();
                const int64_t total = contentLength.load();
                const bool terminal = (total > 0 && received >= total);
                // Emit-side coalescing: same per-key interval + byte-delta gate as
                // CacheProgress, so a fast download doesn't fire one bridge crossing
                // per HTTP chunk. Terminal (100%) always flushes. The interval /
                // minBytes are resolved per emit from the subscription-driven
                // cadence registry (design §10) - a live observer requesting a
                // finer rate retunes this in-flight download; default otherwise.
                int intervalMs;
                int64_t minBytes;
                downloadProgressCadence_.resolve(entry.request.cacheKey,
                                                 downloadProgressIntervalMs_,
                                                 downloadProgressMinBytes_,
                                                 intervalMs, minBytes);
                if (downloadProgressGate_.shouldEmit(entry.request.cacheKey, received,
                                                     intervalMs, minBytes, terminal)) {
                    CacheEvent ev{};
                    ev.type = EventType::DownloadProgress;
                    ev.cacheKey = entry.request.cacheKey;
                    ev.bytesReceived = received;
                    ev.totalBytes = total;  // 0 = unknown (chunked / no Content-Length)
                    ev.percent = total > 0 ? static_cast<double>(received) / static_cast<double>(total) : 0;
                    emitter->emit(ev);
                }
            }
        };
    auto onComplete =
        [&](const HttpResponse& finalResponse) {
            if (wasCancelled.load()) {
                finalResult.errorMessage = "Cancelled";
                // How far it got, same as the body-failure case reports it. The
                // strategy engine needs it to know whether a whole-asset cancel
                // left a truncated object to clean up.
                finalResult.bytesDownloaded = totalReceived.load();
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

                if (detectedTotal > 0 && !earlyTotalFired.load()) reportTotal(detectedTotal);

                finalResult.httpStatus = finalResponse.statusCode;
                finalResult.bytesDownloaded = totalReceived.load();
                finalResult.totalSize = detectedTotal;

                // The status came from the headers, which arrived intact. A
                // non-empty error after that means the *body* failed - a
                // connection dropped mid-transfer, a read that threw. Reporting
                // success here hands the caller a short file and tells it the
                // download finished, which is the one thing a cache must never
                // do. For a ranged transfer the bytes that did land stay in the
                // store and coverage records them, so the next request gap-fills
                // instead of repeating. For a whole-asset transfer they are a
                // truncated copy that nothing resumes from, and the strategy
                // engine discards them.
                //
                // Deliberately keyed on the error string rather than comparing
                // bytesDownloaded against Content-Length: transparent
                // content-encoding makes those two legitimately disagree.
                finalResult.success = finalResponse.error.empty();
                if (!finalResult.success) {
                    finalResult.bodyFailed = true;
                    finalResult.errorMessage = finalResponse.error;
                }
            } else {
                finalResult.httpStatus = finalResponse.statusCode;
                finalResult.errorMessage = finalResponse.error.empty()
                    ? ("HTTP " + std::to_string(finalResponse.statusCode))
                    : finalResponse.error;
            }
        };
    auto onHeaders =
        [&](int statusCode, const std::unordered_map<std::string, std::string>& headers) {
            // Gate body writes on a successful status known up-front (headers
            // arrive before the body). A 403/4xx/5xx error body or a 304 must
            // never be written into the cached range. Platform HTTP impls now
            // invoke this callback for every status (not just 2xx) so the gate
            // engages; the early-total notification below stays 2xx-only.
            writable.store(statusCode == 200 || statusCode == 206);
            if (!writable.load()) return;
            int64_t detectedTotal = parseTotalSizeFromHeaders(headers, statusCode);
            if (detectedTotal > 0) {
                earlyTotalFired.store(true);
                // Captured for the per-chunk DownloadProgress emit: lets us
                // populate `totalBytes` + `percent` on every chunk event.
                contentLength.store(detectedTotal);
                reportTotal(detectedTotal);
            }
        };

    // Timed around this one attempt, so a retry's backoff sleep never lands in
    // a latency figure - the retry loop calls this again and the last attempt
    // is what `finish` reports.
    const auto attemptStartedAt = std::chrono::steady_clock::now();
    http_->executeStreaming(httpReq, guarded("chunk-callback", onChunk),
                            guarded("complete-callback", onComplete),
                            guarded("headers-callback", onHeaders));
    finalResult.latencyMs = std::chrono::duration<double, std::milli>(
                                std::chrono::steady_clock::now() - attemptStartedAt)
                                .count();

    // A callback that threw did not finish what it was doing, and the likeliest
    // thing it was doing is putting a chunk in the store. Reporting success here
    // would hand back a file with a hole in it and call it complete.
    if (callbackThrew.load()) {
        finalResult.success = false;
        // Not `bodyFailed`: that lane exists for a connection that died and is
        // worth retrying. A store that throws will throw again on the next
        // attempt, so this takes the plain-failure path and stops.
        std::lock_guard<std::mutex> lk(callbackErrorMutex);
        finalResult.errorMessage = callbackError;
    }

    // Streamed-coverage durability: the per-chunk writeRange() above only
    // updates the in-memory RangeMap - nothing on the streaming path persisted
    // it, so warmed/streamed bytes silently vanished from the index on process
    // restart (V8.12). Persist once per attempt whenever bytes actually landed;
    // the ranged-get path's own persistIndex then becomes a no-op re-save.
    //
    // A whole-asset attempt only persists when it succeeded. Its failed bytes
    // are about to be discarded, and persisting first would upsert the very
    // provisional row that used to make a cancelled key look cached forever.
    if (!sink && totalReceived.load() > 0 && (!wholeAsset || finalResult.success)) {
        store_.persistIndex(entry.request.cacheKey);
    }

    // Drop the download-progress coalescer state for this key so a subsequent
    // download (retry / re-fetch) starts fresh with a leading emit. Cheap no-op
    // when the terminal emit already erased it.
    downloadProgressGate_.reset(entry.request.cacheKey);

    return finalResult;
}

void DownloadManager::enqueue(const DownloadRequest& request,
                               ProgressCallback onProgress,
                               CompletionCallback onComplete) {
    {
        std::lock_guard<std::mutex> lock(mutex_);

        std::string ifKey = makeInFlightCacheKey(request.cacheKey, request.fromBytes, request.toBytes);
        // A sinked download's bytes reach only its sink, so it can neither
        // serve a stored download of the same range nor be served by one.
        if (request.sink) {
            ifKey += "|sink@" + std::to_string(reinterpret_cast<uintptr_t>(request.sink.get()));
        }

        // Deduplication: same key AND same range → subscribe to existing
        auto it = inFlight_.find(ifKey);
        if (it != inFlight_.end()) {
            it->second.subscribers++;
            if (onProgress) it->second.progressCallbacks.push_back(onProgress);
            if (onComplete) it->second.completionCallbacks.push_back(onComplete);
            // This request performs no network work at all. Without a record,
            // an investigation into "why is only one of my ten requests
            // downloading" has nothing to go on.
            MC_DEBUG(log_, MC_LOG_EVENT_DOWNLOAD_DEDUPED,
                     log::str(MC_LOG_FIELD_CACHE_KEY, request.cacheKey),
                     log::i64(MC_LOG_FIELD_SUBSCRIBERS, it->second.subscribers));
            return;
        }

        // Register as new in-flight entry
        InFlightEntry ife;
        ife.subscribers = 1;
        ife.baseKey = request.cacheKey;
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
        entry.cancelEpoch = cancelEpochLocked(request.cacheKey);
        entry.onProgress = std::move(fanOutProgress);
        entry.onComplete = std::move(fanOutComplete);
        queue_.push(std::move(entry));
    }
    cv_.notify_one();
}

void DownloadManager::cancel(const std::string& cacheKey) {
    std::string url;
    {
        std::lock_guard<std::mutex> lock(mutex_);

        // NOTE: do NOT touch inFlight_ here. Cancelling by base key cancels the
        // download for *every* subscriber (the epoch bump below is
        // unconditional), so each registered completion callback must still be
        // invoked - with the "Cancelled" result - by the worker's cancel paths
        // (dequeue fast-path / per-iteration gate / mid-stream abort), all of
        // which fan out through the inFlight_ entry and erase it afterwards.
        // Erasing the entry here orphaned those callbacks: a leader parked in
        // `future.get()` inside fetchAndStoreLeader was never woken, which the
        // ~MediaCache drain barrier then turned into an indefinite teardown
        // hang (observed as a 30s e2e timeout on handle.cancel()).

        cancelEpoch_[cacheKey]++;
        auto it = activeUrls_.find(cacheKey);
        if (it != activeUrls_.end()) {
            url = it->second;
        }
    }
    // Wake any workers sleeping between retry attempts or waiting for
    // connectivity on behalf of this key.
    retryCv_.notify_all();
    if (connectivity_) connectivity_->wakeWaiters();
    if (!url.empty() && http_) {
        http_->cancel(url);
    }
}

void DownloadManager::addStreamReader(const std::string& cacheKey) {
    std::lock_guard<std::mutex> lock(readersMutex_);
    ++streamReaders_[cacheKey];
}

int DownloadManager::removeStreamReader(const std::string& cacheKey) {
    std::lock_guard<std::mutex> lock(readersMutex_);
    auto it = streamReaders_.find(cacheKey);
    if (it == streamReaders_.end()) return 0;
    if (--it->second > 0) return it->second;
    streamReaders_.erase(it);
    return 0;
}

int DownloadManager::streamReaders(const std::string& cacheKey) const {
    std::lock_guard<std::mutex> lock(readersMutex_);
    auto it = streamReaders_.find(cacheKey);
    return it == streamReaders_.end() ? 0 : it->second;
}

void DownloadManager::cancelAll() {
    std::vector<QueueEntry> drained;
    std::unordered_map<std::string, std::string> urlsToCancel;

    {
        std::lock_guard<std::mutex> lock(mutex_);

        while (!queue_.empty()) {
            auto entry = std::move(const_cast<QueueEntry&>(queue_.top()));
            queue_.pop();
            cancelEpoch_[entry.request.cacheKey]++;
            drained.push_back(std::move(entry));
        }

        for (const auto& [cacheKey, url] : activeUrls_) {
            cancelEpoch_[cacheKey]++;
        }
        urlsToCancel = activeUrls_;
    }

    retryCv_.notify_all();
    if (connectivity_) connectivity_->wakeWaiters();

    if (http_) {
        for (const auto& [cacheKey, url] : urlsToCancel) {
            http_->cancel(url);
        }
    }

    EventEmitter* emitter;
    {
        std::lock_guard<std::mutex> lk(mutex_);
        emitter = eventEmitter_;
    }
    for (auto& entry : drained) {
        if (emitter && emitter->hasListenersFor(EventType::DownloadCancelled,
                                                entry.request.cacheKey)) {
            CacheEvent ev{};
            ev.type = EventType::DownloadCancelled;
            ev.cacheKey = entry.request.cacheKey;
            emitter->emit(ev);
        }
        if (entry.onComplete) {
            DownloadResult result;
            result.cacheKey = entry.request.cacheKey;
            result.errorMessage = "Cancelled";
            entry.onComplete(result);
        }
    }
}

void DownloadManager::setPriority(const std::string& cacheKey, DownloadPriority priority) {
    std::lock_guard<std::mutex> lock(mutex_);
    priorityOverrides_[cacheKey] = priority;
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

void DownloadManager::downloadMissing(const std::string& cacheKey, const std::string& url,
                                       int64_t fromBytes, int64_t toBytes,
                                       DownloadPriority priority,
                                       ProgressCallback onProgress,
                                       CompletionCallback onComplete,
                                       const std::unordered_map<std::string, std::string>& headers,
                                       std::optional<RetryPolicy> retryOverride,
                                       TransportTimeouts timeouts) {
    auto missing = store_.getMissing(cacheKey, fromBytes, toBytes);

    if (missing.empty()) {
        if (onComplete) {
            DownloadResult result;
            result.cacheKey = cacheKey;
            result.success = true;
            onComplete(result);
        }
        return;
    }

    auto remaining = std::make_shared<std::atomic<int>>(static_cast<int>(missing.size()));
    auto totalBytes = std::make_shared<std::atomic<int64_t>>(0);
    auto resourceSize = std::make_shared<std::atomic<int64_t>>(-1);
    auto anyFailed = std::make_shared<std::atomic<bool>>(false);
    auto lastError = std::make_shared<std::string>();
    auto lastStatus = std::make_shared<std::atomic<int>>(0);
    auto errorMtx = std::make_shared<std::mutex>();
    // Latency is averaged over the sub-requests rather than measured across the
    // whole fill. The fill is one download by design, but its gaps are fetched
    // as separate requests - reporting the span would make `avgNetworkLatencyMs`
    // grow with how fragmented a video happened to be. Microseconds so the
    // accumulator can stay a lock-free integer.
    auto latencyUsSum = std::make_shared<std::atomic<int64_t>>(0);
    auto latencySamples = std::make_shared<std::atomic<int>>(0);

    for (const auto& range : missing) {
        DownloadRequest req;
        req.cacheKey = cacheKey;
        req.url = url;
        req.fromBytes = range.fromBytes;
        req.toBytes = range.toBytes;
        req.priority = priority;
        req.headers = headers;
        req.retryOverride = retryOverride;
        req.timeouts = timeouts;

        auto subComplete = [=](const DownloadResult& sub) {
            totalBytes->fetch_add(sub.bytesDownloaded);
            if (sub.latencyMs > 0) {
                latencyUsSum->fetch_add(static_cast<int64_t>(sub.latencyMs * 1000.0));
                latencySamples->fetch_add(1);
            }
            // Surface the resource's full size (parsed from Content-Range on a
            // 206) up to the aggregate result so callers that probe a head can
            // learn the total without a separate HEAD request.
            if (sub.totalSize > 0) resourceSize->store(sub.totalSize);
            if (!sub.success) {
                anyFailed->store(true);
                // Surface the failing HTTP status so callers (e.g. the range
                // get's signed-URL two-step) can distinguish a 403 stale
                // signature from other failures. Last failure wins.
                if (sub.httpStatus != 0) lastStatus->store(sub.httpStatus);
                std::lock_guard<std::mutex> lk(*errorMtx);
                *lastError = sub.errorMessage;
            }
            if (remaining->fetch_sub(1) == 1) {
                if (onComplete) {
                    DownloadResult result;
                    result.cacheKey = cacheKey;
                    result.success = !anyFailed->load();
                    result.bytesDownloaded = totalBytes->load();
                    result.totalSize = resourceSize->load();
                    result.httpStatus = lastStatus->load();
                    const int samples = latencySamples->load();
                    if (samples > 0) {
                        result.latencyMs =
                            (static_cast<double>(latencyUsSum->load()) / 1000.0) / samples;
                    }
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

bool DownloadManager::isCacheKeyInFlight(const std::string& cacheKey) const {
    std::lock_guard<std::mutex> lock(mutex_);
    for (const auto& [ifKey, entry] : inFlight_) {
        if (entry.baseKey == cacheKey) return true;
    }
    return false;
}

std::vector<std::string> DownloadManager::inFlightCacheKeys() const {
    std::lock_guard<std::mutex> lock(mutex_);
    std::vector<std::string> cacheKeys;
    cacheKeys.reserve(inFlight_.size());
    for (const auto& [ifKey, entry] : inFlight_) {
        // One base key can have several ranges in flight at once.
        if (std::find(cacheKeys.begin(), cacheKeys.end(), entry.baseKey) == cacheKeys.end()) {
            cacheKeys.push_back(entry.baseKey);
        }
    }
    return cacheKeys;
}

void DownloadManager::setRetryCallback(std::function<void()> cb) {
    std::lock_guard<std::mutex> lock(mutex_);
    retryCb_ = std::move(cb);
}

void DownloadManager::setRetryEventCallback(RetryEventCallback cb) {
    std::lock_guard<std::mutex> lock(mutex_);
    retryEventCb_ = std::move(cb);
}

void DownloadManager::setEventEmitter(EventEmitter* emitter) {
    std::lock_guard<std::mutex> lock(mutex_);
    eventEmitter_ = emitter;
}

void DownloadManager::setDownloadProgressCoalescing(int intervalMs, int64_t minBytes) {
    std::lock_guard<std::mutex> lock(mutex_);
    downloadProgressIntervalMs_ = intervalMs;
    downloadProgressMinBytes_ = minBytes;
}

void DownloadManager::setProgressCadence(const std::string& cacheKey, int intervalMs, int64_t minBytes) {
    // ProgressCadence has its own mutex; no need to take mutex_.
    downloadProgressCadence_.set(cacheKey, intervalMs, minBytes);
}

void DownloadManager::clearProgressCadence(const std::string& cacheKey) {
    downloadProgressCadence_.clear(cacheKey);
}

int64_t DownloadManager::parseTotalSizeFromHeaders(
    const std::unordered_map<std::string, std::string>& headers, int statusCode) {
    if (statusCode == 206) {
        // Content-Range: bytes 0-5242879/158008374
        if (auto cr = findHeader(headers, "content-range")) {
            auto slash = cr->rfind('/');
            if (slash != std::string::npos) {
                std::string totalStr = cr->substr(slash + 1);
                if (totalStr != "*") {
                    try { return std::stoll(totalStr); } catch (...) {}
                }
            }
        }
    } else if (statusCode == 200) {
        if (auto cl = findHeader(headers, "content-length")) {
            try { return std::stoll(*cl); } catch (...) {}
        }
    }
    return -1;
}

}  // namespace mediacache
