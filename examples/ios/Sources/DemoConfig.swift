import Foundation

enum DemoConfig {
    static let videoURL = URL(string: "https://download.blender.org/peach/bigbuckbunny_movies/BigBuckBunny_320x180.mp4")!
    static let imageURLs: [URL] = (1...5).map { URL(string: "https://picsum.photos/id/\($0 * 10)/400/300")! }
}
