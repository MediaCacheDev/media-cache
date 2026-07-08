#pragma once
#include <chrono>
#include <cstdint>
#include <mutex>
#include <string>
#include <unordered_map>

namespace mediacache {

/**
 * Per-key emit-side coalescer for high-frequency progress events
 * (`DownloadProgress`, `CacheProgress`). Rate-limits emits per key by an
 * interval (ms) **and** a minimum byte advance; the terminal state (e.g. 100%)
 * always flushes so the final value is never dropped. Thread-safe — progress
 * fires on worker threads, off the main API lock.
 *
 * Both conditions must pass to emit (AND semantics): with the default
 * `minBytes = 0`, byte-gating is disabled and coalescing is interval-only.
 * `intervalMs <= 0` disables interval-gating. Entries are lightweight and
 * cleared on terminal (or via `reset`), so a streaming app touches only its
 * in-flight keys.
 */
class ProgressGate {
public:
    /**
     * Returns true if an emit should happen now for `key` at `cachedBytes`.
     * `terminal` forces an emit and clears the key's coalescer state.
     */
    bool shouldEmit(const std::string& key, int64_t cachedBytes,
                    int intervalMs, int64_t minBytes, bool terminal) {
        const int64_t nowMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                                  std::chrono::steady_clock::now().time_since_epoch())
                                  .count();
        std::lock_guard<std::mutex> lk(mutex_);
        auto& st = states_[key];
        if (!terminal) {
            const bool intervalOk =
                (intervalMs <= 0) || (nowMs - st.lastEmitMs >= intervalMs);
            const bool bytesOk =
                (minBytes <= 0) || (cachedBytes - st.lastEmitBytes >= minBytes);
            if (!(intervalOk && bytesOk)) return false;
        }
        st.lastEmitMs = nowMs;
        st.lastEmitBytes = cachedBytes;
        if (terminal) states_.erase(key);
        return true;
    }

    /** Drop coalescer state for `key` (e.g. when a download attempt ends). */
    void reset(const std::string& key) {
        std::lock_guard<std::mutex> lk(mutex_);
        states_.erase(key);
    }

private:
    struct State {
        int64_t lastEmitMs = 0;
        int64_t lastEmitBytes = 0;
    };
    std::mutex mutex_;
    std::unordered_map<std::string, State> states_;
};

}  // namespace mediacache
