// Copyright 2013 The Flutter Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

package io.flutter.plugins.videoplayer;

import android.content.Context;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.media3.common.MediaItem;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.exoplayer.source.MediaSource;
import androidx.media3.exoplayer.source.ProgressiveMediaSource;
import dev.mediacache.MediaCacheDataSourceFactory;
import dev.mediacache.CacheStrategy;
import dev.mediacache.GetOptions;
import dev.mediacache.MediaCache;
import dev.mediacache.StreamingSessionOptions;
import dev.mediacache.VideoDownloadMode;
import dev.mediacache.VideoMemberDataSourceFactory;
import dev.mediacache.VideoMemberStoreConfig;
import dev.mediacache.VideoShape;
import java.util.Collections;
import java.util.Map;

@UnstableApi
final class CacheVideoAsset extends VideoAsset {
    // Dart still sends the strategy as its index in this list.
    private static final String[] LEGACY_STRATEGY_TYPES = {
        "cache-first", "network-first", "stale-while-revalidate", "cache-only", "network-only",
    };

    private final long cachePtr;
    private final int downloadMode;
    private final int cacheStrategy;
    // Full per-session option bundle for the streamed entry (null = narrow path).
    // Carries the per-request subset (ttl/tags/headers/…) via getRequest() PLUS
    // the streaming knobs prefetchBytes/prefetchSeconds/fetchAheadSeconds/
    // videoStorageMode/videoEvictionMode/chunkSizeBytes so a per-video override
    // reaches the native session (previously these were hardcoded to 0 here).
    @Nullable private final StreamingSessionOptions streamOptions;
    // Per-call eviction unit, as its own wire string ("whole" | "chunk") because
    // it arrives beside the option bundle rather than inside it. null = unset,
    // which the core treats differently from an explicit "whole".
    @Nullable private final VideoShape videoEvictionMode;
    // Explicit adaptive format ("hls" | "dash" | null) - wins over URL extension
    // sniffing (signed manifest URLs frequently have no file extension).
    @Nullable private final String formatOverride;
    // Resolved cache key: an explicit `cacheKey` (else the normalised URL). Threaded
    // into the streaming write/read path so a user-supplied key is honored for video
    // identically to get()/put(). null falls back to the URL (URL-keyed default).
    @Nullable private final String cacheKey;
    @Nullable private MediaCacheDataSourceFactory dsFactory;
    // For HLS/DASH: the per-video member-store factory backing ExoPlayer. Owns a
    // VideoMemberStore (one cache entry per video) closed in destroyBackgroundSession().
    @Nullable private VideoMemberDataSourceFactory videoMemberDsFactory;

    CacheVideoAsset(@NonNull String uri, long cachePtr, int downloadMode, int cacheStrategy,
                    @Nullable StreamingSessionOptions streamOptions, @Nullable String videoEvictionMode,
                    @Nullable String formatOverride, @Nullable String cacheKey) {
        super(uri);
        this.cachePtr = cachePtr;
        this.downloadMode = downloadMode;
        this.cacheStrategy = cacheStrategy;
        this.streamOptions = streamOptions;
        this.videoEvictionMode = VideoShape.fromWire(videoEvictionMode);
        this.formatOverride = formatOverride;
        this.cacheKey = cacheKey;
    }

    @NonNull
    @Override
    public MediaItem getMediaItem() {
        return new MediaItem.Builder().setUri(assetUrl).build();
    }

    /**
     * The `bitrate` selection string ("highest"/"lowest"/"auto"/numeric) for
     * adaptive (HLS/DASH) ABR capping, or {@code null} when unset. Applied by the
     * player to its {@link androidx.media3.exoplayer.trackselection.DefaultTrackSelector}.
     */
    @Nullable
    @Override
    public String getBitrate() {
        return streamOptions != null ? streamOptions.getBitrate() : null;
    }

    @NonNull
    @Override
    public MediaSource.Factory getMediaSourceFactory(@NonNull Context context) {
        VideoDownloadMode strategy = downloadMode == 1
            ? VideoDownloadMode.FULL
            : VideoDownloadMode.PROGRESSIVE;
        CacheStrategy cs = CacheStrategy.fromType(
            cacheStrategy >= 0 && cacheStrategy < LEGACY_STRATEGY_TYPES.length
                ? LEGACY_STRATEGY_TYPES[cacheStrategy]
                : "cache-first");

        // The eviction unit arrives beside the bundle, so it wins over whatever
        // the serialized session options carried.
        VideoShape evictionMode = videoEvictionMode != null
            ? videoEvictionMode
            : (streamOptions != null ? streamOptions.getVideoEvictionMode() : null);
        long chunkSize = streamOptions != null ? streamOptions.getChunkSizeBytes() : 0L;

        String adaptiveFormat = formatOverride != null ? formatOverride : detectAdaptiveFormat(assetUrl);
        if (adaptiveFormat != null) {
            // HLS/DASH: route every manifest/segment/key fetch through a per-video
            // VideoMemberStore (one cache entry per video). DefaultMediaSourceFactory
            // auto-detects HLS vs DASH from the MediaItem URI. Signed-URL resolution
            // runs in Dart (resolved url passed as `uri`), so no resolver is wired.
            GetOptions req = streamOptions != null ? streamOptions.getRequest() : null;
            Map<String, String> headers =
                req != null ? req.getHeaders() : Collections.emptyMap();
            Boolean iqs = req != null ? req.getIncludeQueryString() : null;
            boolean includeQuery = iqs == null ? true : iqs;
            // Trailing args mirror the Kotlin data class's parent-entry request
            // defaults (ttl/tags/pinned/priority/credentials/version/
            // ignoreServerHeaders/retry) - Java can't use Kotlin default args, so
            // every param is passed; `null`/empty/false = "inherit". The resolved
            // `cacheKey` (7th arg) becomes the composite parent identity so an
            // explicit options.cacheKey groups distinct manifest URLs under one
            // video entry; for the default (no explicit key) it equals
            // normalizeUrl(url) - the same value the store would derive itself.
            VideoMemberStoreConfig config = new VideoMemberStoreConfig(
                cs, null, null, null, headers, includeQuery, cacheKey, evictionMode, chunkSize,
                adaptiveFormat, null, null, Collections.<String>emptyList(), false, null, null,
                null, null, null);
            videoMemberDsFactory =
                MediaCache.videoMemberDataSourceFactoryFromPtr(cachePtr, config);
            return new DefaultMediaSourceFactory(videoMemberDsFactory);
        }

        // Rebuild the per-session bundle with the resolved download `strategy`
        // (parsed via a separate field), preserving the streaming knobs the Dart
        // controller serialized: prefetchBytes / prefetchSeconds / fetchAhead /
        // videoStorageMode / chunkSizeBytes / bitrate. Passing 0/null here (the
        // old behaviour) silently dropped any per-video prefetch/fetch-ahead
        // override. The shape reaches the session only through this bundle.
        StreamingSessionOptions sessionOptions = streamOptions == null
            ? null
            : new StreamingSessionOptions(
                streamOptions.getRequest(), strategy,
                streamOptions.getPrefetchBytes(),
                streamOptions.getPrefetchSeconds(),
                streamOptions.getFetchAheadSeconds(),
                streamOptions.getVideoStorageMode(),
                evictionMode,
                chunkSize,
                streamOptions.getBitrate());
        dsFactory = new MediaCacheDataSourceFactory(
            cachePtr, strategy, cs, sessionOptions, cacheKey);
        return new ProgressiveMediaSource.Factory(dsFactory);
    }

    /**
     * Detect an adaptive-streaming format from the URL extension (query/fragment
     * stripped): {@code .m3u8}/{@code .m3u} → "hls", {@code .mpd} → "dash", else
     * {@code null} (progressive).
     */
    @Nullable
    private static String detectAdaptiveFormat(@NonNull String url) {
        String path = url;
        int q = path.indexOf('?');
        if (q >= 0) path = path.substring(0, q);
        int h = path.indexOf('#');
        if (h >= 0) path = path.substring(0, h);
        path = path.toLowerCase();
        if (path.endsWith(".m3u8") || path.endsWith(".m3u")) return "hls";
        if (path.endsWith(".mpd")) return "dash";
        return null;
    }

    void destroyBackgroundSession() {
        if (dsFactory != null) {
            dsFactory.destroyBackgroundSession();
        }
        // Close the per-video member store (HLS/DASH) before the cache is destroyed.
        if (videoMemberDsFactory != null) {
            videoMemberDsFactory.close();
            videoMemberDsFactory = null;
        }
    }
}
