import SwiftUI
import AVKit
import MediaCacheKit

/// Video-tab **showcase** - drives the whole MediaCacheKit video surface from the
/// shared catalog: tier (stream-while-cache vs download-then-play), progressive
/// MP4 formats + adaptive HLS, `bitrate` hint, `downloadMode`, and a one-shot
/// prefetch - with a live cache buffer bar, byte-range list, and push-driven
/// `onCacheProgress` stats. Mirrors the RN `VideoStreamingScreen`.
///
/// WebM/DASH are excluded from the catalog subset so the demo is uniform on every
/// platform (progressive MP4 + HLS).
struct VideoStreamingView: View {
    let cache: MediaCache

    // MARK: - Source-picker state
    @State private var assetId: String = "faststart"
    @State private var tier: Tier = .stream
    @State private var downloadMode: VideoDownloadMode = .progressive
    @State private var bitrate: Bitrate = .auto
    @State private var prefetch: Prefetch = .none

    // MARK: - Playback + stats state
    @State private var player: AVPlayer?
    @State private var isActive = false
    @State private var isPlaying = false
    @State private var currentTime: Double = 0
    @State private var duration: Double = 0
    @State private var playerState = "Idle"
    @State private var cacheStats: CacheStats?
    @State private var cachedRanges: [MediaCache.ByteRange] = []
    @State private var cachedBytes: Int64 = 0
    @State private var resolvedContentLength: Int64 = -1
    @State private var progressCancellable: Cancellable?
    @State private var downloadTask: Task<Void, Never>?
    /// Whether the currently loaded item routes through the HLS proxy (so
    /// teardown / source-switch can release the proxy reference).
    @State private var usingHlsProxy = false

    private let ticker = Timer.publish(every: 0.25, on: .main, in: .common).autoconnect()

    enum Tier: String, Hashable { case stream, download }
    enum Bitrate: String, Hashable { case auto, lowest, k500 }
    enum Prefetch: String, Hashable { case none, bytes, seconds }

    private static let prefetchBytesValue: Int64 = 256 * 1024
    private static let prefetchSecondsValue: Int64 = 3

    // MARK: - Derived selection

    private var asset: VideoAsset { VideoSourceCatalog.assets[assetId]! }
    private var isHLS: Bool { VideoSourceCatalog.isAdaptive(assetId) }
    /// HLS is adaptive - download-then-play of a manifest is meaningless, so
    /// adaptive sources are forced onto the streaming tier.
    private var effectiveTier: Tier { isHLS ? .stream : tier }
    private var url: URL { VideoSourceCatalog.assetUrl(assetId) }
    /// Stable per-selection key so cold→warm replay is observable in the stats.
    private var cacheKey: String { "showcase-\(assetId)-\(effectiveTier.rawValue)" }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    headerSection
                    sourcePickerSection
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
        .onChange(of: assetId) { _ in resetForSelectionChange() }
        .onChange(of: tier) { _ in resetForSelectionChange() }
        .onChange(of: downloadMode) { _ in resetForSelectionChange() }
        .onChange(of: bitrate) { _ in resetForSelectionChange() }
        .onChange(of: prefetch) { _ in resetForSelectionChange() }
    }

    // MARK: - Sections

    private var headerSection: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Video Showcase")
                .font(.headline)
            Text("Manual showcase of the video surface - cache-backed streaming, adaptive HLS, bitrate, prefetch, and live cache introspection.")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    private var sourcePickerSection: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 10) {
                // Asset selector
                pickerLabel("Asset")
                Picker("Asset", selection: $assetId) {
                    ForEach(VideoSourceCatalog.showcaseAssetIds, id: \.self) { id in
                        Text(VideoSourceCatalog.assets[id]?.label ?? id).tag(id)
                    }
                }
                .pickerStyle(.menu)

                // Tier
                pickerLabel("Tier")
                Picker("Tier", selection: $tier) {
                    Text("Stream while caching").tag(Tier.stream)
                    Text("Download then play").tag(Tier.download)
                }
                .pickerStyle(.segmented)
                .disabled(isHLS)
                if isHLS {
                    caption("HLS is adaptive - always stream-while-cache (segments cached as composite members).")
                }

                // Download mode + prefetch (stream + non-adaptive only)
                if effectiveTier == .stream && !isHLS {
                    pickerLabel("Download mode")
                    Picker("Download mode", selection: $downloadMode) {
                        Text("Progressive (~30s window)").tag(VideoDownloadMode.progressive)
                        Text("Full (entire file)").tag(VideoDownloadMode.full)
                    }
                    .pickerStyle(.segmented)

                    pickerLabel("Prefetch head")
                    Picker("Prefetch head", selection: $prefetch) {
                        Text("None").tag(Prefetch.none)
                        Text("256KB").tag(Prefetch.bytes)
                        Text("3s").tag(Prefetch.seconds)
                    }
                    .pickerStyle(.segmented)
                }

                // Bitrate (adaptive / HLS only)
                if isHLS {
                    pickerLabel("Bitrate")
                    Picker("Bitrate", selection: $bitrate) {
                        Text("Auto (highest)").tag(Bitrate.auto)
                        Text("Lowest").tag(Bitrate.lowest)
                        Text("500k cap").tag(Bitrate.k500)
                    }
                    .pickerStyle(.segmented)
                    caption("iOS: bitrate is a hint (AVPlayer preferredPeakBitRate), not an exact cap.")
                }
            }
        } label: {
            Label("Source", systemImage: "film")
        }
    }

    @ViewBuilder
    private var playerSection: some View {
        if let player {
            VideoPlayer(player: player)
                .frame(height: 220)
                .clipShape(RoundedRectangle(cornerRadius: 12))
        } else {
            Button(action: loadPlayer) {
                RoundedRectangle(cornerRadius: 12)
                    .fill(Color.gray.opacity(0.2))
                    .frame(height: 220)
                    .overlay {
                        VStack(spacing: 8) {
                            Image(systemName: "play.circle")
                                .font(.system(size: 40))
                                .foregroundStyle(.secondary)
                            Text("Tap to \(effectiveTier == .download ? "download & play" : "stream") \(asset.label)")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                                .multilineTextAlignment(.center)
                        }
                        .padding()
                    }
            }
            .buttonStyle(.plain)
        }
    }

    private var totalFileSize: Int64 {
        if resolvedContentLength > 0 { return resolvedContentLength }
        if let bytes = asset.bytes { return bytes }
        return cachedRanges.map(\.toBytes).max() ?? 0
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

            HStack {
                Text("\(formatBytes(cachedBytes)) cached")
                Spacer()
                Text(cachedPercentText)
                Spacer()
                Text(totalFileSize > 0 ? formatBytes(totalFileSize) : "?")
            }
            .font(.caption.monospaced())
            .foregroundStyle(.secondary)
        }
    }

    private var playbackInfoSection: some View {
        GroupBox {
            LabeledContent("Position", value: "\(formatTime(currentTime)) / \(formatTime(duration))")
            LabeledContent("Buffered", value: totalFileSize > 0 ? cachedPercentText : "-")
            LabeledContent("State", value: playerState)
            LabeledContent("Tier", value: effectiveTier == .download ? "Download then play" : "Stream while caching")
            LabeledContent("Entry key", value: cacheKey)
        } label: {
            Label("Playback", systemImage: "play.rectangle")
        }
    }

    private var cacheStatsSection: some View {
        GroupBox {
            LabeledContent("Total Cached", value: formatBytes(cacheStats?.totalSizeBytes ?? 0))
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
                    Text("#\(idx + 1): \(formatBytes(range.fromBytes)) → \(formatBytes(range.toBytes))  (\(formatBytes(range.length)))")
                        .font(.caption.monospaced())
                        .frame(maxWidth: .infinity, alignment: .leading)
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
                    Label(isActive && isPlaying ? "Pause" : "Play",
                          systemImage: isActive && isPlaying ? "pause.fill" : "play.fill")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)

                Button {
                    resetPlayback()
                } label: {
                    Label("Restart", systemImage: "backward.end.fill")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .disabled(!isActive)
            }

            HStack(spacing: 12) {
                Button {
                    seekTo(fraction: 0.5)
                } label: {
                    Label("Seek 50%", systemImage: "forward")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .disabled(!isActive || duration <= 0)

                Button {
                    seekTo(fraction: 0.75)
                } label: {
                    Label("Seek 75%", systemImage: "forward.end")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .disabled(!isActive || duration <= 0)
            }

            Button(role: .destructive) {
                resetPlayback()
                cache.clear()
                cacheStats = cache.stats
            } label: {
                Label("Clear Cache", systemImage: "trash")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .tint(.red)
        }
    }

    // MARK: - Small view helpers

    private func pickerLabel(_ text: String) -> some View {
        Text(text)
            .font(.caption).fontWeight(.semibold)
            .foregroundStyle(.secondary)
    }

    private func caption(_ text: String) -> some View {
        Text(text)
            .font(.caption2)
            .italic()
            .foregroundStyle(.secondary)
    }

    private var cachedPercentText: String {
        guard totalFileSize > 0 else { return "0.0%" }
        return String(format: "%.1f%%", Double(cachedBytes) / Double(totalFileSize) * 100)
    }

    // MARK: - Actions

    private func loadPlayer() {
        tearDown()
        isActive = true

        switch effectiveTier {
        case .stream:
            loadStreamPlayer()
        case .download:
            loadDownloadPlayer()
        }
    }

    /// Stream-while-cache: build a cache-backed `AVPlayerItem` (custom
    /// `mediacache://` scheme for progressive, local HLS proxy for adaptive).
    private func loadStreamPlayer() {
        var opts = StreamingSessionOptions(
            request: GetOptions(cacheKey: cacheKey),
            downloadMode: downloadMode
        )
        if isHLS {
            opts.bitrate = bitrateValue
        } else {
            switch prefetch {
            case .none: break
            case .bytes: opts.prefetchBytes = Self.prefetchBytesValue
            case .seconds: opts.prefetchSeconds = Self.prefetchSecondsValue
            }
        }

        let item = cache.playerItem(for: url, cacheKey: cacheKey, isHLS: isHLS, options: opts)
        usingHlsProxy = isHLS
        startPlayer(with: item)
    }

    /// Download-then-play: fully fetch the file into the cache, then play the
    /// resolved on-disk `file://` copy.
    private func loadDownloadPlayer() {
        playerState = "Downloading…"
        let cacheKey = cacheKey
        let requestURL = url
        downloadTask = Task { @MainActor in
            let handle = cache.get(requestURL, options: GetOptions(cacheKey: cacheKey))
            do {
                guard let media = try await handle.value else {
                    playerState = "Error"
                    return
                }
                if Task.isCancelled { return }
                let fileURL = fileURL(from: media.src)
                let item = AVPlayerItem(url: fileURL)
                startPlayer(with: item)
            } catch {
                if !(error is CancellationError) { playerState = "Error" }
            }
        }
    }

    private func startPlayer(with item: AVPlayerItem) {
        let p = AVPlayer(playerItem: item)
        p.isMuted = true
        player = p
        p.play()
    }

    /// Convert a `file://` path string (or bare path) from `CachedMedia.src`
    /// into a filesystem URL suitable for `AVPlayerItem`.
    private func fileURL(from src: String) -> URL {
        if let url = URL(string: src), url.isFileURL {
            return url
        }
        let path = src.hasPrefix("file://")
            ? String(src.dropFirst("file://".count))
            : src
        return URL(fileURLWithPath: path.removingPercentEncoding ?? path)
    }

    private func tearDown() {
        downloadTask?.cancel()
        downloadTask = nil
        player?.pause()
        player = nil
        if usingHlsProxy {
            cache.releaseHlsProxy()
            usingHlsProxy = false
        }
    }

    /// Reset the player (but NOT the cache) so warm-replay is demonstrable:
    /// pick → play → stop → play again = cache hit.
    private func resetPlayback() {
        tearDown()
        resetUIState()
    }

    /// Selection changed: reset the player and re-point the progress
    /// subscription at the new entry key. Cache is preserved.
    private func resetForSelectionChange() {
        resetPlayback()
        subscribeCacheProgress()
    }

    private func resetUIState() {
        isActive = false
        isPlaying = false
        currentTime = 0
        duration = 0
        playerState = "Idle"
        cachedRanges = []
        cachedBytes = 0
        resolvedContentLength = -1
        cacheStats = cache.stats
    }

    private func seekTo(fraction: Double) {
        guard duration > 0 else { return }
        player?.seek(to: CMTime(seconds: duration * fraction, preferredTimescale: 600))
    }

    private func updateState() {
        cacheStats = cache.stats
        guard let player else { return }
        currentTime = player.currentTime().seconds
        var dur = player.currentItem?.duration.seconds ?? 0
        if dur.isNaN || dur.isInfinite { dur = 0 }
        duration = dur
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
    }

    /// Push-driven cache progress (cached bytes / percent / byte ranges) for the
    /// buffer bar - mirrors the web `cacheProgress` event. Re-subscribes for the
    /// current `cacheKey` whenever the selection changes.
    private func subscribeCacheProgress() {
        progressCancellable?()
        let cacheKey = cacheKey
        progressCancellable = cache.onCacheProgress(for: cacheKey) { progress in
            DispatchQueue.main.async {
                cachedRanges = progress.ranges
                cachedBytes = progress.cachedBytes
                if progress.totalSize > 0 { resolvedContentLength = progress.totalSize }
            }
        }
    }

    /// `bitrate` string form expected by MediaCacheKit: `nil`/"highest"/"auto"
    /// = uncapped, "lowest", or a bits/sec cap ("500k"). Auto → nil so AVPlayer
    /// keeps its default (highest).
    private var bitrateValue: String? {
        switch bitrate {
        case .auto: return nil
        case .lowest: return "lowest"
        case .k500: return "500k"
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
                        let startFrac = CGFloat(range.fromBytes) / CGFloat(totalSize)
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
