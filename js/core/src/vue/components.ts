/**
 * Vue 3 components for MediaCache.
 *
 * Mirrors `media-cache/react`'s component surface - `<CachedImage>`,
 * `<CachedVideo>` (download-then-play), `<StreamingVideo>` (stream-while-cache),
 * and `<CacheBufferBar>`. Authored as render-function `defineComponent`s that
 * import `vue` directly (the bare composables stay vue-free via the injected
 * `VueApi`; components are the opt-in surface that needs the real runtime).
 *
 * Resolves the cache from the plugin provided via `app.use(createCachePlugin(...))`.
 * Provide a `fallback` slot to render while loading / on error.
 */
import {
  defineComponent,
  h,
  ref,
  computed,
  watch,
  onMounted,
  onUnmounted,
  inject,
  provide,
  type PropType,
  type VNodeChild,
} from "vue";
import type { CacheRequestOptions } from "../types.js";
import type { VueApi } from "./types.js";
import { useMediaCache } from "./context.js";
import { useCachedMedia } from "./use-cached-media.js";
import { useCachedVideo } from "./use-cached-video.js";
import { useVideoStream, type VideoStreamOptions } from "./use-video-stream.js";

// Adapter so the injected-`VueApi` composables run against the real runtime.
const vueApi: VueApi = {
  ref,
  watch: watch as unknown as VueApi["watch"],
  onUnmounted,
  inject,
  provide,
};

// ─── CachedImage ────────────────────────────────────────────

export const CachedImage = defineComponent({
  name: "CachedImage",
  props: {
    source: { type: Object as PropType<{ uri: string }>, required: true },
    cache: { type: Object as PropType<CacheRequestOptions>, default: undefined },
  },
  setup(props, { slots, attrs }) {
    const cache = useMediaCache(vueApi);
    const url = computed(() => props.source.uri);
    const { src, loading, error } = useCachedMedia(
      cache,
      url,
      props.cache,
      vueApi,
    );

    return () => {
      if (loading.value || error.value || !src.value) {
        return slots.fallback ? slots.fallback() : null;
      }
      return h("img", { src: src.value, ...attrs });
    };
  },
});

// ─── CachedVideo (download-then-play) ───────────────────────

export const CachedVideo = defineComponent({
  name: "CachedVideo",
  props: {
    source: { type: Object as PropType<{ uri: string }>, required: true },
    cache: { type: Object as PropType<CacheRequestOptions>, default: undefined },
  },
  setup(props, { slots, attrs }) {
    const cache = useMediaCache(vueApi);
    const url = computed(() => props.source.uri);
    const { src, loading, error } = useCachedVideo(
      cache,
      url,
      props.cache,
      vueApi,
    );

    return () => {
      if (loading.value || error.value || !src.value) {
        return slots.fallback ? slots.fallback() : null;
      }
      return h("video", { src: src.value, ...attrs });
    };
  },
});

// ─── StreamingVideo (stream-while-cache) ────────────────────

export const StreamingVideo = defineComponent({
  name: "StreamingVideo",
  props: {
    source: { type: Object as PropType<{ uri: string }>, required: true },
    options: {
      type: Object as PropType<VideoStreamOptions>,
      required: true,
    },
  },
  setup(props, { slots, attrs }) {
    const cache = useMediaCache(vueApi);
    const url = computed(() => props.source.uri);
    const stream = useVideoStream(cache, url, props.options, vueApi);
    const videoEl = ref<HTMLVideoElement | null>(null);

    onMounted(() => {
      if (videoEl.value) stream.attachTo(videoEl.value);
    });

    return () => {
      if (stream.error.value && slots.fallback) {
        return slots.fallback();
      }
      return h("video", { ref: videoEl, ...attrs });
    };
  },
});

// ─── CacheBufferBar ─────────────────────────────────────────

/**
 * One cached span on the video timeline, as produced by `mapBytesToTimeline()`.
 */
export interface TimelineRange {
  /** Start position in the video (seconds). */
  fromSeconds: number;
  /** End position in the video (seconds). */
  toSeconds: number;
  percent: number;
  complete: boolean;
}

export const CacheBufferBar = defineComponent({
  name: "CacheBufferBar",
  props: {
    timeline: { type: Array as PropType<TimelineRange[]>, required: true },
    durationSeconds: { type: Number, required: true },
    currentTimeSeconds: { type: Number, default: undefined },
    height: { type: Number, default: 4 },
    trackColor: { type: String, default: "#333" },
    bufferedColor: { type: String, default: "#aaa" },
    completeColor: { type: String, default: undefined },
    playheadColor: { type: String, default: "#fff" },
  },
  setup(props, { attrs }) {
    return () => {
      if (props.durationSeconds <= 0) return null;
      const resolvedCompleteColor = props.completeColor ?? props.bufferedColor;

      const children: VNodeChild[] = props.timeline.map((range, i) => {
        const left = (range.fromSeconds / props.durationSeconds) * 100;
        const width = ((range.toSeconds - range.fromSeconds) / props.durationSeconds) * 100;
        return h("div", {
          key: i,
          style: {
            position: "absolute",
            left: `${left}%`,
            width: `${width}%`,
            height: "100%",
            backgroundColor: range.complete
              ? resolvedCompleteColor
              : props.bufferedColor,
          },
        });
      });

      if (props.currentTimeSeconds != null && props.currentTimeSeconds >= 0) {
        children.push(
          h("div", {
            style: {
              position: "absolute",
              left: `${(props.currentTimeSeconds / props.durationSeconds) * 100}%`,
              top: 0,
              width: "2px",
              height: "100%",
              backgroundColor: props.playheadColor,
              transform: "translateX(-1px)",
              zIndex: 1,
            },
          }),
        );
      }

      return h(
        "div",
        {
          ...attrs,
          style: {
            position: "relative",
            height: `${props.height}px`,
            backgroundColor: props.trackColor,
            borderRadius: `${props.height / 2}px`,
            overflow: "hidden",
            ...(attrs.style as Record<string, unknown> | undefined),
          },
        },
        children,
      );
    };
  },
});

export interface CachedImageProps {
  source: { uri: string };
  cache?: CacheRequestOptions;
}
export interface CachedVideoProps {
  source: { uri: string };
  cache?: CacheRequestOptions;
}
export interface StreamingVideoProps {
  source: { uri: string };
  options: VideoStreamOptions;
}
export interface CacheBufferBarProps {
  timeline: TimelineRange[];
  durationSeconds: number;
  currentTimeSeconds?: number;
  height?: number;
  trackColor?: string;
  bufferedColor?: string;
  completeColor?: string;
  playheadColor?: string;
}
