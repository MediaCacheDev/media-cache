import type { ReactElement, ReactNode } from "react";

import {
  INTRO,
  INTRO_ANCHOR,
  SESSIONS,
  formatMinutes,
  playerSrc,
  sessionAnchor,
  type Session,
  type SeriesVideo,
  type VideoSource,
} from "@site/src/lib/making-of";
import styles from "./making-of.module.css";

/**
 * The "Making of MediaCache" page: the introduction, then one block per
 * session with its preview and full code-along side by side. The content is
 * all in src/lib/making-of.ts.
 */
export default function MakingOf(): ReactElement {
  return (
    <div className={styles.root}>
      <p className={styles.lede}>Long-form code-along sessions, each with a short preview to watch first.</p>

      <section id={INTRO_ANCHOR} className={styles.intro} aria-labelledby={`${INTRO_ANCHOR}-title`}>
        <p className={styles.eyebrow} id={`${INTRO_ANCHOR}-title`}>
          Introduction
        </p>
        <VideoTile video={INTRO} title="Introduction to MediaCache" fallbackLength="About 2 min" />
      </section>

      {SESSIONS.map((session) => (
        <SessionBlock key={session.number} session={session} />
      ))}
    </div>
  );
}

function SessionBlock({ session }: { session: Session }): ReactElement {
  const name = `Session ${session.number}`;
  return (
    <article id={sessionAnchor(session.number)} className={styles.session}>
      <p className={styles.eyebrow}>{name}</p>
      <h2 className={session.title ? styles.title : `${styles.title} ${styles.pending}`}>
        {session.title ?? "Title to be announced"}
      </h2>
      {session.summary && <p className={styles.summary}>{session.summary}</p>}
      <div className={styles.pair}>
        <VideoTile
          video={session.preview}
          title={`${name} preview`}
          step={1}
          label="Preview · watch first"
          fallbackLength="A few minutes"
        />
        <VideoTile
          video={session.full}
          title={`${name} code-along`}
          step={2}
          label="Full code-along"
          fallbackLength="Several hours"
        />
      </div>
    </article>
  );
}

interface TileProps {
  video: SeriesVideo;
  /** The player's accessible name. */
  title: string;
  label?: string;
  /** Shown until the video's exact running time is known. */
  fallbackLength: string;
  step?: number;
}

function VideoTile({ video, title, label, fallbackLength, step }: TileProps): ReactElement {
  return (
    <figure className={styles.tile}>
      <div className={styles.frame} data-published={video.source ? "true" : "false"}>
        {video.source ? <Player source={video.source} title={title} /> : <ComingSoon />}
      </div>
      <figcaption className={styles.caption}>
        {label && (
          <span className={styles.label}>
            {step !== undefined && <StepMark n={step} />}
            {label}
          </span>
        )}
        <span className={styles.length}>
          {video.minutes !== undefined ? formatMinutes(video.minutes) : fallbackLength}
        </span>
      </figcaption>
    </figure>
  );
}

function Player({ source, title }: { source: VideoSource; title: string }): ReactElement {
  if (source.kind === "youtube") {
    return (
      <iframe
        src={playerSrc(source)}
        title={title}
        loading="lazy"
        allow="accelerometer; encrypted-media; gyroscope; picture-in-picture; fullscreen"
        allowFullScreen
        referrerPolicy="strict-origin-when-cross-origin"
      />
    );
  }
  return <video src={playerSrc(source)} poster={source.poster} title={title} controls preload="metadata" playsInline />;
}

function ComingSoon(): ReactElement {
  return (
    <div className={styles.placeholder}>
      <span className={styles.playMark} aria-hidden="true" />
      <span className={styles.soon}>Coming soon</span>
    </div>
  );
}

function StepMark({ n }: { n: number }): ReactNode {
  return (
    <span className={styles.step} aria-hidden="true">
      <span>{n}</span>
    </span>
  );
}
