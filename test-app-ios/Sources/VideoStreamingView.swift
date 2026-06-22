import SwiftUI
import AVKit
import MediaCacheKit

struct VideoStreamingView: View {
    let cache: MediaCache
    @State private var player: AVPlayer?
    @State private var playerItem: AVPlayerItem?
    @State private var isPlaying = false
    @State private var currentTime: Double = 0
    @State private var duration: Double = 0
    @State private var playerState = "Idle"
    @State private var cacheStats: CacheStats?
    @State private var cachedEntries: [CacheEntry] = []
    @State private var cachedRanges: [MediaCache.ByteRange] = []
    @State private var cachedBytes: Int64 = 0
    @State private var resolvedContentLength: Int64 = -1
    @State private var downloadMode: VideoDownloadMode = .progressive
    @State private var progressCancellable: Cancellable?

    private let ticker = Timer.publish(every: 0.25, on: .main, in: .common).autoconnect()

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    headerSection
                    playerSection
                    bufferSection
                    playbackInfoSection
                    cacheStatsSection
                    cachedRangesSection
                    controlsSection
                }
                .padding()
            }
            .navigationTitle("Video")
        }
        .onAppear { subscribeCacheProgress() }
        .onDisappear {
            tearDown()
            progressCancellable?()
            progressCancellable = nil
        }
        .onReceive(ticker) { _ in updateState() }
        .onChange(of: downloadMode) { _ in
            tearDown()
            cache.clear()
            resetUIState()
        }
    }

    // MARK: - Sections

    private var headerSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("AVPlayer + Cache Streaming")
                .font(.headline)
            Text("Play-while-cache · AVPlayer + libmediacache")
                .font(.caption)
                .foregroundStyle(.secondary)

            Picker("Prefetch", selection: $downloadMode) {
                Text("Progressive").tag(VideoDownloadMode.progressive)
                Text("Full").tag(VideoDownloadMode.full)
            }
            .pickerStyle(.segmented)

            Text(downloadMode == .progressive
                 ? "Downloads only what the player needs — saves bandwidth."
                 : "Downloads the entire file from byte 0 — caches for offline.")
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    private var playerSection: some View {
        if let player {
            VideoPlayer(player: player)
                .frame(height: 220)
                .clipShape(RoundedRectangle(cornerRadius: 12))
        } else {
            RoundedRectangle(cornerRadius: 12)
                .fill(Color.gray.opacity(0.2))
                .frame(height: 220)
                .overlay {
                    VStack(spacing: 8) {
                        Image(systemName: "play.circle")
                            .font(.system(size: 40))
                            .foregroundStyle(.secondary)
                        Text("Select strategy, then tap Play")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                }
        }
    }

    private var totalFileSize: Int64 {
        if resolvedContentLength > 0 { return resolvedContentLength }
        return cachedRanges.map(\.end).max() ?? 0
    }

    private var bufferSection: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Cache Buffer")
                .font(.subheadline).fontWeight(.medium)

            SparseBufferBar(
                cachedRanges: cachedRanges,
                totalSize: totalFileSize,
                currentTime: currentTime,
                duration: duration
            )

            if totalFileSize > 0 {
                Text("\(formatBytes(cachedBytes)) / \(formatBytes(totalFileSize)) cached")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private var playbackInfoSection: some View {
        GroupBox {
            LabeledContent("Position", value: "\(formatTime(currentTime)) / \(formatTime(duration))")
            let buffPct = totalFileSize > 0
                ? String(format: "%.1f%%", Double(cachedBytes) / Double(totalFileSize) * 100)
                : "—"
            LabeledContent("Buffered", value: buffPct)
            LabeledContent("State", value: playerState)
        } label: {
            Label("Playback", systemImage: "play.rectangle")
        }
    }

    private var cacheStatsSection: some View {
        GroupBox {
            LabeledContent("Total Cached", value: formatBytes(cacheStats?.totalSize ?? 0))
            LabeledContent("Entries", value: "\(cacheStats?.entryCount ?? 0)")
            LabeledContent("Active DL", value: "\(cacheStats?.activeDownloads ?? 0)")
            LabeledContent("Queued DL", value: "\(cacheStats?.queuedDownloads ?? 0)")

            if cachedBytes > 0 || totalFileSize > 0 {
                Divider()
                LabeledContent("Video Cached", value: formatBytes(cachedBytes))
                LabeledContent("Video Total",
                               value: totalFileSize > 0 ? formatBytes(totalFileSize) : "Unknown")
            }
        } label: {
            Label("Cache Stats", systemImage: "internaldrive")
        }
    }

    @ViewBuilder
    private var cachedRangesSection: some View {
        if !cachedRanges.isEmpty {
            GroupBox {
                ForEach(Array(cachedRanges.prefix(10).enumerated()), id: \.offset) { idx, range in
                    Text("#\(idx + 1): \(formatBytes(range.start)) → \(formatBytes(range.end))  (\(formatBytes(range.length)))")
                        .font(.caption.monospaced())
                }
                if cachedRanges.count > 10 {
                    Text("… and \(cachedRanges.count - 10) more")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            } label: {
                Label("Cached Ranges (\(cachedRanges.count))", systemImage: "rectangle.split.3x1")
            }
        }
    }

    private var controlsSection: some View {
        VStack(spacing: 12) {
            HStack(spacing: 12) {
                Button {
                    if player == nil {
                        loadPlayer()
                    } else if isPlaying {
                        player?.pause()
                    } else {
                        player?.play()
                    }
                } label: {
                    Label(isPlaying ? "Pause" : "Play", systemImage: isPlaying ? "pause.fill" : "play.fill")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)

                Button {
                    player?.seek(to: .zero)
                } label: {
                    Label("Restart", systemImage: "backward.end.fill")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .disabled(player == nil)
            }

            HStack(spacing: 12) {
                Button {
                    seekTo(fraction: 0.5)
                } label: {
                    Label("Seek 50%", systemImage: "forward")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .disabled(player == nil)

                Button {
                    seekTo(fraction: 0.75)
                } label: {
                    Label("Seek 75%", systemImage: "forward.end")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .disabled(player == nil)
            }

            Button(role: .destructive) {
                tearDown()
                cache.clear()
                resetUIState()
            } label: {
                Label("Clear Cache", systemImage: "trash")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .tint(.red)
        }
    }

    // MARK: - Actions

    private func loadPlayer() {
        player?.pause()
        let item = cache.playerItem(for: DemoConfig.videoURL,
                                    downloadMode: downloadMode)
        self.playerItem = item
        let p = AVPlayer(playerItem: item)
        p.isMuted = true
        self.player = p
        p.play()
    }

    private func tearDown() {
        player?.pause()
        player = nil
        playerItem = nil
    }

    private func resetUIState() {
        cachedRanges = []
        cachedBytes = 0
        resolvedContentLength = -1
        playerState = "Idle"
        currentTime = 0
        duration = 0
        isPlaying = false
        cacheStats = cache.stats
        cachedEntries = []
    }

    private func seekTo(fraction: Double) {
        guard duration > 0 else { return }
        player?.seek(to: CMTime(seconds: duration * fraction, preferredTimescale: 600))
    }

    private func updateState() {
        guard let player else { return }
        currentTime = player.currentTime().seconds
        duration = player.currentItem?.duration.seconds ?? 0
        if duration.isNaN { duration = 0 }
        isPlaying = player.rate > 0

        if player.currentItem?.status == .failed {
            playerState = "Error"
        } else if player.timeControlStatus == .waitingToPlayAtSpecifiedRate {
            playerState = "Buffering…"
        } else if isPlaying {
            playerState = "▶ Playing"
        } else {
            playerState = "⏸ Paused"
        }

        cacheStats = cache.stats
        cachedEntries = cache.entries
        // Cached ranges / bytes / total size now arrive via the push
        // subscription in subscribeCacheProgress() — no per-tick polling.
    }

    private func subscribeCacheProgress() {
        guard progressCancellable == nil else { return }
        let key = DemoConfig.videoURL.absoluteString
        // Push-driven cache progress (cached bytes / percent / byte ranges) for
        // the buffer bar — mirrors the web `cacheProgress` event.
        progressCancellable = cache.onCacheProgress(for: key) { progress in
            DispatchQueue.main.async {
                cachedRanges = progress.ranges
                cachedBytes = progress.cachedBytes
                if progress.totalSize > 0 { resolvedContentLength = progress.totalSize }
            }
        }
    }
}

// MARK: - Sparse Buffer Bar

private struct SparseBufferBar: View {
    let cachedRanges: [MediaCache.ByteRange]
    let totalSize: Int64
    let currentTime: Double
    let duration: Double

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                RoundedRectangle(cornerRadius: 4)
                    .fill(Color(white: 0.2))

                if totalSize > 0 {
                    ForEach(Array(cachedRanges.enumerated()), id: \.offset) { _, range in
                        let startFrac = CGFloat(range.start) / CGFloat(totalSize)
                        let widthFrac = max(CGFloat(range.length) / CGFloat(totalSize), 0.003)
                        RoundedRectangle(cornerRadius: 2)
                            .fill(Color.green.opacity(0.7))
                            .frame(width: geo.size.width * widthFrac)
                            .offset(x: geo.size.width * startFrac)
                    }
                }

                if duration > 0 {
                    let posFrac = min(CGFloat(currentTime / duration), 1.0)
                    Capsule()
                        .fill(Color.white)
                        .shadow(radius: 1)
                        .frame(width: 3, height: 16)
                        .offset(x: max(0, geo.size.width * posFrac - 1.5))
                }
            }
        }
        .frame(height: 20)
        .clipShape(RoundedRectangle(cornerRadius: 4))
    }
}
