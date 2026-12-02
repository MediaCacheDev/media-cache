#!/usr/bin/env bash
#
# Build the website with every language's API reference, and publish it to
# mediacache.dev: an S3 bucket behind CloudFront, both created by the
# CloudFormation stack in infra/website.yaml (`make website-infra`).
#
# Runs on a maintainer's machine only (scripts/lib/dev_machine_only.sh): the
# reference needs TypeDoc, Doxygen, DocC (Xcode), Dokka and dartdoc (Flutter),
# and a build missing one of them must fail rather than ship without it.
#
# What it does
# ────────────
#  1. Refuses to run in CI, or from a working tree with uncommitted changes:
#     the site should match a commit.
#  2. Checks the site's version map against versions.env, then builds:
#     README → docs sync, `gen-api --all` (which also fails on a published
#     subpath with no docs), Docusaurus, then the Playwright smoke test over
#     the build (`make docs docs-smoke`).
#  3. Uploads to the bucket named in the stack's outputs. Files under
#     assets/ have content hashes in their names and are cached for a year;
#     everything else is `no-cache`, so a new deploy shows at once. Files no
#     longer in the build are deleted last, after the pages that used them
#     have been replaced.
#  4. Invalidates the CloudFront cache.
#
# Usage
# ─────
#    scripts/publish_website.sh               # build and publish
#    scripts/publish_website.sh --dry-run     # build, then show what would upload
#    scripts/publish_website.sh --no-build    # publish the existing website/build
#
# Environment
# ───────────
#    AWS_PROFILE          the AWS CLI profile to use (default: the CLI's default)
#    WEBSITE_STACK        CloudFormation stack name (default: mediacache-website)
#    WEBSITE_REGION       the stack's region (default: eu-west-2)
#    FLUTTER_ROOT         a Flutter SDK, for dartdoc, if `flutter` isn't on PATH

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=lib/dev_machine_only.sh
. "$REPO_ROOT/scripts/lib/dev_machine_only.sh"
dev_machine_only "The website"

DRY_RUN=0
BUILD=1
STACK="${WEBSITE_STACK:-mediacache-website}"
REGION="${WEBSITE_REGION:-eu-west-2}"
BUILD_DIR="website/build"

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run)  DRY_RUN=1 ;;
    --no-build) BUILD=0 ;;
    --help|-h)
      sed -n '2,/^set -euo pipefail$/p' "$0" | sed -E 's/^# ?//'
      exit 0
      ;;
    *) echo "❌  Unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

# ── Pre-flight ────────────────────────────────────────────────────────

command -v aws >/dev/null 2>&1 || { echo "❌  aws CLI not found: brew install awscli" >&2; exit 1; }
if ! aws sts get-caller-identity >/dev/null 2>&1; then
  echo "❌  Not signed in to AWS. Run:  aws login${AWS_PROFILE:+ --profile $AWS_PROFILE}" >&2
  exit 1
fi

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "❌  Uncommitted changes. Commit first, so the site matches a commit:" >&2
  git status --short --untracked-files=no >&2
  exit 1
fi
COMMIT="$(git rev-parse --short HEAD)"

output() {
  aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}
BUCKET="$(output BucketName)" || { echo "❌  No stack $STACK in $REGION - run \`make website-infra\`" >&2; exit 1; }
DISTRIBUTION="$(output DistributionId)"
[ -n "$BUCKET" ] && [ "$BUCKET" != "None" ] || { echo "❌  Stack $STACK has no BucketName output" >&2; exit 1; }

# ── Build ─────────────────────────────────────────────────────────────

if [ "$BUILD" -eq 1 ]; then
  if ! command -v flutter >/dev/null 2>&1 && [ -n "${FLUTTER_ROOT:-}" ]; then
    export PATH="$FLUTTER_ROOT/bin:$PATH"
  fi
  echo "🔨  Building the website at $COMMIT, with every API reference..."
  make check-web-versions
  make docs GEN_API_ARGS=--all
  make docs-smoke
fi
[ -f "$BUILD_DIR/index.html" ] || { echo "❌  No build in $BUILD_DIR" >&2; exit 1; }

# ── Upload ────────────────────────────────────────────────────────────

SYNC=(aws s3 sync "$BUILD_DIR" "s3://$BUCKET" --only-show-errors)
[ "$DRY_RUN" -eq 1 ] && SYNC=(aws s3 sync "$BUILD_DIR" "s3://$BUCKET" --dryrun)

echo "⬆️   Uploading $BUILD_DIR to s3://$BUCKET..."
"${SYNC[@]}" --exclude '*' --include 'assets/*' \
  --cache-control 'public, max-age=31536000, immutable'
"${SYNC[@]}" --exclude 'assets/*' --cache-control 'no-cache'
"${SYNC[@]}" --delete

if [ "$DRY_RUN" -eq 1 ]; then
  echo "🟡  --dry-run: nothing uploaded."
  exit 0
fi

echo "🧹  Invalidating CloudFront distribution $DISTRIBUTION..."
aws cloudfront create-invalidation --distribution-id "$DISTRIBUTION" --paths '/*' \
  --query 'Invalidation.Id' --output text

echo "✅  mediacache.dev published from $COMMIT."
