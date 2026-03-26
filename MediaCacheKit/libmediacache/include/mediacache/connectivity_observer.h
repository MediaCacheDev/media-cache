#pragma once
#include <atomic>
#include <mutex>
#include <condition_variable>
#include <chrono>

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

    enum class WaitResult { Online, Timeout, Aborted };

    // Blocks until online or timeout. If keepRunning is provided, aborts when
    // *keepRunning becomes false (used by DownloadManager to exit on stop()).
    WaitResult waitForOnline(std::chrono::milliseconds timeout = std::chrono::milliseconds(30000),
                             const std::atomic<bool>* keepRunning = nullptr) {
        if (online_.load(std::memory_order_acquire)) return WaitResult::Online;

        auto deadline = std::chrono::steady_clock::now() + timeout;
        std::unique_lock<std::mutex> lock(mutex_);

        while (!online_.load(std::memory_order_acquire)) {
            if (keepRunning && !keepRunning->load(std::memory_order_acquire))
                return WaitResult::Aborted;

            auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(
                deadline - std::chrono::steady_clock::now());
            if (remaining <= std::chrono::milliseconds(0)) return WaitResult::Timeout;

            auto poll = std::min(remaining, std::chrono::milliseconds(50));
            cv_.wait_for(lock, poll);
        }
        return WaitResult::Online;
    }

private:
    std::atomic<bool> online_;
    mutable std::mutex mutex_;
    std::condition_variable cv_;
};

}  // namespace mediacache
