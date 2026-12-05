/**
 * The two things the shared origin cannot serve in a browser: real video bytes
 * and real image bytes.
 *
 * Both end up as a `Blob`, which is all the Range route needs - `blob.slice()`
 * is a view, not a copy, so serving a hundred ranges out of a 2.7 MB video
 * costs 2.7 MB once.
 */

/** Where the committed demo video lives, relative to the site's baseUrl. */
export const DEMO_VIDEO_PATH = "media/playground-video.mp4";

/**
 * The encode is pinned in scripts/generate_test_media.sh (H.264 Main@3.1 +
 * AAC-LC), so the codec string is a constant rather than something to probe.
 * MSE refuses a SourceBuffer without it. Level 3.1, not the test fixtures'
 * 3.0, because 960x540 is past what 3.0 allows.
 */
export const DEMO_VIDEO_MIME = 'video/mp4; codecs="avc1.4D401F, mp4a.40.2"';

/**
 * The fixture's shape, from the same pinned encode. The file is committed, so
 * these are facts rather than estimates - kept next to the path so the copy
 * that quotes a size and the controls that reason in seconds cannot drift
 * from the bytes on disk.
 *
 * The 30 s length is load-bearing: fetch-ahead defaults to 10 s, so a shorter
 * file is covered end to end by the window and nothing about seeking or
 * progressive download is observable.
 */
export const DEMO_VIDEO_BYTES = 2_856_192;
export const DEMO_VIDEO_SECONDS = 30;

/**
 * Fetch the demo video once, for real, from the site's own static files. This
 * is the only genuine network request the playground makes, it happens only
 * when the reader presses "Load video", and everything after it is served out
 * of the resulting Blob by the simulated origin.
 */
export async function loadDemoVideo(url: string): Promise<Blob> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Could not load the demo video (HTTP ${response.status})`);
  }
  return response.blob();
}

const imageCache = new Map<number, Promise<Blob>>();

/**
 * Draw gallery image `index` and hand back JPEG bytes.
 *
 * Generated rather than shipped: six real photos would be ~100 KB of committed
 * binary that only ever gets looked at once, and a canvas gives distinguishable
 * images - the number is legible, so "tile 4 came from cache" is checkable by
 * eye - for nothing. They are still real JPEG bytes taking a real trip through
 * the cache.
 */
export function demoImage(index: number): Promise<Blob> {
  const existing = imageCache.get(index);
  if (existing) return existing;

  const created = new Promise<Blob>((resolve, reject) => {
    const w = 480;
    const h = 320;
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      reject(new Error("Canvas 2D is unavailable, so the gallery cannot draw"));
      return;
    }

    const hue = (index * 47) % 360;
    const gradient = ctx.createLinearGradient(0, 0, w, h);
    gradient.addColorStop(0, `hsl(${hue} 70% 55%)`);
    gradient.addColorStop(1, `hsl(${(hue + 60) % 360} 70% 35%)`);
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, w, h);

    // Diagonals give the JPEG encoder something to chew on; a flat gradient
    // compresses to a couple of KB, which makes the byte counters look fake.
    ctx.strokeStyle = "rgba(255,255,255,0.22)";
    ctx.lineWidth = 6;
    for (let x = -h; x < w; x += 26) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x + h, h);
      ctx.stroke();
    }

    ctx.fillStyle = "rgba(0,0,0,0.35)";
    ctx.fillRect(0, h - 74, w, 74);
    ctx.fillStyle = "#fff";
    ctx.font = "600 44px system-ui, -apple-system, sans-serif";
    ctx.fillText(`Photo ${index}`, 22, h - 26);

    canvas.toBlob(
      (blob) =>
        blob ? resolve(blob) : reject(new Error("Canvas produced no image")),
      "image/jpeg",
      0.82,
    );
  });

  imageCache.set(index, created);
  return created;
}
