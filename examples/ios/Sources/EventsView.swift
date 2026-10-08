import SwiftUI
import MediaCacheKit

struct EventsView: View {
    let cache: MediaCache
    @State private var events: [EventLogEntry] = []
    @State private var cancellables: [(() -> Void)] = []

    private static let allEventTypes: [EventType] = [
        .mediaRequested, .downloadStarted, .downloadProgress,
        .downloadCompleted, .downloadFailed, .downloadCancelled,
        .cacheHit, .cacheMiss, .cacheStored, .cacheEvicted,
        .cacheExpired, .cacheInvalidated, .cacheCleared,
        .entryRevalidated, .cacheProgress, .cacheSyncOrphaned,
        .cacheSyncCompleted, .error
    ]

    var body: some View {
        NavigationStack {
            List {
                Section {
                    HStack {
                        Image(systemName: "antenna.radiowaves.left.and.right")
                            .foregroundStyle(.green)
                        Text("Listening for events…")
                            .font(.subheadline)
                        Spacer()
                        Text("\(events.count)")
                            .font(.caption.bold().monospacedDigit())
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(.blue.opacity(0.15), in: Capsule())
                    }
                }

                Section {
                    if events.isEmpty {
                        Text("No events yet - interact with other tabs to generate events")
                            .foregroundStyle(.secondary)
                            .font(.subheadline)
                    } else {
                        ForEach(events) { entry in
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    eventTypeBadge(entry.type)
                                    Spacer()
                                    Text(entry.timestamp, style: .time)
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(.secondary)
                                }
                                if !entry.cacheKey.isEmpty {
                                    Text(entry.cacheKey)
                                        .font(.caption2.monospaced())
                                        .lineLimit(1)
                                        .foregroundStyle(.secondary)
                                }
                                HStack(spacing: 12) {
                                    if entry.sizeBytes > 0 {
                                        Label(formatBytes(entry.sizeBytes), systemImage: "doc")
                                            .font(.caption2)
                                    }
                                    if entry.percent > 0 {
                                        Label(String(format: "%.0f%%", entry.percent), systemImage: "percent")
                                            .font(.caption2)
                                    }
                                }
                            }
                            .padding(.vertical, 2)
                        }
                    }
                } header: {
                    HStack {
                        Label("Event Log", systemImage: "list.bullet.rectangle")
                        Spacer()
                        if !events.isEmpty {
                            Button("Clear") { events.removeAll() }
                                .font(.caption)
                        }
                    }
                }
            }
            .navigationTitle("Events")
        }
        .onAppear { subscribe() }
        .onDisappear { unsubscribe() }
    }

    // MARK: - Subscriptions

    private func subscribe() {
        unsubscribe()
        for eventType in Self.allEventTypes {
            let cancel = cache.on(eventType) { event in
                let entry = EventLogEntry(
                    type: event.type,
                    cacheKey: event.cacheKey,
                    sizeBytes: event.sizeBytes,
                    percent: event.percent
                )
                Task { @MainActor in
                    events.insert(entry, at: 0)
                    if events.count > 200 { events.removeLast() }
                }
            }
            cancellables.append(cancel)
        }
    }

    private func unsubscribe() {
        for cancel in cancellables { cancel() }
        cancellables.removeAll()
    }

    // MARK: - Helpers

    @ViewBuilder
    private func eventTypeBadge(_ type: EventType) -> some View {
        let (label, color) = eventTypeInfo(type)
        Text(label)
            .font(.caption2.bold())
            .foregroundStyle(color)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(color.opacity(0.15), in: Capsule())
    }

    private func eventTypeInfo(_ type: EventType) -> (String, Color) {
        switch type {
        case .mediaRequested:    ("REQUESTED", .blue)
        case .downloadStarted:   ("DL START", .indigo)
        case .downloadProgress:  ("DL PROGRESS", .purple)
        case .downloadCompleted: ("DL DONE", .green)
        case .downloadFailed:    ("DL FAIL", .red)
        case .downloadCancelled: ("DL CANCEL", .orange)
        case .cacheHit:          ("HIT", .green)
        case .cacheMiss:         ("MISS", .yellow)
        case .cacheStored:       ("STORED", .teal)
        case .cacheEvicted:      ("EVICTED", .pink)
        case .cacheExpired:      ("EXPIRED", .gray)
        case .cacheInvalidated:  ("INVALIDATED", .orange)
        case .cacheCleared:      ("CLEARED", .red)
        case .entryRevalidated:  ("REVALIDATED", .teal)
        case .cacheProgress:     ("PROGRESS", .cyan)
        case .cacheSyncOrphaned: ("SYNC ORPHAN", .gray)
        case .cacheSyncCompleted: ("SYNC DONE", .teal)
        case .error:             ("ERROR", .red)
        @unknown default:        ("UNKNOWN", .gray)
        }
    }
}

private struct EventLogEntry: Identifiable {
    let id = UUID()
    let timestamp = Date()
    let type: EventType
    let cacheKey: String
    let sizeBytes: Int64
    let percent: Double
}
