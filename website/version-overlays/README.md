# Version overlays

The repo README always documents the **latest** release and carries no
version tags. When a release changes documented behavior, the release PR adds
an overlay here and `scripts/sync-docs.mjs` merges it into the generated page
as `<Version since>` (current README text) / `<Version until>` (the archived
fragment) branches.

One JSON file per gated fragment:

```json
{
  "page": "core-concepts/ttl-and-cache-headers",
  "anchor": "header-behavior-server-driven-mode",
  "since": "1.2.0",
  "pkg": "media-cache",
  "previous": "The old fragment text, extracted from git at the previous release tag.\n"
}
```

- `page` - generated file path without extension (see `docs-map.json`).
- `anchor` - the heading's page-local anchor; the fragment spans from that
  heading to the next heading of the same or higher level.
- `since` - first version the current README text applies to; the archived
  text renders for older selections.
- `pkg` - optional package pin; defaults to the selected platform's primary
  package.
- `match` - optional: gate one paragraph instead of the whole section, the one
  under `anchor` that starts with this text. `previous` is then optional too:
  leave it out when older versions simply don't have the paragraph.

```json
{
  "page": "video/hls-dash-streaming",
  "anchor": "mobile-native-support",
  "match": "When you're done with an Android player",
  "since": "1.0.1"
}
```
- Delete the overlay to retire the old variant once the version drops out of
  support.

Gate only behavior/breaking changes - plain doc improvements apply to all
versions and need no overlay. Most releases produce none.
