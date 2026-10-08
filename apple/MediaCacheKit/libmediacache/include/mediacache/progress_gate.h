#pragma once
#include <chrono>
#include <cstdint>
#include <mutex>
#include <optional>
#include <string>
#include <unordered_map>

namespace mediacache {

/**
 * Per-key emit-side coalescer for high-frequency progress events
 * (`DownloadProgress`, `CacheProgress`). Rate-limits emits per key by an
 * interval (ms) **and** a minimum byte advance; the terminal state (e.g. 100%)
 * always flushes so the final value is never dropped. Thread-safe - progress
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
     * Returns true if an emit should happen now for `cacheKey` at `cachedBytes`.
     * `terminal` forces an emit and clears the key's coalescer state.
     */
    bool shouldEmit(const std::string& cacheKey, int64_t cachedBytes,
                    int intervalMs, int64_t minBytes, bool terminal) {
        const int64_t nowMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                                  std::chrono::steady_clock::now().time_since_epoch())
                                  .count();
        std::lock_guard<std::mutex> lk(mutex_);
        auto& st = states_[cacheKey];
        if (!terminal) {
            const bool intervalOk =
                (intervalMs <= 0) || (nowMs - st.lastEmitMs >= intervalMs);
            const bool bytesOk =
                (minBytes <= 0) || (cachedBytes - st.lastEmitBytes >= minBytes);
            if (!(intervalOk && bytesOk)) return false;
        }
        st.lastEmitMs = nowMs;
        st.lastEmitBytes = cachedBytes;
        if (terminal) states_.erase(cacheKey);
        return true;
    }

    /** Drop coalescer state for `cacheKey` (e.g. when a download attempt ends). */
    void reset(const std::string& cacheKey) {
        std::lock_guard<std::mutex> lk(mutex_);
        states_.erase(cacheKey);
    }

private:
    struct State {
        int64_t lastEmitMs = 0;
        int64_t lastEmitBytes = 0;
    };
    std::mutex mutex_;
    std::unordered_map<std::string, State> states_;
};

/**
 * Subscription-driven producer-cadence overrides for a single progress kind
 * (design §10). The JS layer owns the ref-count / min across live subscribers
 * and pushes a single resolved value per key (or a `"*"` global floor); this
 * registry just stores it and hands the gate an effective interval/minBytes,
 * falling back to the cache-configured default when no override exists.
 *
 * `intervalMs < 0` / `minBytes < 0` in an override mean "inherit the default"
 * for that field - the bridge sends `-1` when a subscriber only constrains the
 * other field. Thread-safe: overrides mutate on the JS thread while the gate
 * reads on worker threads.
 */
class ProgressCadence {
public:
    void set(const std::string& cacheKey, int intervalMs, int64_t minBytes) {
        std::lock_guard<std::mutex> lk(mutex_);
        if (cacheKey == "*") {
            global_ = Override{intervalMs, minBytes};
        } else {
            overrides_[cacheKey] = Override{intervalMs, minBytes};
        }
    }

    void clear(const std::string& cacheKey) {
        std::lock_guard<std::mutex> lk(mutex_);
        if (cacheKey == "*") {
            global_.reset();
        } else {
            overrides_.erase(cacheKey);
        }
    }

    /**
     * Resolve the effective interval + minBytes for `cacheKey`: a per-key override
     * wins, else the global (`"*"`) override, else the supplied defaults. A
     * negative field in the chosen override inherits the corresponding default.
     */
    void resolve(const std::string& cacheKey, int defIntervalMs, int64_t defMinBytes,
                 int& outIntervalMs, int64_t& outMinBytes) const {
        std::lock_guard<std::mutex> lk(mutex_);
        const Override* ov = nullptr;
        auto it = overrides_.find(cacheKey);
        if (it != overrides_.end()) {
            ov = &it->second;
        } else if (global_.has_value()) {
            ov = &global_.value();
        }
        if (ov == nullptr) {
            outIntervalMs = defIntervalMs;
            outMinBytes = defMinBytes;
            return;
        }
        outIntervalMs = ov->intervalMs >= 0 ? ov->intervalMs : defIntervalMs;
        outMinBytes = ov->minBytes >= 0 ? ov->minBytes : defMinBytes;
    }

private:
    struct Override {
        int intervalMs;
        int64_t minBytes;
    };
    mutable std::mutex mutex_;
    std::unordered_map<std::string, Override> overrides_;
    std::optional<Override> global_;
};

}  // namespace mediacache
