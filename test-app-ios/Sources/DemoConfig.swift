import Foundation

enum DemoConfig {
    static let videoURL = URL(string: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4")!
    static let imageURLs: [URL] = (1...5).map { URL(string: "https://picsum.photos/id/\($0 * 10)/400/300")! }
}
