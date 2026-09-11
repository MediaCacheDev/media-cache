/**
 * hls.js / dash.js for `<StreamingVideo>` — web build.
 *
 * Static imports on purpose. The core can also load these itself, but only via
 * a runtime `import()` of a bare specifier, which a browser cannot resolve —
 * and Metro's production web bundler mishandles dynamic `import()` anyway (see
 * the note in App.tsx). Handing the modules to `<AdaptiveLibsProvider>` is the
 * supported path and the one a real app takes.
 */
import Hls from 'hls.js';
import * as dashjs from 'dashjs';
import type { AdaptiveLibs } from 'media-cache-react-native';

export const adaptiveLibs: AdaptiveLibs = { hls: Hls, dash: dashjs };
