import XCTest
@testable import MediaCacheKit

/// The location → directory mapping, which three bindings now share.
///
/// Worth pinning precisely because the failure mode is invisible: every
/// candidate directory exists and is writable, so a wrong answer produces a
/// cache that works perfectly until the day iOS reclaims it, or until a user
/// notices their iCloud backup carrying a few hundred megabytes of video the
/// app could have re-downloaded. Nothing fails; the wrong thing happens later.
final class CacheLocationTests: XCTestCase {

    private func standardDirectory(_ which: FileManager.SearchPathDirectory) -> URL {
        FileManager.default.urls(for: which, in: .userDomainMask)[0]
    }

    private func uniqueName(_ label: String = #function) -> String {
        "mc-test-\(label.prefix(while: { $0 != "(" }))-\(UUID().uuidString.prefix(8))"
    }

    private func removeAfterTest(_ path: String) {
        addTeardownBlock { try? FileManager.default.removeItem(atPath: path) }
    }

    /// The word itself, pinned where it is declared rather than only where a
    /// caller happens to use it. It had already drifted: this target resolved
    /// `MediaCache` while its own React Native and Capacitor bridges resolved
    /// `mediacache`, so one app reached two directories depending on which
    /// binding it went through - and whether those are even distinct depends
    /// on volume case-sensitivity. Android and Dart spell the same word.
    func testDefaultNameIsTheWordEveryBindingUses() {
        XCTAssertEqual(MCDefaultCacheName, "mediacache")

        let path = CacheLocation.resolveBasePath()
        removeAfterTest(path)
        XCTAssertEqual(
            path,
            standardDirectory(.cachesDirectory).appendingPathComponent("mediacache").path
        )
    }

    func testCacheResolvesUnderTheReclaimableCachesDirectory() {
        let name = uniqueName()
        let path = CacheLocation.resolveBasePath(location: .cache, name: name)
        removeAfterTest(path)
        XCTAssertEqual(path, standardDirectory(.cachesDirectory).appendingPathComponent(name).path)
    }

    func testFilesResolvesToApplicationSupportRatherThanAnInventedDirectory() {
        let name = uniqueName()
        let path = CacheLocation.resolveBasePath(location: .files, name: name)
        removeAfterTest(path)
        // React Native used to answer `Library/Files` here - not a directory
        // iOS has, invented in the binding, and working only because creating
        // it succeeded. Application Support is Apple's directory for data the
        // app needs and the user never browses, and the counterpart of
        // Android's private files directory.
        XCTAssertEqual(
            path,
            standardDirectory(.applicationSupportDirectory).appendingPathComponent(name).path
        )
        XCTAssertFalse(path.contains("/Library/Files/"))
    }

    func testDocumentsResolvesUnderTheUserVisibleDocumentsDirectory() {
        let name = uniqueName()
        let path = CacheLocation.resolveBasePath(location: .documents, name: name)
        removeAfterTest(path)
        XCTAssertEqual(path, standardDirectory(.documentDirectory).appendingPathComponent(name).path)
    }

    func testEveryLocationIsCreatedAbsoluteAndDistinct() {
        let name = uniqueName()
        let paths = [CacheLocation.cache, .files, .documents].map {
            CacheLocation.resolveBasePath(location: $0, name: name)
        }
        paths.forEach(removeAfterTest)
        for path in paths {
            // The engine rejects a relative base path outright: it logs one
            // error and then writes relative to the process working directory.
            // A cache that fails every write while reporting itself configured
            // is the worst outcome available here.
            XCTAssertTrue(path.hasPrefix("/"), "not absolute: \(path)")
            var isDir: ObjCBool = false
            XCTAssertTrue(
                FileManager.default.fileExists(atPath: path, isDirectory: &isDir) && isDir.boolValue,
                "not created: \(path)"
            )
        }
        XCTAssertEqual(Set(paths).count, paths.count, "locations share a directory: \(paths)")
    }

    func testPersistentLocationsAreExcludedFromBackupAndCachesIsNot() throws {
        let name = uniqueName()
        for location in [CacheLocation.files, .documents] {
            let path = CacheLocation.resolveBasePath(location: location, name: name)
            removeAfterTest(path)
            let values = try URL(fileURLWithPath: path).resourceValues(forKeys: [.isExcludedFromBackupKey])
            // Apple asks explicitly that re-downloadable content not be backed
            // up, and reviews against it. Everything this cache holds is
            // re-downloadable by definition.
            XCTAssertEqual(values.isExcludedFromBackup, true, "\(location) should be excluded")
        }

        let cachePath = CacheLocation.resolveBasePath(location: .cache, name: name)
        removeAfterTest(cachePath)
        let cacheValues = try URL(fileURLWithPath: cachePath)
            .resourceValues(forKeys: [.isExcludedFromBackupKey])
        // Not set rather than set-to-false: the system already leaves Caches
        // out, so stamping it would be noise implying a decision was needed.
        XCTAssertNotEqual(cacheValues.isExcludedFromBackup, true)
    }

    func testResolvingIsIdempotentForAnExistingDirectoryWithContents() throws {
        let name = uniqueName()
        let first = CacheLocation.resolveBasePath(location: .files, name: name)
        removeAfterTest(first)
        let entry = URL(fileURLWithPath: first).appendingPathComponent("entry.bin")
        try Data([1, 2, 3]).write(to: entry)

        let second = CacheLocation.resolveBasePath(location: .files, name: name)
        XCTAssertEqual(first, second)
        // A resolver that recreated the directory would silently empty a cache
        // on every launch - which reads, from inside the app, exactly like an
        // eviction bug.
        XCTAssertEqual(try Data(contentsOf: entry), Data([1, 2, 3]))
    }

    func testAnUnrecognisedNameFallsBackToCacheRatherThanFailing() {
        let name = uniqueName()
        // Reached from Objective-C++ in the React Native and Flutter plugins,
        // where the value arrives as a bare string off the bridge. A binding on
        // a newer JS version than its native half should land somewhere safe,
        // not refuse to start.
        let path = MCPaths.resolveBasePath(withLocation: "Documents", name: name)
        removeAfterTest(path)
        XCTAssertEqual(path, CacheLocation.resolveBasePath(location: .cache, name: name))
    }

    func testConfigPrefersAnExplicitBasePathOverTheNamedLocation() {
        let explicit = NSTemporaryDirectory() + "mc-explicit-\(UUID().uuidString.prefix(8))"
        let config = CacheConfig(basePath: explicit, location: .documents, name: "ignored")
        // `basePath` is the escape hatch for a directory the three names do not
        // cover; the same precedence applies in every binding.
        XCTAssertEqual(config.basePath, explicit)
    }

    func testConfigDefaultsToCachesWhenNothingIsSpecified() {
        let config = CacheConfig()
        removeAfterTest(config.basePath)
        XCTAssertEqual(
            config.basePath,
            standardDirectory(.cachesDirectory).appendingPathComponent("mediacache").path
        )
    }
}
