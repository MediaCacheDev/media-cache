import SwiftUI
import MediaCacheKit

struct BufferBarView: View {
    let currentTime: Double
    let duration: Double
    let entries: [CacheEntry]
    let cacheKey: String

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                RoundedRectangle(cornerRadius: 4)
                    .fill(Color.gray.opacity(0.2))

                if let entry = entries.first(where: { $0.cacheKey == cacheKey }), entry.totalSize > 0 {
                    let fraction = min(CGFloat(entry.cachedBytes) / CGFloat(entry.totalSize), 1.0)
                    RoundedRectangle(cornerRadius: 4)
                        .fill(Color.green.opacity(0.5))
                        .frame(width: geo.size.width * fraction)
                }

                if duration > 0 {
                    let frac = min(CGFloat(currentTime / duration), 1.0)
                    Capsule()
                        .fill(Color.white)
                        .shadow(radius: 1)
                        .frame(width: 4, height: 16)
                        .offset(x: max(0, geo.size.width * frac - 2))
                }
            }
        }
        .frame(height: 20)
        .clipShape(RoundedRectangle(cornerRadius: 4))
    }
}
