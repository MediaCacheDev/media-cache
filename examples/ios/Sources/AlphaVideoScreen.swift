import AlphaVideo
import AlphaVideoGPU
import MediaCacheKit
import SwiftUI

/// Transparent video streamed through the cache: alpha-video plays a VP9-alpha WebM and
/// alpha-video-gpu a KTX2 of ASTC textures, both reading their bytes from MediaCache under the
/// name `registerRangeDataSource` gives it (``CacheManager`` registers it).
///
/// "Remount while downloading" is the case a reloaded screen makes: a new player opens the file
/// while the old one is still downloading it, then the old one goes. The new one must still play
/// to the end. The UI test `AlphaVideoUITests` runs it.
struct AlphaVideoScreen: View {
    let cache: MediaCache
    @State private var generation = 0
    @State private var status: [AlphaClip: String] = [:]
    @StateObject private var remount = RemountCheck()

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                Text("Both players read through the cache: the first play fetches each file once, "
                    + "later plays and offline plays read it from the cache.")
                    .font(.footnote)
                HStack {
                    Button("Reload") { generation += 1 }
                        .accessibilityIdentifier("alpha-reload")
                    Button("Clear and reload") {
                        cache.clear()
                        generation += 1
                    }
                    .accessibilityIdentifier("alpha-clear-reload")
                }
                ForEach(AlphaClip.allCases, id: \.self) { clip in
                    Text("\(clip.title) (\(status[clip] ?? "loading"))")
                        .accessibilityIdentifier("alpha-\(clip.rawValue)-status")
                    AlphaPlayer(clip: clip, url: clip.url(), loop: true) { event in
                        status[clip] = event.description
                    }
                    .id(generation)
                    .frame(height: 200)
                    .background(Color(white: 0.25))
                }

                Divider()
                Button("Remount while downloading") { remount.start(cache: cache) }
                    .accessibilityIdentifier("alpha-remount")
                ForEach(AlphaClip.allCases, id: \.self) { clip in
                    Text("\(clip.rawValue): \(remount.result[clip] ?? "idle")")
                        .accessibilityIdentifier("alpha-remount-\(clip.rawValue)")
                }
                ForEach(remount.players) { player in
                    AlphaPlayer(clip: player.clip, url: player.clip.url(throttleKbps: 8000), loop: false) { event in
                        remount.report(event, from: player)
                    }
                    .frame(height: 90)
                }
            }
            .padding()
        }
    }
}

enum AlphaClip: String, CaseIterable {
    case webm, ktx2

    var title: String {
        switch self {
        case .webm: return "alpha-video: WebM, VP9 with alpha"
        case .ktx2: return "alpha-video-gpu: KTX2, ASTC textures"
        }
    }

    func url(throttleKbps: Int? = nil) -> URL {
        switch self {
        case .webm: return VideoSourceCatalog.mediaUrl("alpha/manta_1080p_yuva.webm", throttleKbps: throttleKbps)
        case .ktx2: return VideoSourceCatalog.mediaUrl("alpha/test_stream.ktx2", throttleKbps: throttleKbps)
        }
    }
}

enum AlphaPlayerEvent: CustomStringConvertible {
    case loaded(String)
    case ended
    case failed(String)

    var description: String {
        switch self {
        case .loaded(let info): return info
        case .ended: return "ended"
        case .failed(let error): return "error: \(error)"
        }
    }
}

/// Puts an old and a new player on each clip, and takes the old one away once the new one is open.
@MainActor
final class RemountCheck: ObservableObject {
    struct Player: Identifiable {
        let id: Int
        let clip: AlphaClip
        let replacesAnother: Bool
    }

    @Published private(set) var players: [Player] = []
    @Published private(set) var result: [AlphaClip: String] = [:]
    private var nextId = 0

    func start(cache: MediaCache) {
        players = []
        cache.clear()
        for clip in AlphaClip.allCases {
            result[clip] = "running"
            add(clip, replacesAnother: false)
        }
    }

    func report(_ event: AlphaPlayerEvent, from player: Player) {
        switch event {
        case .loaded where !player.replacesAnother:
            let old = player.id
            add(player.clip, replacesAnother: true)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
                self?.players.removeAll { $0.id == old }
            }
        case .ended where player.replacesAnother:
            result[player.clip] = "finished"
        case .failed(let error):
            result[player.clip] = "error: \(error)"
        default:
            break
        }
    }

    private func add(_ clip: AlphaClip, replacesAnother: Bool) {
        nextId += 1
        players.append(Player(id: nextId, clip: clip, replacesAnother: replacesAnother))
    }
}

/// One player for a clip, reading through the cache.
struct AlphaPlayer: UIViewRepresentable {
    let clip: AlphaClip
    let url: URL
    let loop: Bool
    let onEvent: (AlphaPlayerEvent) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onEvent: onEvent) }

    func makeUIView(context: Context) -> UIView {
        switch clip {
        case .webm:
            let view = AlphaVideoView(frame: .zero)
            view.delegate = context.coordinator
            view.loop = loop
            view.dataSource = MediaCache.rangeDataSourceName
            view.source = url.absoluteString
            return view
        case .ktx2:
            let view = AlphaVideoGpuView(frame: .zero)
            let coordinator = context.coordinator
            view.loop = loop
            view.onLoad = { _, _, frames, _ in coordinator.onEvent(.loaded("\(frames) frames")) }
            view.onFinished = { coordinator.onEvent(.ended) }
            view.onError = { error, _ in coordinator.onEvent(.failed(error)) }
            view.dataSource = MediaCache.rangeDataSourceName
            view.source = url.absoluteString
            return view
        }
    }

    func updateUIView(_ uiView: UIView, context: Context) {
        context.coordinator.onEvent = onEvent
    }

    static func dismantleUIView(_ uiView: UIView, coordinator: Coordinator) {
        (uiView as? AlphaVideoGpuView)?.cleanup()
    }

    final class Coordinator: NSObject, AlphaVideoViewDelegate {
        var onEvent: (AlphaPlayerEvent) -> Void

        init(onEvent: @escaping (AlphaPlayerEvent) -> Void) {
            self.onEvent = onEvent
        }

        func alphaVideoView(_ view: AlphaVideoView, didLoadFrames totalFrames: Int32, width: Int32, height: Int32) {
            onEvent(.loaded("\(totalFrames) frames, \(view.loadedDecoder)"))
        }

        func alphaVideoView(_ view: AlphaVideoView, didFailWithError error: String, code: String?) {
            onEvent(.failed(error))
        }

        func alphaVideoViewDidEnd(_ view: AlphaVideoView) {
            onEvent(.ended)
        }
    }
}
