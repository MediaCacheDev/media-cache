#!/usr/bin/env bash
# verify_rn_standalone.sh - prove media-cache-react-native installs without the JS core.
#
# The binding declares `media-cache` an optional peer, and an app shipping only
# iOS and Android is supposed to be able to take it at its word
# (docs/react-native-core-peer-dependency.md §10). Two things can break that
# claim, and neither shows up inside the monorepo, where `media-cache` is a
# devDependency and always resolves:
#
#   1. A runtime import. Covered by the binding's native-graph unit test.
#   2. A *type* import. Not covered by anything there: the package's `types`
#      field points at `src/index.ts`, so the binding's sources join the app's
#      own tsc program and an unresolvable specifier becomes a TS2307 the app
#      author cannot fix.
#
# So this stands in for that app: pack the tarball, install it into a scratch
# project with react + react-native and deliberately no media-cache, and run
# the consumer's own tsc over a file that imports the surface a native-only app
# uses. A stray `import type ... from "media-cache/..."` fails here.
#
# Usage: scripts/verify_rn_standalone.sh
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "📦 Packing media-cache-react-native..."
TARBALL="$(cd "$REPO_ROOT/js/react-native" && npm pack --pack-destination "$WORK" 2>/dev/null | tail -1)"
echo "   → $TARBALL"

cd "$WORK"

cat > package.json <<EOF
{
  "name": "rn-standalone-consumer",
  "private": true,
  "version": "0.0.0"
}
EOF

cat > tsconfig.json <<'EOF'
{
  "compilerOptions": {
    "target": "ES2020",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "jsx": "react-native",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "types": []
  },
  "include": ["App.tsx"]
}
EOF

# The surface a native-only app actually uses: create the cache, drive it, and
# render the native video components. No provider and no hooks - those live in
# the core, by design.
cat > App.tsx <<'EOF'
import React from "react";
import {
  MediaCache,
  NativeMediaCache,
  createNativeBackend,
  CacheProvider,
  CachedVideo,
  StreamingVideo,
  CacheBufferBar,
  mapBytesToTimeline,
  setupWebServiceWorker,
  type Handle,
  type NativeMediaCacheConfig,
  type GetOptions,
  type CachedVideoSource,
  type StreamingVideoSource,
  type TimelineRange,
} from "media-cache-react-native";

const config: NativeMediaCacheConfig = { name: "media", maxSizeBytes: 500 * 1024 * 1024 };
const opts: GetOptions = { strategy: "cache-first", priority: "high" };

export async function boot(): Promise<Handle> {
  const cache = await MediaCache.create({
    ios: () => NativeMediaCache.create(config),
    android: () => NativeMediaCache.create(config),
  });
  // Typed as the engine the factories build, so native-only members need no cast.
  await cache.cancelAllDownloads();
  const deprecated: NativeMediaCache = await createNativeBackend(config);
  void deprecated;
  void mapBytesToTimeline;
  void setupWebServiceWorker;
  return cache.get("https://example.com/a.mp4", opts);
}

// The provider ships in this package too, so the components resolve their
// cache without media-cache anywhere in the tree - see
// docs/react-native-core-peer-dependency.md §15.
export function App(props: {
  backend: MediaCache;
  video: CachedVideoSource;
  stream: StreamingVideoSource;
  timeline: TimelineRange[];
}) {
  return (
    <CacheProvider value={props.backend}>
      <CachedVideo source={props.video} />
      <StreamingVideo source={props.stream} />
      <CacheBufferBar timeline={props.timeline} durationSeconds={10} />
    </CacheProvider>
  );
}
EOF

echo "📥 Installing the tarball with no media-cache in sight..."
npm install --silent --no-audit --no-fund \
  "$TARBALL" react@18 react-native@0.74 @types/react@18 typescript@5 >/dev/null

if [ -d node_modules/media-cache ]; then
  echo "❌ media-cache got installed - the peer is not as optional as it claims."
  exit 1
fi

echo "🔎 Typechecking the consumer..."
if ! npx tsc --noEmit 2>&1 | tee "$WORK/tsc.log"; then
  if grep -q "media-cache" "$WORK/tsc.log"; then
    echo ""
    echo "❌ The binding still reaches for the JS core from a consumer's program."
    echo "   See docs/react-native-core-peer-dependency.md §10."
  fi
  exit 1
fi

echo "✅ media-cache-react-native typechecks standalone."
