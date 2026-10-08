import Foundation

/// One-shot dispose latch - makes a returned cancellation closure idempotent
/// across threads without capturing a mutable local `var` (which would break
/// `@Sendable`). Calling ``tryDispose()`` more than once returns `false`.
private final class DisposeOnce: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false
    func tryDispose() -> Bool {
        lock.lock(); defer { lock.unlock() }
        if done { return false }
        done = true
        return true
    }
}

/// Subscription-driven native producer-cadence aggregator (design §10.6).
///
/// Collapses many `Handle.on(…, everyMs:)` / keyless `MediaCache.on(…, everyMs:)`
/// subscriptions into a single resolved interval per `(kind, key)` - the finest
/// (min) `everyMs` across that key's subscribers combined with the global floor
/// - and pushes only the *diffs* to native (`MCNativeCache.setProgressCadence` /
/// `clearProgressCadence`). The C++ core stores the pushed value and feeds it to
/// its coalescer; each subscriber still filters its own view via the
/// `SubscribeOptions` throttle on top.
///
/// `kind` mirrors the C ABI `ProgressKind`: `0` = downloadProgress,
/// `1` = cacheProgress. Thread-safe - subscriptions and disposals can race
/// across the SDK's dispatch queues, so all mutation happens under one lock.
final class ProgressCadence: @unchecked Sendable {
    private let push: (Int32, String, Int32) -> Void
    private let clear: (Int32, String) -> Void
    private let lock = NSLock()
    // kind → global everyMs multiset
    private var global: [Int32: [Int]] = [:]
    // kind → key → everyMs multiset
    private var perCacheKey: [Int32: [String: [Int]]] = [:]
    // kind → (key|"*") → last value pushed to native (diff suppression)
    private var lastPushed: [Int32: [String: Int]] = [:]

    init(push: @escaping (Int32, String, Int32) -> Void,
         clear: @escaping (Int32, String) -> Void) {
        self.push = push
        self.clear = clear
    }

    /// Register a subscriber's requested `everyMs` for `kind`. `key == nil`
    /// registers a global (keyless) floor. No-op (inert disposer) for a
    /// non-positive `everyMs`. The returned disposer removes exactly this
    /// request and relaxes the producer if it was the finest.
    func register(kind: Int32, cacheKey: String?, everyMs: Int) -> @Sendable () -> Void {
        if everyMs <= 0 { return {} }
        lock.lock()
        if let k = cacheKey {
            perCacheKey[kind, default: [:]][k, default: []].append(everyMs)
        } else {
            global[kind, default: []].append(everyMs)
        }
        recompute(kind: kind)
        lock.unlock()

        let latch = DisposeOnce()
        return { [self] in
            guard latch.tryDispose() else { return }
            lock.lock()
            removeLocked(kind: kind, cacheKey: cacheKey, everyMs: everyMs)
            recompute(kind: kind)
            lock.unlock()
        }
    }

    private func removeLocked(kind: Int32, cacheKey: String?, everyMs: Int) {
        if let k = cacheKey {
            if var arr = perCacheKey[kind]?[k], let idx = arr.firstIndex(of: everyMs) {
                arr.remove(at: idx)
                if arr.isEmpty { perCacheKey[kind]?[k] = nil } else { perCacheKey[kind]?[k] = arr }
            }
        } else {
            if var arr = global[kind], let idx = arr.firstIndex(of: everyMs) {
                arr.remove(at: idx)
                global[kind] = arr
            }
        }
    }

    /// Recompute the desired per-key resolved intervals for `kind` and push only
    /// the diffs. A per-key interval is the min of that key's own subscribers and
    /// the global floor; the `"*"` entry carries the global floor alone (native
    /// uses it for any key without a per-key override). Callers hold `lock`.
    private func recompute(kind: Int32) {
        let globalMin = global[kind]?.min()
        var desired: [String: Int] = [:]
        if let gm = globalMin { desired["*"] = gm }
        if let cacheKeys = perCacheKey[kind] {
            for (k, arr) in cacheKeys {
                guard let cacheKeyMin = arr.min() else { continue }
                desired[k] = min(globalMin ?? Int.max, cacheKeyMin)
            }
        }
        var last = lastPushed[kind] ?? [:]
        for (k, v) in desired where last[k] != v {
            push(kind, k, Int32(v))
            last[k] = v
        }
        for k in Array(last.keys) where desired[k] == nil {
            clear(kind, k)
            last[k] = nil
        }
        lastPushed[kind] = last
    }
}
