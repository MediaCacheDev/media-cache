import Foundation
import os.log

/// Where MediaCache's diagnostics go. See docs/logging-and-error-handling-design.md.
///
/// A library does not own the host's output, so nothing here writes anywhere the
/// app has not asked for. Install one of these and every record — from the Swift
/// SDK *and* from the C++ core underneath it — arrives in one stream, correctly
/// interleaved, as structured fields rather than a formatted sentence.
///
/// ```swift
/// struct SentryLogger: MediaCacheLogger {
///     func log(level: LogLevel, event: String, context: [String: Any]) {
///         let crumb = Breadcrumb(level: level.sentryLevel, category: "mediacache")
///         crumb.message = event
///         crumb.data = context
///         SentrySDK.addBreadcrumb(crumb)
///     }
/// }
/// ```
///
/// **Your implementation is called from arbitrary threads.** Records originate on
/// download workers, the index flush thread, eviction cleanup, cache sync and
/// detached prefetch threads — up to six concurrent callers, none of them the
/// main thread. `os.Logger` and `os_log` are thread-safe, so the common cases
/// need no thought; a sink appending to a file or mutating an array does. Wrap it
/// with ``serialized(on:)`` if you would rather not think about it.
///
/// **It must also not block.** A slow sink stalls whichever download worker
/// happened to log, because there is no queue between you and it.
public protocol MediaCacheLogger: Sendable {
    /// - Parameters:
    ///   - level: severity; already filtered against the configured level, so
    ///     there is no need to check it again.
    ///   - event: a stable, low-cardinality name from ``LogEvents`` such as
    ///     `download.failed` — safe to group and alert on.
    ///   - context: structured fields keyed by ``LogFields`` names. URLs are
    ///     already redacted (query strings and credentials stripped) unless the
    ///     cache was configured otherwise.
    func log(level: LogLevel, event: String, context: [String: Any])
}

// MARK: - Built-in sinks

/// Writes to the unified log under the `dev.mediacache` subsystem.
///
/// This is what a host gets by setting only a `logLevel`, so that "turn logging
/// up and look" needs no code. Event names are `%{public}@` and field values are
/// `%{private}@`: redaction already ran, and marking values private is
/// defence-in-depth for anything a call site puts in a field by mistake.
public struct OSLogMediaCacheLogger: MediaCacheLogger {
    private let logger: OSLog

    public init(subsystem: String = "dev.mediacache", category: String = "MediaCache") {
        logger = OSLog(subsystem: subsystem, category: category)
    }

    public func log(level: LogLevel, event: String, context: [String: Any]) {
        let fields = context.isEmpty ? "" : Self.render(context)
        os_log("%{public}@ %{private}@", log: logger, type: level.osLogType, event, fields)
    }

    /// Sorted so two records of the same event read the same way down a page.
    private static func render(_ context: [String: Any]) -> String {
        context.keys.sorted()
            .map { "\($0)=\(context[$0].map { "\($0)" } ?? "nil")" }
            .joined(separator: " ")
    }
}

/// Discards everything. The default when no logger is configured.
public struct NoopMediaCacheLogger: MediaCacheLogger {
    public init() {}
    public func log(level: LogLevel, event: String, context: [String: Any]) {}
}

/// Wraps a closure as a logger, for the common case where a host has one line
/// of forwarding to write and no reason to declare a type for it.
///
/// ```swift
/// logger: ClosureMediaCacheLogger { level, event, context in
///     myLogger.log(level: level, event: event, metadata: context)
/// }
/// ```
///
/// `@unchecked Sendable` because `[String: Any]` cannot be `Sendable`; the
/// dictionary is built and never mutated afterwards.
public struct ClosureMediaCacheLogger: MediaCacheLogger, @unchecked Sendable {
    private let handler: (LogLevel, String, [String: Any]) -> Void

    public init(_ handler: @escaping (LogLevel, String, [String: Any]) -> Void) {
        self.handler = handler
    }

    public func log(level: LogLevel, event: String, context: [String: Any]) {
        handler(level, event, context)
    }
}

/// Adapts the ObjC block the C boundary uses into the Swift protocol.
///
/// The framework bridges receive one destination for the core's records — a
/// block, because that is what crosses into ObjC++ — and this lets the Swift
/// SDK's own records take the same route, so a React Native or Flutter host
/// installs one sink and sees all three layers rather than only the bottom one.
struct BlockMediaCacheLogger: MediaCacheLogger, @unchecked Sendable {
    let handler: MCLogHandler

    init(_ handler: @escaping MCLogHandler) {
        self.handler = handler
    }

    func log(level: LogLevel, event: String, context: [String: Any]) {
        handler(Int32(level.rawValue), event, context)
    }
}

extension LogLevel {
    /// The `os_log` type matching this level.
    ///
    /// `trace` and `debug` both map to `.debug`, and `warn` to `.error`, because
    /// the unified log has four levels to our five. `.fault` is reserved for
    /// programming errors, which is not what a failed download is.
    public var osLogType: OSLogType {
        switch self {
        case .trace, .debug: return .debug
        case .info: return .info
        case .warn, .error: return .error
        case .silent: return .debug
        }
    }
}

// MARK: - Serialising wrapper

/// Hands records to `self` one at a time on `queue`, for sinks that are not
/// thread-safe.
///
/// Opt-in rather than automatic: most sinks already are, and forcing everyone
/// through a queue would add a hop that `os_log` users do not need. Note the
/// trade — records arrive later than the thing they describe, and one emitted
/// just before a crash may never be delivered at all.
extension MediaCacheLogger {
    public func serialized(on queue: DispatchQueue) -> MediaCacheLogger {
        SerializedMediaCacheLogger(wrapped: self, queue: queue)
    }
}

private struct SerializedMediaCacheLogger: MediaCacheLogger {
    let wrapped: MediaCacheLogger
    let queue: DispatchQueue

    func log(level: LogLevel, event: String, context: [String: Any]) {
        // The dictionary is already built and is not mutated after this point,
        // so handing it to another queue is safe despite `Any` values.
        let payload = UncheckedBox(context)
        queue.async { wrapped.log(level: level, event: event, context: payload.value) }
    }
}

/// `[String: Any]` cannot be `Sendable`, and boxing is the established pattern in
/// this package for handing such a value to another queue once it is immutable.
private struct UncheckedBox<T>: @unchecked Sendable {
    let value: T
    init(_ value: T) { self.value = value }
}

// MARK: - Emitter facade

/// The SDK's own view of a logger: a level check that costs an integer
/// comparison, and autoclosure-built context so a record nobody will see costs
/// nothing to *not* build.
///
/// Every internal call site goes through this rather than touching
/// ``MediaCacheLogger`` directly, which is what makes the gating uniform and
/// removes any temptation to reach for `os_log` or `NSLog`.
///
/// Public because the Capacitor and Flutter plugins log at their own boundaries
/// and need the same level check, the same redaction and the same event
/// vocabulary; separate copies would be separate chances for the rules to
/// drift. Reachable from a cache as ``MediaCache/log``.
public struct MediaCacheLog: @unchecked Sendable {
    private let sink: MediaCacheLogger
    private let threshold: LogLevel
    private let bound: [String: Any]
    private let redactUrls: Bool

    public init(
        sink: MediaCacheLogger,
        threshold: LogLevel,
        bound: [String: Any] = [:],
        redactUrls: Bool = true
    ) {
        self.sink = sink
        self.threshold = threshold
        self.bound = bound
        self.redactUrls = redactUrls
    }

    /// A logger that never emits, for types constructed outside a cache.
    public static let silent = MediaCacheLog(sink: NoopMediaCacheLogger(), threshold: .silent)

    /// A logger that adds `fields` to every record — a session id, a cache key.
    public func with(_ fields: [String: Any]) -> MediaCacheLog {
        MediaCacheLog(
            sink: sink,
            threshold: threshold,
            bound: bound.merging(fields) { _, new in new },
            redactUrls: redactUrls
        )
    }

    public func isEnabled(_ level: LogLevel) -> Bool { level.rawValue >= threshold.rawValue }

    public func trace(_ event: String, _ context: @autoclosure () -> [String: Any] = [:]) {
        emit(.trace, event, context)
    }

    public func debug(_ event: String, _ context: @autoclosure () -> [String: Any] = [:]) {
        emit(.debug, event, context)
    }

    public func info(_ event: String, _ context: @autoclosure () -> [String: Any] = [:]) {
        emit(.info, event, context)
    }

    public func warn(_ event: String, _ context: @autoclosure () -> [String: Any] = [:]) {
        emit(.warn, event, context)
    }

    public func error(_ event: String, _ context: @autoclosure () -> [String: Any] = [:]) {
        emit(.error, event, context)
    }

    /// `@autoclosure` so the dictionary literal at the call site is not built
    /// when the level is off — this sits in the resource-loader read path, which
    /// runs once per range request.
    private func emit(_ level: LogLevel, _ event: String, _ context: () -> [String: Any]) {
        guard isEnabled(level) else { return }
        let merged = bound.isEmpty ? context() : bound.merging(context()) { _, new in new }
        sink.log(level: level, event: event, context: redactUrls ? Redaction.apply(merged) : merged)
    }
}

// MARK: - Redaction

/// Strips credentials from URL-shaped fields before they reach a sink.
///
/// The C++ core redacts its own records; this covers the ones the Swift SDK
/// emits, so the rule holds wherever a record came from. Applied centrally for
/// the same reason it is in the core: a new call site cannot forget, and a
/// third-party sink cannot bypass it.
enum Redaction {
    static func apply(_ context: [String: Any]) -> [String: Any] {
        guard !context.isEmpty else { return context }
        var copy: [String: Any]?
        for (key, value) in context {
            guard let text = value as? String, needsRedaction(key: key, value: text) else { continue }
            let redacted = redactUrl(text)
            if redacted != text {
                if copy == nil { copy = context }
                copy?[key] = redacted
            }
        }
        return copy ?? context
    }

    /// `url`, and anything else whose name ends in "url" — `manifestUrl`, `baseURL`.
    private static func isUrlField(_ key: String) -> Bool {
        key.count >= 3 && key.lowercased().hasSuffix("url")
    }

    /// Two rules, because a signature does not only travel in fields called
    /// "url". The default cache key *is* the request URL, so a name-based rule
    /// alone leaks the signature in `cacheKey` on the first signed request; any
    /// value shaped like an absolute URL is treated as one. An app-authored key
    /// such as `video?id=7` has no scheme and is left alone.
    private static func needsRedaction(key: String, value: String) -> Bool {
        guard value.contains("?") || value.contains("@") else { return false }
        return isUrlField(key) || value.contains("://")
    }

    /// Keeps scheme, host and path; drops the query string and any userinfo.
    /// `https://cdn.x/a.mp4?X-Amz-Signature=…` becomes `https://cdn.x/a.mp4?…`.
    static func redactUrl(_ raw: String) -> String {
        var url = raw
        if let schemeEnd = url.range(of: "://") {
            let authorityStart = schemeEnd.upperBound
            let authorityEnd = url[authorityStart...].firstIndex(of: "/") ?? url.endIndex
            if let at = url[authorityStart..<authorityEnd].lastIndex(of: "@") {
                url.removeSubrange(authorityStart...at)
            }
        }
        guard let query = url.firstIndex(of: "?") else { return url }
        return url[url.startIndex..<query] + "?…"
    }
}
