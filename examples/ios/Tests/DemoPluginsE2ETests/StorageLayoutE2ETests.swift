// End-to-end on-disk layout & filenaming tests for test-app-ios.
//
// Pins the Mirror / Flat / Hashed contract one layer above the C++ unit
// tests (`libmediacache/tests/test_storage_layout.cpp`) and the JS/Node
// adapter tests — these XCTest cases reach all the way through the
// public MediaCacheKit Swift API, the Objective-C++ shim, and the C++
// `RangeStore` to walk the actual on-disk tree the engine produces.
//
// `put()` is used (rather than network-fetching `get()`) so the suite
// stays hermetic — no `NWListener`, no port binding, no flakes. The
// path-shape contract is identical for both code paths because both
// funnel through `RangeStore::dataPath()`.
//
// Sibling suites (kept in lockstep so a contract change here flags
// cross-platform):
//   • Android: test-app-android/.../StorageLayoutE2ETest.kt
//   • Flutter: test-app-flutter/integration_test/storage_layout_test.dart

import XCTest
import MediaCacheKit

final class StorageLayoutE2ETests: XCTestCase {

    // Hold strong refs only to the temp roots — Swift's `MediaCache`
    // uses `deinit` (not an explicit `destroy()`) for shutdown, so
    // dropping the local cache var at end of test scope is enough.
    private var roots: [URL] = []

    override func tearDown() {
        for root in roots {
            try? FileManager.default.removeItem(at: root)
        }
        roots.removeAll()
        super.tearDown()
    }

    // MARK: - Mirror layout (default, cross-platform)

    func testMirrorLayout_customCacheKeyWithSlashes_createsRealFolders() throws {
        let (cache, _, dataDir) = makeCache(layout: "mirror")

        _ = try cache.put(
            nil,
            data: Data("hero-bytes".utf8),
            options: PutOptions(cacheKey: "assets/images/hero.jpg")
        )

        // The user-facing contract: every `/` in a custom cacheKey becomes
        // a real directory boundary, mirroring the same behaviour URL-shaped
        // keys get for free. README §"Custom cacheKeys with slashes shape
        // the on-disk tree" pins this.
        let expected = dataDir
            .appendingPathComponent("assets")
            .appendingPathComponent("images")
            .appendingPathComponent("hero.jpg")
        XCTAssertTrue(
            FileManager.default.fileExists(atPath: expected.path),
            "expected mirror layout to lay file out at \(expected.path); saw: \(listTree(dataDir))"
        )
        let attrs = try FileManager.default.attributesOfItem(atPath: expected.path)
        XCTAssertEqual(attrs[.size] as? Int, 10)
    }

    func testMirrorLayout_filenameOverride_replacesLeafSegment() throws {
        let (cache, _, dataDir) = makeCache(layout: "mirror")

        _ = try cache.put(
            nil,
            data: Data(repeating: 0x42, count: 8),
            options: PutOptions(
                cacheKey: "assets/images/hero.jpg",
                filename: "thumb.jpg"
            )
        )

        // Filename override REPLACES the URL-basename / cacheKey leaf
        // rather than nesting inside it — same semantics as JS and C++.
        let leaf = dataDir
            .appendingPathComponent("assets/images/hero.jpg")
        let override = dataDir
            .appendingPathComponent("assets/images/thumb.jpg")
        XCTAssertFalse(
            FileManager.default.fileExists(atPath: leaf.path),
            "leaf segment should be replaced, not turned into a parent folder"
        )
        XCTAssertTrue(
            FileManager.default.fileExists(atPath: override.path),
            "expected filename override at \(override.path); saw: \(listTree(dataDir))"
        )
    }

    func testMirrorLayout_siblingKeysClusterUnderSharedFolder() throws {
        let (cache, _, dataDir) = makeCache(layout: "mirror")

        _ = try cache.put(nil, data: Data([1, 2, 3]),
                          options: PutOptions(cacheKey: "team/a.bin"))
        _ = try cache.put(nil, data: Data([4, 5, 6]),
                          options: PutOptions(cacheKey: "team/b.bin"))

        let team = dataDir.appendingPathComponent("team")
        var isDir: ObjCBool = false
        XCTAssertTrue(
            FileManager.default.fileExists(atPath: team.path, isDirectory: &isDir) && isDir.boolValue,
            "'team/' folder must exist"
        )
        let siblings = (try FileManager.default.contentsOfDirectory(atPath: team.path)).sorted()
        XCTAssertTrue(
            siblings.contains("a.bin") && siblings.contains("b.bin"),
            "expected a.bin and b.bin to share the team/ folder, got \(siblings)"
        )
    }

    // MARK: - Flat layout (every entry at the root)

    func testFlatLayout_allEntriesShareTheRootDirectory() throws {
        let (cache, _, dataDir) = makeCache(layout: "flat")

        _ = try cache.put(nil, data: Data([1]),
                          options: PutOptions(cacheKey: "alpha", filename: "alpha.bin"))
        _ = try cache.put(nil, data: Data([2]),
                          options: PutOptions(cacheKey: "beta", filename: "beta.bin"))

        // Data files live as immediate children of the root. Per-key byte
        // coverage is folded into the index record (at `<root>/index.json` +
        // `<root>/entries/`, siblings of `dataDir`), so Flat layout no longer
        // needs a `.index/` coverage sidecar; if a `.index/` folder appears at
        // all it only holds composite member/signed-url sidecars. Either way
        // Flat must create NO per-entry data directories.
        XCTAssertTrue(FileManager.default.fileExists(atPath:
            dataDir.appendingPathComponent("alpha.bin").path))
        XCTAssertTrue(FileManager.default.fileExists(atPath:
            dataDir.appendingPathComponent("beta.bin").path))

        let entries = try FileManager.default.contentsOfDirectory(atPath: dataDir.path)
        let nonIndexDirs = entries.filter { name in
            guard name != ".index" else { return false }
            var isDir: ObjCBool = false
            FileManager.default.fileExists(
                atPath: dataDir.appendingPathComponent(name).path,
                isDirectory: &isDir)
            return isDir.boolValue
        }
        XCTAssertTrue(
            nonIndexDirs.isEmpty,
            "Flat layout must not create per-entry folders; offenders: \(nonIndexDirs)"
        )
    }

    // MARK: - Hashed layout (legacy opaque per-entry dirs)

    func testHashedLayout_writesIntoOpaquePerKeyDirectories() throws {
        let (cache, _, dataDir) = makeCache(layout: "hashed")

        _ = try cache.put(nil, data: Data([1, 2]),
                          options: PutOptions(cacheKey: "alpha"))
        _ = try cache.put(nil, data: Data([3, 4]),
                          options: PutOptions(cacheKey: "beta"))

        // Hashed layout produces one opaque hex-named directory per key
        // holding the data file. (Per-key coverage now lives in the folded
        // index record at `<root>/index.json` + `<root>/entries/`, not in a
        // per-dir `index.json` sidecar.) Two distinct keys → exactly two
        // sibling directories at the root.
        let entries = try FileManager.default.contentsOfDirectory(atPath: dataDir.path)
        let dirs = entries.filter { name in
            var isDir: ObjCBool = false
            FileManager.default.fileExists(
                atPath: dataDir.appendingPathComponent(name).path,
                isDirectory: &isDir)
            return isDir.boolValue
        }
        XCTAssertEqual(
            dirs.count, 2,
            "expected 2 per-entry hashed dirs, got: \(dirs)"
        )
        for name in dirs {
            // No literal "alpha"/"beta" segments must appear — hashed layout
            // hides the cacheKey behind an FNV-1a-64 hex digest.
            XCTAssertNotEqual(name, "alpha",
                "hashed layout dir name must not leak the raw key")
            XCTAssertNotEqual(name, "beta",
                "hashed layout dir name must not leak the raw key")
        }
    }

    // MARK: - defaultNaming = "uuid"

    func testDefaultNamingUuid_picksUuidShapedFilenameInFlatLayout() throws {
        let (cache, _, dataDir) = makeCache(layout: "flat", defaultNaming: "uuid")

        _ = try cache.put(
            nil,
            data: Data("payload".utf8),
            options: PutOptions(cacheKey: "user/avatar.png")
        )

        // `defaultNaming = "uuid"` means: when neither `naming` nor an
        // explicit `filename` is supplied, the engine mints a UUID-shaped
        // basename instead of falling through to the URL/cacheKey leaf.
        // We pin the shape (UUIDv4: 8-4-4-4-12 hex), not the value
        // (random by design). URL-less puts have no extension to
        // preserve, so we don't assert on `.png` here (the cacheKey is
        // not a URL — `urlExtension("")` returns "").
        let entries = try FileManager.default.contentsOfDirectory(atPath: dataDir.path)
        let files = entries.filter { name in
            var isDir: ObjCBool = false
            FileManager.default.fileExists(
                atPath: dataDir.appendingPathComponent(name).path,
                isDirectory: &isDir)
            return !isDir.boolValue
        }
        XCTAssertEqual(files.count, 1,
            "expected exactly one data file at root, got \(files)")

        let uuidPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
        XCTAssertNotNil(
            files.first?.range(of: uuidPattern, options: .regularExpression),
            "expected UUID-v4 shaped basename, got '\(files.first ?? "<nil>")'"
        )
    }

    // MARK: - Helpers

    /// Creates a fresh `MediaCache` rooted in a unique temp dir.
    ///
    /// Returns `(cache, root, dataDir)` where `dataDir` is `<root>/data`
    /// — the engine appends `/data` when constructing the `RangeStore`
    /// (see `MediaCache::MediaCache()` in `media_cache.cpp`). Every
    /// on-disk assertion in this suite walks `dataDir`, not `root`.
    private func makeCache(
        layout: String,
        defaultNaming: String = "original"
    ) -> (MediaCache, URL, URL) {
        let root = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("media-cache-layout-tests-\(UUID().uuidString)")
        try? FileManager.default.createDirectory(
            at: root, withIntermediateDirectories: true)
        let cache = MediaCache(config: CacheConfig(
            basePath: root.path,
            maxSizeBytes: 10 * 1024 * 1024,
            defaultTTL: nil,
            layout: layout,
            defaultNaming: defaultNaming
        ))
        let dataDir = root.appendingPathComponent("data")
        roots.append(root)
        return (cache, root, dataDir)
    }

    /// Pretty-printed recursive listing for assertion-failure diagnostics.
    private func listTree(_ root: URL) -> String {
        guard let enumerator = FileManager.default.enumerator(
            at: root, includingPropertiesForKeys: nil) else { return "" }
        var lines: [String] = []
        for case let url as URL in enumerator {
            lines.append(url.path.replacingOccurrences(of: root.path + "/", with: ""))
        }
        return "\n  " + lines.joined(separator: "\n  ")
    }
}
