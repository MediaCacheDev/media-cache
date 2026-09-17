/**
 * Inert counterpart to the core's `<AdaptiveLibsProvider>`, for device builds.
 *
 * hls.js / dash.js are a web concern: on a device, AVPlayer and ExoPlayer
 * parse HLS and DASH themselves, and `<StreamingVideo>` renders a native view
 * that never sees a JS player library. But an app targeting both mounts one
 * tree, so the provider has to exist on both - otherwise every cross-platform
 * app wraps the same root in a `Platform.OS === 'web'` conditional.
 *
 * `./index.web.ts` exports the real one from the core in this name's place.
 */
import type { ReactNode } from "react";

/** Mirrors the core's `AdaptiveLibs`, so app code type-checks on both targets. */
export interface AdaptiveLibs {
  hls?: unknown;
  dash?: unknown;
}

/**
 * Renders its children and ignores `value`. See the note above: this is the
 * device build, where the platform player handles adaptive formats.
 */
export function AdaptiveLibsProvider(props: {
  value: AdaptiveLibs | null;
  children?: ReactNode;
}): ReactNode {
  return props.children ?? null;
}

/** Always `null` on a device - nothing consumes it there. */
export function useAdaptiveLibs(): AdaptiveLibs | null {
  return null;
}
