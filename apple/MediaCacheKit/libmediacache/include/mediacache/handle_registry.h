#pragma once

#include <cstdint>
#include <memory>
#include <mutex>
#include <unordered_map>
#include <vector>

namespace mediacache {

/**
 * Thread-safe table of native objects handed to another language as an opaque
 * number: a JNI `long`, a Dart or JavaScript number, a C `void*`.
 *
 * Hosts call into an object from several threads (a player's loader threads, a
 * bridge's worker queue) while another thread may release it, so releasing must
 * never free an object under a call that is still running. `get()` returns a
 * shared owner, which keeps the object alive until the last caller drops it, and
 * `release()` removes only the table's own reference. After `release()`, `get()`
 * returns null, so a call that arrives late fails cleanly instead of touching
 * freed memory.
 *
 * Handles count up from 1 and are never reused: 0 is never a valid handle, and a
 * stale handle can't reach an object created after it was released.
 */
template <class T>
class HandleRegistry {
public:
    /** Registers `object` and returns its handle; 0 when `object` is null. */
    int64_t add(std::shared_ptr<T> object) {
        if (!object) return 0;
        std::lock_guard<std::mutex> lock(mutex_);
        const int64_t handle = nextHandle_++;
        objects_.emplace(handle, std::move(object));
        return handle;
    }

    /** The object behind `handle`, or null once it has been released (or never existed). */
    std::shared_ptr<T> get(int64_t handle) const {
        std::lock_guard<std::mutex> lock(mutex_);
        auto it = objects_.find(handle);
        return it == objects_.end() ? nullptr : it->second;
    }

    /**
     * Removes `handle` and returns the table's reference, or null if it was
     * already released. The object is destroyed when the returned pointer and
     * every in-flight `get()` result have gone, outside this table's lock.
     */
    std::shared_ptr<T> release(int64_t handle) {
        std::shared_ptr<T> object;
        std::lock_guard<std::mutex> lock(mutex_);
        auto it = objects_.find(handle);
        if (it == objects_.end()) return nullptr;
        object = std::move(it->second);
        objects_.erase(it);
        return object;
    }

    /** Releases every object `pred` matches, returning the table's references. */
    template <class Pred>
    std::vector<std::shared_ptr<T>> releaseIf(Pred pred) {
        std::vector<std::shared_ptr<T>> released;
        std::lock_guard<std::mutex> lock(mutex_);
        for (auto it = objects_.begin(); it != objects_.end();) {
            if (pred(*it->second)) {
                released.push_back(std::move(it->second));
                it = objects_.erase(it);
            } else {
                ++it;
            }
        }
        return released;
    }

    /** Number of live handles. */
    size_t size() const {
        std::lock_guard<std::mutex> lock(mutex_);
        return objects_.size();
    }

private:
    mutable std::mutex mutex_;
    std::unordered_map<int64_t, std::shared_ptr<T>> objects_;
    int64_t nextHandle_ = 1;
};

}  // namespace mediacache
