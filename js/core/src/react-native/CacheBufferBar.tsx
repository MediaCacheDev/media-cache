// ─────────────────────────────────────────────────────────────────────────────
// GENERATED FILE — do not edit.
//
//   source:     js/react-native/src/CacheBufferBar.tsx
//   regenerate: make gen-rn-shared
//
// A view over props with no cache in it — no engine, wanted by both
// packages. The binding owns the original; see
// docs/react-native-core-peer-dependency.md §11.3.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `<CacheBufferBar>` — a YouTube-style cached-range bar for React Native (and
 * react-native-web). The RN counterpart of the web `<CacheBufferBar>`: it
 * renders `<View>`s instead of `<div>`s, so the web component (which emits DOM
 * `<div>`s) can't be used here.
 *
 * Purely presentational — it subscribes to nothing. Feed it a `timeline`
 * (`TimelineRange[]`) built from the stream's cached byte ranges via
 * `mapBytesToTimeline()`. Get the ranges from `<StreamingVideo onCacheProgress>`
 * (push) or the handle's `getBufferedRanges()` (pull).
 *
 * ```tsx
 * import { CacheBufferBar, mapBytesToTimeline, type TimelineRange } from 'media-cache/react-native';
 *
 * const [timeline, setTimeline] = useState<TimelineRange[]>([]);
 * const [durationSeconds, setDurationSeconds] = useState(0);
 *
 * <StreamingVideo
 *   source={{ key: 'clip', url }}
 *   onLoad={(d) => setDurationSeconds(d.duration)}
 *   onCacheProgress={(e) =>
 *     e.totalSize > 0 && durationSeconds > 0 &&
 *     setTimeline(mapBytesToTimeline(e.ranges, e.totalSize, durationSeconds))}
 * />
 * <CacheBufferBar
 *   timeline={timeline}
 *   durationSeconds={durationSeconds}
 *   currentTimeSeconds={currentSeconds}
 * />
 * ```
 */
import React from 'react';
import { View, StyleSheet, type ViewStyle } from 'react-native';
import type { TimelineRange } from './buffer-timeline.js';

export interface CacheBufferBarProps {
  /**
   * Timeline ranges to render. Build from cached byte ranges with
   * `mapBytesToTimeline()`. The bar itself subscribes to nothing.
   */
  timeline: TimelineRange[];
  /** Total video duration in seconds. Required for positioning. */
  durationSeconds: number;
  /** Current playback position in seconds (renders the playhead). */
  currentTimeSeconds?: number;
  /** Height of the bar in px. Defaults to 4. */
  height?: number;
  /** Track (background) color. Defaults to '#333'. */
  trackColor?: string;
  /** Color for cached ranges. Defaults to '#aaa'. */
  bufferedColor?: string;
  /** Color for fully cached ranges. Defaults to `bufferedColor`. */
  completeColor?: string;
  /** Playhead indicator color. Defaults to '#fff'. */
  playheadColor?: string;
  /** Extra container style. */
  style?: ViewStyle;
}

export function CacheBufferBar({
  timeline,
  durationSeconds,
  currentTimeSeconds,
  height = 4,
  trackColor = '#333',
  bufferedColor = '#aaa',
  completeColor,
  playheadColor = '#fff',
  style,
}: CacheBufferBarProps): React.ReactElement | null {
  if (durationSeconds <= 0) return null;
  const resolvedCompleteColor = completeColor ?? bufferedColor;

  return (
    <View
      style={[
        styles.track,
        { height, backgroundColor: trackColor, borderRadius: height / 2 },
        style,
      ]}
    >
      {timeline.map((range, i) => {
        const left = (range.fromSeconds / durationSeconds) * 100;
        const width = ((range.toSeconds - range.fromSeconds) / durationSeconds) * 100;
        return (
          <View
            key={i}
            style={[
              styles.segment,
              {
                left: `${left}%`,
                width: `${width}%`,
                backgroundColor: range.complete
                  ? resolvedCompleteColor
                  : bufferedColor,
              },
            ]}
          />
        );
      })}

      {currentTimeSeconds != null && currentTimeSeconds >= 0 && (
        <View
          style={[
            styles.playhead,
            {
              left: `${(currentTimeSeconds / durationSeconds) * 100}%`,
              backgroundColor: playheadColor,
            },
          ]}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  track: {
    position: 'relative',
    width: '100%',
    overflow: 'hidden',
  },
  segment: {
    position: 'absolute',
    top: 0,
    height: '100%',
  },
  playhead: {
    position: 'absolute',
    top: 0,
    width: 2,
    height: '100%',
  },
});
