import Foundation
import Combine
@_exported import CMediaCache

// MARK: - Handle types

/// Lifecycle status of a `Handle`. Mirrors the JS `HandleStatus` union so
/// dashboards / Inspector overlays render identically across SDKs.
public enum HandleStatus: String, Sendable {
    /// Initial state - no work has started yet (vanishingly brief; the
    /// fetch task starts in the same RunLoop tick as `Handle` creation).
    case idle
    /// The download is in flight (cache miss, or `.networkFirst` /
    /// `.networkOnly` strategies).
    case downloading
    /// Bytes are on disk; `entry`/`src` are populated.
    case cached
    /// SWR background revalidation is in flight; the stale entry is still
    /// served via `entry`/`src`.
    case revalidating
    /// SWR background revalidation succeeded; `entry`/`src` reflect the
    /// freshly stored copy.
    case revalidated
    /// The fetch failed; inspect `error` for details.
    case error
}

/// Snapshot of a `Handle`'s observable state - delivered to `onChange`
/// listeners and through `Handle.statePublisher`. All fields except
/// `status` are `nil` until the fetch resolves.
///
/// Mirrors `HandleState` in the JS / TS facade so cross-platform UI
/// helpers can render the same fields without per-platform branching.
public struct HandleState: Sendable {
    /// Playable URL - `file://` path on disk for the cached entry, or
    /// `nil` until the fetch resolves. Equivalent to `entry?.src`.
    public let src: String?
    /// Resolved cache entry. `nil` until the fetch resolves.
    public let entry: CachedMedia?
    /// Lifecycle phase - see `HandleStatus`.
    public let status: HandleStatus
    /// `true` while the fetch is in flight (or SWR revalidation is in flight).
    public let loading: Bool
    /// Populated when `status == .error`. `nil` otherwise.
    public let error: Error?

    public init(
        src: String? = nil,
        entry: CachedMedia? = nil,
        status: HandleStatus = .idle,
        loading: Bool = false,
        error: Error? = nil
    ) {
        self.src = src
        self.entry = entry
        self.status = status
        self.loading = loading
        self.error = error
    }
}

/// Throttle / sampling rules for `Handle.on(...)` subscriptions. Identical
/// shape to the JS `HandleSubscribeOptions` so the configurator can emit
/// matching snippets across stacks.
///
/// All fields are advisory - events are still gated by the producer-side
/// `hasListenersFor` check. `everyMs` and `deltaPercent` / `deltaBytes`
/// are OR-ed: an event passes when ANY of the configured rules elapse.
/// Terminal events (`downloadCompleted` / `downloadFailed` /
/// `downloadCancelled`) bypass throttling so consumers never miss the
/// final signal.
public struct SubscribeOptions: Sendable {
    /// Minimum number of milliseconds between deliveries. `0` (default)
    /// disables time-based throttling.
    public var everyMs: Int
    /// Minimum absolute change in `percent` between deliveries (0..100).
    /// `0` (default) disables percent-delta throttling.
    public var deltaPercent: Double
    /// Minimum absolute change in `bytesReceived` between deliveries.
    /// `0` (default) disables byte-delta throttling.
    public var deltaBytes: Int64
    /// Deliver the first matching event immediately. Default `true`.
    public var leading: Bool
    /// Always deliver terminal events (completed / failed / cancelled)
    /// regardless of the rate gates. Default `true`; set to `false` to
    /// subject terminal events to the same gating as progress. Matches the
    /// JS / Dart / Kotlin contract.
    public var trailing: Bool

    public init(
        everyMs: Int = 0,
        deltaPercent: Double = 0,
        deltaBytes: Int64 = 0,
        leading: Bool = true,
        trailing: Bool = true
    ) {
        self.everyMs = everyMs
        self.deltaPercent = deltaPercent
        self.deltaBytes = deltaBytes
        self.leading = leading
        self.trailing = trailing
    }
}

// MARK: - Handle

/// Per-item handle returned by ``MediaCache/get(_:options:)-8n3jj`` and friends.
/// Mirrors the JS `Handle` shape - bundles the resolved cache
/// key with an awaitable result and a per-key event surface so callers
/// don't juggle key strings or filter cache-level event streams.
///
/// Idiomatic usage:
///
/// ```swift
/// let handle = cache.get(url)                     // synchronous
/// let off = handle.on(.downloadProgress) { e in
///     update(progress: Double(e.bytesReceived) /
///            Double(max(e.totalBytes, 1)))
/// }
/// let media = try await handle.value              // await the bytes
/// off()
/// ```
///
/// Cross-platform parity:
///
/// | JS `Handle` | Swift `Handle` |
/// | --- | --- |
/// | `await handle` | `try await handle.value` |
/// | `handle.entry` | `handle.entry` (async) / `state.entry` (sync) |
/// | `handle.src` | `handle.src` (async) / `state.src` (sync) |
/// | `handle.cacheKey` | `handle.cacheKey` (sync) |
/// | `handle.status` / `loading` / `error` | `handle.status` / `loading` / `error` (sync) |
/// | `handle.onChange(listener)` | `handle.onChange(listener)` / `handle.statePublisher` |
/// | `handle.on(type, listener, opts?)` | `handle.on(type, options:, handler:)` |
/// | `handle.once(type, opts?)` | `handle.once(type, timeoutMs:)` |
/// | `handle.cancel()` | `handle.cancel()` |
/// | `handle.setPriority(p)` | `handle.setPriority(p)` |
/// | `handle.bind(target, attr?)` | n/a - DOM-only |
/// | `handle.version` | n/a - DOM cache-bust fragment |
///
/// `Handle` is a reference type so observers see live state mutations.
/// It is `@unchecked Sendable` - internal mutable state is guarded by
/// an `os_unfair_lock`.
public final class Handle: @unchecked Sendable {
    /// The request URL the handle was created for.
    public let url: String
    /// Resolved cache key. Stable across retries and revalidations of
    /// the same `(url, options)` pair. Available synchronously the
    /// moment the handle is created - same value reported by
    /// ``CachedMedia/cacheKey`` once resolved, and by every `CacheEvent.cacheKey`
    /// scoped to this download.
    public let cacheKey: String

    /// The underlying fetch task. Exposed for power users who want
    /// direct cancellation / `Task` chaining; most callers should use
    /// `value`, `cancel()`, and `statePublisher` instead.
    public let task: Task<CachedMedia?, Error>

    private let cache: MediaCache
    private let stateSubject: CurrentValueSubject<HandleState, Never>
    private var perCacheKeyCancellables: [Cancellable] = []
    private let lock = NSLock()
    private var disposed = false

    /// Identity of this handle's `get`, used by ``cancel()`` so that withdrawing
    /// one handle does not abort a download that sibling handles on the same key
    /// are still waiting for. See ``MediaCache/cancelDownload(_:requestId:)``.
    private let requestId: UInt64

    /// Mints the per-`get` identities above. `0` means "no identity" to the
    /// engine, so this starts at 1. Process-wide because a handle's id only has
    /// to be distinguishable from the other live requests it shares a key with.
    /// A lock rather than `Synchronization.Atomic`, which needs a deployment
    /// target this package does not set.
    private static let requestIdLock = NSLock()
    private static var requestIdCounter: UInt64 = 0
    private static func nextRequestId() -> UInt64 {
        requestIdLock.lock()
        defer { requestIdLock.unlock() }
        requestIdCounter += 1
        return requestIdCounter
    }

    fileprivate init(cache: MediaCache, url: String, options: GetOptions) {
        self.cache = cache
        self.url = url
        self.cacheKey = cache.cacheKey(forUrl: url, options: options)
        // Identity for this one fetch, so `cancel()` can say "*this* caller is
        // done" rather than "stop this key". Several handles on the same key
        // share one download in the C++ engine; without an id the first cancel
        // would abort it for all of them and discard the bytes. A host bridge
        // that owns the user-visible handle supplies its own id (see
        // ``GetOptions/requestId``); everyone else gets one minted here.
        let requestId = options.requestId != 0 ? options.requestId : Handle.nextRequestId()
        self.requestId = requestId
        self.stateSubject = CurrentValueSubject<HandleState, Never>(
            HandleState(status: .idle, loading: true)
        )

        // Snapshot of internal mutable state used by the fetch task.
        // Capturing `cache` strongly is intentional - the task must not
        // outlive the cache, but it's fine for the cache to outlive a
        // single handle.
        let url = url
        let options = options
        let captureCache = cache
        self.task = Task.detached(priority: .userInitiated) {
            try Task.checkCancellation()
            return try await Handle.runBlocking(cache: captureCache,
                                                url: url,
                                                options: options,
                                                requestId: requestId)
        }

        attachStateBindings()
        forwardTaskCompletionToState()
    }

    deinit {
        disposeSubscriptions()
        // Don't cancel the task here - `Handle` may be released while the
        // download is still useful to the cache (other consumers can
        // still observe `cache.events.onForCacheKey(...)`). Explicit
        // cancellation is opt-in via `cancel()`.
    }

    // MARK: Identity

    /// Snapshot of the current state. Cheap; reads through a lock.
    public var state: HandleState { stateSubject.value }

    /// Convenience accessor for `state.status`.
    public var status: HandleStatus { state.status }
    /// Convenience accessor for `state.loading`.
    public var loading: Bool { state.loading }
    /// Convenience accessor for `state.error`.
    public var error: Error? { state.error }

    /// Combine publisher for state changes - fires on every `HandleState`
    /// transition. Always emits the current value to new subscribers.
    public var statePublisher: AnyPublisher<HandleState, Never> {
        stateSubject.eraseToAnyPublisher()
    }

    // MARK: Awaitable result

    /// Awaitable result - the JS-equivalent of `await handle`. Resolves
    /// to the resolved entry. Throws when the strategy cannot produce a
    /// result: ``MediaCacheError/getFailed(message:)`` for a failed download
    /// with nothing servable cached, ``MediaCacheError/cacheOnlyMiss(cacheKey:message:)``
    /// for a `.cacheOnly` miss, or `CancellationError` after ``cancel()``.
    /// The same failure is mirrored into ``state`` (`status == .error`,
    /// `error` set) for consumers that prefer observing over try/catch.
    /// Resolves `nil` only for soft misses (e.g. an unresolvable
    /// seconds-range window).
    public var value: CachedMedia? {
        get async throws { try await task.value }
    }

    /// Convenience: `try await handle.entry` - alias for ``value``,
    /// matches the JS `handle.entry` field name.
    public var entry: CachedMedia? {
        get async throws { try await task.value }
    }

    /// Convenience: `try await handle.src` - playable URL only. `nil`
    /// when the handle resolves to no entry (soft miss). A `.cacheOnly`
    /// miss throws ``MediaCacheError/cacheOnlyMiss(cacheKey:message:)`` instead.
    public var src: String? {
        get async throws { try await task.value?.src }
    }

    // MARK: Lifecycle

    /// Cancel the in-flight fetch. Cancels the underlying `Task` and withdraws
    /// this caller from the native download. After cancellation, awaiting `value`
    /// throws `CancellationError`.
    ///
    /// This handle is cancelled either way, immediately. The *download* stops only
    /// if no other caller is still waiting on it - several `get`s for one key
    /// share a single transfer, so closing one screen must not abandon the same
    /// asset for the rest of the UI. Use ``MediaCache/cancelDownload(_:)`` to stop
    /// a download regardless of who is waiting.
    public func cancel() {
        task.cancel()
        cache.cancelDownload(cacheKey, requestId: requestId)
    }

    /// Re-prioritise the in-flight download. No-op once the entry is
    /// already cached or the task has settled.
    public func setPriority(_ priority: DownloadPriority) {
        cache.setPriority(forCacheKey: cacheKey, priority: priority)
    }

    /// Fetch the most recent version of this handle's entry now - see
    /// ``MediaCache/revalidate(_:force:)``. On success the handle's status
    /// moves to `.revalidated`, as after a background refresh.
    public func revalidate(force: Bool = false) async -> RevalidateResult {
        await cache.revalidate(cacheKey, force: force)
    }

    // MARK: Subscriptions

    /// Subscribe to events for this handle's key only. Backed by the
    /// emitter's per-key index - emit fan-out is O(1), no key
    /// comparison runs on the hot path.
    ///
    /// `options` controls throttling - see ``SubscribeOptions``.
    /// Returns a cancellation closure; calling it more than once is a
    /// no-op.
    @discardableResult
    public func on(
        _ eventType: EventType,
        options: SubscribeOptions = SubscribeOptions(),
        handler: @escaping @Sendable (CacheEvent) -> Void
    ) -> Cancellable {
        let throttled = makeThrottled(handler: handler, options: options,
                                      eventType: eventType)
        let offEvent = cache.onForCacheKey(eventType, cacheKey: cacheKey, handler: throttled)
        // Retune the per-key native producer to this subscriber's requested
        // rate (progress events only; no-op otherwise). `throttled` still
        // filters this view - the producer just emits at the finest rate any
        // live observer of the key wants, and relaxes when they leave (§10).
        let offCadence = cache.registerProgressCadence(eventType, cacheKey: cacheKey, everyMs: options.everyMs)
        return {
            offCadence()
            offEvent()
        }
    }

    /// Async one-shot wait for the next event of `eventType` scoped to
    /// this handle's key. Throws ``MediaCacheError/timeout(eventType:timeoutMs:)``
    /// when `timeoutMs` is set and the event does not arrive in time;
    /// honours task cancellation.
    public func once(
        _ eventType: EventType,
        timeoutMs: Int? = nil
    ) async throws -> CacheEvent {
        let stream = AsyncStream<CacheEvent> { continuation in
            let cancel = self.on(eventType) { event in
                continuation.yield(event)
                continuation.finish()
            }
            continuation.onTermination = { _ in cancel() }
        }
        if let timeoutMs, timeoutMs > 0 {
            return try await withThrowingTaskGroup(of: CacheEvent.self) { group in
                group.addTask {
                    for await event in stream { return event }
                    throw CancellationError()
                }
                group.addTask {
                    try await Task.sleep(nanoseconds: UInt64(timeoutMs) * 1_000_000)
                    throw MediaCacheError.timeout(eventType: eventType, timeoutMs: timeoutMs)
                }
                defer { group.cancelAll() }
                return try await group.next()!
            }
        }
        for await event in stream { return event }
        throw CancellationError()
    }

    /// Subscribe to ``HandleState`` transitions. Receives the current
    /// state immediately (matching the JS `onChange` semantics where
    /// the listener fires once on registration). Returns an unsubscribe
    /// closure.
    @discardableResult
    public func onChange(_ listener: @escaping @Sendable (HandleState) -> Void) -> Cancellable {
        let cancellable = stateSubject.sink(receiveValue: listener)
        return { cancellable.cancel() }
    }

    /// Producer-side gate - `true` when at least one cache-level OR
    /// per-key listener is registered for `eventType` on this key.
    public func hasListeners(_ eventType: EventType) -> Bool {
        cache.hasListeners(forCacheKey: cacheKey, eventType: eventType)
    }

    // MARK: Private - state bindings

    private func attachStateBindings() {
        // Subscribe to the lifecycle events that drive HandleState.
        // Each subscription is per-key (emitter uses the indexed map),
        // so creating a handle adds one entry to ~6 per-key buckets.
        let started = cache.onForCacheKey(.downloadStarted, cacheKey: cacheKey) { [weak self] _ in
            self?.update { $0.status = .downloading; $0.loading = true; $0.error = nil }
        }
        let completed = cache.onForCacheKey(.downloadCompleted, cacheKey: cacheKey) { [weak self] _ in
            // `entry`/`src` are populated by `forwardTaskCompletionToState`
            // when the task itself resolves, so we don't double-set them
            // here - just mark the lifecycle phase.
            self?.update { $0.status = .cached; $0.loading = false; $0.error = nil }
        }
        let failed = cache.onForCacheKey(.downloadFailed, cacheKey: cacheKey) { [weak self] _ in
            self?.update { $0.status = .error; $0.loading = false }
        }
        let cancelled = cache.onForCacheKey(.downloadCancelled, cacheKey: cacheKey) { [weak self] _ in
            self?.update {
                $0.status = .error; $0.loading = false
                $0.error = $0.error ?? CancellationError()
            }
        }
        let cacheHit = cache.onForCacheKey(.cacheHit, cacheKey: cacheKey) { [weak self] _ in
            self?.update { $0.status = .cached; $0.loading = false; $0.error = nil }
        }
        let revalidated = cache.onForCacheKey(.entryRevalidated, cacheKey: cacheKey) { [weak self] _ in
            self?.update { $0.status = .revalidated; $0.loading = false }
        }
        lock.lock(); defer { lock.unlock() }
        perCacheKeyCancellables.append(contentsOf: [
            started, completed, failed, cancelled, cacheHit, revalidated,
        ])
    }

    private func forwardTaskCompletionToState() {
        // Mirror the resolved entry / error back into HandleState so
        // synchronous observers (state.entry / state.src) see the final
        // value the moment `value`/`task` resolves.
        Task { [weak self] in
            do {
                let media = try await self?.task.value
                self?.update {
                    $0.entry = media
                    $0.src = media?.rawSrc
                    if $0.status != .revalidated {
                        $0.status = .cached
                    }
                    $0.loading = false
                    $0.error = nil
                }
            } catch {
                self?.update {
                    if !(error is CancellationError) || $0.status != .revalidated {
                        $0.status = .error
                    }
                    $0.loading = false
                    $0.error = error
                }
            }
        }
    }

    /// Mutate `HandleState` under lock then publish on the subject.
    private func update(_ mutate: (inout MutableHandleState) -> Void) {
        lock.lock()
        var draft = MutableHandleState(state: stateSubject.value)
        mutate(&draft)
        let next = draft.snapshot()
        lock.unlock()
        // Publish outside the lock to avoid deadlocking listeners that
        // call back into the handle.
        stateSubject.send(next)
    }

    private func disposeSubscriptions() {
        lock.lock()
        if disposed { lock.unlock(); return }
        disposed = true
        let cancels = perCacheKeyCancellables
        perCacheKeyCancellables.removeAll()
        lock.unlock()
        for c in cancels { c() }
    }

    /// Mutable scratch type used by `update(_:)`. Plain `inout` on
    /// `HandleState` (a struct) would force every mutation site to
    /// re-spell every field; this draft type lets callsites poke
    /// individual fields cleanly.
    private struct MutableHandleState {
        var src: String?
        var entry: CachedMedia?
        var status: HandleStatus
        var loading: Bool
        var error: Error?

        init(state: HandleState) {
            self.src = state.src
            self.entry = state.entry
            self.status = state.status
            self.loading = state.loading
            self.error = state.error
        }
        func snapshot() -> HandleState {
            HandleState(src: src, entry: entry, status: status,
                        loading: loading, error: error)
        }
    }

    // MARK: Private - throttling

    private func makeThrottled(
        handler: @escaping @Sendable (CacheEvent) -> Void,
        options: SubscribeOptions,
        eventType: EventType
    ) -> @Sendable (CacheEvent) -> Void {
        // Delegate to the shared module-level throttler so cache-level
        // `MediaCache.on(_:options:handler:)` and per-handle `Handle.on`
        // apply identical gating.
        return makeThrottledListener(handler: handler, options: options,
                                     eventType: eventType)
    }

    // MARK: Private - blocking native bridge

    /// Run the synchronous `MCNativeCache.get(...)` call off the calling thread and
    /// surface the result through a continuation. Honours task cancellation.
    ///
    /// The call goes to ``NativeCallQueue``, not `DispatchQueue.global()`: it can
    /// park for the length of a download, and that wait should come out of a lane we
    /// own with a known ceiling rather than out of the host app's shared pool.
    private static func runBlocking(
        cache: MediaCache,
        url: String,
        options: GetOptions,
        requestId: UInt64
    ) async throws -> CachedMedia? {
        try Task.checkCancellation()
        let abandoned = CancellationFlag()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<CachedMedia?, Error>) in
                cache.nativeCalls.enqueue {
                    // Checked here, as the lane admits the call, rather than when it
                    // was enqueued: the caller may have given up while this was
                    // waiting its turn, and entering the core then would hold a slot
                    // for a whole download whose result nobody will read.
                    if abandoned.isSet {
                        cont.resume(throwing: CancellationError())
                        return
                    }
                    do {
                        let media = try cache.performBlockingGet(url: url, options: options,
                                                                requestId: requestId)
                        cont.resume(returning: media)
                    } catch {
                        cont.resume(throwing: error)
                    }
                }
            }
        } onCancel: {
            abandoned.set()
        }
    }
}

// MARK: - Internal Handle factory used by MediaCache.get()

extension MediaCache {
    /// Internal Handle factory - public by virtue of being on
    /// `MediaCache`, but the recommended entry point is
    /// ``MediaCache/get(_:options:)-8n3jj``.
    internal func makeHandle(url: String, options: GetOptions) -> Handle {
        return Handle(cache: self, url: url, options: options)
    }
}

// MARK: - Shared subscription throttler
//
// Used by both `Handle.on(_:options:handler:)` and cache-level
// `MediaCache.on(_:options:handler:)` so the throttle contract
// (everyMs / deltaPercent / deltaBytes OR-gate, leading, trailing) is
// identical no matter where a listener is attached. Mirrors the JS
// `makeThrottled` helper.

private func mckIsTerminalEvent(_ type: EventType) -> Bool {
    switch type {
    case .downloadCompleted, .downloadFailed, .downloadCancelled:
        return true
    default:
        return false
    }
}

/// Per-subscription throttle state. Allocates once per subscription; the
/// throttled closure mutates the fields under its own lock.
private final class MCKThrottleState: @unchecked Sendable {
    private let options: SubscribeOptions
    private let lock = NSLock()
    private var lastDeliveryMs: Int64 = 0
    private var lastPercent: Double = -1
    private var lastBytes: Int64 = -1
    private var anyDelivered = false

    init(options: SubscribeOptions) { self.options = options }

    func shouldDeliver(event: CacheEvent, leading: Bool) -> Bool {
        lock.lock(); defer { lock.unlock() }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

        if !anyDelivered, leading {
            stamp(event: event, nowMs: nowMs)
            return true
        }

        var pass = false
        if options.everyMs > 0,
           nowMs - lastDeliveryMs >= Int64(options.everyMs) {
            pass = true
        }
        if options.deltaPercent > 0,
           abs(event.percent - lastPercent) >= options.deltaPercent - 1e-9 {
            pass = true
        }
        if options.deltaBytes > 0,
           abs(event.bytesReceived - lastBytes) >= options.deltaBytes {
            pass = true
        }
        if pass { stamp(event: event, nowMs: nowMs) }
        return pass
    }

    private func stamp(event: CacheEvent, nowMs: Int64) {
        anyDelivered = true
        lastDeliveryMs = nowMs
        lastPercent = event.percent
        lastBytes = event.bytesReceived
    }
}

/// Wrap `handler` with the throttle rules in `options`. Returns `handler`
/// unchanged when no gate is configured (fast path).
internal func makeThrottledListener(
    handler: @escaping @Sendable (CacheEvent) -> Void,
    options: SubscribeOptions,
    eventType: EventType
) -> @Sendable (CacheEvent) -> Void {
    if options.everyMs <= 0, options.deltaPercent <= 0,
       options.deltaBytes <= 0 {
        return handler
    }
    let state = MCKThrottleState(options: options)
    let leading = options.leading
    let trailing = options.trailing
    return { @Sendable event in
        if trailing, mckIsTerminalEvent(event.type) {
            handler(event)
            return
        }
        if state.shouldDeliver(event: event, leading: leading) {
            handler(event)
        }
    }
}
