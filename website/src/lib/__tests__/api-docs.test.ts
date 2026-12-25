import { describe, expect, it } from "vitest";

import {
  API_PACKAGES,
  apiBasePath,
  apiEntryHref,
  apiHrefAtVersion,
  apiLocation,
  hasOwnReference,
  isApiPath,
  latestApiVersion,
  resolveApiPackage,
  type ApiLocation,
  type ApiPackage,
} from "../api-docs";
import { PACKAGES, versionsOf } from "../../platforms";
import { CURRENT_VERSIONS } from "../../versions.generated";

const core = resolveApiPackage("media-cache") as ApiPackage;
const swift = resolveApiPackage("MediaCacheKit") as ApiPackage;
// No package has an archived reference yet, so the versioned-route tests use
// copies that claim one.
const archivedCore: ApiPackage = { ...core, archived: ["0.9.0"] };
const archivedSwift: ApiPackage = { ...swift, archived: ["0.9.0"] };

/**
 * Most of this is dormant until a package has an archived reference - there is
 * nothing to switch between today. That is exactly why it is tested: a mistake
 * in the URL rules would otherwise stay invisible until the first snapshot,
 * long after anyone remembered writing them.
 */
describe("API package registry", () => {
  it("every package is a real entry in the platform registry", () => {
    // The dropdown looks releases up by this id. A typo here would produce a
    // package with no versions rather than an error.
    for (const pkg of API_PACKAGES) {
      expect(PACKAGES[pkg.id], `${pkg.id} missing from platforms.ts`).toBeDefined();
      expect(versionsOf(pkg.id).length).toBeGreaterThan(0);
    }
  });

  it("latest matches versions.env", () => {
    for (const pkg of API_PACKAGES) {
      expect(latestApiVersion(pkg.id)).toBe(CURRENT_VERSIONS[pkg.id]);
    }
  });

  it("routes are unique, and every alias resolves unambiguously", () => {
    const routes = API_PACKAGES.map((p) => p.route);
    expect(new Set(routes).size).toBe(routes.length);

    for (const pkg of API_PACKAGES) {
      for (const name of [pkg.id, pkg.route, ...pkg.aliases]) {
        expect(resolveApiPackage(name)?.id, `alias "${name}"`).toBe(pkg.id);
      }
    }
  });

  it("resolves names case-insensitively", () => {
    expect(resolveApiPackage("mediacachekit")?.id).toBe("MediaCacheKit");
    expect(resolveApiPackage("SWIFT")?.id).toBe("MediaCacheKit");
  });

  it("archives only releases the package shipped, and never the latest", () => {
    for (const pkg of API_PACKAGES) {
      for (const v of pkg.archived ?? []) {
        expect(versionsOf(pkg.id), `${pkg.id} archives ${v}`).toContain(v);
        expect(v).not.toBe(latestApiVersion(pkg.id));
      }
    }
  });

  it("archives declare an entry page, docs packages a sidebar position", () => {
    for (const pkg of API_PACKAGES) {
      if (pkg.kind === "archive") expect(pkg.entry).toBeTruthy();
      else expect(typeof pkg.position).toBe("number");
    }
  });
});

describe("isApiPath", () => {
  it.each([
    ["/api", true],
    ["/api/", true],
    ["/api/media-cache/classes/MediaCache", true],
    ["/introduction", false],
    ["/apifoo", false],
  ])("%s → %s", (pathname, expected) => {
    expect(isApiPath(pathname)).toBe(expected);
  });
});

describe("apiLocation", () => {
  it("is undefined outside the reference", () => {
    expect(apiLocation("/introduction")).toBeUndefined();
  });

  it("is undefined on /api itself, which belongs to no single package", () => {
    // The index lists every package, so there is no version to offer; the
    // navbar keeps its platform-driven dropdown there.
    expect(apiLocation("/api")).toBeUndefined();
    expect(apiLocation("/api/")).toBeUndefined();
  });

  it("is undefined for an unknown package route", () => {
    expect(apiLocation("/api/not-a-package/thing")).toBeUndefined();
  });

  it("reads the package from the route, not the platform selection", () => {
    // The bug this replaced: the dropdown targeted the selected platform's
    // package, so a Capacitor reference page offered media-cache versions.
    expect(apiLocation("/api/media-cache-capacitor/")?.pkg.id)
      .toBe("media-cache-capacitor");
    // The C reference and the archives route under a language name.
    expect(apiLocation("/api/c/index")?.pkg.id).toBe("libmediacache");
    expect(apiLocation("/api/kotlin/index.html")?.pkg.id).toBe("media-cache-android");
  });

  it("treats an unversioned path as the latest release", () => {
    const loc = apiLocation("/api/media-cache/classes/MediaCache")!;
    expect(loc.pinned).toBe(false);
    expect(loc.version).toBe(latestApiVersion("media-cache"));
    expect(loc.rest).toBe("classes/MediaCache");
  });

  it("reads a pinned version out of the path", () => {
    const pinned = latestApiVersion("media-cache");
    const loc = apiLocation(`/api/media-cache/${pinned}/classes/MediaCache`)!;
    expect(loc.pinned).toBe(true);
    expect(loc.version).toBe(pinned);
    expect(loc.rest).toBe("classes/MediaCache");
  });

  it("only accepts a version the package actually released", () => {
    // Otherwise an invented version - or a symbol directory that happened to
    // look like one - would be reported as a real release the reader is on.
    const loc = apiLocation("/api/media-cache/9.9.9/classes/MediaCache")!;
    expect(loc.pinned).toBe(false);
    expect(loc.version).toBe(latestApiVersion("media-cache"));
    expect(loc.rest).toBe("9.9.9/classes/MediaCache");
  });

  it("does not pin a released version that has no reference of its own", () => {
    const rn = resolveApiPackage("media-cache-react-native") as ApiPackage;
    const older = versionsOf(rn.id).find((v) => !hasOwnReference(rn, v));
    if (!older) return;
    const loc = apiLocation(`/api/media-cache-react-native/${older}/index`)!;
    expect(loc.pinned).toBe(false);
    expect(loc.version).toBe(latestApiVersion(rn.id));
  });
});

describe("hasOwnReference", () => {
  it("is true for the latest release", () => {
    expect(hasOwnReference(core, latestApiVersion("media-cache"))).toBe(true);
  });

  it("is true for an archived release only", () => {
    expect(hasOwnReference(archivedCore, "0.9.0")).toBe(true);
    expect(hasOwnReference(core, "0.9.0")).toBe(false);
  });
});

describe("route shape: latest unversioned, older versioned", () => {
  it("omits the version segment for the current release", () => {
    expect(apiBasePath(core, "1.0.0", "1.0.0")).toBe("/api/media-cache");
    expect(apiEntryHref(core, latestApiVersion("media-cache"))).toBe("/api/media-cache/");
  });

  it("nests archived releases under the package", () => {
    expect(apiBasePath(archivedCore, "0.9.0", "1.0.0")).toBe("/api/media-cache/0.9.0");
  });

  it("serves an older release without an archive from the current reference", () => {
    expect(apiBasePath(core, "0.9.0", "1.0.0")).toBe("/api/media-cache");
  });

  it("puts the version after the package, never before it", () => {
    // Versions are per package, so a leading /api/<version>/ segment could not
    // mean anything coherent.
    expect(apiBasePath(archivedCore, "0.9.0", "1.0.0")).not.toMatch(/^\/api\/0\.9\.0/);
  });

  it("routes archives through their own entry page", () => {
    expect(apiEntryHref(swift, latestApiVersion("MediaCacheKit")))
      .toBe("/api/swift/documentation/mediacachekit");
    expect(apiBasePath(archivedSwift, "0.9.0", "1.0.0")).toBe("/api/swift/0.9.0");
  });
});

describe("apiHrefAtVersion", () => {
  const location = (pathname: string): ApiLocation => apiLocation(pathname)!;
  const archived = (pathname: string, pkg: ApiPackage): ApiLocation => ({
    ...location(pathname),
    pkg,
  });

  it("keeps the symbol when switching version", () => {
    const loc = archived("/api/media-cache/classes/MediaCache", archivedCore);
    expect(apiHrefAtVersion(loc, "0.9.0"))
      .toBe("/api/media-cache/0.9.0/classes/MediaCache");
  });

  it("stays on the current page for a release without an archive", () => {
    const loc = location("/api/media-cache/classes/MediaCache");
    expect(apiHrefAtVersion(loc, "0.9.0")).toBe("/api/media-cache/classes/MediaCache");
  });

  it("drops back to the unversioned path when switching to latest", () => {
    const latest = latestApiVersion("media-cache");
    const loc = location(`/api/media-cache/${latest}/classes/MediaCache`);
    expect(apiHrefAtVersion(loc, latest))
      .toBe("/api/media-cache/classes/MediaCache");
  });

  it("lands on the package index when there is no symbol in the path", () => {
    const loc = archived("/api/media-cache/", archivedCore);
    expect(apiHrefAtVersion(loc, "0.9.0")).toBe("/api/media-cache/0.9.0/");
  });

  it("sends archives to their entry page rather than a deep link", () => {
    // DocC and Dokka own their internal routing; there is no reliable way to
    // carry a deep link across versions of them from out here.
    const loc = archived("/api/swift/documentation/mediacachekit/mediacache", archivedSwift);
    expect(apiHrefAtVersion(loc, "0.9.0"))
      .toBe("/api/swift/0.9.0/documentation/mediacachekit");
  });
});
