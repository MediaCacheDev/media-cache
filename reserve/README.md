# `reserve/` — package-name reservations

Tooling to reserve every publishable MediaCache name across all four registries
before the real `1.0.0` launch. Nothing here is part of a normal build; it's a
one-time land-grab. **All publish steps are gated behind `CONFIRM=1` — the
scripts dry-run by default.**

## Status

| Registry            | State                                                                 |
|---------------------|-----------------------------------------------------------------------|
| **npm**             | ✅ reserved — all 3 live at `0.0.1`                                    |
| **pub.dev**         | ✅ reserved — all 4 live at `0.0.1` under the `mediacache.dev` publisher |
| **Maven Central**   | ⏳ namespace `dev.mediacache` verification submitted (DNS TXT propagated) |
| **CocoaPods trunk** | ⛔ **deferred** — blocked by the private repo (see below); do at launch |

**CocoaPods is deferred on purpose.** `pod trunk push` validates the podspec's
`source` git tag by cloning it publicly, so it requires (a) the repo to be
**public**, (b) a pushed `reserve-v0.0.1` tag containing
`reserve/cocoapods/Placeholder/` + `LICENSE`, and (c) a one-time
`pod trunk register`. The repo (`danielkpl2/media-cache`) is currently private
and pre-launch, and the five pod names are low squat-risk, so we reserve them
when the repo goes public (ideally already at `MediaCacheDev`). Everything
needed is already scaffolded in `cocoapods/` — at that point just: push the tag,
`pod trunk register dev@mediacache.dev 'MediaCache'`, then
`CONFIRM=1 ./cocoapods/publish-pods.sh`.

Canonical identity (used in every stub):
- Website / homepage: **https://mediacache.dev**
- Source repo: **https://github.com/MediaCacheDev/media-cache**
  (GitHub 301-redirects the current `danielkpl2/media-cache` after the org move,
  so pointing at the final URL now is safe.)
- Register every registry **account under `dev@mediacache.dev`**, not a personal
  address — ownership then survives the repo move and sits with the org.

## What gets reserved

| Registry            | Names                                                                                                   | Method                                  | Manual step |
|---------------------|---------------------------------------------------------------------------------------------------------|-----------------------------------------|-------------|
| **npm**             | `media-cache`, `media-cache-react-native`, `media-cache-capacitor`                                      | publish `0.0.1` stubs                   | `npm login` (or `NPM_TOKEN`) |
| **pub.dev**         | `media_cache`, `media_cache_video_player`, `media_cache_video_player_android`, `…_avfoundation`         | publish `0.0.1` stubs                   | Google OAuth (or pub token) + verified publisher `mediacache.dev` |
| **Maven Central**   | namespace `dev.mediacache` (⇒ `dev.mediacache:media-cache` + all future artifacts)                      | **DNS TXT namespace verification**      | Central Portal + one DNS record |
| **CocoaPods trunk** | `CMediaCache`, `MediaCacheKit`, `media-cache-react-native`, `MediaCacheCapacitor`, `media_cache`        | `pod trunk push` `0.0.1` podspecs       | `pod trunk register` (email click) + a git tag |

`libmediacache` (the C++ core) has no package registry — it ships via GitHub
Releases, so the repo name itself is its reservation. Nothing to do here.

### SwiftPM (and Carthage) need no reservation

CocoaPods is the **only** iOS channel with a reservable name. SwiftPM has no
central registry: package identity is the **git URL**
(`https://github.com/MediaCacheDev/media-cache`), and the product names in
`Package.swift` (`MediaCacheKit`, `CMediaCache`) only need to be unique within a
consumer's dependency graph. Owning the GitHub org/repo *is* the reservation.
Carthage is likewise git + GitHub Releases based. Two adjacent non-registries:
the Swift Package Registry spec (SE-0292) has no dominant public instance, and
the Swift Package Index is a discovery site (submit the repo URL at launch — no
name claim).

Both SwiftPM and CocoaPods do require the repo to be **public** at launch —
SwiftPM resolves the git URL and downloads the `.binaryTarget` xcframework zips
from GitHub Releases. Cut the `v1.0.0` release from `MediaCacheDev` directly and
update the `.package(url:)` example at the top of `Package.swift`.

### Why there are no separate names for the RN/Flutter/Capacitor native modules

The per-platform native modules ride *inside* their parent package and are
compiled from source in the consuming app — they have **no independent registry
identity**:

- **Android modules** (`dev.mediacache.reactnative`, `dev.mediacache.capacitor`,
  `dev.mediacache.flutter`) are `com.android.library` builds with **no
  `maven-publish`**. They're built from source via autolinking / the pub/npm
  package and each just `implementation`s the one published AAR
  `dev.mediacache:media-cache`. Those strings are **Android namespaces**
  (Java package + `R` class), a build-time uniqueness concern only — nothing to
  reserve.
- **iOS pods** for RN/Capacitor/Flutter (`media-cache-react-native`,
  `MediaCacheCapacitor`, `media_cache`, `media_cache_video_player_avfoundation`)
  are resolved **path-locally** from the podspec bundled in `node_modules` / the
  pub package by autolinking — **not** from the CocoaPods trunk registry. Trunk
  reservation is therefore **optional/defensive** (squat-protection +
  discoverability). We reserve the three that `scripts/publish_pods.sh` also
  pushes; `…_avfoundation` is intentionally omitted to match that script.

So the only names needing a registry are the **parent packages** (npm + pub.dev),
the **one AAR** (Maven namespace), and the **two shipped core pods**
(`CMediaCache` / `MediaCacheKit`). Everything else is namespaces, not names.

## Order of operations (recommended)

1. **Maven** first — it's just DNS + a portal click and reserves the most
   (whole namespace). See [`maven/README.md`](maven/README.md).
2. **npm** — fastest publish. `cd npm && ./publish-npm.sh` (dry run), then
   `CONFIRM=1 ./publish-npm.sh`.
3. **pub.dev** — create the `mediacache.dev` verified publisher, then
   `cd pub && ./publish-pub.sh` → `CONFIRM=1 ./publish-pub.sh`.
4. **CocoaPods** — register trunk (email click), push a `reserve-v0.0.1` git
   tag, then `cd cocoapods && ./publish-pods.sh` → `CONFIRM=1 …`. Do this after
   the repo is at `MediaCacheDev`, or set `MC_GIT_URL` to the current remote.

Or run everything in dry-run at once from here:

```bash
./reserve-all.sh          # dry-run every ecosystem + print the manual steps
```

## Irreversibility

- **npm / pub.dev**: a published name+version can be deprecated / retracted /
  discontinued but **not truly deleted or re-registered**. `0.0.1` sits below the
  intended launch versions (`1.0.0` / `2.0.0` / `0.1.0`), so real releases
  supersede the stubs cleanly.
- **CocoaPods**: pushing claims the name on trunk under your account.
- **Maven**: namespace verification is reversible (you can remove it); no
  artifact is published.

## Scriptable vs. manual, in one line

Fully scriptable once authenticated: **npm** (token), **pub.dev** (token),
**CocoaPods** (after the one email confirmation), **Maven publish**. Genuinely
manual, one-time: **Maven namespace DNS record**, **CocoaPods trunk email
confirmation**, **pub.dev verified-publisher domain verification**.
