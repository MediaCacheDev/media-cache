import SwiftUI
import MediaCacheKit

struct StrategiesView: View {
    let cache: MediaCache
    @State private var selectedStrategy: CacheStrategy = .cacheFirst
    @State private var selectedURLIndex = 0
    @State private var isFetching = false
    @State private var lastResult: CachedMedia?
    @State private var lastElapsedMs: Double?
    @State private var lastError: String?
    @State private var history: [StrategyLogEntry] = []

    private var selectedURL: URL { DemoConfig.imageURLs[selectedURLIndex] }

    var body: some View {
        NavigationStack {
            List {
                configSection
                resultSection
                historySection
            }
            .navigationTitle("Strategies")
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        cache.clear()
                        lastResult = nil
                        lastElapsedMs = nil
                        history.removeAll()
                    } label: {
                        Label("Clear", systemImage: "trash")
                    }
                    .tint(.red)
                }
            }
        }
    }

    // MARK: - Sections

    private var configSection: some View {
        Section {
            Picker("Strategy", selection: $selectedStrategy) {
                Text("Cache First").tag(CacheStrategy.cacheFirst)
                Text("Network First").tag(CacheStrategy.networkFirst)
                Text("Stale While Revalidate").tag(CacheStrategy.staleWhileRevalidate)
                Text("Cache Only").tag(CacheStrategy.cacheOnly)
                Text("Network Only").tag(CacheStrategy.networkOnly)
            }

            Picker("Image URL", selection: $selectedURLIndex) {
                ForEach(0..<DemoConfig.imageURLs.count, id: \.self) { i in
                    Text("Image \(i + 1) - id/\(( i + 1) * 10)").tag(i)
                }
            }

            Button {
                performFetch()
            } label: {
                HStack {
                    Label("Fetch", systemImage: "arrow.down.circle")
                    Spacer()
                    if isFetching { ProgressView() }
                }
            }
            .disabled(isFetching)
        } header: {
            Label("Configuration", systemImage: "gearshape")
        }
    }

    private var resultSection: some View {
        Section {
            if let error = lastError {
                LabeledContent("Error", value: error)
                    .foregroundStyle(.red)
                if let ms = lastElapsedMs {
                    LabeledContent("Latency", value: String(format: "%.1f ms", ms))
                }
            } else if let result = lastResult {
                LabeledContent("From Cache", value: result.fromCache ? "Yes" : "No")
                LabeledContent("Size", value: formatBytes(result.sizeBytes))
                LabeledContent("Key", value: result.key)
                    .font(.caption.monospaced())
                    .lineLimit(1)
                if let ms = lastElapsedMs {
                    LabeledContent("Latency", value: String(format: "%.1f ms", ms))
                }
            } else {
                Text("No result yet - tap Fetch")
                    .foregroundStyle(.secondary)
            }
        } header: {
            Label("Last Result", systemImage: "info.circle")
        }
    }

    private var historySection: some View {
        Section {
            if history.isEmpty {
                Text("No fetches yet")
                    .foregroundStyle(.secondary)
            } else {
                ForEach(history) { entry in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(strategyLabel(entry.strategy))
                                .font(.caption.bold())
                                .foregroundStyle(strategyColor(entry.strategy))
                            Text(shortURL(entry.url))
                                .font(.caption2.monospaced())
                                .lineLimit(1)
                        }
                        Spacer()
                        VStack(alignment: .trailing, spacing: 2) {
                            if entry.error != nil {
                                Text("ERROR")
                                    .font(.caption2.bold())
                                    .foregroundStyle(.red)
                            } else {
                                Text(entry.fromCache ? "CACHE" : "NETWORK")
                                    .font(.caption2.bold())
                                    .foregroundStyle(entry.fromCache ? .green : .orange)
                            }
                            Text(String(format: "%.0f ms", entry.elapsedMs))
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
            }
        } header: {
            HStack {
                Label("History", systemImage: "clock.arrow.circlepath")
                Spacer()
                if !history.isEmpty {
                    Button("Clear") { history.removeAll() }
                        .font(.caption)
                }
            }
        }
    }

    // MARK: - Actions

    private func performFetch() {
        isFetching = true
        let url = selectedURL
        let strategy = selectedStrategy
        let start = CFAbsoluteTimeGetCurrent()
        Task.detached {
            do {
                let result = try await cache.get(url.absoluteString, strategy: strategy).value
                let elapsed = (CFAbsoluteTimeGetCurrent() - start) * 1000
                await MainActor.run {
                    lastResult = result
                    lastError = nil
                    lastElapsedMs = elapsed
                    if let result = result {
                        history.insert(StrategyLogEntry(
                            url: url,
                            strategy: strategy,
                            fromCache: result.fromCache,
                            sizeBytes: result.sizeBytes,
                            elapsedMs: elapsed,
                            error: nil
                        ), at: 0)
                    } else {
                        // Soft miss only - hard failures (cache-only miss,
                        // failed fetch with nothing servable) throw
                        // MediaCacheError and land in the catch below.
                        history.insert(StrategyLogEntry(
                            url: url,
                            strategy: strategy,
                            fromCache: false,
                            sizeBytes: 0,
                            elapsedMs: elapsed,
                            error: "Soft miss (no result)"
                        ), at: 0)
                    }
                    isFetching = false
                }
            } catch {
                let elapsed = (CFAbsoluteTimeGetCurrent() - start) * 1000
                await MainActor.run {
                    lastResult = nil
                    lastError = error.localizedDescription
                    lastElapsedMs = elapsed
                    history.insert(StrategyLogEntry(
                        url: url,
                        strategy: strategy,
                        fromCache: false,
                        sizeBytes: 0,
                        elapsedMs: elapsed,
                        error: error.localizedDescription
                    ), at: 0)
                    isFetching = false
                }
            }
        }
    }

    private func strategyLabel(_ s: CacheStrategy) -> String {
        switch s {
        case .cacheFirst: "Cache First"
        case .networkFirst: "Network First"
        case .staleWhileRevalidate: "Stale+Revalidate"
        case .cacheOnly: "Cache Only"
        case .networkOnly: "Network Only"
        @unknown default: "Unknown"
        }
    }

    private func strategyColor(_ s: CacheStrategy) -> Color {
        switch s {
        case .cacheFirst: .blue
        case .networkFirst: .purple
        case .staleWhileRevalidate: .teal
        case .cacheOnly: .green
        case .networkOnly: .orange
        @unknown default: .gray
        }
    }
}

private struct StrategyLogEntry: Identifiable {
    let id = UUID()
    let url: URL
    let strategy: CacheStrategy
    let fromCache: Bool
    let sizeBytes: Int64
    let elapsedMs: Double
    let error: String?
}
