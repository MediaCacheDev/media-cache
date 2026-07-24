const BLENDER_VIDEO =
  'https://download.blender.org/peach/bigbuckbunny_movies/BigBuckBunny_320x180.mp4';

const isNative =
  typeof (window as any).Capacitor?.isNativePlatform === 'function'
    ? (window as any).Capacitor.isNativePlatform()
    : false;

export const DemoConfig = {
  // On web, route through Vite's dev proxy to avoid CORS.
  // On native (Capacitor), CORS doesn't apply — use the direct URL.
  VIDEO_URL: isNative
    ? BLENDER_VIDEO
    : '/video-proxy/peach/bigbuckbunny_movies/BigBuckBunny_320x180.mp4',
  VIDEO_URL_DIRECT: BLENDER_VIDEO,
  VIDEO_MIME_TYPE: 'video/mp4; codecs="avc1.42E01E,mp4a.40.2"',
  IMAGE_URLS: [1, 2, 3, 4, 5].map(
    (i) => `https://picsum.photos/id/${i * 10}/400/300`,
  ),
};
