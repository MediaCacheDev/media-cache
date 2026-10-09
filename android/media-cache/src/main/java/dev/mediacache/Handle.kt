package dev.mediacache

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeout
import java.util.concurrent.atomic.AtomicLong

/**
 * Lifecycle phase of a [Handle]. Mirrors the JS `HandleStatus` enum and
 * the Swift `HandleStatus` so the cross-platform surface stays uniform.
 *
 * - [PENDING]    – constructed but no resolution work has started (rare;
 *                  returns immediately to [LOADING] when [MediaCache.get]
 *                  spawns the background fetch).
 * - [LOADING]    – fetch in flight (network, queued, or revalidating).
 * - [SUCCESS]    – terminal: a [CachedMedia] is on disk and `state.entry`
 *                  is non-null.
 * - [ERROR]      – terminal: fetch failed; `state.error` is non-null.
 * - [CANCELLED]  – terminal: caller invoked [Handle.cancel] before
 *                  resolution.
 */
enum class HandleStatus {
    PENDING,
    LOADING,
    SUCCESS,
    ERROR,
    CANCELLED,
}

/**
 * Live, observable snapshot of a [Handle]. Emitted by
 * [Handle.state] (a [StateFlow]) every time the underlying fetch
 * transitions phase. `version` is monotonically increasing - useful
 * when binding the state into a UI that needs to know "is this the
 * latest emission?". Equivalent to the Swift `HandleState` and JS
 * `HandleState`.
 *
 * Field semantics match the JS `HandleState`:
 * - [status]          : current phase (see [HandleStatus]).
 * - [src]             : resolved disk URL of the cached file. Non-null
 *                       only after the entry has been written.
 * - [entry]           : full [CachedMedia] (URL, size, fromCache flag …)
 *                       once the fetch resolves.
 * - [error]           : terminal error if [status] == [HandleStatus.ERROR].
 * - [version]         : strictly increasing emission counter.
 *
 * Byte counts are deliberately absent, matching the JS core and the Swift
 * SDK. `DOWNLOAD_PROGRESS` is subscriber-gated in the C++ core, so carrying
 * `bytesReceived` here meant every handle subscribed to it just to keep the
 * field warm - work the caller never asked for. Ask for progress explicitly
 * with [Handle.on] and `DOWNLOAD_PROGRESS`, which throttles per subscription.
 */
data class HandleState(
    val status: HandleStatus = HandleStatus.PENDING,
    val src: String? = null,
    val entry: CachedMedia? = null,
    val error: Throwable? = null,
    val version: Long = 0L,
) {
    val loading: Boolean get() = status == HandleStatus.LOADING
}

/**
 * Throttle / coalesce options for [Handle.on]. Field names are aligned
 * with the Swift `SubscribeOptions` and the JS `HandleSubscribeOptions`
 * so the Configurator can emit identical snippets across stacks. The
 * three rate-gates ([everyMs], [deltaPercent], [deltaBytes]) are OR-ed
 * - a non-terminal event passes when **any** configured rule elapses.
 *
 * Terminal events ([MediaCache.EventType.DOWNLOAD_COMPLETED],
 * [MediaCache.EventType.DOWNLOAD_FAILED],
 * [MediaCache.EventType.DOWNLOAD_CANCELLED]) bypass throttling so a
 * progress-bar consumer never misses the final tick.
 *
 * - [everyMs]      : minimum number of milliseconds between deliveries.
 *                    `0` (default) disables time-based throttling.
 * - [deltaPercent] : minimum absolute change in `percent` (0..100)
 *                    between deliveries. `0` (default) disables.
 * - [deltaBytes]   : minimum absolute change in `bytesReceived`
 *                    between deliveries. `0` (default) disables.
 * - [leading]      : deliver the first matching event immediately.
 *                    Default `true` - set to `false` to wait for the
 *                    first window to elapse before emitting.
 * - [trailing]     : always deliver terminal download events
 *                    ([MediaCache.EventType.DOWNLOAD_COMPLETED] /
 *                    `DOWNLOAD_FAILED` / `DOWNLOAD_CANCELLED`) regardless
 *                    of the rate gates. Default `true`; set to `false` to
 *                    subject terminal events to the same gating as
 *                    progress. Matches the JS / Dart / Swift contract.
 */
data class SubscribeOptions(
    val everyMs: Long = 0L,
    val deltaPercent: Double = 0.0,
    val deltaBytes: Long = 0L,
    val leading: Boolean = true,
    val trailing: Boolean = true,
)

/**
 * Per-item awaitable handle returned by [MediaCache.get]. Combines:
 *
 * 1. **Awaitable result** - [await], [src], [entry] suspend until the
 *    fetch resolves (or throws if it fails). Mirrors the JS
 *    `await handle` / Swift `try await handle.value` shape.
 * 2. **Live state** - [state] is a [StateFlow]\<[HandleState]> that
 *    emits whenever the fetch transitions phase, plus periodic
 *    progress ticks while [HandleStatus.LOADING].
 * 3. **Per-item subscriptions** - [on] / [once] subscribe to
 *    [CacheEvent]s scoped to this handle's [cacheKey], routed through the
 *    C++ `EventEmitter`'s per-key index (no key comparison runs in
 *    the hot path).
 * 4. **Lifecycle control** - [cancel], [setPriority] forward to the
 *    C++ `DownloadManager` so the host can abandon or re-prioritise an
 *    in-flight fetch.
 *
 * Cross-platform parity:
 * | JS                        | Swift                       | Kotlin                  |
 * |---------------------------|-----------------------------|-------------------------|
 * | `await handle`            | `try await handle.value`    | `handle.await()`        |
 * | `handle.src`              | `try await handle.src`      | `handle.src()`          |
 * | `handle.entry`            | `try await handle.entry`    | `handle.entry()`        |
 * | `handle.state` (snapshot) | `handle.state`              | `handle.currentState()` |
 * | `handle.onChange(cb)`     | `handle.onChange { … }`     | `handle.onChange { … }` |
 * | `handle.on(type, cb)`     | `handle.on(type) { … }`     | `handle.on(type) { … }` |
 * | `handle.once(type)`       | `try await handle.once(…)`  | `handle.once(type)`     |
 * | `handle.cancel()`         | `handle.cancel()`           | `handle.cancel()`       |
 * | `handle.setPriority(…)`   | `handle.setPriority(…)`     | `handle.setPriority(…)` |
 *
 * `Handle` is a reference type (class, not a `data class`) - the
 * underlying [Deferred] and [StateFlow] live for the duration of the
 * fetch, so two callers with the same `(url, options)` pair will
 * receive *different* `Handle` instances backed by the same
 * deduplicated download (de-dup is enforced inside the C++ engine, not
 * here).
 */
class Handle internal constructor(
    private val cache: MediaCache,
    /** Source URL the caller passed to [MediaCache.get] / [MediaCache.handle]. */
    val url: String,
    /**
     * Resolved cache key - stable across retries, revalidations, and
     * the explicit-`cacheKey` shortcut. Equals
     * `cache.cacheKey(url, options)`.
     */
    val cacheKey: String,
    /**
     * Backing [Deferred] that resolves to the [CachedMedia] once the
     * fetch finishes. The underlying coroutine is launched eagerly when
     * the handle is constructed via [MediaCache.get]; [MediaCache.handle]
     * (subscribe-only mode) supplies a pre-completed `null` deferred.
     */
    private val deferred: Deferred<CachedMedia?>,
    /**
     * Scope owning [deferred]. Cancelling [Handle.cancel] cancels this
     * scope - which both aborts the awaiting coroutine and tells the
     * C++ engine to drop the in-flight HTTP request.
     */
    private val scope: CoroutineScope,
    /**
     * Identity of this handle's `get()` call, used by [cancel] so that
     * withdrawing one handle does not abort a download that sibling handles on
     * the same key are still waiting for. `0` for subscribe-only handles from
     * [MediaCache.handle], which own no fetch to withdraw.
     */
    private val requestId: Long = 0L,
) {

    private val versionCounter = AtomicLong(0L)
    private val mutableState =
        MutableStateFlow(HandleState(status = HandleStatus.PENDING, version = 0L))

    /**
     * Internal lifecycle-binding listener IDs (DOWNLOAD_STARTED /
     * DOWNLOAD_PROGRESS subscriptions used to mirror the engine's
     * download events into [mutableState]). Auto-detached when the
     * handle reaches a terminal state via [forwardDeferredToState] -
     * once the entry is on disk, mirroring more progress events into
     * the state flow is meaningless.
     */
    private val stateBindingListenerIds = mutableListOf<Int>()

    /**
     * Caller-registered listener IDs from [on]. Persist for the
     * lifetime of the handle (matching the Swift contract - listeners
     * live until [cancel] or the caller's `off()` lambda is invoked).
     * Tracked separately from [stateBindingListenerIds] so the
     * terminal-teardown in [forwardDeferredToState] doesn't race with
     * a caller registering an `on(...)` listener immediately after
     * `cache.handle(url)` - which is the entire point of subscribe-
     * only mode.
     */
    private val userListenerIds = mutableListOf<Int>()

    /**
     * Producer-cadence disposers from [on] (design §10) - one per user
     * subscription that requested an `everyMs`. Tracked alongside
     * [userListenerIds] so [cancel] relaxes the native producer for this key
     * just like it detaches the listeners.
     */
    private val userCadenceDisposers = mutableListOf<() -> Unit>()

    init {
        // Mirror download lifecycle into [state]. Subscriptions live as
        // long as the handle does - they are explicitly removed when
        // the deferred resolves (success or failure) so we don't keep
        // dangling listeners around when the caller has already moved
        // on.
        attachStateBindings()
        forwardDeferredToState()
    }

    // ─── Awaitable result ────────────────────────────────────────────

    /**
     * Suspend until the fetch resolves. Returns the resolved
     * [CachedMedia]. Throws [MediaCacheException] when the strategy cannot
     * produce a result - a failed download with nothing servable cached, or
     * a [CacheStrategy.CacheOnly] miss (`code == "CACHE_ONLY_MISS"`); the
     * same failure is also mirrored into [state] as [HandleStatus.ERROR]
     * with [HandleState.error] set, for consumers that prefer observing
     * over try/catch. Returns `null` only for soft misses (e.g. an
     * unresolvable seconds-range window).
     *
     * Repeated calls return the same value - the underlying [Deferred]
     * is cached.
     */
    suspend fun await(): CachedMedia? = deferred.await()

    /**
     * Suspending equivalent of the JS `handle.src` getter. Returns the
     * cached file's resolved disk URL once the fetch lands, or `null`
     * if the entry is missing. Re-throws on error.
     */
    suspend fun src(): String? = deferred.await()?.src

    /** Suspending equivalent of the JS `handle.entry` getter. */
    suspend fun entry(): CachedMedia? = deferred.await()

    // ─── Live state ──────────────────────────────────────────────────

    /**
     * Hot [StateFlow] tracking [HandleState] transitions. Collect from
     * a UI scope to render progress bars / spinners without polling.
     */
    val state: StateFlow<HandleState> = mutableState.asStateFlow()

    /** Synchronous snapshot of [state]. */
    fun currentState(): HandleState = mutableState.value

    /** `true` while the fetch is in flight. */
    val loading: Boolean get() = mutableState.value.loading

    /** Last terminal error, if any. */
    val error: Throwable? get() = mutableState.value.error

    /** Live `src` value - `null` until the fetch lands. */
    val srcSnapshot: String? get() = mutableState.value.src

    /** Live entry value - `null` until the fetch lands. */
    val entrySnapshot: CachedMedia? get() = mutableState.value.entry

    /**
     * Subscribe to [HandleState] changes. Returns an `unsubscribe`
     * lambda. The listener fires synchronously on every emission - if
     * you need throttling, use [on] with a [SubscribeOptions].
     */
    fun onChange(listener: (HandleState) -> Unit): () -> Unit {
        val job = scope.launch {
            state.collect { listener(it) }
        }
        return { job.cancel() }
    }

    // ─── Lifecycle control ───────────────────────────────────────────

    /**
     * Cancel the in-flight fetch (if still running) and emit
     * [HandleStatus.CANCELLED]. Subsequent `await()` calls throw a
     * [kotlinx.coroutines.CancellationException]. Idempotent.
     *
     * This handle is cancelled either way, immediately. The *download* stops
     * only if no other caller is still waiting on it - several `get()` calls for
     * one key share a single transfer, so closing one screen must not abandon the
     * same asset for the rest of the UI. Use [MediaCache.cancelDownload] to stop
     * a download regardless of who is waiting.
     */
    fun cancel() {
        if (deferred.isCompleted) return
        deferred.cancel()
        cache.cancelDownloadRequest(cacheKey, requestId)
        mutableState.update { current ->
            current.copy(
                status = HandleStatus.CANCELLED,
                version = versionCounter.incrementAndGet(),
            )
        }
        // Explicit cancel signals "I'm done with this handle" - nuke
        // both tiers (state bindings + user listeners). Differs from
        // the natural-terminal path in [forwardDeferredToState], which
        // intentionally preserves user listeners.
        clearStateBindingListeners()
        clearUserListeners()
        scope.cancel()
    }

    /**
     * Free the resolved entry's network-only body now; see
     * [CachedMedia.release]. Optional - it goes anyway once neither this handle
     * nor the entry is referenced. Mirrors the JS `handle.release()`. A no-op
     * before the fetch resolves and for stored results.
     */
    fun release() {
        mutableState.value.entry?.release()
    }

    /**
     * Reprioritise the in-flight fetch. No-op if the handle has
     * already resolved - once an entry is on disk there's nothing left
     * to reorder.
     */
    fun setPriority(priority: DownloadPriority) {
        if (deferred.isCompleted) return
        cache.setPriority(cacheKey, priority)
    }

    /**
     * Fetch the most recent version of this handle's entry now - see
     * [MediaCache.revalidate]. Listeners for `ENTRY_REVALIDATED` on this
     * handle fire on success, as after a background refresh.
     */
    suspend fun revalidate(force: Boolean = false): RevalidateResult =
        cache.revalidate(cacheKey, force)

    // ─── Subscriptions ───────────────────────────────────────────────

    /**
     * Subscribe to per-item [CacheEvent]s. Routed through the C++
     * per-key index - no key comparison runs in the hot path. Returns
     * an `unsubscribe` lambda; the listener is also auto-removed when
     * the handle is [cancel]ed or the underlying scope is closed.
     *
     * @param eventType see [MediaCache.EventType] constants.
     * @param options   throttle config (see [SubscribeOptions]).
     */
    fun on(
        eventType: Int,
        options: SubscribeOptions = SubscribeOptions(),
        listener: (CacheEvent) -> Unit,
    ): () -> Unit {
        val gated = wrapWithThrottle(options, listener)
        val id = cache.onForCacheKey(cacheKey, eventType, object : KeyedEventCallback {
            override fun onEvent(
                type: Int, cacheKey: String, sizeBytes: Long, percent: Double,
                bytesReceived: Long, totalBytes: Long
            ) {
                gated(CacheEvent(type, cacheKey, sizeBytes, percent, bytesReceived, totalBytes))
            }

            override fun onEvent(
                type: Int, cacheKey: String, sizeBytes: Long, percent: Double,
                bytesReceived: Long, totalBytes: Long, reason: String?,
                httpStatus: Int, consecutiveFailures: Int, suppressUntil: Long
            ) {
                gated(CacheEvent(
                    type, cacheKey, sizeBytes, percent, bytesReceived, totalBytes,
                    reason, httpStatus, consecutiveFailures, suppressUntil,
                ))
            }
        })
        // Retune the per-key native producer to this subscriber's requested
        // rate (progress events only; no-op otherwise). `gated` still filters
        // this view - the producer just emits at the finest rate any live
        // observer of the key wants, and relaxes when they leave (design §10).
        val offCadence = cache.registerProgressCadence(eventType, cacheKey, options.everyMs)
        synchronized(userListenerIds) { userListenerIds.add(id) }
        synchronized(userCadenceDisposers) { userCadenceDisposers.add(offCadence) }
        return {
            synchronized(userListenerIds) { userListenerIds.remove(id) }
            synchronized(userCadenceDisposers) { userCadenceDisposers.remove(offCadence) }
            offCadence()
            try { cache.removeEventListener(id) } catch (_: Throwable) { /* already destroyed */ }
        }
    }

    /**
     * Coroutine companion to [on]. Suspends until the next event of
     * `eventType` scoped to this handle's [cacheKey] arrives, then returns
     * it. Optional [timeoutMs] wraps the wait in
     * [kotlinx.coroutines.withTimeout].
     */
    suspend fun once(eventType: Int, timeoutMs: Long? = null): CacheEvent {
        val await: suspend () -> CacheEvent = {
            suspendCancellableCoroutine { cont ->
                var unsubscribe: (() -> Unit)? = null
                unsubscribe = on(eventType) { event ->
                    unsubscribe?.invoke()
                    if (cont.isActive) cont.resumeWith(Result.success(event))
                }
                cont.invokeOnCancellation { unsubscribe?.invoke() }
            }
        }
        return if (timeoutMs != null && timeoutMs > 0) {
            withTimeout(timeoutMs) { await() }
        } else {
            await()
        }
    }

    /**
     * Producer-side gate - `true` when at least one cache-level OR
     * per-key listener is registered for `eventType` on this handle's
     * key. Mirrors the C++ `EventEmitter::hasListenersFor` check that
     * the engine uses internally.
     */
    fun hasListeners(eventType: Int): Boolean = cache.hasListeners(cacheKey, eventType)

    // ─── Internal - state plumbing ───────────────────────────────────

    /**
     * Subscribe to per-key download lifecycle events and mirror them
     * into [mutableState]. Listeners auto-detach in
     * [forwardDeferredToState] once the deferred terminates.
     *
     * `DOWNLOAD_STARTED` only - one event per fetch. This used to also bind
     * `DOWNLOAD_PROGRESS` to keep `bytesReceived` on the state fresh, which
     * meant every handle satisfied the core's progress gate and paid for
     * events nobody had asked for. The byte counts are gone from
     * [HandleState]; progress is an explicit [on] subscription now.
     */
    private fun attachStateBindings() {
        val started = cache.onForCacheKey(cacheKey, MediaCache.EventType.DOWNLOAD_STARTED, object : KeyedEventCallback {
            override fun onEvent(
                type: Int, cacheKey: String, sizeBytes: Long, percent: Double,
                bytesReceived: Long, totalBytes: Long
            ) {
                mutableState.update {
                    it.copy(
                        status = HandleStatus.LOADING,
                        version = versionCounter.incrementAndGet(),
                    )
                }
            }
        })
        synchronized(stateBindingListenerIds) {
            stateBindingListenerIds += started
        }
    }

    /**
     * Mirror the [Deferred] terminal state into [mutableState] so
     * subscribers can observe SUCCESS / ERROR / CANCELLED without
     * awaiting the value themselves.
     *
     * On natural terminal we **only** detach the internal state-binding
     * listeners ([stateBindingListenerIds]). User-registered listeners
     * from [on] persist for the lifetime of the handle - the JS /
     * Swift contract is that subscriptions live until the caller
     * explicitly removes them (via the returned `off()` lambda) or
     * calls [cancel]. Tearing down user listeners here would race
     * against `cache.handle(url)` callers - the deferred there is
     * pre-completed `null`, so this `finally` block runs almost
     * immediately, often *before* the caller's next-line `handle.on
     * (...)` registration. The resulting "no events ever delivered"
     * looks like a throttle / event-bridge bug but is actually a
     * lifecycle race.
     */
    private fun forwardDeferredToState() {
        scope.launch {
            try {
                val entry = deferred.await()
                mutableState.update {
                    it.copy(
                        status = HandleStatus.SUCCESS,
                        src = entry?.src,
                        entry = entry,
                        version = versionCounter.incrementAndGet(),
                    )
                }
            } catch (ce: kotlinx.coroutines.CancellationException) {
                mutableState.update {
                    it.copy(
                        status = HandleStatus.CANCELLED,
                        error = ce,
                        version = versionCounter.incrementAndGet(),
                    )
                }
            } catch (t: Throwable) {
                mutableState.update {
                    it.copy(
                        status = HandleStatus.ERROR,
                        error = t,
                        version = versionCounter.incrementAndGet(),
                    )
                }
            } finally {
                clearStateBindingListeners()
            }
        }
    }

    private fun clearStateBindingListeners() {
        val ids = synchronized(stateBindingListenerIds) {
            val copy = stateBindingListenerIds.toList()
            stateBindingListenerIds.clear()
            copy
        }
        for (id in ids) {
            try { cache.removeEventListener(id) } catch (_: Throwable) { /* already destroyed */ }
        }
    }

    private fun clearUserListeners() {
        val ids = synchronized(userListenerIds) {
            val copy = userListenerIds.toList()
            userListenerIds.clear()
            copy
        }
        for (id in ids) {
            try { cache.removeEventListener(id) } catch (_: Throwable) { /* already destroyed */ }
        }
        // Relax any producer-cadence overrides this handle installed (design §10).
        val disposers = synchronized(userCadenceDisposers) {
            val copy = userCadenceDisposers.toList()
            userCadenceDisposers.clear()
            copy
        }
        for (d in disposers) {
            try { d() } catch (_: Throwable) { /* already destroyed */ }
        }
    }

    /**
     * Wraps a listener with [SubscribeOptions]-driven throttling.
     * Mirrors the JS `handle.ts#makeThrottled`, Dart
     * `_makeThrottled` and Swift `Handle.swift#makeThrottled` - the three
     * rate gates ([SubscribeOptions.everyMs], [SubscribeOptions.deltaPercent],
     * [SubscribeOptions.deltaBytes]) are OR-ed: a non-terminal event passes
     * when **any** gate has elapsed since the previous delivery. Terminal
     * download events bypass throttling when [SubscribeOptions.trailing]
     * (the default) so consumers never miss the final signal (`CACHE_HIT` /
     * `CACHE_STORED` are NOT terminal - callers can throttle those like any
     * other event).
     */
    private fun wrapWithThrottle(
        options: SubscribeOptions,
        listener: (CacheEvent) -> Unit,
    ): (CacheEvent) -> Unit {
        // Delegate to the shared module-level throttler so per-handle
        // `Handle.on` and cache-level `MediaCache.on(options)` apply
        // identical gating.
        return wrapCacheEventThrottle(options, listener)
    }
}

/**
 * Internal factory used by [MediaCache.get] / [MediaCache.handle] to
 * construct a [Handle] backed by the given [Deferred]. Exposed in
 * `internal` visibility so the per-platform `MediaCache` class can
 * spawn the deferred itself (eagerly for `get(...)`, eagerly-completed
 * for `handle(...)`).
 */
internal fun MediaCache.makeHandle(
    url: String,
    cacheKey: String,
    deferred: Deferred<CachedMedia?>,
    scope: CoroutineScope,
    requestId: Long = 0L,
): Handle = Handle(this, url, cacheKey, deferred, scope, requestId)

// ─── Shared subscription throttler ────────────────────────────────────────
//
// Used by both per-handle `Handle.on(_, options, _)` and cache-level
// `MediaCache.on(_, options, _)` so the throttle contract (everyMs /
// deltaPercent / deltaBytes OR-gate, leading, trailing) is identical no
// matter where a listener is attached. Mirrors the Swift `makeThrottledListener`
// helper and the JS `makeThrottled`.

/**
 * Terminal download events that bypass any configured throttle so a
 * progress-bar consumer never misses the final tick. `CACHE_HIT` /
 * `CACHE_STORED` are NOT terminal - regular cache-lifecycle events that the
 * caller may throttle if desired.
 */
private fun mckIsTerminalDownloadEvent(type: Int): Boolean {
    return type == MediaCache.EventType.DOWNLOAD_COMPLETED ||
           type == MediaCache.EventType.DOWNLOAD_FAILED ||
           type == MediaCache.EventType.DOWNLOAD_CANCELLED
}

/**
 * Per-subscription throttle state. Allocated once per `on(...)` call; the
 * gating closure mutates the fields under its own lock (events can fan out
 * from multiple JNI threads concurrently).
 */
private class MckThrottleState {
    private val lock = Any()
    private var lastDeliveryMs: Long = 0L
    private var lastPercent: Double = -1.0
    private var lastBytes: Long = -1L
    private var anyDelivered = false

    fun shouldDeliver(
        event: CacheEvent,
        options: SubscribeOptions,
        leading: Boolean,
    ): Boolean = synchronized(lock) {
        val nowMs = System.currentTimeMillis()

        if (!anyDelivered && leading) {
            stamp(event, nowMs)
            return@synchronized true
        }

        var pass = false
        if (options.everyMs > 0L &&
            nowMs - lastDeliveryMs >= options.everyMs) {
            pass = true
        }
        if (options.deltaPercent > 0.0 &&
            kotlin.math.abs(event.percent - lastPercent) >=
                options.deltaPercent - 1e-9) {
            pass = true
        }
        if (options.deltaBytes > 0L &&
            kotlin.math.abs(event.bytesReceived - lastBytes) >=
                options.deltaBytes) {
            pass = true
        }
        if (pass) stamp(event, nowMs)
        pass
    }

    private fun stamp(event: CacheEvent, nowMs: Long) {
        anyDelivered = true
        lastDeliveryMs = nowMs
        lastPercent = event.percent
        lastBytes = event.bytesReceived
    }
}

/**
 * Wrap [listener] with the throttle rules in [options]. Returns [listener]
 * unchanged when no gate is configured (fast path).
 */
internal fun wrapCacheEventThrottle(
    options: SubscribeOptions,
    listener: (CacheEvent) -> Unit,
): (CacheEvent) -> Unit {
    if (options.everyMs <= 0L && options.deltaPercent <= 0.0 &&
        options.deltaBytes <= 0L) {
        return listener
    }
    val state = MckThrottleState()
    val leading = options.leading
    val trailing = options.trailing
    return inner@{ event ->
        if (trailing && mckIsTerminalDownloadEvent(event.type)) {
            listener(event)
            return@inner
        }
        if (state.shouldDeliver(event, options, leading)) {
            listener(event)
        }
    }
}
