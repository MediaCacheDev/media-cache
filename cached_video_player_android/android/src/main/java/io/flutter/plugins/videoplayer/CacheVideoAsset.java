// Copyright 2013 The Flutter Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

package io.flutter.plugins.videoplayer;

import android.content.Context;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.media3.common.MediaItem;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.source.MediaSource;
import androidx.media3.exoplayer.source.ProgressiveMediaSource;
import com.mediacache.CacheDataSourceFactory;
import com.mediacache.CacheStrategy;
import com.mediacache.GetOptions;
import com.mediacache.VideoDownloadMode;

@UnstableApi
final class CacheVideoAsset extends VideoAsset {
    private final long cachePtr;
    private final int downloadMode;
    private final int cacheStrategy;
    // Full per-request option bundle for the streamed entry (null = narrow path).
    @Nullable private final GetOptions streamOptions;
    // Per-call eviction granularity ("chunk" | "video"); null inherits default.
    @Nullable private final String evictionGranularity;
    @Nullable private CacheDataSourceFactory dsFactory;

    CacheVideoAsset(@NonNull String uri, long cachePtr, int downloadMode, int cacheStrategy,
                    @Nullable GetOptions streamOptions, @Nullable String evictionGranularity) {
        super(uri);
        this.cachePtr = cachePtr;
        this.downloadMode = downloadMode;
        this.cacheStrategy = cacheStrategy;
        this.streamOptions = streamOptions;
        this.evictionGranularity = evictionGranularity;
    }

    @NonNull
    @Override
    public MediaItem getMediaItem() {
        return new MediaItem.Builder().setUri(assetUrl).build();
    }

    @NonNull
    @Override
    public MediaSource.Factory getMediaSourceFactory(@NonNull Context context) {
        VideoDownloadMode strategy = downloadMode == 1
            ? VideoDownloadMode.FULL
            : VideoDownloadMode.PROGRESSIVE;
        CacheStrategy[] strategies = CacheStrategy.values();
        CacheStrategy cs = (cacheStrategy >= 0 && cacheStrategy < strategies.length)
            ? strategies[cacheStrategy]
            : CacheStrategy.CACHE_FIRST;
        dsFactory = new CacheDataSourceFactory(
            cachePtr, strategy, cs, streamOptions, evictionGranularity);
        return new ProgressiveMediaSource.Factory(dsFactory);
    }

    void destroyBackgroundSession() {
        if (dsFactory != null) {
            dsFactory.destroyBackgroundSession();
        }
    }
}
