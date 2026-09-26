# shellcheck shell=bash
#
# Removing named packages from the local unpub registry - the half that both
# `publish_local_pub.sh` (force mode, before a same-version republish) and
# `clean_local_registries.sh` (the reset) need, written once.
#
# unpub splits its storage in two, so removing a package means touching both:
#
#   metadata   one document per package in MongoDB `dart_pub.packages`, keyed
#              on `name`, with every published version inside it.
#   tarballs   <name>-<version>.tar.gz on disk, in the directory unpub was
#              launched in (some versions use an `unpub-packages/` subdirectory,
#              so both are searched).
#
# Both callers used to reach for the whole collection - `db.packages.drop()`,
# and an `rm -rf` of the tarball directory. That works, and takes any other
# package you happen to host in the same registry with it. Deleting by name
# costs nothing extra and stops at our own boundary.
#
# Source it, then:
#
#   unpub_delete_names   <mongo-uri>   <name>...
#   unpub_delete_tarballs <storage-dir> <name>...
#
# Both are best-effort: a missing document, a missing tarball or a first-ever
# publish are all fine and quiet. `unpub_delete_names` returns 1 when no
# MongoDB client exists and 2 when the client could not run the delete (mongod
# down, bad URI). Either way the metadata is still there, and republishing at
# the same version will fail with "already exists".

# Two spaces suits `clean_local_registries.sh`; publish_local_pub.sh sets four.
UNPUB_LOG_PREFIX="${UNPUB_LOG_PREFIX:-  }"

# Package names are `[a-z0-9_]` by pub's own rules, so they need no quoting to
# be embedded in the JSON below - but only as long as that holds, and a name
# arriving from a manifest is not something this file controls.
_unpub_check_names() {
  local name
  for name in "$@"; do
    if ! [[ "$name" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]*$ ]]; then
      echo "${UNPUB_LOG_PREFIX}⚠️   refusing to build a query from the name '$name'" >&2
      return 1
    fi
  done
}

_unpub_names_json_array() {
  local out="" name
  for name in "$@"; do
    out="${out}${out:+,}\"$name\""
  done
  printf '[%s]' "$out"
}

# Deletes one document per name from `<db>.packages`, leaving every other
# document alone.
unpub_delete_names() {
  local uri="$1"
  shift
  [ "$#" -gt 0 ] || return 0
  _unpub_check_names "$@" || return 1

  local filter eval_js
  filter="{\"name\":{\"\$in\":$(_unpub_names_json_array "$@")}}"
  eval_js="db.packages.deleteMany($filter)"

  if command -v mongosh >/dev/null 2>&1; then
    echo "${UNPUB_LOG_PREFIX}🗄   mongosh: removing $# package(s) from unpub's metadata..."
    mongosh "$uri" --quiet --eval "$eval_js" >/dev/null 2>&1 || return 2
    return 0
  fi

  if command -v mongo >/dev/null 2>&1; then
    echo "${UNPUB_LOG_PREFIX}🗄   mongo (legacy shell): removing $# package(s) from unpub's metadata..."
    mongo "$uri" --quiet --eval "$eval_js" >/dev/null 2>&1 || return 2
    return 0
  fi

  # No shell, but mongodb-database-tools is the more common install, and
  # `--mode=delete --upsertFields=name` deletes the document matching each line
  # of the file below. It replaces an older fallback that imported an empty file
  # with `--drop`, i.e. dropped the collection. (The tools warn that a query
  # matching more than one document deletes only one; `name` is unique here.)
  if command -v mongoimport >/dev/null 2>&1; then
    echo "${UNPUB_LOG_PREFIX}🗄   mongoimport: removing $# package(s) from unpub's metadata (no mongosh on PATH)..."
    local names_file name
    names_file="$(mktemp -t unpub-names)"
    for name in "$@"; do
      printf '{"name":"%s"}\n' "$name" >> "$names_file"
    done
    local status=0
    mongoimport --uri "$uri" --collection packages \
      --mode delete --upsertFields name \
      --type json --file "$names_file" >/dev/null 2>&1 || status=2
    rm -f "$names_file"
    return "$status"
  fi

  return 1
}

# Deletes <name>-<version>.tar.gz for each name, at any version. The leading
# digit is what keeps `media_cache-1.0.0.tar.gz` in scope while leaving a
# `media_cache-fork-1.0.0.tar.gz` that belongs to someone else in place.
unpub_delete_tarballs() {
  local storage="$1"
  shift
  [ "$#" -gt 0 ] || return 0
  [ -d "$storage" ] || return 0

  local dir name tarball removed=0
  for dir in "$storage" "$storage/unpub-packages"; do
    [ -d "$dir" ] || continue
    for name in "$@"; do
      while IFS= read -r tarball; do
        [ -n "$tarball" ] || continue
        echo "${UNPUB_LOG_PREFIX}🎯  $(basename "$tarball")"
        rm -f "$tarball"
        removed=$((removed + 1))
      done < <(find "$dir" -maxdepth 1 -name "$name-[0-9]*.tar.gz" 2>/dev/null)
    done
  done

  UNPUB_TARBALLS_REMOVED="$removed"
}
