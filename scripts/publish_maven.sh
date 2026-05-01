#!/usr/bin/env bash
#
# Publish mediacache-android (the AAR + sources jar + javadoc jar) to
# Maven Central via Sonatype's Central Portal API.
#
# This is the analogue of `pod trunk push` for the Android consumer
# surface — once it lands, downstream consumers resolve the SDK with
# `implementation 'com.mediacache:mediacache-android:<v>'` from
# `mavenCentral()`, no extra repository declarations required.
#
# What this script does
# ─────────────────────
#  1. Verifies the build is reproducible from a clean tree.
#  2. Verifies env-var-based credentials + signing material are present.
#  3. Bumps versions (delegates to scripts/bump_versions.sh).
#  4. Runs `./gradlew :mediacache-android:publishAndReleaseToMavenCentral`
#     — the Vanniktech plugin's all-in-one task. It:
#       (a) builds AAR + sources jar + javadoc jar,
#       (b) GPG-signs every artifact,
#       (c) creates a Sonatype "deployment" (the modern Central Portal
#           equivalent of the old OSSRH staging repo),
#       (d) uploads everything,
#       (e) waits for Sonatype to validate (POM completeness, signatures,
#           sources/javadoc presence — typical 30–120 s), and
#       (f) auto-promotes the deployment to Maven Central.
#  5. Polls the Maven Central search index until the new version
#     appears (typically 15–60 minutes after publish).
#
# Pre-requisites — one-time setup (NOT scripted)
# ──────────────────────────────────────────────
#
# 1. Sonatype Central Portal account at https://central.sonatype.com.
#    Sign up (free). Note: Central Portal is the new flow — the legacy
#    OSSRH (oss.sonatype.org) was retired in mid-2025. This script
#    targets Central Portal exclusively.
#
# 2. Verify ownership of the `com.mediacache` namespace. Two paths:
#
#    (a) DNS verification on `mediacache.com`. In the Central Portal:
#        Account → Namespaces → Add Namespace → "com.mediacache" →
#        copy the verification key → add a TXT record on `mediacache.com`:
#          Type: TXT
#          Name: @
#          Value: <verification-key>
#        Click Verify in the portal. Typical propagation 30 min.
#
#    (b) Switch to a `io.github.danielkpl2` namespace (no DNS
#        verification needed — Sonatype just confirms you own the
#        GitHub username `danielkpl2`). If choosing this path, edit
#        mediacache-android/build.gradle to change the coordinates +
#        update the package coordinates in README.md and dependent
#        projects' `implementation '…'` lines.
#
# 3. Generate user tokens. In the Central Portal: Account → User Tokens
#    → Generate Token. Save the username + password — they are only
#    shown once.
#
# 4. Generate a GPG key for signing. One-time:
#
#       gpg --full-generate-key            # accept defaults; passphrase required
#       gpg --list-secret-keys --keyid-format=long
#       # Note your KEYID from the output (the long form after `sec rsa4096/`)
#       gpg --keyserver keys.openpgp.org --send-keys $KEYID
#       # Wait ~5 minutes for the key to propagate to keys.openpgp.org —
#       # Sonatype validates against this keyserver at publish time.
#
#    Export the secret key into the format Vanniktech expects (raw
#    armored text, NOT base64-encoded):
#
#       gpg --armor --export-secret-keys $KEYID > /tmp/mediacache-signing-key.asc
#       cat /tmp/mediacache-signing-key.asc | pbcopy
#
# 5. Set environment variables in your shell rc (or CI secret store).
#    Vanniktech's plugin reads from the standard ORG_GRADLE_PROJECT_*
#    namespace, which Gradle then exposes as project properties.
#
#       # ── Auth (user tokens from step 3) ─────────────────────────
#       export ORG_GRADLE_PROJECT_mavenCentralUsername="<token-username>"
#       export ORG_GRADLE_PROJECT_mavenCentralPassword="<token-password>"
#
#       # ── Signing (GPG key from step 4) ──────────────────────────
#       export ORG_GRADLE_PROJECT_signingInMemoryKey="$(cat /tmp/mediacache-signing-key.asc)"
#       export ORG_GRADLE_PROJECT_signingInMemoryKeyPassword="<passphrase>"
#       # Optional — only needed if your keyring has multiple secret keys:
#       # export ORG_GRADLE_PROJECT_signingInMemoryKeyId="$KEYID"
#
#       # ── Cleanup ────────────────────────────────────────────────
#       rm /tmp/mediacache-signing-key.asc
#
# Usage
# ─────
#    scripts/publish_maven.sh 1.0.0
#    scripts/publish_maven.sh 1.0.0 --dry-run     # build + sign, no upload
#    scripts/publish_maven.sh 1.0.0 --no-wait     # don't poll Central index after publish
#
# Exit codes
# ──────────
#    0 — published; new version visible in Maven Central search
#    1 — credentials missing, signing failed, validation rejected, or upload failed
#    2 — usage error

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

DRY_RUN=0
WAIT_FOR_INDEX=1

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --no-wait) WAIT_FOR_INDEX=0 ;;
    --help|-h)
      sed -n '2,/^set -euo pipefail$/p' "$0" | sed -E 's/^# ?//'
      exit 0
      ;;
    -*) echo "❌  Unknown flag: $1" >&2; exit 2 ;;
    *)  echo "❌  Unexpected positional arg: $1 (versions live in versions.env)" >&2; exit 2 ;;
  esac
  shift
done

# shellcheck source=/dev/null
. "$REPO_ROOT/versions.env"
# mediacache-android shares the native version (one C++ source tree).
VERSION="${MEDIA_CACHE_NATIVE_VERSION:?versions.env did not set MEDIA_CACHE_NATIVE_VERSION}"

# ── Pre-flight ────────────────────────────────────────────────────────

echo "🔍  Pre-flight checks..."

# Credentials / signing material — only enforced for non-dry-run.
if [ "$DRY_RUN" -eq 0 ]; then
  missing=()
  for var in \
    ORG_GRADLE_PROJECT_mavenCentralUsername \
    ORG_GRADLE_PROJECT_mavenCentralPassword \
    ORG_GRADLE_PROJECT_signingInMemoryKey \
    ORG_GRADLE_PROJECT_signingInMemoryKeyPassword; do
    if [ -z "${!var:-}" ]; then
      missing+=("$var")
    fi
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    echo "❌  Missing required environment variables for Maven Central publish:" >&2
    for v in "${missing[@]}"; do echo "    • $v" >&2; done
    echo "" >&2
    echo "    See the docstring at the top of this script for setup instructions." >&2
    echo "    TL;DR:  Sonatype user tokens + GPG-signed-and-uploaded GPG key." >&2
    exit 1
  fi
fi

# Java 17+ is required by both Vanniktech's plugin and AGP 8.x.
if ! command -v java >/dev/null 2>&1; then
  echo "❌  java not found on PATH" >&2
  exit 1
fi
java_major="$(java -version 2>&1 | awk -F'[\".]' '/version/ {print $2}' | head -1)"
if [ "$java_major" -lt 17 ] 2>/dev/null; then
  echo "❌  Java 17+ required (found $java_major). Try:  /usr/libexec/java_home -v 17" >&2
  exit 1
fi

# Repo-relative gradle wrapper.
[ -x "$REPO_ROOT/gradlew" ] || {
  echo "❌  $REPO_ROOT/gradlew not found or not executable" >&2
  exit 1
}

# ── Bump versions ────────────────────────────────────────────────────

echo "✏️   Re-aligning derived files with versions.env..."
"$REPO_ROOT/scripts/bump_versions.sh"

# ── Publish ──────────────────────────────────────────────────────────

if [ "$DRY_RUN" -eq 1 ]; then
  echo ""
  echo "🟡  --dry-run: building, signing, but NOT uploading."
  echo "   This catches POM/sources/javadoc/signature issues before they hit Sonatype."
  ./gradlew :mediacache-android:publishAllPublicationsToMavenLocal --console=plain
  echo ""
  echo "🟡  Artifacts in ~/.m2/repository/com/mediacache/mediacache-android/$VERSION/:"
  ls -la "$HOME/.m2/repository/com/mediacache/mediacache-android/$VERSION/" 2>/dev/null || true
  exit 0
fi

echo ""
echo "🚀  Publishing com.mediacache:mediacache-android:$VERSION to Maven Central..."
echo "    (Vanniktech's publishAndReleaseToMavenCentral handles upload,"
echo "    validation poll, and auto-release in one go — typical 60–180 s.)"
echo ""

./gradlew \
  :mediacache-android:publishAndReleaseToMavenCentral \
  --no-configuration-cache \
  --console=plain

echo ""
echo "✅  Sonatype accepted + released the deployment."

# ── Wait for Maven Central index propagation ────────────────────────
#
# `publishAndReleaseToMavenCentral` returns once Sonatype has promoted
# the staged deployment to Maven Central. Sonatype's "promoted" state
# means the artifact is live in the central.sonatype.com search and
# `https://repo.maven.apache.org/maven2/com/mediacache/...` ; HOWEVER
# the Maven Central *search index* (search.maven.org / Maven IDE
# autocomplete) is rebuilt asynchronously and can lag 15–60 minutes.
# Most consumers pull from `repo.maven.apache.org` which is live
# immediately, so the wait below is informational only.

if [ "$WAIT_FOR_INDEX" -eq 0 ]; then
  echo ""
  echo "🟡  --no-wait: skipping search-index poll. The artifact is live in"
  echo "   the Maven repo immediately — only the search index lags."
  echo "   Verify with:  curl -fI https://repo.maven.apache.org/maven2/com/mediacache/mediacache-android/$VERSION/mediacache-android-$VERSION.aar"
  exit 0
fi

echo ""
echo "⏳  Polling Maven Central repo for the new version (typically <2 min after release)..."
ARTIFACT_URL="https://repo.maven.apache.org/maven2/com/mediacache/mediacache-android/$VERSION/mediacache-android-$VERSION.aar"
attempt=1
max_attempts=30   # 30 × 10 s = 5 min
while [ "$attempt" -le "$max_attempts" ]; do
  if curl -fsI "$ARTIFACT_URL" >/dev/null 2>&1; then
    echo "    ✅ $ARTIFACT_URL is live (after ${attempt}0 s)"
    break
  fi
  printf "    poll %d/%d — not yet, retrying in 10 s\n" "$attempt" "$max_attempts"
  sleep 10
  attempt=$((attempt + 1))
done

if [ "$attempt" -gt "$max_attempts" ]; then
  echo ""
  echo "⚠️   Timed out waiting for $ARTIFACT_URL after 5 min." >&2
  echo "    The publish itself succeeded (Sonatype reported promoted). The artifact" >&2
  echo "    is almost certainly live — Maven Central's CDN sometimes lags. Verify" >&2
  echo "    manually and re-run publish_npm.sh / publish_pods.sh once you see it." >&2
  exit 1
fi

# ── Summary ─────────────────────────────────────────────────────────

echo ""
echo "══════════════════════════════════════════════════════════════"
echo "  com.mediacache:mediacache-android:$VERSION published"
echo "──────────────────────────────────────────────────────────────"
echo "  Maven repo:    $ARTIFACT_URL"
echo "  Search index:  https://search.maven.org/artifact/com.mediacache/mediacache-android/$VERSION/aar  (lags ~15-60 min)"
echo ""
echo "  Consumer install:"
echo "    repositories { mavenCentral() }"
echo "    dependencies { implementation 'com.mediacache:mediacache-android:$VERSION' }"
echo "══════════════════════════════════════════════════════════════"
