import SwiftUI
import MediaCacheKit

struct BasicCacheView: View {
    let cache: MediaCache
    @State private var items: [FetchItem] = DemoConfig.imageURLs.map { FetchItem(url: $0) }
    @State private var stats: CacheStats?
    @State private var entries: [CacheEntry] = []
    @State private var isFetchingAll = false
    @State private var cancellables: [() -> Void] = []

    // Cache-mutating events after which the stats card / entries should re-pull.
    private static let statsEvents: [EventType] = [
        .downloadCompleted, .cacheStored, .cacheEvicted,
        .cacheInvalidated, .cacheCleared
    ]

    var body: some View {
        NavigationStack {
            List {
                statsSection
                entriesSection
                imagesSection
            }
            .navigationTitle("Basic Cache")
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Button { clearCache() } label: {
                        Label("Clear", systemImage: "trash")
                    }
                    .tint(.red)
                }
            }
        }
        .onAppear { subscribe() }
        .onDisappear { unsubscribe() }
    }

    // MARK: - Events (push, no polling)

    private func subscribe() {
        unsubscribe()
        refreshStats() // initial snapshot
        for eventType in Self.statsEvents {
            let cancel = cache.on(eventType) { _ in
                DispatchQueue.main.async { refreshStats() }
            }
            cancellables.append(cancel)
        }
    }

    private func unsubscribe() {
        for cancel in cancellables { cancel() }
        cancellables.removeAll()
    }

    // MARK: - Sections

    private var statsSection: some View {
        Section {
            LabeledContent("Total Size", value: formatBytes(stats?.totalSizeBytes ?? 0))
            LabeledContent("Max Size", value: formatBytes(stats?.maxSizeBytes ?? 0))
            LabeledContent("Entries", value: "\(stats?.entryCount ?? 0)")
            LabeledContent("Usage", value: String(format: "%.1f%%", stats?.usagePercent ?? 0))
            LabeledContent("Active Downloads", value: "\(stats?.activeDownloads ?? 0)")
        } header: {
            Label("Cache Stats", systemImage: "chart.bar")
        }
    }

    private var entriesSection: some View {
        Section {
            if entries.isEmpty {
                Text("No entries yet")
                    .foregroundStyle(.secondary)
            } else {
                ForEach(entries) { entry in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(shortURL(URL(string: entry.url) ?? DemoConfig.imageURLs[0]))
                            .font(.caption.monospaced())
                            .lineLimit(1)
                        HStack(spacing: 12) {
                            Label(formatBytes(entry.cachedBytes), systemImage: "doc")
                            if entry.complete {
                                Label("Complete", systemImage: "checkmark.circle.fill")
                                    .foregroundStyle(.green)
                            } else {
                                Label("\(Int(Double(entry.cachedBytes) / max(Double(entry.totalSize), 1) * 100))%", systemImage: "clock")
                                    .foregroundStyle(.orange)
                            }
                        }
                        .font(.caption2)
                    }
                }
            }
        } header: {
            Label("Entries", systemImage: "list.bullet")
        }
    }

    private var imagesSection: some View {
        Section {
            Button {
                fetchAll()
            } label: {
                HStack {
                    Label("Fetch All", systemImage: "arrow.down.to.line.compact")
                    Spacer()
                    if isFetchingAll {
                        ProgressView()
                    }
                }
            }
            .disabled(isFetchingAll)

            ForEach($items) { $item in
                HStack {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(shortURL(item.url))
                            .font(.caption.monospaced())
                            .lineLimit(1)
                        HStack(spacing: 8) {
                            statusBadge(item.status)
                            if let size = item.sizeBytes {
                                Text(formatBytes(size))
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                            if let ms = item.elapsedMs {
                                Text(String(format: "%.0f ms", ms))
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                    Spacer()
                    if item.status == .loading {
                        ProgressView()
                    } else {
                        Button("Fetch") { fetchItem(&item) }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                    }
                }
            }
        } header: {
            Label("Images", systemImage: "photo.on.rectangle")
        }
    }

    // MARK: - Actions

    private func fetchItem(_ item: inout FetchItem) {
        item.status = .loading
        let url = item.url
        let start = CFAbsoluteTimeGetCurrent()
        Task.detached {
            do {
                let result = try await cache.get(url.absoluteString).value
                let elapsed = (CFAbsoluteTimeGetCurrent() - start) * 1000
                await MainActor.run {
                    if let idx = items.firstIndex(where: { $0.url == url }) {
                        if let result = result {
                            items[idx].status = result.fromCache ? .cached : .network
                            items[idx].sizeBytes = result.sizeBytes
                            items[idx].elapsedMs = elapsed
                        } else {
                            items[idx].status = .idle
                        }
                    }
                    refreshStats()
                }
            } catch {
                await MainActor.run {
                    if let idx = items.firstIndex(where: { $0.url == url }) {
                        items[idx].status = .idle
                    }
                    refreshStats()
                }
            }
        }
    }

    private func fetchAll() {
        isFetchingAll = true
        for i in items.indices { items[i].status = .loading }
        Task.detached {
            for url in DemoConfig.imageURLs {
                let start = CFAbsoluteTimeGetCurrent()
                do {
                    let result = try await cache.get(url.absoluteString).value
                    let elapsed = (CFAbsoluteTimeGetCurrent() - start) * 1000
                    await MainActor.run {
                        if let idx = items.firstIndex(where: { $0.url == url }) {
                            if let result = result {
                                items[idx].status = result.fromCache ? .cached : .network
                                items[idx].sizeBytes = result.sizeBytes
                                items[idx].elapsedMs = elapsed
                            } else {
                                items[idx].status = .idle
                            }
                        }
                    }
                } catch {
                    // skip failed items
                }
            }
            await MainActor.run {
                isFetchingAll = false
                refreshStats()
            }
        }
    }

    private func clearCache() {
        cache.clear()
        for i in items.indices {
            items[i].status = .idle
            items[i].sizeBytes = nil
            items[i].elapsedMs = nil
        }
        refreshStats()
    }

    private func refreshStats() {
        stats = cache.stats
        entries = cache.entries
    }

    // MARK: - Helpers

    @ViewBuilder
    private func statusBadge(_ status: FetchStatus) -> some View {
        switch status {
        case .idle:
            Text("IDLE")
                .font(.caption2.bold())
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(.gray.opacity(0.2), in: Capsule())
        case .loading:
            Text("LOADING")
                .font(.caption2.bold())
                .foregroundStyle(.blue)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(.blue.opacity(0.15), in: Capsule())
        case .cached:
            Text("CACHED")
                .font(.caption2.bold())
                .foregroundStyle(.green)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(.green.opacity(0.15), in: Capsule())
        case .network:
            Text("NETWORK")
                .font(.caption2.bold())
                .foregroundStyle(.orange)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(.orange.opacity(0.15), in: Capsule())
        }
    }
}

// MARK: - Model

enum FetchStatus {
    case idle, loading, cached, network
}

struct FetchItem: Identifiable {
    let id = UUID()
    let url: URL
    var status: FetchStatus = .idle
    var sizeBytes: Int64?
    var elapsedMs: Double?
}
