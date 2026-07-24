import { Platform } from 'react-native';

const isWeb = Platform.OS === 'web';

const VIDEO_NATIVE =
  'https://download.blender.org/peach/bigbuckbunny_movies/BigBuckBunny_320x180.mp4';
const VIDEO_WEB =
  'http://localhost:3999/peach/bigbuckbunny_movies/BigBuckBunny_320x180.mp4';

export const DemoConfig = {
  VIDEO_URL: isWeb ? VIDEO_WEB : VIDEO_NATIVE,
  VIDEO_URL_DIRECT: VIDEO_NATIVE,
  VIDEO_MIME_TYPE: 'video/mp4; codecs="avc1.42E01E,mp4a.40.2"',
  IMAGE_URLS: [1, 2, 3, 4, 5].map(
    (i) => `https://picsum.photos/id/${i * 10}/400/300`,
  ),
};
