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
import com.mediacache.VideoPrefetchStrategy;

@UnstableApi
final class CacheVideoAsset extends VideoAsset {
    private final long cachePtr;
    private final int prefetchStrategy;
    @Nullable private CacheDataSourceFactory dsFactory;

    CacheVideoAsset(@NonNull String uri, long cachePtr, int prefetchStrategy) {
        super(uri);
        this.cachePtr = cachePtr;
        this.prefetchStrategy = prefetchStrategy;
    }

    @NonNull
    @Override
    public MediaItem getMediaItem() {
        return new MediaItem.Builder().setUri(assetUrl).build();
    }

    @NonNull
    @Override
    public MediaSource.Factory getMediaSourceFactory(@NonNull Context context) {
        VideoPrefetchStrategy strategy = prefetchStrategy == 1
            ? VideoPrefetchStrategy.FULL
            : VideoPrefetchStrategy.PROGRESSIVE;
        dsFactory = new CacheDataSourceFactory(cachePtr, strategy);
        return new ProgressiveMediaSource.Factory(dsFactory);
    }

    void destroyBackgroundSession() {
        if (dsFactory != null) {
            dsFactory.destroyBackgroundSession();
        }
    }
}
