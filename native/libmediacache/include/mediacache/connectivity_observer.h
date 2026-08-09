#pragma once
#include <atomic>
#include <algorithm>
#include <cstdint>
#include <mutex>
#include <condition_variable>
#include <chrono>
#include <functional>

namespace mediacache {

class ConnectivityObserver {
public:
    ConnectivityObserver() : online_(true) {}
    virtual ~ConnectivityObserver() = default;

    bool isOnline() const { return online_.load(std::memory_order_acquire); }

    void setOnline(bool online) {
        bool wasOffline = !online_.exchange(online, std::memory_order_release);
        if (online && wasOffline) {
            std::lock_guard<std::mutex> lock(mutex_);
            cv_.notify_all();
        }
    }

    /** Wake up any callers currently inside `waitForOnline` without changing
     *  the online state. Used by DownloadManager to abort reconnect waits
     *  when a per-key cancel fires. */
    void wakeWaiters() {
        std::lock_guard<std::mutex> lock(mutex_);
        cv_.notify_all();
    }

    enum class WaitResult { Online, Timeout, Aborted };

    /**
     * Block until the observer reports online, the optional `shouldAbort`
     * predicate returns true, or the (optional) timeout elapses.
     *
     * @param timeoutMs  -1 (or any negative value) = unbounded wait;
     *                    0 = fail-fast — return Timeout immediately if offline;
     *                    >0 = bounded wait in milliseconds.
     * @param shouldAbort Optional predicate polled every ~50ms while waiting.
     *                    Returning true aborts the wait with `Aborted`. Useful
     *                    for caller-side cancellation (destroy, per-key cancel).
     */
    WaitResult waitForOnline(int64_t timeoutMs = -1,
                             std::function<bool()> shouldAbort = nullptr) {
        if (online_.load(std::memory_order_acquire)) return WaitResult::Online;
        if (timeoutMs == 0) return WaitResult::Timeout;

        const bool unbounded = timeoutMs < 0;
        auto deadline = unbounded
            ? std::chrono::steady_clock::time_point::max()
            : std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);

        std::unique_lock<std::mutex> lock(mutex_);

        while (!online_.load(std::memory_order_acquire)) {
            if (shouldAbort && shouldAbort()) return WaitResult::Aborted;

            if (!unbounded) {
                auto now = std::chrono::steady_clock::now();
                if (now >= deadline) return WaitResult::Timeout;
                auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(
                    deadline - now);
                auto poll = std::min(remaining, std::chrono::milliseconds(50));
                cv_.wait_for(lock, poll);
            } else {
                cv_.wait_for(lock, std::chrono::milliseconds(50));
            }
        }
        return WaitResult::Online;
    }

private:
    std::atomic<bool> online_;
    mutable std::mutex mutex_;
    std::condition_variable cv_;
};

}  // namespace mediacache
