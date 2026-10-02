/**
 * The platform/version registry - single source of truth for the docs site's
 * two content dimensions.
 *
 * Taxonomy (3 levels):
 *   family   - web | hybrid | native (top level; ALSO selectable as an
 *              "All Web/Hybrid/Native" superset view)
 *   platform - what the user typically picks in the navbar dropdown
 *   core     - js | cpp (derived; hybrid platforms carry both)
 *
 * Content can target ANY granularity. A `<PlatformSection platforms={...}>`
 * matches when its target list intersects the selected platform's expanded
 * attribute set `{platform, family, ...cores}` - so `cpp` matches iOS,
 * Android, Flutter, desktop C++ AND React Native / Ionic (their native side
 * runs the C++ core), while `native` matches only the native family.
 *
 * Versions attach to PUBLISHABLE PACKAGES, not platforms (see versions.env at
 * the repo root - the native lockstep is split into its real packages here so
 * each can drift independently). The user only chooses versions of a
 * platform's TOP-LEVEL package(s); each release pins its dependency versions
 * (shown read-only in the dropdown's expandable dep tree). `<Version
 * since/until>` blocks evaluate against the primary package unless pinned
 * with `pkg`, in which case the version is RESOLVED through the selected
 * release's dependency tree.
 *
 * Platforms and the shape of the taxonomy are hand-maintained. The current
 * version of each package is not - it comes from versions.env via
 * `versions.generated.ts`.
 */

import { CURRENT_VERSIONS } from "./versions.generated";

export type Family = "web" | "hybrid" | "native";
export type Core = "js" | "cpp";

export interface PlatformDef {
  id: string;
  label: string;
  family: Family;
  cores: Core[];
  /**
   * The TOP-LEVEL installable packages for this platform - the only ones the
   * user actually picks a version of. Usually one (React Native →
   * `media-cache-react-native`); Flutter has two independent installables.
   * The FIRST is the primary package: it drives the Version navbar label and
   * is the default comparison target for `<Version>` gates.
   *
   * Everything else (the JS core a hybrid bridge pins, the native SDKs it
   * wraps) is NOT listed here - those are dependencies, and their versions
   * are determined by the top package's release (see PackageRelease
   * .dependencies), shown read-only in the dropdown's expandable dep list.
   */
  packages: string[];
}

export interface PackageRelease {
  version: string;
  /**
   * pkgId -> exact dependency version this release ships with. Users have no
   * choice here - installing the top package pins these. Trees can nest
   * (media-cache-react-native → MediaCacheKit → CMediaCache).
   */
  dependencies?: Record<string, string>;
}

export interface PackageDef {
  id: string;
  label: string;
  registry: string;
  /** The package's page on its registry - or the repo, where the git URL is the identity. */
  url: string;
  /** Newest first. releases[0] is the default selection. */
  releases: PackageRelease[];
}

export const FAMILIES: Array<{ id: Family; label: string }> = [
  { id: "web", label: "Web" },
  { id: "hybrid", label: "Hybrid" },
  { id: "native", label: "Native" },
];

const REPO = "https://github.com/MediaCacheDev/media-cache";
const npm = (name: string) => `https://www.npmjs.com/package/${name}`;
const pub = (name: string) => `https://pub.dev/packages/${name}`;

/**
 * Every publishable package, newest release first.
 *
 * The newest entry always comes from `CURRENT_VERSIONS`, which
 * `scripts/gen-web-versions.mjs` derives from versions.env - the same file
 * `bump_versions.sh` propagates to Package.swift, the podspecs, build.gradle
 * and the pubspecs. That is deliberate: the dropdown drives which API reference
 * route a reader lands on, so offering a version nobody generated docs for
 * would be a broken link rather than a cosmetic slip. `make check-web-versions`
 * fails the build if the generated map falls behind.
 *
 * Nothing has shipped a second release yet, so every list is currently one
 * entry long. When one does, add the superseded release BELOW the current one
 * by hand - including the dependency versions it pinned. That is history, and
 * versions.env only knows about today.
 *
 * Dependency versions are pinned per release: installing
 * media-cache-react-native gets you exactly the media-cache / media-cache-android
 * / MediaCacheKit versions that release declared, shown read-only in the
 * dropdown's expandable dep tree.
 */
export const PACKAGES: Record<string, PackageDef> = {
  "media-cache": {
    id: "media-cache",
    label: "media-cache",
    registry: "npm",
    url: npm("media-cache"),
    releases: [{ version: CURRENT_VERSIONS["media-cache"] }],
  },
  "media-cache-react-native": {
    id: "media-cache-react-native",
    label: "media-cache-react-native",
    registry: "npm",
    url: npm("media-cache-react-native"),
    releases: [
      {
        version: CURRENT_VERSIONS["media-cache-react-native"],
        dependencies: {
          "media-cache": CURRENT_VERSIONS["media-cache"],
          "media-cache-android": CURRENT_VERSIONS["media-cache-android"],
          MediaCacheKit: CURRENT_VERSIONS.MediaCacheKit,
        },
      },
    ],
  },
  "media-cache-capacitor": {
    id: "media-cache-capacitor",
    label: "media-cache-capacitor",
    registry: "npm",
    url: npm("media-cache-capacitor"),
    releases: [
      {
        version: CURRENT_VERSIONS["media-cache-capacitor"],
        dependencies: {
          "media-cache": CURRENT_VERSIONS["media-cache"],
          "media-cache-android": CURRENT_VERSIONS["media-cache-android"],
          MediaCacheKit: CURRENT_VERSIONS.MediaCacheKit,
        },
      },
    ],
  },
  MediaCacheKit: {
    id: "MediaCacheKit",
    label: "MediaCacheKit",
    registry: "SwiftPM / CocoaPods",
    url: REPO, // SwiftPM: the git URL is the package
    releases: [
      {
        version: CURRENT_VERSIONS.MediaCacheKit,
        dependencies: { CMediaCache: CURRENT_VERSIONS.CMediaCache },
      },
    ],
  },
  CMediaCache: {
    id: "CMediaCache",
    label: "CMediaCache",
    registry: "CocoaPods (binary xcframework)",
    url: "https://cocoapods.org/pods/CMediaCache",
    releases: [{ version: CURRENT_VERSIONS.CMediaCache }],
  },
  "media-cache-android": {
    // Internal key stays "media-cache-android" (referenced across dependency
    // maps and PLATFORMS); the published Maven artifact is dev.mediacache:media-cache.
    // Label uses the full coordinate so it's unambiguous next to the npm
    // "media-cache" core it sits beside in hybrid dependency trees.
    id: "media-cache-android",
    label: "dev.mediacache:media-cache",
    registry: "Maven Central",
    url: "https://central.sonatype.com/artifact/dev.mediacache/media-cache",
    // The AAR embeds the C++ core directly - no published dependency.
    releases: [{ version: CURRENT_VERSIONS["media-cache-android"] }],
  },
  media_cache: {
    id: "media_cache",
    label: "media_cache",
    registry: "pub.dev",
    url: pub("media_cache"),
    releases: [{ version: CURRENT_VERSIONS.media_cache }],
  },
  media_cache_video_player: {
    id: "media_cache_video_player",
    label: "media_cache_video_player",
    registry: "pub.dev",
    url: pub("media_cache_video_player"),
    releases: [
      {
        // Already at 2.x: the fork split into a federated plugin - app-facing
        // package plus per-OS implementation packages - before first publish.
        version: CURRENT_VERSIONS.media_cache_video_player,
        dependencies: {
          media_cache_video_player_android:
            CURRENT_VERSIONS.media_cache_video_player_android,
          media_cache_video_player_avfoundation:
            CURRENT_VERSIONS.media_cache_video_player_avfoundation,
        },
      },
    ],
  },
  media_cache_video_player_android: {
    id: "media_cache_video_player_android",
    label: "media_cache_video_player_android",
    registry: "pub.dev",
    url: pub("media_cache_video_player_android"),
    releases: [{ version: CURRENT_VERSIONS.media_cache_video_player_android }],
  },
  media_cache_video_player_avfoundation: {
    id: "media_cache_video_player_avfoundation",
    label: "media_cache_video_player_avfoundation",
    registry: "pub.dev",
    url: pub("media_cache_video_player_avfoundation"),
    releases: [
      { version: CURRENT_VERSIONS.media_cache_video_player_avfoundation },
    ],
  },
  libmediacache: {
    id: "libmediacache",
    label: "libmediacache",
    registry: "C++ / C ABI (GitHub releases)",
    url: `${REPO}/releases`,
    releases: [{ version: CURRENT_VERSIONS.libmediacache }],
  },
};

export const PLATFORMS: PlatformDef[] = [
  // ── Web (JS core) ──
  { id: "react", label: "React", family: "web", cores: ["js"], packages: ["media-cache"] },
  { id: "vue", label: "Vue", family: "web", cores: ["js"], packages: ["media-cache"] },
  { id: "angular", label: "Angular", family: "web", cores: ["js"], packages: ["media-cache"] },
  { id: "svelte", label: "Svelte", family: "web", cores: ["js"], packages: ["media-cache"] },
  { id: "solid", label: "Solid", family: "web", cores: ["js"], packages: ["media-cache"] },
  { id: "preact", label: "Preact", family: "web", cores: ["js"], packages: ["media-cache"] },
  { id: "vanilla", label: "Vanilla JS", family: "web", cores: ["js"], packages: ["media-cache"] },
  // ── Native, and the C++ core leads it ──
  // NOTE: id is "desktop", NOT "cpp" - "cpp" is the CORE id, and platform ids
  // must not collide with core/family ids (targeting "cpp" means "everything
  // running the C++ core", which includes hybrid platforms).
  //
  // Declared first among the native targets because this order is what the
  // navbar's Native group and the platform tab strip both read, and the C++
  // core is what the rest of the group binds to - iOS, Android and Flutter are
  // facades over it, so it reads as the baseline followed by its bindings.
  { id: "desktop", label: "C++ / Desktop", family: "native", cores: ["cpp"], packages: ["libmediacache"] },
  // ── Hybrid (JS core on web, C++ core on native) - ONE top package whose
  //    releases pin the JS core AND the native SDKs it wraps. ──
  { id: "react-native", label: "React Native", family: "hybrid", cores: ["js", "cpp"], packages: ["media-cache-react-native"] },
  { id: "ionic", label: "Ionic / Capacitor", family: "hybrid", cores: ["js", "cpp"], packages: ["media-cache-capacitor"] },
  // ── Native (C++ core) ──
  // iOS installs MediaCacheKit (Swift API), which pins CMediaCache (the C
  // core binary pod) as a dependency. Android's AAR embeds the core.
  { id: "ios", label: "iOS", family: "native", cores: ["cpp"], packages: ["MediaCacheKit"] },
  { id: "android", label: "Android", family: "native", cores: ["cpp"], packages: ["media-cache-android"] },
  // Flutter has two INDEPENDENT installables (cache plugin + video player).
  {
    id: "flutter", label: "Flutter", family: "native", cores: ["cpp"],
    packages: ["media_cache", "media_cache_video_player"],
  },
  // Desktop app shell - grouped with the native targets in the picker even
  // though it runs the JS core (renderer = Chromium, main = Node). Last in
  // the group for that reason: everything above it is a C++-core target.
  { id: "electron", label: "Electron", family: "native", cores: ["js"], packages: ["media-cache"] },
];

export const DEFAULT_PLATFORM_ID = "react";

/**
 * What the navbar dropdown can select: a single platform, OR a whole family
 * ("All Web" / "All Hybrid" / "All Native" - superset view). A family
 * selection matches every target any of its member platforms would match,
 * and its top packages are the union of the members' top packages.
 */
export interface SelectionDef extends Omit<PlatformDef, "family"> {
  kind: "platform" | "family" | "all" | "multi";
  /** Absent on the "all" and "multi" selections (they can span families). */
  family?: Family;
  /** Family / all / multi selections: ids of the member platforms. */
  members?: string[];
}

export const FAMILY_SELECTIONS: SelectionDef[] = FAMILIES.map((family) => {
  const members = PLATFORMS.filter((p) => p.family === family.id);
  return {
    id: family.id,
    label: `All ${family.label}`,
    kind: "family" as const,
    family: family.id,
    cores: [...new Set(members.flatMap((p) => p.cores))],
    packages: [...new Set(members.flatMap((p) => p.packages))],
    members: members.map((p) => p.id),
  };
});

/** Everything at once: matches every target, tops = every platform's tops. */
export const ALL_SELECTION: SelectionDef = {
  id: "all",
  label: "All Platforms",
  kind: "all",
  cores: [...new Set(PLATFORMS.flatMap((p) => p.cores))],
  packages: [...new Set(PLATFORMS.flatMap((p) => p.packages))],
  members: PLATFORMS.map((p) => p.id),
};

export const SELECTIONS: SelectionDef[] = [
  ...PLATFORMS.map((p) => ({ ...p, kind: "platform" as const })),
  ...FAMILY_SELECTIONS,
  ALL_SELECTION,
];

const byId = new Map(SELECTIONS.map((s) => [s.id, s]));

export function getPlatform(id: string | null | undefined): SelectionDef | undefined {
  return id ? byId.get(id) : undefined;
}

/**
 * An ad-hoc multi-selection (navbar checkboxes): any mix of platform and
 * family ids. Behaves like a family selection - attrs, cores, and top
 * packages are the UNION of the members', so content relevant to ANY checked
 * platform is visible. Returns undefined when no id resolves.
 */
export function multiSelection(ids: string[]): SelectionDef | undefined {
  const resolved = ids.map((id) => byId.get(id)).filter((s): s is SelectionDef => !!s);
  if (resolved.length === 0) return undefined;
  if (resolved.length === 1) return resolved[0];
  // flatten family/all picks into their member platforms
  const members = [
    ...new Set(resolved.flatMap((s) => s.members ?? [s.id])),
  ];
  const memberDefs = members.map((id) => byId.get(id)!).filter(Boolean);
  const label =
    members.length <= 2
      ? memberDefs.map((m) => m.label).join(" + ")
      : `${members.length} platforms`;
  return {
    id: `multi:${members.join("+")}`,
    label,
    kind: "multi",
    cores: [...new Set(memberDefs.flatMap((m) => m.cores))],
    packages: [...new Set(memberDefs.flatMap((m) => m.packages))],
    members,
  };
}

/** The platform-facing package - navbar label + default `<Version>` target. */
export function primaryPackage(platform: SelectionDef): string {
  return platform.packages[0];
}

/**
 * The attribute set a selection expands to. Platform: its own id, its
 * family, its cores. Family: its id plus every member platform's id and
 * cores. "All": every platform, family, and core (superset selections show
 * all their members' content). `<PlatformSection>` / sidebar gates match by
 * intersection with this.
 */
export function expandSelection(selection: SelectionDef): Set<string> {
  const attrs = new Set<string>([selection.id, ...selection.cores]);
  if (selection.family) attrs.add(selection.family);
  for (const memberId of selection.members ?? []) {
    attrs.add(memberId);
    const memberFamily = byId.get(memberId)?.family;
    if (memberFamily) attrs.add(memberFamily);
  }
  return attrs;
}

/** Does a target list (platform/family/core ids) match the selection? */
export function matchesTargets(selection: SelectionDef, targets: string[]): boolean {
  const attrs = expandSelection(selection);
  return targets.some((t) => attrs.has(t));
}

/**
 * Tolerant dotted-version compare: numeric segment-wise, missing segments are
 * 0, non-numeric suffixes are ignored ("1.2.0-beta" -> [1,2,0]).
 * Returns <0, 0, >0 like a comparator.
 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string): number[] =>
    v.split(".").map((seg) => parseInt(seg, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Human label used by dropdowns and badges, e.g. "media-cache v1.2.0". */
export function packageVersionLabel(pkgId: string, version: string): string {
  return `${PACKAGES[pkgId]?.label ?? pkgId} v${version}`;
}

/** Selectable version strings of a package, newest first. */
export function versionsOf(pkgId: string): string[] {
  return PACKAGES[pkgId]?.releases.map((r) => r.version) ?? [];
}

export function getRelease(pkgId: string, version: string): PackageRelease | undefined {
  return PACKAGES[pkgId]?.releases.find((r) => r.version === version);
}

/** One node of a resolved (read-only) dependency tree. */
export interface DepNode {
  pkgId: string;
  version: string;
  children: DepNode[];
}

/**
 * The dependency tree pinned by `pkgId@version`, nested (e.g.
 * media-cache-react-native → MediaCacheKit → CMediaCache).
 */
export function dependencyTree(pkgId: string, version: string): DepNode[] {
  const deps = getRelease(pkgId, version)?.dependencies;
  if (!deps) return [];
  return Object.entries(deps).map(([depId, depVersion]) => ({
    pkgId: depId,
    version: depVersion,
    children: dependencyTree(depId, depVersion),
  }));
}

/**
 * The version of `targetPkgId` that `topPkgId@topVersion` resolves to -
 * the top package itself, or a (transitive) pinned dependency. Undefined
 * when the package isn't in the tree at all.
 */
export function resolveVersionIn(
  topPkgId: string,
  topVersion: string,
  targetPkgId: string,
): string | undefined {
  if (topPkgId === targetPkgId) return topVersion;
  const deps = getRelease(topPkgId, topVersion)?.dependencies;
  if (!deps) return undefined;
  if (deps[targetPkgId]) return deps[targetPkgId];
  for (const [depId, depVersion] of Object.entries(deps)) {
    const found = resolveVersionIn(depId, depVersion, targetPkgId);
    if (found) return found;
  }
  return undefined;
}
