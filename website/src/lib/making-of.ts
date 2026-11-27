/**
 * The "Making of MediaCache" video series: a short introduction to the
 * library, then numbered code-along sessions. Each session pairs a preview a
 * few minutes long, meant to be watched first, with the full code-along.
 *
 * The page (src/components/making-of) renders whatever is listed here, so
 * publishing a video or adding a session is an edit to this file alone. Kept
 * free of React and of the `@site` alias so its rules can be unit tested.
 */

/** Where a published video plays from. */
export type VideoSource =
  | { kind: "youtube"; id: string }
  | { kind: "file"; src: string; poster?: string };

export interface SeriesVideo {
  /** Unset until the video is published; the page shows "Coming soon" in its place. */
  source?: VideoSource;
  /** Running time in minutes, shown on the tile once known. */
  minutes?: number;
}

export interface Session {
  /** 1-based and consecutive: it labels the session and names its anchor. */
  number: number;
  /** Unset until announced. */
  title?: string;
  summary?: string;
  /** A few minutes on what the session builds and why. */
  preview: SeriesVideo;
  /** The full code-along. */
  full: SeriesVideo;
}

/** The library in a couple of minutes. The landing page will link to it by `INTRO_ANCHOR`. */
export const INTRO: SeriesVideo = {};

export const INTRO_ANCHOR = "introduction";

/** Every session, in order. A new session is one more entry. */
export const SESSIONS: Session[] = [
  { number: 1, preview: {}, full: {} },
  { number: 2, preview: {}, full: {} },
  { number: 3, preview: {}, full: {} },
  { number: 4, preview: {}, full: {} },
];

export function sessionAnchor(n: number): string {
  return `session-${n}`;
}

export function isPublished(video: SeriesVideo): boolean {
  return video.source !== undefined;
}

/** "2 min", "4 h", "5 h 05 min". */
export function formatMinutes(minutes: number): string {
  const total = Math.round(minutes);
  if (total < 60) return `${Math.max(total, 1)} min`;
  const h = Math.floor(total / 60);
  const m = total % 60;
  return m === 0 ? `${h} h` : `${h} h ${String(m).padStart(2, "0")} min`;
}

/**
 * The URL a published video's player loads. YouTube goes through its
 * no-cookie host, which sets nothing until the reader presses play.
 */
export function playerSrc(source: VideoSource): string {
  return source.kind === "youtube"
    ? `https://www.youtube-nocookie.com/embed/${encodeURIComponent(source.id)}`
    : source.src;
}
