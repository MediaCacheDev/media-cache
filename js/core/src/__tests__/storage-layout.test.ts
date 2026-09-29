import { describe, it, expect } from "vitest";
import {
  mirrorPath,
  flatPath,
  flatPathSafe,
  hashedPath,
  resolvePhysicalPath,
  sanitizeKeySegment,
  resolveFilename,
} from "../cache-key.js";
import type { CacheRequestOptions, StorageLayout } from "../types.js";

// ─── Layout helpers ────────────────────────────────────────────────────────
//
// These exercise the *path-derivation* functions in cache-key.ts directly
// (no adapter, no I/O). Every storage adapter - Node FS, OPFS, Cache API,
// IndexedDB, libmediacache C++ - funnels through these helpers, so once the
// invariants are pinned here they hold across every binding.

describe("mirrorPath", () => {
  it("strips https?:// scheme and preserves URL hierarchy", () => {
    expect(mirrorPath("https://cdn.com/team/img.png", "img.png"))
      .toBe("cdn.com/team/img.png");
    expect(mirrorPath("http://cdn.com/a/b.bin", "b.bin"))
      .toBe("cdn.com/a/b.bin");
  });

  it("uses URL basename when filename is empty", () => {
    // The empty-filename path is exercised internally by RangeStore /
    // FilesystemStorageAdapter when no `setFilename` / explicit naming
    // override has fired yet - callers shouldn't have to fall back to a
    // synthetic `data.bin` for URL-shaped keys.
    expect(mirrorPath("cdn.com/a/img.png", "")).toBe("cdn.com/a/img.png");
  });

  it("replaces the URL basename when filename differs (no nested folder)", () => {
    // Critical invariant: the URL basename must be REPLACED rather than
    // turned into a folder, otherwise a later setFilename() rename would
    // try to swap a file with a same-named directory.
    expect(mirrorPath("cdn.com/team/img.png", "hero.png"))
      .toBe("cdn.com/team/hero.png");
  });

  it("falls back to data.bin when key has no path segments", () => {
    expect(mirrorPath("", "")).toBe("data.bin");
    expect(mirrorPath("/", "")).toBe("data.bin");
  });

  it("sanitises Windows-reserved characters per segment", () => {
    expect(mirrorPath("cdn.com/folder<bad>/file.bin", "file.bin"))
      .toBe("cdn.com/folder_bad_/file.bin");
  });

  // Custom (non-URL) cacheKeys with slashes must produce real folders too -
  // mirror layout treats `/` as a path separator regardless of whether the
  // key originated as a URL. This is the explicit user-facing contract:
  // pass `cacheKey: 'assets/images/hero.jpg'` and the entry lands at
  // `<root>/assets/images/hero.jpg`.
  it("treats slash-separated custom cacheKeys as folder paths", () => {
    expect(mirrorPath("assets/images/hero.jpg", ""))
      .toBe("assets/images/hero.jpg");
  });

  it("custom cacheKey + explicit filename replaces the basename", () => {
    expect(mirrorPath("assets/images/hero.jpg", "thumb.jpg"))
      .toBe("assets/images/thumb.jpg");
  });

  it("preserves arbitrary slash depth in custom cacheKeys", () => {
    expect(mirrorPath("a/b/c/d/e", ""))
      .toBe("a/b/c/d/e");
  });
});

describe("flatPath / flatPathSafe", () => {
  it("returns the bare filename for the optimistic case", () => {
    expect(flatPath("https://a.com/img.png", "img.png")).toBe("img.png");
  });

  it("falls back to data.bin when filename is empty", () => {
    expect(flatPath("https://a.com/x", "")).toBe("data.bin");
  });

  it("appends an 8-char hash suffix before the extension on collision", () => {
    const safe = flatPathSafe("https://a.com/team1/img.png", "img.png");
    expect(safe).toMatch(/^img-[0-9a-f]{8}\.png$/);
  });

  it("hash suffix is deterministic for a given key", () => {
    expect(flatPathSafe("k1", "img.png")).toBe(flatPathSafe("k1", "img.png"));
    expect(flatPathSafe("k1", "img.png")).not.toBe(flatPathSafe("k2", "img.png"));
  });

  it("no extension -> suffix appended to the stem", () => {
    expect(flatPathSafe("k1", "noext")).toMatch(/^noext-[0-9a-f]{8}$/);
  });
});

describe("hashedPath", () => {
  it("returns <fnv1a64-hex>/<filename>", () => {
    const out = hashedPath("https://a.com/img.png", "img.png");
    expect(out).toMatch(/^[0-9a-f]{16}\/img\.png$/);
  });

  it("hash is stable for the same key", () => {
    expect(hashedPath("k1", "f")).toBe(hashedPath("k1", "f"));
    expect(hashedPath("k1", "f")).not.toBe(hashedPath("k2", "f"));
  });

  it("hashes the UTF-8 bytes (matches libmediacache C++ fnv1a64)", () => {
    // The C++ engine hashes the UTF-8 byte sequence of the key. Our JS
    // helper has to agree byte-for-byte so the `hashed` layout produces
    // identical on-disk dirs across native + web. This unicode case used
    // to silently diverge before TextEncoder() was wired in.
    const out = hashedPath("动画/视频.mp4", "视频.mp4");
    expect(out.split("/")[0]).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("resolvePhysicalPath dispatcher", () => {
  const cases: Array<[StorageLayout, string]> = [
    ["mirror", "cdn.com/team/img.png"],
    ["flat", "img.png"],
    ["hashed", "img.png"],
  ];

  for (const [layout, expectedTail] of cases) {
    it(`${layout} layout dispatches to the matching helper`, () => {
      const out = resolvePhysicalPath(layout, "https://cdn.com/team/img.png", "img.png");
      if (layout === "hashed") {
        expect(out).toMatch(new RegExp(`^[0-9a-f]{16}/${expectedTail}$`));
      } else {
        expect(out).toBe(expectedTail);
      }
    });
  }

  it("defaults to mirror for unknown layout values", () => {
    const out = resolvePhysicalPath("unknown" as StorageLayout, "https://cdn.com/x.bin", "x.bin");
    expect(out).toBe("cdn.com/x.bin");
  });
});

describe("sanitizeKeySegment", () => {
  it("replaces `.` and `..` to avoid hiding files / parent traversal", () => {
    expect(sanitizeKeySegment(".")).toBe("_");
    expect(sanitizeKeySegment("..")).toBe("_");
  });

  it("preserves leading dots in regular filenames (e.g. .hidden)", () => {
    expect(sanitizeKeySegment(".env")).toBe(".env");
  });

  it("returns _ for the empty string (segment must be non-empty)", () => {
    expect(sanitizeKeySegment("")).toBe("_");
  });
});

// ─── 3 × 3 layout × naming matrix ──────────────────────────────────────────
//
// Spot-check each of the nine combinations end-to-end via `resolveFilename` +
// `resolvePhysicalPath`. The layout decides the parent path; the naming
// decides the filename. They compose orthogonally - these tests pin that
// orthogonality so a future regression in one axis cannot silently shift
// the other.

describe("layout × naming matrix", () => {
  const url = "https://cdn.example.com/team1/img.png";
  const layouts: StorageLayout[] = ["mirror", "flat", "hashed"];
  type Naming = "original" | "uuid" | "filename";
  const namings: Naming[] = ["original", "uuid", "filename"];

  for (const layout of layouts) {
    for (const naming of namings) {
      it(`${layout} + ${naming} produces a stable physical path`, () => {
        // For "uuid" naming we resolve once and pin the *shape* (UUID hex
        // characters + extension), not the exact bytes - UUIDs are
        // intentionally non-deterministic.
        const opts: CacheRequestOptions = naming === "filename"
          ? { filename: "hero.png" }
          : { naming };
        const filename = resolveFilename(url, opts);

        if (naming === "uuid") {
          expect(filename).toMatch(/^[0-9a-f-]{36}\.png$/);
        } else if (naming === "filename") {
          expect(filename).toBe("hero.png");
        } else {
          expect(filename).toBe("img.png");
        }

        const path = resolvePhysicalPath(layout, url, filename);

        if (layout === "mirror") {
          // Parent is preserved; the leaf is whatever filename we picked.
          expect(path.startsWith("cdn.example.com/team1/")).toBe(true);
          expect(path.endsWith(filename)).toBe(true);
        } else if (layout === "flat") {
          expect(path).toBe(filename);
        } else {
          expect(path).toMatch(new RegExp(`^[0-9a-f]{16}/${filename.replace(/\./g, "\\.")}$`));
        }
      });
    }
  }
});
