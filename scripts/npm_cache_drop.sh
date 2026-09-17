#!/usr/bin/env bash
#
# Drops npm's cached copies of the named packages, and only those.
#
# The local-install targets want this because a republish at the same version
# leaves npm holding a tarball for `media-cache@1.0.0` that is no longer the
# tarball Verdaccio would serve. They used to ask for it like this:
#
#   npm cache clean --force media-cache media-cache-react-native
#
# which does nothing at all. `npm cache clean [<key>]` takes *cacache keys* -
# `make-fetch-happen:request-cache:http://localhost:4873/media-cache` - not
# package names, so npm logged "Not Found: media-cache" (into a discarded
# stream, behind `|| true`) and moved on. The `--force` was inert too: it only
# applies when no key is given, which is the case that wipes the whole cache.
#
# So the operation is: list the keys, keep the ones that belong to the packages
# we were asked about, and delete those. Every other project's cached tarballs -
# 1500-odd keys on a typical machine - stay where they are, which is the
# difference between this and the `--force` spelling that would have worked.
#
#   scripts/npm_cache_drop.sh media-cache media-cache-react-native
#   scripts/npm_cache_drop.sh --dry-run media-cache
set -euo pipefail

DRY_RUN=0
PACKAGES=()
for arg in "$@"; do
  case "$arg" in
    --dry-run|-n) DRY_RUN=1 ;;
    -h|--help) sed -n '2,/^set -euo pipefail$/p' "$0" | sed -E 's/^# ?//' | sed '$d'; exit 0 ;;
    -*) echo "unknown flag: $arg" >&2; exit 2 ;;
    *) PACKAGES+=("$arg") ;;
  esac
done

if [ "${#PACKAGES[@]}" -eq 0 ]; then
  echo "usage: $(basename "$0") [--dry-run] <package-name>..." >&2
  exit 2
fi

# A key belongs to a package when the package name is the *whole* path segment
# that names it - `.../media-cache` and `.../media-cache/-/media-cache-1.0.0.tgz`
# are ours, `.../media-cache-fork` is not, and a substring test cannot tell them
# apart. `pacote:tarball:file:` keys name a path instead, so they match on a
# `<name>-<version>.tgz` filename, or on being inside this repo (the packs of
# js/core and friends that `make pack-*` produces).
keys="$(npm cache ls 2>/dev/null || true)"
if [ -z "$keys" ]; then
  echo "  ℹ️   npm's cache is empty or unreadable - nothing to drop"
  exit 0
fi

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

matched="$(printf '%s\n' "$keys" | PACKAGES_LIST="${PACKAGES[*]}" REPO_ROOT="$REPO_ROOT" node -e '
const names = process.env.PACKAGES_LIST.split(" ").filter(Boolean);
const repoRoot = process.env.REPO_ROOT;
const input = require("fs").readFileSync(0, "utf8").split("\n").filter(Boolean);

const isOurs = (key) => {
  const registryMatch = key.match(/^make-fetch-happen:request-cache:(.+)$/);
  if (registryMatch) {
    let path;
    try {
      path = new URL(registryMatch[1]).pathname.replace(/^\//, "");
    } catch {
      return false;
    }
    // `<name>` for the packument, `<name>/-/<file>.tgz` for a tarball. Scoped
    // names keep their `@scope/` prefix, encoded or not.
    const pkg = decodeURIComponent(path.split("/-/")[0]);
    return names.includes(pkg);
  }

  const fileMatch = key.match(/^pacote:tarball:file:(.+)$/);
  if (fileMatch) {
    const target = fileMatch[1];
    // A pack of one of our own source directories, e.g. `js/core`.
    if (target.startsWith(repoRoot + "/")) return true;
    const base = target.split("/").pop() ?? "";
    return names.some((name) => base.startsWith(name + "-") && base.endsWith(".tgz"));
  }

  return false;
};

process.stdout.write(input.filter(isOurs).join("\n"));
')"

if [ -z "$matched" ]; then
  echo "  ℹ️   nothing cached for ${PACKAGES[*]}"
  exit 0
fi

count=0
while IFS= read -r key; do
  [ -n "$key" ] || continue
  if [ "$DRY_RUN" = "1" ]; then
    echo "    would drop $key"
  else
    # One key per call: npm's loop `break`s on the first key it cannot find, so
    # batching would silently skip the rest.
    npm cache clean "$key" >/dev/null 2>&1 || true
  fi
  count=$((count + 1))
done <<< "$matched"

total="$(printf '%s\n' "$keys" | grep -c . || true)"
if [ "$DRY_RUN" = "1" ]; then
  echo "  ℹ️   dry run: $count of $total npm cache keys would be dropped"
else
  echo "  🧹  dropped $count of $total npm cache keys (${PACKAGES[*]})"
fi
