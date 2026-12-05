#!/usr/bin/env bash
# Generate the real-media fixtures for the video e2e sweep.
#
# Output goes to test-server/media/ (gitignored - this script is the source of
# truth; wire via `make fixtures`). All assets are synthetic (ffmpeg testsrc2 +
# 1 kHz sine) so generation is deterministic-enough, offline, and license-free.
#
# Assets:
#   testvideo-faststart.mp4   H.264+AAC, moov first      - primary progressive asset
#   testvideo-slowstart.mp4   same encode, moov LAST     - probe / eager-moov path
#   testvideo-frag.mp4        fragmented MP4             - MSE passthrough
#   testvideo.webm            VP9 (video-only)           - WebM passthrough
#   testvideo-long.mp4        ~30 s, bigger              - prefetch-window / eviction room
#   hls/                  master + v480 + v240, TS segs  - HLS VOD
#   hls-fmp4/             fMP4 segments + EXT-X-MAP      - init-segment handling
#   hls-enc/              AES-128 variant + enc.key      - key-member caching
#   dash/                 MPD + init + m4s, 2v + 1a reps - DASH VOD
#   images/               5 distinct JPEGs               - demo galleries
#   manifest.json         per-asset {bytes, durationSec} - assertion ground truth
#
# Every encode uses ~1 s GOP (-g == fps, -sc_threshold 0) so seconds→bytes
# mapping (prefetchSeconds, warmVideoSection) lands on keyframe boundaries,
# and a real audio track because transmux/demux paths differ with audio present.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-$REPO_ROOT/test-server/media}"
FPS=30
GOP=$FPS

if ! command -v ffmpeg >/dev/null || ! command -v ffprobe >/dev/null; then
  case "$(uname -s)" in
    Darwin) hint="brew install ffmpeg" ;;
    *)      hint="sudo apt-get install -y ffmpeg" ;;
  esac
  # ffprobe ships with ffmpeg, so one hint covers both.
  echo "ffmpeg/ffprobe not found - needed to build the video fixtures ($hint)" >&2
  exit 1
fi

# Skip regeneration when the script hasn't changed since the last run.
STAMP="$OUT/.stamp"
# sha256sum on Linux, shasum on macOS - the stamp only has to change when this
# file does, so either digest will do.
if command -v sha256sum >/dev/null; then
  SELF_HASH=$(sha256sum "$0" | cut -d' ' -f1)
else
  SELF_HASH=$(shasum -a 256 "$0" | cut -d' ' -f1)
fi
if [[ -f "$STAMP" && "$(cat "$STAMP")" == "$SELF_HASH" && -f "$OUT/manifest.json" ]]; then
  echo "Fixtures up to date ($OUT) - delete $STAMP to force."
  exit 0
fi

rm -rf "$OUT"
mkdir -p "$OUT"
cd "$OUT"

# testsrc2 has enough motion/detail that encoders hit requested bitrates
# (testsrc is too static - files come out far smaller than -b:v asks for).
src() { # $1=duration $2=WxH
  echo "-f lavfi -i testsrc2=duration=$1:size=$2:rate=$FPS -f lavfi -i sine=frequency=1000:duration=$1"
}

# Pinned profile+level so the RFC-6381 codec string is a known constant
# (Main@3.0 → avc1.4D401E) - MSE playback tests need the exact string.
V264="-c:v libx264 -profile:v main -level 3.0 -pix_fmt yuv420p -g $GOP -keyint_min $GOP -sc_threshold 0"
AAAC="-c:a aac -b:a 64k"

FF="ffmpeg -hide_banner -loglevel error -y"

echo "── progressive MP4s ──"
# 8 s @ ~1.4 Mbps video ≈ 1.5 MB - small but multi-chunk.
$FF $(src 8 320x180) $V264 -b:v 1400k $AAAC -movflags +faststart testvideo-faststart.mp4
# Identical encode, but default mp4 muxing leaves moov at EOF.
$FF $(src 8 320x180) $V264 -b:v 1400k $AAAC testvideo-slowstart.mp4
# Fragmented MP4: moof/mdat pairs, playable by MSE without transmux.
$FF $(src 8 320x180) $V264 -b:v 1400k $AAAC \
  -movflags +frag_keyframe+empty_moov+default_base_moof -frag_duration 1000000 testvideo-frag.mp4
# ~30 s @ ~2 Mbps ≈ 8 MB - room for window / eviction assertions.
$FF $(src 30 320x180) $V264 -b:v 2000k $AAAC -movflags +faststart testvideo-long.mp4

echo "── WebM ──"
# Video-only on purpose: with an Opus track, the codec-delay pre-skip yields a
# negative first audio pts and ffmpeg's mkv muxer then (nondeterministically,
# per encode) emits an audio block out of timecode order inside a cluster -
# Chrome's MSE WebM demuxer hard-fails on that ("block with a timecode before
# the previous block"). A single video track guarantees monotonic block order,
# and the WebM passthrough feed has no audio-specific path to exercise (audio
# coverage lives in the MP4 transmux fixtures).
$FF $(src 8 320x180) -map 0:v -c:v libvpx-vp9 -b:v 800k -g $GOP testvideo.webm

echo "── still images ──"
# The demo apps' Basic Cache, Strategies, Events and Downloads tabs show a
# gallery of five images, and used to fetch them from picsum.photos - a live
# third-party host in a demo that is otherwise fully local. testsrc2 animates
# and stamps a frame counter, so one frame per second gives five images that are
# visibly different from each other, which is the whole point of a gallery.
mkdir -p images
$FF -f lavfi -i "testsrc2=duration=5:size=400x300:rate=1" -q:v 3 "images/photo_%02d.jpg"

echo "── HLS (TS segments) ──"
mkdir -p hls
hls_variant() { # $1=name $2=WxH $3=v-bitrate $4=segment-type-args...
  local name=$1 size=$2 vbr=$3; shift 3
  $FF $(src 10 "$size") $V264 -b:v "$vbr" $AAAC \
    -f hls -hls_time 2 -hls_playlist_type vod -hls_list_size 0 \
    -hls_segment_filename "hls/${name}_%03d.ts" "$@" "hls/${name}.m3u8"
}
hls_variant v480 480x270 800k
hls_variant v240 256x144 300k
cat > hls/master.m3u8 <<'EOF'
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=480x270
v480.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=380000,RESOLUTION=256x144
v240.m3u8
EOF

echo "── HLS (fMP4 segments + EXT-X-MAP) ──"
mkdir -p hls-fmp4
$FF $(src 10 480x270) $V264 -b:v 800k $AAAC \
  -f hls -hls_time 2 -hls_playlist_type vod -hls_list_size 0 \
  -hls_segment_type fmp4 -hls_fmp4_init_filename init.mp4 \
  -hls_segment_filename "hls-fmp4/seg_%03d.m4s" hls-fmp4/media.m3u8

echo "── HLS (AES-128 encrypted) ──"
mkdir -p hls-enc
openssl rand 16 > hls-enc/enc.key
KEYINFO=$(mktemp)
# key-info file: <URI written into the playlist>, <local key path>, <hex IV>
printf 'enc.key\n%s/hls-enc/enc.key\n%s\n' "$OUT" "$(openssl rand -hex 16)" > "$KEYINFO"
$FF $(src 10 480x270) $V264 -b:v 800k $AAAC \
  -f hls -hls_time 2 -hls_playlist_type vod -hls_list_size 0 \
  -hls_key_info_file "$KEYINFO" \
  -hls_segment_filename "hls-enc/seg_%03d.ts" hls-enc/media.m3u8
rm -f "$KEYINFO"

echo "── DASH (2 video reps + 1 audio rep) ──"
mkdir -p dash
$FF $(src 10 480x270) \
  -filter_complex "[0:v]split=2[vhi][vlo];[vlo]scale=256:144[vlo2]" \
  -map "[vhi]" -map "[vlo2]" -map 1:a \
  -c:v libx264 -profile:v main -pix_fmt yuv420p -g $GOP -keyint_min $GOP -sc_threshold 0 \
  -b:v:0 800k -b:v:1 300k $AAAC \
  -f dash -seg_duration 2 -use_template 1 -use_timeline 1 \
  -adaptation_sets "id=0,streams=v id=1,streams=a" \
  -init_seg_name 'init_$RepresentationID$.m4s' \
  -media_seg_name 'seg_$RepresentationID$_$Number%03d$.m4s' \
  dash/manifest.mpd

echo "── transparent video (alpha-video, alpha-video-gpu) ──"
# The examples' "Alpha" tabs. Not synthetic: an alpha WebM and an ASTC KTX2
# need the players' own encoders, so these are the players' demo clips, from
# the public alpha-video-test release. The one step that needs the network,
# and only once; without it the rest still builds and those tabs report the
# missing file. Served from here rather than GitHub because GitHub's downloads
# send no CORS headers, so a browser can't read them.
mkdir -p alpha
for clip in manta_1080p_yuva.webm test_stream.ktx2; do
  curl -fsSL --retry 2 -o "alpha/$clip" \
    "https://github.com/MediaCacheDev/alpha-video-test/releases/download/media-v1/$clip" \
    || { rm -f "alpha/$clip"; echo "  could not download $clip (offline?) - skipped"; }
done

echo "── manifest.json ──"
# Ground truth for test assertions: byte size + container duration per asset.
node - <<'EOF'
const { execSync } = require('child_process');
const fs = require('fs'), path = require('path');
const files = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.name.startsWith('.') || e.name === 'manifest.json') continue;
    const p = path.join(d, e.name);
    e.isDirectory() ? walk(p) : files.push(p);
  }
})('.');
// RFC-6381 MIME+codec strings for the MSE feed path. Constant because the
// encodes above pin H.264 Main@3.0 (avc1.4D401E) + AAC-LC (mp4a.40.2) and
// VP9 + Opus.
const MIME_CODECS = {
  '.mp4': 'video/mp4; codecs="avc1.4D401E, mp4a.40.2"',
  '.webm': 'video/webm; codecs="vp9"',
};
const manifest = {};
for (const f of files.sort()) {
  const rel = f.replace(/^\.\//, '');
  const entry = { bytes: fs.statSync(f).size };
  // Duration + codec string only for standalone playable assets. Bare
  // HLS/DASH media segments can't be probed in isolation (fMP4 segments need
  // their init segment; AES-128 TS segments are encrypted).
  const m = /^[^/]+(\.(?:mp4|webm))$/.exec(rel);
  if (m) {
    const d = execSync(
      `ffprobe -v error -show_entries format=duration -of csv=p=0 "${f}"`,
      { encoding: 'utf8' }).trim();
    if (d && d !== 'N/A') entry.durationSec = Math.round(parseFloat(d) * 1000) / 1000;
    entry.mimeCodec = MIME_CODECS[m[1]];
  }
  manifest[rel] = entry;
}
fs.writeFileSync('manifest.json', JSON.stringify(manifest, null, 2) + '\n');
console.log(`manifest.json: ${Object.keys(manifest).length} assets`);
EOF

echo "── docs playground asset ──"
# The one fixture that is committed rather than generated on demand: the docs
# playground streams it, and website/static has to work on a machine that has
# never run `make fixtures` (CI builds the site without ffmpeg). Same pinned
# encode as above so the codec string is the same constant.
#
# 30 s, because the fetch-ahead window defaults to 10 s: at the previous 10 s
# the window covered the whole file, so playing at all fetched everything and
# a seek could not land anywhere uncached - there was nothing left to
# demonstrate. At 30 s a seek past the window leaves a real gap.
#
# The pattern is drawn at 480x270 and doubled with nearest-neighbour scaling
# to 960x540: drawn at 960x540 directly, testsrc2's timecode stays the same
# size in pixels and shrinks to a speck, and the doubled pixels are flat 2x2
# blocks that compress far better. It plays at desktop width, where the old
# 480x270 at 150 kbps read as broken rather than small. That needs level 3.1
# (3.0 tops out near 720x480), so its codec string is avc1.4D401F - not the
# fixtures' - and DEMO_VIDEO_MIME in the playground says so. ~2.7 MB.
#
# Only written when missing: ffmpeg output is not byte-reproducible across
# versions, and a committed file that rewrites itself on every `make fixtures`
# would show up as noise in every diff.
DOCS_ASSET="$REPO_ROOT/website/static/media/playground-video.mp4"
if [[ -f "$DOCS_ASSET" ]]; then
  echo "playground-video.mp4 present - delete it to regenerate"
else
  mkdir -p "$(dirname "$DOCS_ASSET")"
  $FF $(src 30 480x270) -vf scale=960:540:flags=neighbor \
    -c:v libx264 -profile:v main -level 3.1 -pix_fmt yuv420p -g $GOP -keyint_min $GOP -sc_threshold 0 \
    -preset slow -tune animation -crf 28 -c:a aac -b:a 32k -movflags +faststart "$DOCS_ASSET"
  echo "wrote $DOCS_ASSET"
fi

echo "$SELF_HASH" > "$STAMP"
echo
echo "Done → $OUT ($(du -sh "$OUT" | cut -f1))"
