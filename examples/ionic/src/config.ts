/**
 * Media shown by the demo tabs (Basic Cache, Strategies, Events, Downloads).
 *
 * Served by the local test-server through the same catalog the automated ops use
 * (`make fixtures`), so the demo works offline and depends on no third party.
 */
import { mediaUrl } from './video-source-catalog';

export const DemoConfig = {
  /** ~30 s, ~5 MB: long enough that download progress is watchable. */
  VIDEO_URL: mediaUrl('testvideo-long.mp4'),
  /** Five visibly different frames — the galleries show them side by side. */
  IMAGE_URLS: [1, 2, 3, 4, 5].map((i) => mediaUrl(`images/photo_0${i}.jpg`)),
};
