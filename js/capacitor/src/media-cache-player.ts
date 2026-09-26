import { Capacitor } from '@capacitor/core';
import type { CacheInstance } from './cache-instance';
import { getPluginRef } from './plugin-ref';
import type { MediaCachePlugin, StreamingSessionOptions, VideoShape, VideoPlaybackEvent, VideoCacheProgressEvent } from './definitions';

const PLAYER_TAG = 'media-cache-player';

/**
 * `<media-cache-player>` - inline video player web component with two tiers.
 *
 * Two playback tiers, selected via the `playback-mode` attribute (mirrors React
 * Native's `<CachedVideo>` / `<StreamingVideo>` split and Flutter's
 * `VideoPlayerController.cached` / `.cachedDownload` tiers):
 *
 * - `playback-mode="stream"` (default) - **stream-while-cache**. On native
 *   (iOS/Android) the component positions a native AVPlayer / ExoPlayer overlay
 *   at the exact screen coordinates of this element and keeps it in sync with
 *   scrolling and resizing, feeding it from the cache `MediaCacheDataSource` /
 *   resource loader. On web, `cache.stream()` drives an embedded `<video>`
 *   (MSE feed or Service-Worker serve-and-fill).
 * - `playback-mode="download"` - **download-then-play** (simple tier). Runs
 *   `cache.get()` to fully download the file first, then plays the finished
 *   local file through the **same native overlay player** (reusing the
 *   hole-punch stacking) - just with no cache data source / resource loader in
 *   the playback path. The player is native (not a WebView `<video>`) for
 *   performance and correct z-stacking on both tiers. On web there is no native
 *   layer, so the embedded `<video>` plays the local blob directly. Consumers
 *   who specifically want a plain WebView `<video>` can call `MediaCache.get()`
 *   and wire up their own `<video src>`.
 *
 * The cache is handed over as a property rather than an attribute - an
 * attribute can only carry a string, and the cache a player reads from is the
 * instance `MediaCache.create(...)` gave you:
 *
 * ```html
 * <!-- streaming (default) -->
 * <media-cache-player
 *   url="https://cdn.example.com/video.mp4"
 *   style="width: 100%; aspect-ratio: 16/9;"
 * ></media-cache-player>
 *
 * <!-- download-then-play -->
 * <media-cache-player
 *   url="https://cdn.example.com/video.mp4"
 *   playback-mode="download"
 *   style="width: 100%; aspect-ratio: 16/9;"
 * ></media-cache-player>
 * ```
 * ```ts
 * const cache = await MediaCache.create();
 * for (const el of document.querySelectorAll('media-cache-player')) {
 *   (el as MediaCachePlayerElement).cache = cache;
 * }
 * ```
 */
export class MediaCachePlayerElement extends HTMLElement {
  static get observedAttributes(): string[] {
    return ['player-id', 'player-position', 'muted', 'loop', 'volume', 'rate'];
  }

  private _playerId: string | null = null;
  private _cacheKey: string | null = null;
  private _resizeObserver: ResizeObserver | null = null;
  private _scrollHandler: (() => void) | null = null;
  private _rafId: number | null = null;
  private _eventRemover: (() => Promise<void>) | null = null;
  private _cacheProgressRemover: (() => Promise<void>) | null = null;
  private _lastBounds = { x: 0, y: 0, w: 0, h: 0 };
  private _isNative = Capacitor.isNativePlatform();
  private _destroyed = false;
  private _boundsSendPending = false;

  /**
   * The cache this player reads from - set it before `create()` (or before
   * the first `play()`, which creates on demand). Required: there is no
   * ambient cache to fall back to.
   */
  cache: CacheInstance | null = null;

  // Public state
  currentTime = 0;
  duration = 0;
  isPlaying = false;
  error: string | null = null;

  get playerId(): string | null { return this._playerId; }
  get cacheKey(): string | null { return this._cacheKey; }

  private _getPlugin(): MediaCachePlugin | null {
    return getPluginRef();
  }

  attributeChangedCallback(name: string, _old: string | null, value: string | null): void {
    if (name === 'player-id') {
      this._playerId = value;
      if (value) {
        this._destroyed = false;
        this._lastBounds = { x: 0, y: 0, w: 0, h: 0 };
        this._sendBoundsNow();
      }
    } else if (name === 'player-position') {
      if (value === 'behind' && this._isNative) {
        this._applyBehindTransparency();
      } else if (this._isNative) {
        this._removeBehindTransparency();
      }
    } else if (name === 'muted') {
      void this.setMuted(value !== null);
    } else if (name === 'loop') {
      void this.setLoop(value !== null);
    } else if (name === 'volume') {
      const v = value !== null ? parseFloat(value) : NaN;
      if (!Number.isNaN(v)) void this.setVolume(v);
    } else if (name === 'rate') {
      const r = value !== null ? parseFloat(value) : NaN;
      if (!Number.isNaN(r)) void this.setRate(r);
    }
  }

  /**
   * Read the current playback attributes. `muted`/`loop` are boolean
   * attributes (present = true); `volume`/`rate` are numeric.
   */
  private _readPlaybackAttrs(): {
    muted?: boolean;
    loop?: boolean;
    volume?: number;
    rate?: number;
  } {
    const out: { muted?: boolean; loop?: boolean; volume?: number; rate?: number } = {};
    if (this.hasAttribute('muted')) out.muted = true;
    if (this.hasAttribute('loop')) out.loop = true;
    const vol = this.getAttribute('volume');
    if (vol !== null && !Number.isNaN(parseFloat(vol))) out.volume = parseFloat(vol);
    const rate = this.getAttribute('rate');
    if (rate !== null && !Number.isNaN(parseFloat(rate))) out.rate = parseFloat(rate);
    return out;
  }

  connectedCallback(): void {
    this.style.display = this.style.display || 'block';
    this.style.position = this.style.position || 'relative';
    this.style.overflow = 'hidden';

    if (this._isNative) {
      this.style.backgroundColor = 'transparent';
    }

    // If player-position="behind" was set before the element was connected,
    // attributeChangedCallback couldn't find DOM ancestors. Apply now.
    if (this.getAttribute('player-position') === 'behind' && this._isNative) {
      this._applyBehindTransparency();
    }

    this._startObserving();
  }

  disconnectedCallback(): void {
    this._stopObserving();
    this._removeBehindTransparency();
    if (this._playerId) {
      this.destroy().catch(() => {});
    }
  }

  // ── Public API ────────────────────────────────────────────────

  async create(): Promise<void> {
    if (this._playerId) return;

    const cache = this.cache;
    const url = this.getAttribute('url');
    if (!cache || !url) {
      console.error(`<${PLAYER_TAG}>: the 'cache' property and the 'url' attribute are required`);
      return;
    }

    const plugin = this._getPlugin();
    if (!plugin) {
      console.error(`<${PLAYER_TAG}>: MediaCache plugin not available`);
      return;
    }

    const downloadMode =
      (this.getAttribute('prefetch-strategy') as 'progressive' | 'full') ?? 'progressive';
    const cacheStrategy = this.getAttribute('cache-strategy') as any;
    const mimeType = this.getAttribute('mime-type') ?? undefined;
    const playerPosition =
      (this.getAttribute('player-position') as 'overlay' | 'behind') || undefined;
    const isDownload = this.getAttribute('playback-mode') === 'download';
    // Optional full streaming option bundle (`stream-options` JSON attribute)
    // for the streaming tier, making the streamed video a first-class cache
    // entry. Parse defensively so a malformed attribute doesn't break player
    // creation.
    let streamOptionsAttr: Partial<StreamingSessionOptions> | undefined;
    const rawStreamOptions = this.getAttribute('stream-options');
    if (rawStreamOptions) {
      try {
        streamOptionsAttr = JSON.parse(rawStreamOptions);
      } catch {
        console.warn(`<${PLAYER_TAG}>: ignoring malformed stream-options attribute`);
      }
    }
    const videoEvictionMode =
      (this.getAttribute('video-eviction-mode') as VideoShape) || undefined;

    // Download-then-play (simple tier): fully download the file via get()
    // first, then hand the resolved local file to the SAME native overlay
    // player (reusing the hole-punch stacking) - but with no cache data source
    // / resource loader in the playback path. The native player (not a WebView
    // <video>) plays it for performance + correct z-stacking. Consumers who
    // want a plain WebView <video> can do `MediaCache.get()` + their own
    // `<video src>` instead.
    let localSrc: string | undefined;
    if (isDownload) {
      let media: { src?: string; key?: string } | null = null;
      try {
        media = await cache.get(url, cacheStrategy ? { strategy: cacheStrategy } : {});
      } catch (e) {
        this.error = (e as Error)?.message ?? 'Download failed';
        this.dispatchEvent(new CustomEvent('player-error', { detail: { error: this.error } }));
        return;
      }
      if (this._destroyed) return;
      if (!media || !media.src) {
        this.error = 'Download produced no local file';
        this.dispatchEvent(new CustomEvent('player-error', { detail: { error: this.error } }));
        return;
      }
      localSrc = media.src;
    }

    // Fold the streaming-tier knobs into a single `StreamingSessionOptions`
    // bundle. `downloadMode` and the `cache-strategy` shorthand seed it; the
    // parsed `stream-options` attribute wins (so `strategy` from there overrides
    // the shorthand), and the dedicated `video-eviction-mode` attribute wins
    // last. Only attached for the streaming tier - the download tier plays the
    // already-resolved local file.
    const streamOptions: StreamingSessionOptions = {
      downloadMode,
      ...(cacheStrategy ? { strategy: cacheStrategy } : {}),
      ...(streamOptionsAttr ?? {}),
      ...(videoEvictionMode ? { videoEvictionMode } : {}),
    };

    const result = await cache.createPlayer({
      url,
      mimeType,
      playerPosition,
      playbackMode: isDownload ? 'download' : 'stream',
      localSrc,
      ...(isDownload ? {} : { options: streamOptions }),
      ...this._readPlaybackAttrs(),
    });

    this._playerId = result.playerId;
    this._cacheKey = result.cacheKey;

    const handle = await plugin.addListener('videoPlaybackEvent', (evt: VideoPlaybackEvent) => {
      if (evt.playerId !== this._playerId) return;
      if (evt.error) {
        this.error = evt.error;
        this.isPlaying = false;
        this.dispatchEvent(new CustomEvent('player-error', { detail: evt }));
        return;
      }
      if (evt.currentTime !== undefined) this.currentTime = evt.currentTime;
      if (evt.duration !== undefined && evt.duration > 0) this.duration = evt.duration;
      if (evt.isPlaying !== undefined) this.isPlaying = evt.isPlaying;
      this.dispatchEvent(new CustomEvent('player-update', { detail: evt }));
    });
    this._eventRemover = handle.remove;

    // Forward cache progress the same way as playback events so component
    // users get a buffer-bar feed without wiring a second listener. Both
    // cores (web MSE push + native C++ CacheProgress push) deliver an
    // identical `{ cachedBytes, totalSize, percent, ranges }` payload.
    const cacheHandle = await plugin.addListener('videoCacheProgress', (evt: VideoCacheProgressEvent) => {
      if (evt.playerId !== this._playerId) return;
      this.dispatchEvent(new CustomEvent('player-cache-progress', { detail: evt }));
    });
    this._cacheProgressRemover = cacheHandle.remove;

    this._sendBoundsNow();
  }

  async play(): Promise<void> {
    if (!this._playerId) await this.create();
    if (!this._playerId) return;
    const plugin = this._getPlugin();
    if (plugin) await plugin.playerPlay({ playerId: this._playerId });
  }

  async pause(): Promise<void> {
    if (!this._playerId) return;
    const plugin = this._getPlugin();
    if (plugin) await plugin.playerPause({ playerId: this._playerId });
  }

  async seek(positionMs: number): Promise<void> {
    if (!this._playerId) return;
    const plugin = this._getPlugin();
    if (plugin) await plugin.playerSeek({ playerId: this._playerId, positionMs });
  }

  async setFullscreen(fullscreen: boolean): Promise<void> {
    if (!this._playerId) return;
    const plugin = this._getPlugin();
    if (plugin) await plugin.playerSetFullscreen({ playerId: this._playerId, fullscreen });
  }

  async setMuted(muted: boolean): Promise<void> {
    if (!this._playerId) return;
    const plugin = this._getPlugin();
    if (plugin) await plugin.playerSetMuted({ playerId: this._playerId, muted });
  }

  async setVolume(volume: number): Promise<void> {
    if (!this._playerId) return;
    const plugin = this._getPlugin();
    if (plugin) await plugin.playerSetVolume({ playerId: this._playerId, volume });
  }

  async setRate(rate: number): Promise<void> {
    if (!this._playerId) return;
    const plugin = this._getPlugin();
    if (plugin) await plugin.playerSetRate({ playerId: this._playerId, rate });
  }

  async setLoop(loop: boolean): Promise<void> {
    if (!this._playerId) return;
    const plugin = this._getPlugin();
    if (plugin) await plugin.playerSetLoop({ playerId: this._playerId, loop });
  }

  async destroy(): Promise<void> {
    if (this._destroyed) return;
    this._destroyed = true;

    if (this._eventRemover) {
      await this._eventRemover();
      this._eventRemover = null;
    }

    if (this._cacheProgressRemover) {
      await this._cacheProgressRemover();
      this._cacheProgressRemover = null;
    }

    if (this._playerId) {
      const plugin = this._getPlugin();
      if (plugin) await plugin.destroyPlayer({ playerId: this._playerId }).catch(() => {});
      this._playerId = null;
      this._cacheKey = null;
    }

    this.isPlaying = false;
    this.currentTime = 0;
    this.duration = 0;
    this.error = null;
  }

  // ── Bounds tracking ───────────────────────────────────────────

  /**
   * Compute the visible clip rect by intersecting the bounding rects of all
   * clipping ancestors (any element with overflow hidden/scroll/auto).
   * This is framework-agnostic - it works with Ionic headers, tab bars,
   * carousels, side panels, or any container that clips its children.
   */
  private _getClipRect(): { clipTop?: number; clipBottom?: number; clipLeft?: number; clipRight?: number } | null {
    if (this.getAttribute('player-position') !== 'behind') return null;

    const dpr = window.devicePixelRatio || 1;

    // Start with the full viewport
    let top = 0;
    let left = 0;
    let bottom = window.innerHeight;
    let right = window.innerWidth;

    let el: Element | null = this.parentElement;
    while (el && el !== document.documentElement) {
      if (this._isClippingElement(el)) {
        const r = el.getBoundingClientRect();
        top = Math.max(top, r.top);
        left = Math.max(left, r.left);
        bottom = Math.min(bottom, r.bottom);
        right = Math.min(right, r.right);
      }
      el = el.parentElement;
    }

    return {
      clipTop: Math.round(top * dpr),
      clipBottom: Math.round(bottom * dpr),
      clipLeft: Math.round(left * dpr),
      clipRight: Math.round(right * dpr),
    };
  }

  private _isClippingElement(el: Element): boolean {
    const tag = el.tagName;
    // Ionic content/tabs are scroll containers that clip their children
    if (tag === 'ION-CONTENT' || tag === 'ION-TABS') return true;

    const style = getComputedStyle(el);
    const ov = style.overflow;
    const ovx = style.overflowX;
    const ovy = style.overflowY;
    return ov === 'hidden' || ov === 'scroll' || ov === 'auto'
      || ovx === 'hidden' || ovx === 'scroll' || ovx === 'auto'
      || ovy === 'hidden' || ovy === 'scroll' || ovy === 'auto';
  }

  /**
   * Immediately compute and send bounds to the native layer.
   * Resets the dedup cache so the next call always goes through.
   */
  private _sendBoundsNow(): void {
    if (!this._playerId || this._destroyed) return;

    const plugin = this._getPlugin();
    if (!plugin) return;

    const rect = this.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const x = Math.round(rect.left * dpr);
    const y = Math.round(rect.top * dpr);
    const w = Math.round(rect.width * dpr);
    const h = Math.round(rect.height * dpr);

    this._lastBounds = { x, y, w, h };

    plugin.updatePlayerBounds({
      playerId: this._playerId,
      x, y, width: w, height: h,
      ...this._getClipRect(),
    }).catch(() => {});
  }

  /**
   * Throttled bounds sender - coalesces rapid scroll/resize events
   * into one native call per animation frame.
   */
  private _scheduleBoundsUpdate = (): void => {
    if (this._boundsSendPending || !this._playerId || this._destroyed) return;
    this._boundsSendPending = true;
    this._rafId = requestAnimationFrame(() => {
      this._boundsSendPending = false;
      this._rafId = null;

      if (!this._playerId || this._destroyed) return;

      const plugin = this._getPlugin();
      if (!plugin) return;

      const rect = this.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const x = Math.round(rect.left * dpr);
      const y = Math.round(rect.top * dpr);
      const w = Math.round(rect.width * dpr);
      const h = Math.round(rect.height * dpr);

      if (x === this._lastBounds.x && y === this._lastBounds.y &&
          w === this._lastBounds.w && h === this._lastBounds.h) {
        return;
      }
      this._lastBounds = { x, y, w, h };

      plugin.updatePlayerBounds({
        playerId: this._playerId,
        x, y, width: w, height: h,
        ...this._getClipRect(),
      }).catch(() => {});
    });
  };

  private _startObserving(): void {
    this._resizeObserver = new ResizeObserver(this._scheduleBoundsUpdate);
    this._resizeObserver.observe(this);

    this._scrollHandler = this._scheduleBoundsUpdate;

    // Ionic uses a shadow-DOM scroll container - enable scrollEvents on
    // ion-content then listen for the custom ionScroll event.
    const ionContent = this.closest('ion-content');
    if (ionContent) {
      (ionContent as any).scrollEvents = true;
      ionContent.addEventListener('ionScroll', this._scrollHandler, { passive: true });
    }

    window.addEventListener('scroll', this._scrollHandler, { passive: true, capture: true });
    window.addEventListener('resize', this._scrollHandler, { passive: true });
  }

  private _stopObserving(): void {
    this._resizeObserver?.disconnect();
    this._resizeObserver = null;

    if (this._rafId !== null) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }

    if (this._scrollHandler) {
      const ionContent = this.closest('ion-content');
      ionContent?.removeEventListener('ionScroll', this._scrollHandler);
      window.removeEventListener('scroll', this._scrollHandler, { capture: true } as any);
      window.removeEventListener('resize', this._scrollHandler);
      this._scrollHandler = null;
    }
  }

  private _behindStyleEl: HTMLStyleElement | null = null;

  /**
   * Best-effort CSS transparency for "behind" mode.
   * Injects a stylesheet that makes the full background chain transparent
   * so the native player view behind the WebView is visible, while keeping
   * the header/toolbar opaque so the player clips under navigation.
   */
  private _applyBehindTransparency(): void {
    if (this._behindStyleEl) return;

    // Resolve the toolbar background from the theme
    const toolbarBg =
      getComputedStyle(document.documentElement).getPropertyValue('--ion-toolbar-background').trim()
      || getComputedStyle(document.documentElement).getPropertyValue('--ion-color-primary').trim()
      || '#3880ff';

    const style = document.createElement('style');
    style.setAttribute('data-media-cache-behind', '');
    style.textContent = `
      html, body, ion-app, .ion-page, ion-page {
        background: transparent !important;
        --background: transparent !important;
        background-color: transparent !important;
      }
      ion-content {
        --background: transparent !important;
      }
      media-cache-player {
        background-color: transparent !important;
      }
      /* Keep header/toolbar opaque so player clips underneath */
      ion-header {
        background: ${toolbarBg} !important;
      }
      ion-header[translucent] {
        background: ${toolbarBg} !important;
      }
      ion-header::after {
        background: none !important;
      }
      ion-toolbar {
        --background: ${toolbarBg} !important;
      }
    `;
    document.head.appendChild(style);
    this._behindStyleEl = style;
  }

  /** Remove the behind-mode stylesheet if we switch back. */
  private _removeBehindTransparency(): void {
    if (this._behindStyleEl) {
      this._behindStyleEl.remove();
      this._behindStyleEl = null;
    }
  }
}

if (typeof customElements !== 'undefined' && !customElements.get(PLAYER_TAG)) {
  customElements.define(PLAYER_TAG, MediaCachePlayerElement);
}
