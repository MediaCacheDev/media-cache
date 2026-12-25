/**
 * Typed view of the API package registry, plus the routing rules for versioned
 * reference pages.
 *
 * The registry itself is `../api-packages.mjs` - plain JavaScript so
 * `scripts/gen-api.mjs` can import it too. This module is the site's door onto
 * it: it pins the loose `string` ids to real package ids, and owns the
 * URL⇄package⇄version translation the navbar dropdown needs.
 *
 * Deliberately React-free. `sidebars.api.ts` imports it from the Node side of
 * the build, so nothing here may reach for a hook or the DOM.
 *
 * ── The version scheme ──────────────────────────────────────────────────────
 *
 * Latest is unversioned, older releases nest under it:
 *
 *   /api/media-cache/classes/MediaCache          current release
 *   /api/media-cache/1.0.0/classes/MediaCache    archived release
 *
 * So a link written today keeps working forever and keeps pointing at current
 * documentation, and nothing needs generating until a package has a second
 * release.
 *
 * Only releases listed in a package's `archived` get a versioned path. Any
 * other older release is read from the current reference, which says so.
 *
 * Versions are per package (the native SDKs move in lockstep, the JS packages
 * don't), so there is no site-wide version segment that could mean anything -
 * the package always comes first in the path, and the version qualifies it.
 */

import {
  API_PACKAGES as RAW_PACKAGES,
  apiBasePath,
  apiEntryPath,
  apiPackageByRoute,
  hasArchive,
  resolveApiPackage,
} from "../api-packages.mjs";
import { CURRENT_VERSIONS, type PublishedPackageId } from "../versions.generated";
import { versionsOf } from "../platforms";

export interface ApiPackage {
  /** Also the key into `PACKAGES` in platforms.ts, and the `gen-api --only` name. */
  id: PublishedPackageId;
  label: string;
  registry: string;
  install: (version: string) => string;
  /** `docs` = generated into the site; `archive` = static HTML served verbatim. */
  kind: "docs" | "archive";
  /** Path segment under `/api/`. */
  route: string;
  /** Archives only: the page within the archive that is its front door. */
  entry?: string;
  /** Older releases with a reference of their own. */
  archived?: string[];
  position?: number;
  blurb?: string;
  aliases: string[];
}

export const API_PACKAGES = RAW_PACKAGES as ApiPackage[];

/** Route base for the `api` docs plugin, without a trailing slash. */
const API_ROUTE_BASE = "/api";

/** The current release of a package - what an unversioned route serves. */
export function latestApiVersion(pkgId: PublishedPackageId): string {
  return CURRENT_VERSIONS[pkgId];
}

/**
 * Whether `version` has a reference of its own: the latest, or an archived
 * release. Any other release of the package is read from the latest reference.
 */
export function hasOwnReference(pkg: ApiPackage, version: string): boolean {
  return version === latestApiVersion(pkg.id) || hasArchive(pkg, version);
}

/** Is this pathname inside the generated API reference? */
export function isApiPath(pathname: string): boolean {
  return pathname === API_ROUTE_BASE || pathname.startsWith(`${API_ROUTE_BASE}/`);
}

export interface ApiLocation {
  pkg: ApiPackage;
  /** The release this URL addresses - the latest when the path carries none. */
  version: string;
  /** Whether the version was spelled out in the path. */
  pinned: boolean;
  /** Everything after the package (and version), e.g. `classes/MediaCache`. */
  rest: string;
}

/**
 * Which package and version a reference URL addresses, or undefined off the
 * reference entirely (including `/api` itself, which is the index of all of
 * them and belongs to no single package).
 *
 * A path segment only counts as a version when it is one this package actually
 * released and that has a reference of its own. That keeps a symbol directory
 * that happens to look like a version from being mistaken for one, and means an
 * invented version in a URL degrades to "latest, with a nonsense sub-path"
 * rather than a confidently wrong package/version pair.
 */
export function apiLocation(pathname: string): ApiLocation | undefined {
  if (!isApiPath(pathname)) return undefined;
  const segments = pathname
    .slice(API_ROUTE_BASE.length)
    .split("/")
    .filter(Boolean);
  if (segments.length === 0) return undefined;

  const pkg = apiPackageByRoute(segments[0]) as ApiPackage | undefined;
  if (!pkg) return undefined;

  const [maybeVersion, ...tail] = segments.slice(1);
  const pinned =
    !!maybeVersion &&
    versionsOf(pkg.id).includes(maybeVersion) &&
    hasOwnReference(pkg, maybeVersion);
  return {
    pkg,
    version: pinned ? maybeVersion : latestApiVersion(pkg.id),
    pinned,
    rest: (pinned ? tail : segments.slice(1)).join("/"),
  };
}

/** The front door of a package's reference at a given version. */
export function apiEntryHref(pkg: ApiPackage, version: string): string {
  return apiEntryPath(pkg, version, latestApiVersion(pkg.id));
}

/**
 * The same page, at a different version.
 *
 * Archives keep their entry page: DocC and Dokka bake their own internal
 * routing and there is no reliable way to map a deep link across versions of
 * them from here.
 */
export function apiHrefAtVersion(location: ApiLocation, version: string): string {
  const { pkg, rest } = location;
  if (pkg.kind === "archive" || !rest) return apiEntryHref(pkg, version);
  return `${apiBasePath(pkg, version, latestApiVersion(pkg.id))}/${rest}`;
}

export { apiBasePath, apiEntryPath, apiPackageByRoute, hasArchive, resolveApiPackage };
