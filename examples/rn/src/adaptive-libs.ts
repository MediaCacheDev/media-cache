/**
 * hls.js / dash.js for `<StreamingVideo>` - device build (none).
 *
 * AVPlayer and ExoPlayer parse HLS and DASH themselves, so a device needs no
 * JS player library. Metro resolves `./adaptive-libs.web.ts` ahead of this file
 * when bundling for web, which is the point of the split: the native bundle
 * never even references the two packages.
 */
import type { AdaptiveLibs } from 'media-cache-react-native';

export const adaptiveLibs: AdaptiveLibs = {};
