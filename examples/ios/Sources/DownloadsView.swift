import SwiftUI
import MediaCacheKit

/// Collapses a burst of push events (esp. `downloadProgress`) into at most one
/// UI refresh per interval - the event-driven replacement for a polling timer.
private final class RefreshCoalescer {
    private var scheduled = false
    func schedule(after interval: TimeInterval = 0.1, _ work: @escaping () -> Void) {
        if scheduled { return }
        scheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + interval) { [weak self] in
            self?.scheduled = false
            work()
        }
    }
}

struct DownloadsView: View {
    let cache: MediaCache
    @State private var stats: CacheStats?
    @State private var metrics: CacheMetrics?
    @State private var entries: [CacheEntry] = []
    // Live progress overlay patched from the `downloadProgress` payload (the
    // firehose) so the per-row bar updates with zero SDK round-trips. Terminal
    // events clear the overlay so the reconciled snapshot wins.
    @State private var liveCached: [String: Int64] = [:]
    @State private var liveTotal: [String: Int64] = [:]
    @State private var cancellables: [() -> Void] = []
    @State private var coalescer = RefreshCoalescer()
    @State private var isEnqueuing = false
    @State private var isPrefetching = false

    // Structural events that change the list shape or aggregate stats - these
    // get one debounced snapshot reconcile. `downloadProgress` is handled
    // separately (patched from its payload), never triggering a re-pull.
    private static let structuralEvents: [EventType] = [
        .downloadStarted, .downloadCompleted,
        .downloadFailed, .downloadCancelled, .cacheStored,
        .cacheEvicted, .cacheInvalidated, .cacheCleared
    ]

    var body: some View {
        NavigationStack {
            List {
                actionsSection
                queueStatsSection
                metricsSection
                entriesSection
            }
            .navigationTitle("Downloads")
            .onAppear { subscribe() }
            .onDisappear { unsubscribe() }
        }
    }

    // MARK: - Sections

    private var actionsSection: some View {
        Section {
            Button {
                enqueueAllImages()
            } label: {
                HStack {
                    Label("Enqueue All Images", systemImage: "photo.stack")
                    Spacer()
                    if isEnqueuing { ProgressView() }
                }
            }
            .disabled(isEnqueuing)

            Button {
                prefetchVideo()
            } label: {
                HStack {
                    Label("Prefetch Video", systemImage: "film")
                    Spacer()
                    if isPrefetching { ProgressView() }
                }
            }
            .disabled(isPrefetching)

            Button(role: .destructive) {
                cancelAll()
            } label: {
                Label("Cancel All", systemImage: "xmark.circle")
            }

            Button(role: .destructive) {
                cache.clear()
                cache.resetMetrics()
                refreshState()
            } label: {
                Label("Clear Cache & Metrics", systemImage: "trash")
            }
        } header: {
            Label("Actions", systemImage: "bolt")
        }
    }

    private var queueStatsSection: some View {
        Section {
            LabeledContent("Active Downloads", value: "\(stats?.activeDownloads ?? 0)")
            LabeledContent("Queued Downloads", value: "\(stats?.queuedDownloads ?? 0)")
            LabeledContent("Total Cached", value: formatBytes(stats?.totalSizeBytes ?? 0))
            LabeledContent("Entries", value: "\(stats?.entryCount ?? 0)")
        } header: {
            Label("Queue", systemImage: "list.number")
        }
    }

    private var metricsSection: some View {
        Section {
            LabeledContent("Total Downloaded", value: formatBytes(metrics?.totalBytesDownloaded ?? 0))
            LabeledContent("Completed", value: "\(metrics?.completedDownloads ?? 0)")
            LabeledContent("Failed", value: "\(metrics?.failedDownloads ?? 0)")
            LabeledContent("Active", value: "\(metrics?.activeDownloads ?? 0)")
        } header: {
            Label("Metrics", systemImage: "chart.bar.xaxis")
        }
    }

    private var entriesSection: some View {
        Section {
            if entries.isEmpty {
                Text("No entries")
                    .foregroundStyle(.secondary)
            } else {
                ForEach(entries) { entry in
                    VStack(alignment: .leading, spacing: 6) {
                        Text(shortURL(URL(string: entry.url) ?? DemoConfig.imageURLs[0]))
                            .font(.caption.monospaced())
                            .lineLimit(1)

                        // Prefer the live overlay (patched from the
                        // downloadProgress payload) over the last snapshot.
                        let cached = liveCached[entry.cacheKey] ?? entry.cachedBytes
                        let total = liveTotal[entry.cacheKey] ?? entry.totalSize
                        let progress: Double = total > 0
                            ? Double(cached) / Double(total)
                            : (entry.complete ? 1.0 : 0.0)

                        ProgressView(value: min(max(progress, 0), 1)) {
                            HStack {
                                Text(entry.complete ? "Complete" : "Downloading…")
                                    .font(.caption2)
                                Spacer()
                                Text("\(formatBytes(cached)) / \(formatBytes(total))")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .tint(entry.complete ? .green : .blue)
                    }
                    .padding(.vertical, 2)
                }
            }
        } header: {
            Label("Entries", systemImage: "tray.full")
        }
    }

    // MARK: - Actions

    private func enqueueAllImages() {
        isEnqueuing = true
        for url in DemoConfig.imageURLs {
            cache.enqueueDownload(
                cacheKey: url.absoluteString,
                url: url.absoluteString,
                priority: .normal
            )
        }
        isEnqueuing = false
        refreshState()
    }

    private func prefetchVideo() {
        isPrefetching = true
        let url = DemoConfig.videoURL
        cache.enqueueDownload(
            cacheKey: url.absoluteString,
            url: url.absoluteString,
            priority: .high
        )
        isPrefetching = false
        refreshState()
    }

    private func cancelAll() {
        for entry in entries {
            cache.cancelDownload(entry.cacheKey)
        }
        refreshState()
    }

    // MARK: - Events (push, no polling)

    private func subscribe() {
        unsubscribe()
        refreshState() // initial snapshot on mount
        // Structural events → one debounced snapshot reconcile.
        for eventType in Self.structuralEvents {
            let cancel = cache.on(eventType) { event in
                let cacheKey = event.cacheKey
                let isTerminal = event.type == .downloadCompleted
                    || event.type == .downloadFailed
                    || event.type == .downloadCancelled
                DispatchQueue.main.async {
                    // Drop the overlay for terminal keys so the reconciled
                    // snapshot is authoritative.
                    if isTerminal {
                        liveCached[cacheKey] = nil
                        liveTotal[cacheKey] = nil
                    }
                    coalescer.schedule { refreshState() }
                }
            }
            cancellables.append(cancel)
        }
        // Hot path: patch the overlay straight from the payload - no re-pull.
        let progressCancel = cache.on(.downloadProgress) { event in
            let cacheKey = event.cacheKey
            let cached = event.bytesReceived
            let total = event.totalBytes
            guard !cacheKey.isEmpty else { return }
            DispatchQueue.main.async {
                liveCached[cacheKey] = cached
                if total > 0 { liveTotal[cacheKey] = total }
            }
        }
        cancellables.append(progressCancel)
    }

    private func unsubscribe() {
        for cancel in cancellables { cancel() }
        cancellables.removeAll()
    }

    private func refreshState() {
        stats = cache.stats
        metrics = cache.metrics
        entries = cache.entries
    }
}
