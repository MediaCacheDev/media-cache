import type { ReactNode } from "react";
import Link from "@docusaurus/Link";
import Layout from "@theme/Layout";
import Heading from "@theme/Heading";

import styles from "./index.module.css";

// Every card leads to the SAME quickstart page — the ?platform= param just
// flips the global platform selection (see src/lib/platform-context.tsx).
const PLATFORMS: Array<{ label: string; to: string; blurb: string }> = [
  { label: "Web / JS", to: "/docs/getting-started/quick-start?platform=react", blurb: "React, Vue, Angular, Svelte, Solid, Preact, or no framework at all" },
  { label: "React Native", to: "/docs/getting-started/quick-start?platform=react-native", blurb: "JS core on web, C++ core on iOS & Android — one API" },
  { label: "Flutter", to: "/docs/getting-started/quick-start?platform=flutter", blurb: "C++ core over FFI, plus a cache-backed video_player fork" },
  { label: "Ionic / Capacitor", to: "/docs/getting-started/quick-start?platform=ionic", blurb: "Web plugin on the JS core, native plugins on the C++ core" },
  { label: "iOS", to: "/docs/getting-started/quick-start?platform=ios", blurb: "MediaCacheKit — Swift API with AVPlayer integration" },
  { label: "Android", to: "/docs/getting-started/quick-start?platform=android", blurb: "media-cache-android — Kotlin API with ExoPlayer integration" },
  { label: "C++ / Desktop", to: "/docs/getting-started/quick-start?platform=desktop", blurb: "libmediacache — C++17 core with a stable C ABI" },
];

const FEATURES: Array<{ title: string; body: string; to: string }> = [
  {
    title: "Stream while caching",
    body: "The player starts instantly while the cache fills behind the playhead. Byte-range storage means a half-watched video is a half-cached video.",
    to: "/docs/",
  },
  {
    title: "Two cores, one API",
    body: "A JavaScript core for the web and a C++17 core for native — the same concepts, config, and events everywhere.",
    to: "/docs/",
  },
  {
    title: "Storage that fits",
    body: "Pluggable storage and index adapters: OPFS, IndexedDB, Cache API, native filesystems, SQLite, or your own.",
    to: "/docs/",
  },
  {
    title: "Eviction that thinks",
    body: "Decay-based scoring, proactive sweeps, idle decay, storage-pressure response, pinned entries, and chunk-level video eviction.",
    to: "/docs/",
  },
];

function Hero() {
  return (
    <header className={styles.hero}>
      <div className="container">
        <Heading as="h1" className={styles.heroTitle}>
          MediaCache
        </Heading>
        <p className={styles.heroSubtitle}>
          Universal media cache for every platform. Cache images, video, audio,
          and any file — with <strong>stream-while-caching</strong>, byte-range
          support, and offline-ready storage.
        </p>
        <div className={styles.heroButtons}>
          <Link className="button button--primary button--lg" to="/docs/getting-started/quick-start">
            Get Started
          </Link>
          <Link className="button button--secondary button--lg" to="/docs/">
            Documentation
          </Link>
        </div>
      </div>
    </header>
  );
}

function Features() {
  return (
    <section className={styles.section}>
      <div className="container">
        <div className="row">
          {FEATURES.map((f) => (
            <div key={f.title} className="col col--3 margin-bottom--lg">
              <div className={styles.card}>
                <Heading as="h3">{f.title}</Heading>
                <p>{f.body}</p>
                <Link to={f.to}>Learn more →</Link>
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

function Platforms() {
  return (
    <section className={styles.sectionAlt}>
      <div className="container">
        <Heading as="h2" className={styles.sectionTitle}>
          Pick your platform
        </Heading>
        <div className="row">
          {PLATFORMS.map((p) => (
            <div key={p.label} className="col col--3 margin-bottom--lg">
              <Link to={p.to} className={styles.platformCard}>
                <Heading as="h3">{p.label}</Heading>
                <p>{p.blurb}</p>
              </Link>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

/**
 * Full-width slot where the interactive Configurator will live (ported from
 * the demo site in a later phase). Until then, a short pitch + outbound link.
 */
function ConfiguratorSlot() {
  return (
    <section className={styles.section}>
      <div className="container">
        <div className={styles.configuratorSlot}>
          <Heading as="h2">Configurator</Heading>
          <p>
            Pick your stack — framework, platforms, cores, storage, retry,
            eviction — and get copy-pasteable install, init, and usage code
            tailored to it. The interactive configurator is being moved into
            this page; until then it lives in the demo app.
          </p>
        </div>
      </div>
    </section>
  );
}

export default function Home(): ReactNode {
  return (
    <Layout description="Universal media cache for every platform — stream-while-caching video, images, audio, and any file.">
      <Hero />
      <main>
        <Features />
        <Platforms />
        <ConfiguratorSlot />
      </main>
    </Layout>
  );
}
