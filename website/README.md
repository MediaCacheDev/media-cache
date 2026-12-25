# MediaCache Documentation Site

Docusaurus 3 site. The **repository README is the canonical source** - every
page under `docs/` is generated from it by `scripts/sync-docs.mjs` and carries
a banner saying so. Never hand-edit generated pages: edit the README (or
`docs-map.json` for structure/gates) and re-run the sync. Hand-written
site-only pages without the banner coexist and are never touched.

## Commands

```bash
npm install          # once
npm run sync         # regenerate docs/ from ../README.md + docs-map.json
npm run sync:check   # CI guard - fails if docs/ is out of date with the README
npm start            # dev server on http://localhost:3000
npm run build        # production build into build/ (fails on broken links)
npm run serve        # serve the production build locally
npm run typecheck    # tsc over the theme/component code
```

Smoke tests (tab gating, sidebar filtering, the `?platform=` round trip, and the
playground actually playing a video) run against a **served production build**,
not the dev server. From the repo root:

```bash
make docs-smoke            # builds must exist already - see below
make docs docs-smoke       # clean checkout: build the site first
DOCS_SMOKE_PORT=4001 make docs-smoke   # if 3777 is taken
```

The target serves `build/` and tears the server down on its way out, including
when an assertion fails. It deliberately does not build for you: the build needs
`gen-api` and its toolchains, and rebuilding here would hide which step broke.
To drive the script directly against something already running, point it at a
base URL: `DOCS_SMOKE_BASE=http://localhost:3000 node scripts/docs-smoke.mjs`.

## README → docs sync

`docs-map.json` maps README H2 sections to pages (route, sidebar order,
optional page gates) and defines the tab-label → platform-value map. The
README carries invisible HTML-comment markers the script understands:

| Marker | Effect |
|---|---|
| `<!-- docs:skip -->` … `<!-- docs:/skip -->` | dropped (README-only matter: TOC, pitch) |
| `<!-- docs:platforms ios android -->` … `<!-- docs:/platforms -->` | wrapped in `<PlatformSection>` |
| `<!-- docs:tabs -->` … `<!-- docs:/tabs -->` | run of platform-suffixed H3s → `<PlatformTabs>` |
| `<!-- docs:tabs fences -->` … `<!-- docs:/tabs -->` | run of code fences (labelled by first-line comment) → `<PlatformTabs>` |
| ` ```bash npm2yarn ` fence | plain bash block on GitHub; on the site the `@docusaurus/remark-plugin-npm2yarn` plugin turns it into synced npm / yarn / pnpm / bun tabs |

Intra-README anchors are rewritten to cross-page routes; repo-relative file
links point at the GitHub tree. Marker-free pages are emitted as verbatim
`.md`; pages using components become `.mdx` with conservative `<`/`{`
escaping outside code.

Version gates never live in the README (it always documents the latest
release): confirmed behavior changes land as sidecar overlays in
`version-overlays/*.json` (`{page, anchor, match?, since, pkg?, previous?}`),
which the sync script merges into `<Version since/until>` branches at
generation time. `match` narrows the gate from the section to one paragraph.

## Architecture - ONE docs instance, platform + version as dimensions

There is a single doc tree (`docs/`, served at `/docs`). Platform and version
are **content dimensions** selected globally in the navbar, not separate doc
trees - every page is visible for every platform; only marked fragments and
explicitly gated pages adapt to the selection. (This replaced an earlier
one-docs-instance-per-platform setup where the sidebar hid the other six
platforms entirely.)

### Platform taxonomy (3 granularities, 1 selection)

Defined in [`src/platforms.ts`](src/platforms.ts):

| Level | Values | Notes |
|---|---|---|
| all | `all` | "All Platforms" - matches every target; tops = every platform's top packages |
| family | `web`, `hybrid`, `native` | dropdown group headers, ALSO selectable ("All Web" superset view: matches every member platform's targets, tops = union of member tops) |
| platform | `react`, `vue`, `angular`, `svelte`, `solid`, `preact`, `vanilla`, `electron`, `react-native`, `ionic`, `ios`, `android`, `flutter`, `desktop` | what the user typically picks |
| core | `js`, `cpp` | derived; hybrid platforms carry both |

The selection expands to `{platform, family, ...cores}` and content can
target ANY of those ids - `platforms="cpp"` matches everything running the
C++ core (native platforms + React Native / Ionic), `platforms="native"`
matches only the native family.

### Versioning (per publishable package)

Versions attach to packages, not platforms (`PACKAGES` in
`src/platforms.ts`, mirroring the repo-root `versions.env` with the native
lockstep split per package). Users only choose versions of a platform's
TOP-LEVEL package(s) (`PlatformDef.packages` - usually one; Flutter has two
independent installables; family selections union their members' tops). Each
`PackageRelease` pins exact `dependencies` versions - installing
`media-cache-react-native@1.2.0` gets you the `media-cache` /
`media-cache-android` / `MediaCacheKit` (→ `CMediaCache`) versions that
release declared, with no user choice. The navbar Versions dropdown is
always visible: selectable versions per top package plus an expandable
READ-ONLY dependency tree for the selected release. `<Version>` gates
compare against the primary top package by default; `pkg="…"` pins any
package - non-top packages resolve through the selected release's dependency
tree (absent from the tree = gate fails). The newest release of each package
comes from `versions.env`; at each release, add the superseded one below it
by hand, with the dependencies it pinned. The selection is stored only when a
reader picks an older release, so the default moves on with each release.

On `/api/**`, a release gets its own reference only if the package lists it
in `archived` (`src/api-packages.mjs`). Nothing generates archives yet, so an
older release is read from the current reference, and a note above the page
says so.

### Authoring vocabulary (registered globally, no imports needed)

```mdx
<PlatformSection platforms="react-native flutter"> … </PlatformSection>
<PlatformSection platforms="cpp">           targets a core
<PlatformSection platforms="native">        targets a family

<Version since="1.2"> new API … </Version>
<Version until="1.2"> legacy … </Version>
<Version since="1.2" pkg="media-cache">     pin a specific package

<PlatformTabs>                               Tabs synced with the navbar
  <TabItem value="react" label="React"> … </TabItem>
</PlatformTabs>
```

Whole-page gating (menu item appears only when the gate passes; the URL
always resolves) via front matter:

```yaml
sidebar_custom_props:
  since: "1.2"          # and/or: until, platforms: ["ios"], pkg
```

### How the sync works

- Selected platform lives in the storage slot `docusaurus.tab.platform` -
  the SAME slot `<Tabs groupId="platform">` uses, so navbar dropdown,
  in-article tabs, and conditional blocks stay in sync automatically.
- Version selections live in `mediacache.version.<pkg>` slots.
- `?platform=<id>` URL param overrides the selection on navigation (used by
  the homepage platform cards and the footer links).
- Hidden variants stay in the DOM with the `hidden` attribute (same approach
  as Tabs), so search indexing and anchors keep working.

### Key files

| File | Role |
|---|---|
| `src/platforms.ts` | taxonomy + package/version registry |
| `src/lib/platform-context.tsx` | global selection provider + hooks |
| `src/lib/gates.ts` | gate evaluation shared by components and sidebar |
| `src/components/PlatformSection.tsx`, `Version.tsx`, `PlatformTabs.tsx` | conditional-content vocabulary |
| `src/components/navbar/*` | custom navbar dropdowns |
| `src/theme/Root.tsx` | mounts the provider |
| `src/theme/MDXComponents.tsx` | global MDX registration |
| `src/theme/NavbarItem/ComponentTypes.tsx` | registers `custom-platformDropdown` / `custom-versionDropdown` |
| `src/theme/DocSidebarItem/index.tsx` | sidebar item gating via `sidebar_custom_props` |

## Content

`docs/` is generated from the repository README by
`scripts/sync-docs.mjs` - a single manifest-owned tree, with platform
grouping taken from the README's `(React Native)`-style heading
convention and its `<!-- docs:platforms … -->` comment markers. Run
`node scripts/sync-docs.mjs --check` to fail on drift; it is wired into
`make docs`.

The hand-written pages that used to sit under `docs/docs-toolkit/` and
prove the gating framework in isolation are gone: the real doc set now
exercises the same vocabulary on every page, and `scripts/docs-smoke.mjs`
asserts against those rather than against fixtures.

## API references (later phase - fully scriptable)

Reserved route namespace: `/api/<platform>`. One generator per ecosystem
(typedoc, Doxygen+Moxygen, Dokka, DocC), wrapped in a single script so CI
runs `gen-api && build`. Doc comments in the sources are the reference
content.

## Deployment

The site is served by GitHub Pages at **https://mediacache.dev** from the
`MediaCacheDev/media-cache` repo. `static/CNAME` carries the custom domain
(Docusaurus copies `static/` verbatim, so it lands at the root of the
build where Pages looks for it), and `url` / `baseUrl` in
`docusaurus.config.ts` match it - `organizationName` and `projectName`
have to agree with the repo path or the Pages URL comes out wrong.

Publishing is deliberately manual: run `make docs` (sync-docs + gen-api +
build) locally and push the result. Nothing deploys on a merge.

CI never publishes either. `guards.yml` is `workflow_dispatch`-only and
its `docs` job exists to *check* rather than ship: `npm run sync:check`
fails on README drift, and `npm run build` doubles as the repo's only
broken-link check, since `onBrokenLinks` / `onBrokenMarkdownLinks` are set
to `throw`. Its `build/` is gitignored and discarded with the runner.
