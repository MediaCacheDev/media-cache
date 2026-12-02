# shellcheck shell=bash
# Releases are built and published from a maintainer's machine, never from CI:
# the packages, the GitHub Release and the website. Registry credentials live
# only on that machine, and the API reference needs toolchains (Xcode for DocC
# among them) that a CI runner may lack without failing.
#
# Source this and call `dev_machine_only "<what>"` before anything that
# publishes to a public registry or host. Local registries (Verdaccio, unpub)
# are fine anywhere; callers skip the check for them.
dev_machine_only() {
  if [ -n "${CI:-}" ] || [ -n "${GITHUB_ACTIONS:-}" ]; then
    echo "❌  $1 is published from a maintainer's machine, not from CI (CI or GITHUB_ACTIONS is set)." >&2
    exit 1
  fi
}
