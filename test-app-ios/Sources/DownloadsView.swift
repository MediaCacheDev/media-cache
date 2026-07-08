import SwiftUI
import MediaCacheKit

/// Collapses a burst of push events (esp. `downloadProgress`) into at most one
/// UI refresh per interval — the event-driven replacement for a polling timer.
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
    @State private var cancellables: [() -> Void] = []
    @State private var coalescer = RefreshCoalescer()
    @State private var isEnqueuing = false
    @State private var isPrefetching = false

    // Cache-mutating events that should refresh the download snapshot.
    private static let refreshEvents: [EventType] = [
        .downloadStarted, .downloadProgress, .downloadCompleted,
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
            LabeledContent("Total Cached", value: formatBytes(stats?.totalSize ?? 0))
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

                        let progress: Double = entry.totalSize > 0
                            ? Double(entry.cachedBytes) / Double(entry.totalSize)
                            : (entry.complete ? 1.0 : 0.0)

                        ProgressView(value: progress) {
                            HStack {
                                Text(entry.complete ? "Complete" : "Downloading…")
                                    .font(.caption2)
                                Spacer()
                                Text("\(formatBytes(entry.cachedBytes)) / \(formatBytes(entry.totalSize))")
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
                key: url.absoluteString,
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
            key: url.absoluteString,
            url: url.absoluteString,
            priority: .high
        )
        isPrefetching = false
        refreshState()
    }

    private func cancelAll() {
        for entry in entries {
            cache.cancelDownload(entry.key)
        }
        refreshState()
    }

    // MARK: - Events (push, no polling)

    private func subscribe() {
        unsubscribe()
        refreshState() // initial snapshot
        for eventType in Self.refreshEvents {
            let cancel = cache.on(eventType) { _ in
                DispatchQueue.main.async {
                    coalescer.schedule { refreshState() }
                }
            }
            cancellables.append(cancel)
        }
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
