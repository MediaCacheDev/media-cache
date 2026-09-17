import Foundation

/// Where blocking calls into the C++ core run.
///
/// `get()` is synchronous down in the core, so a caller occupies a thread for as
/// long as its fetch takes - and a caller that arrives while someone else is
/// already downloading the same key parks on that download rather than starting a
/// second one. Since cancelling a caller no longer aborts the shared download
/// (see `docs/refcounted-cancellation-design.md`), a parked thread is released
/// when the download it was waiting on *ends*, not when its own caller gives up.
///
/// Left on `DispatchQueue.global()`, those waits are taken out of the pool the host
/// app shares for all of its own concurrent work, with no ceiling on how many we
/// can hold. A screen that mounts and cancels the same URL repeatedly during one
/// long download parks a thread per abandoned caller; enough of them and the app's
/// unrelated background work stops being scheduled. That is not ours to spend.
///
/// So the waiting happens here instead, on a queue we own, with a ceiling on how
/// wide it will ever run. Past the ceiling, further calls wait their turn, which is
/// the deliberate trade: our own throughput degrades under a load that would
/// otherwise degrade the whole process. It is a lower threshold rather than a new
/// behaviour - `DispatchQueue.global()` also stops admitting work once its threads
/// are all blocked, just later, and after it has already taken the app's.
///
/// Not used by the playback-serving paths (`CacheResourceLoaderDelegate`,
/// `HlsProxyServer`), which block on the core too but must not end up queued behind
/// API calls: a stalled `AVPlayer` is worse than a slow `get()`. Those want a lane
/// of their own, which is a separate change.
///
/// The usual caveat for a bounded lane applies: work inside it must not wait on work
/// that needs the lane. Nothing in the SDK does - the one call that blocks the core
/// mid-fetch is the signed-URL resolver, and that runs on the concurrency pool - but
/// a resolver that awaited a `get()` on the same cache would be waiting for a slot
/// while holding one.
final class NativeCallQueue {
    /// The lane every `Handle` fetch shares. One per process, not one per cache:
    /// the resource being rationed is the thread pool, which the process shares
    /// however many caches it happens to have open. A cache can be pointed at a
    /// narrower lane (``MediaCache/nativeCalls``) to make the ceiling observable in
    /// a test without having to saturate the real one.
    static let shared = NativeCallQueue()

    /// Wide enough that ordinary use never reaches it - the engine runs far fewer
    /// concurrent downloads than this, so the only way to fill the lane is with
    /// callers parked on downloads - and far enough below the ~64 threads
    /// libdispatch will hand out that the app keeps most of them.
    static var defaultWidth: Int {
        min(max(ProcessInfo.processInfo.activeProcessorCount * 4, 8), 32)
    }

    private let queue: OperationQueue
    private let lock = NSLock()
    private var running = 0
    private var peak = 0

    init(width: Int = NativeCallQueue.defaultWidth) {
        queue = OperationQueue()
        queue.name = "dev.mediacache.native-call"
        // The point of the whole type. Operations past the ceiling sit in the
        // queue's own list and hold no thread while they wait.
        queue.maxConcurrentOperationCount = width
        queue.qualityOfService = .userInitiated
    }

    var width: Int { queue.maxConcurrentOperationCount }

    /// How many calls have ever been inside the core at once. Read by tests to
    /// hold the ceiling honest; there is no cheaper way to observe it from outside.
    var peakConcurrency: Int {
        lock.lock(); defer { lock.unlock() }
        return peak
    }

    func enqueue(_ work: @escaping () -> Void) {
        queue.addOperation { [self] in
            enter()
            defer { leave() }
            work()
        }
    }

    private func enter() {
        lock.lock()
        running += 1
        if running > peak { peak = running }
        lock.unlock()
    }

    private func leave() {
        lock.lock()
        running -= 1
        lock.unlock()
    }
}

/// A one-way flag, set from a cancellation handler and read from the queue.
///
/// `Task.isCancelled` is only meaningful inside a task, and the operation body that
/// calls into the core is not one - it would read `false` however thoroughly the
/// caller had cancelled.
final class CancellationFlag {
    private let lock = NSLock()
    private var flag = false

    var isSet: Bool {
        lock.lock(); defer { lock.unlock() }
        return flag
    }

    func set() {
        lock.lock()
        flag = true
        lock.unlock()
    }
}
