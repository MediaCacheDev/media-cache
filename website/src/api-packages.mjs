/**
 * The publishable modules that have a generated API reference.
 *
 * One registry, four consumers: `scripts/gen-api.mjs` (which generator to run
 * and what to call it on the CLI), `website/sidebars.api.ts` (archive links),
 * the `/api` landing page, and the navbar Version dropdown (which package a
 * reference route belongs to, and where its other versions live).
 *
 * It exists because that mapping used to be written out three times - the
 * landing-page rows in gen-api.mjs, the archive links in sidebars.api.ts, and
 * the package ids in platforms.ts - with nothing keeping the copies in step.
 * Adding a package meant remembering all three.
 *
 * Plain `.mjs` rather than `.ts` so the Node scripts can import it directly;
 * the site's tsconfig has `allowJs`, so the JSDoc types below still flow into
 * the TypeScript consumers.
 *
 * GENERATOR-SPECIFIC configuration (TypeDoc entry points, source directories)
 * deliberately stays in gen-api.mjs - it has no business in a browser bundle.
 * The two are keyed by the same `id` and `gen-api --check` asserts they cover
 * exactly the same set.
 */

/**
 * @typedef {object} ApiPackage
 * @property {string} id
 *   Canonical name - the key in `platforms.ts` PACKAGES, and what you pass to
 *   `gen-api --only`. Deliberately the same vocabulary in both places so there
 *   is one set of names to learn.
 * @property {string} label       Display name, as published.
 * @property {string} registry    Where it is published.
 * @property {(version: string) => string} install
 *   The install line for a given version. A function because SwiftPM and Gradle
 *   embed the version in the snippet while npm and pub do not.
 * @property {"docs" | "archive"} kind
 *   `docs`    - Markdown generated into the `api` Docusaurus plugin: themed,
 *               searchable, a real SPA route.
 *   `archive` - static HTML from DocC/Dokka/dartdoc, served verbatim. Not a
 *               router route, so links to it need `pathname://`.
 * @property {string} route
 *   Path segment under `/api/`. Usually the package name; the archives and the
 *   C reference use a short language name instead.
 * @property {string} [entry]
 *   Archives only: the page within the archive that is its front door.
 * @property {boolean} [relativeAssets]
 *   Archives only: the generator emits RELATIVE links to its own stylesheets,
 *   scripts and pages, so the archive only renders correctly when the document
 *   URL ends in a slash.
 *
 *   That is not a safe assumption. `/api/kotlin` and `/api/kotlin/` are the same
 *   page to a reader but not to a browser: without the trailing slash the last
 *   segment is treated as a file, and every relative link resolves one level too
 *   high - `styles/main.css` becomes `/api/styles/main.css`. Static hosts paper
 *   over it by 301-ing to the slashed form; the Docusaurus dev server does not,
 *   so the archive renders unstyled with dead navigation.
 *
 *   `gen-api` fixes it at the source by injecting a `<base href>` into these
 *   archives, which pins relative resolution regardless of how the URL was
 *   spelled. DocC does not need it - it is given `--hosting-base-path`, so it
 *   emits absolute paths already.
 * @property {string[]} [archived]
 *   Older releases that have a reference of their own, under
 *   `/api/<route>/<version>/`. A release not listed here has none, and is read
 *   from the current reference: its URLs stay unversioned, and the page says
 *   which release it documents. Nothing generates archives yet, so no package
 *   lists any; build that before adding a version here.
 * @property {number} [position]  `docs` only: sidebar order.
 * @property {string} [blurb]     `docs` only: sidebar category description.
 * @property {string[]} aliases
 *   Other accepted `--only` spellings: the pre-registry generator ids, the
 *   language name, and the published coordinate where it differs from `id`.
 *   Matching is case-insensitive, so `mediacachekit` resolves too.
 */

/** @type {ApiPackage[]} */
export const API_PACKAGES = [
  {
    id: "media-cache",
    label: "media-cache",
    registry: "npm",
    install: () => "npm install media-cache",
    kind: "docs",
    route: "media-cache",
    position: 1,
    blurb: "The engine, the framework adapters, the service worker, HLS/DASH.",
    aliases: ["js-core", "core", "js"],
  },
  {
    id: "media-cache-react-native",
    label: "media-cache-react-native",
    registry: "npm",
    install: () => "npm install media-cache-react-native",
    kind: "docs",
    route: "media-cache-react-native",
    position: 2,
    blurb: "React Native binding backed by the C++ core.",
    aliases: ["js-react-native", "react-native", "rn"],
  },
  {
    id: "media-cache-capacitor",
    label: "media-cache-capacitor",
    registry: "npm",
    install: () => "npm install media-cache-capacitor",
    kind: "docs",
    route: "media-cache-capacitor",
    position: 3,
    blurb: "Capacitor plugin: the C++ core over the bridge, or the JS core in the WebView.",
    aliases: ["js-capacitor", "capacitor", "ionic"],
  },
  {
    id: "libmediacache",
    label: "libmediacache",
    registry: "source / xcframework",
    install: () => "add_subdirectory(cpp/libmediacache)",
    kind: "docs",
    route: "c",
    position: 4,
    blurb: "The C ABI and C++ core every native binding is built on.",
    aliases: ["c", "cpp", "native"],
  },
  {
    id: "MediaCacheKit",
    label: "MediaCacheKit",
    registry: "SwiftPM / CocoaPods",
    install: (v) => `.package(url: "…/media-cache", from: "${v}")`,
    kind: "archive",
    route: "swift",
    entry: "/documentation/mediacachekit",
    aliases: ["swift", "ios", "apple"],
  },
  {
    id: "media-cache-android",
    label: "dev.mediacache:media-cache",
    registry: "Maven Central",
    install: (v) => `implementation("dev.mediacache:media-cache:${v}")`,
    kind: "archive",
    route: "kotlin",
    entry: "/index.html",
    relativeAssets: true,
    aliases: ["kotlin", "android", "dev.mediacache:media-cache"],
  },
  {
    id: "media_cache",
    label: "media_cache",
    registry: "pub.dev",
    install: () => "flutter pub add media_cache",
    kind: "archive",
    route: "dart",
    entry: "/index.html",
    relativeAssets: true,
    aliases: ["dart", "flutter"],
  },
];

/** @type {Map<string, ApiPackage>} */
const BY_NAME = new Map();
for (const pkg of API_PACKAGES) {
  for (const name of [pkg.id, pkg.route, ...pkg.aliases]) {
    BY_NAME.set(name.toLowerCase(), pkg);
  }
}

/** Resolve any accepted spelling - id, route segment or alias - to a package. */
export function resolveApiPackage(name) {
  return BY_NAME.get(String(name).toLowerCase());
}

/** Look up by the `/api/<route>` path segment (exact, not aliased). */
export function apiPackageByRoute(route) {
  return API_PACKAGES.find((pkg) => pkg.route === route);
}

/**
 * Where a package's reference lives, as a site-absolute path.
 *
 * The version scheme is "latest unversioned, older versioned": the current
 * release keeps the short canonical URL it has always had, and archived
 * releases nest under it. So links written today keep working forever, and
 * nothing needs generating until a package has a second release.
 *
 * Only a release in `pkg.archived` gets a versioned path; any other is served
 * by the current reference.
 *
 * Returns a plain path. Callers that hand the result to Docusaurus - sidebar
 * `link` items, MDX links - must prefix an archive's path with `pathname://`
 * so it is loaded rather than treated as an SPA route.
 */
export function apiBasePath(pkg, version, latestVersion) {
  const versioned =
    version && latestVersion && version !== latestVersion && hasArchive(pkg, version);
  return `/api/${pkg.route}${versioned ? `/${version}` : ""}`;
}

/** Whether an older release has a reference of its own (see `archived`). */
export function hasArchive(pkg, version) {
  return (pkg.archived ?? []).includes(version);
}

/** The front door of a package's reference: its index page or archive entry. */
export function apiEntryPath(pkg, version, latestVersion) {
  const base = apiBasePath(pkg, version, latestVersion);
  return pkg.kind === "archive" ? `${base}${pkg.entry}` : `${base}/`;
}
