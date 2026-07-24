import Foundation

func formatTime(_ seconds: Double) -> String {
    let mins = Int(seconds) / 60
    let secs = Int(seconds) % 60
    return String(format: "%d:%02d", mins, secs)
}

func formatBytes(_ bytes: Int64) -> String {
    if bytes < 1024 { return "\(bytes) B" }
    if bytes < 1024 * 1024 { return "\(bytes / 1024) KB" }
    return String(format: "%.1f MB", Double(bytes) / 1_048_576.0)
}

func shortURL(_ url: URL) -> String {
    let s = url.absoluteString
    if s.count > 45 {
        return String(s.prefix(20)) + "…" + String(s.suffix(22))
    }
    return s
}
