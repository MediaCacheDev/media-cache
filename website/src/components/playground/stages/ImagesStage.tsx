/**
 * The gallery: six `<CachedImage>` tiles and nothing else.
 *
 * This is the "second load is free" moment, and it is worth noticing how
 * little code it takes — `CachedImage` is a drop-in `<img>` that happens to go
 * through the cache. The interesting output is not on this stage at all, it is
 * the request log going quiet on the reload.
 */

import React, { useState } from "react";
import { CachedImage, useCacheState } from "media-cache/react";

import { url as originUrl } from "../origin";
import type { RequestConfig } from "../state";
import { formatPercent } from "../state";
import styles from "../playground.module.css";

const TILES = [1, 2, 3, 4, 5, 6];

interface Props {
  request: RequestConfig;
}

export function ImagesStage({ request }: Props) {
  // Remounting the tiles is what makes the point: same URLs, same cache, and
  // the second pass costs nothing.
  const [pass, setPass] = useState(0);
  const { metrics } = useCacheState();

  const cacheOptions = {
    strategy: request.strategy,
    ...(request.ttlSeconds !== null ? { ttl: request.ttlSeconds * 1000 } : {}),
  };

  return (
    <div className={styles.stageBody}>
      <div className={styles.gallery}>
        {TILES.map((index) => (
          <CachedImage
            key={`${pass}-${index}`}
            source={{ uri: originUrl(`/cdn/img/${index}`) }}
            cache={cacheOptions}
            alt={`Demo photo ${index}`}
            className={styles.tile}
            fallback={<div className={styles.tilePlaceholder} />}
          />
        ))}
      </div>

      <div className={styles.stageActions}>
        <button
          type="button"
          className={styles.primaryButton}
          onClick={() => setPass((n) => n + 1)}
        >
          Reload the gallery
        </button>
        <span className={styles.actionNote}>
          Hit rate {formatPercent(metrics.hitRate)} over {metrics.totalRequests}{" "}
          requests
        </span>
      </div>

      <p className={styles.stageHint}>
        The first pass fetches six images. Reload and the tiles come back
        instantly with an empty log — then switch the strategy to{" "}
        <code>network-only</code> and reload again to see the difference.
      </p>
    </div>
  );
}
