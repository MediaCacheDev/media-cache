import type { MediaCache } from './media-cache';
import type { CacheStrategy, StreamingSessionOptions, VideoShape, VideoPlaybackEvent, VideoCacheProgressEvent } from './definitions';
import { NativeMediaCache } from './native-media-cache';
import type { PlayerHost, PlayerRequest, PlayerSession } from './player-session';

const PLAYER_TAG = 'media-cache-player';

/**
 * `<media-cache-player>` - inline video player web component with two tiers,
 * on either engine.
 *
 * Two playback tiers, selected via the `playback-mode` attribute (mirrors React
 * Native's `<CachedVideo>` / `<StreamingVideo>` split and Flutter's
 * `VideoPlayerController.cached` / `.cachedDownload` tiers):
 *
 * - `playback-mode="stream"` (default) - **stream-while-cache**.
 * - `playback-mode="download"` - **download-then-play**: `cache.get()` fully
 *   downloads the file first, then the finished local file plays.
 *
 * Which player runs depends on the engine behind `cache`:
 *
 * - **`NativeMediaCache`** - a native AVPlayer / ExoPlayer view positioned at
 *   this element's exact screen coordinates and kept in sync with scrolling and
 *   resizing, clipped to its clipping ancestors so it sits inline with the rest
 *   of the page. `player-position="overlay"` (default) puts the view above the
 *   WebView; `player-position="behind"` puts it behind, showing through a
 *   transparent cut-out so page content can be layered over it. The stream
 *   tier reads through the cache data source / resource loader; the download
 *   tier plays the local file through the same view.
 * - **`JsMediaCache`** - an HTML `<video>` inside this element, laid out and
 *   clipped by CSS like any other content (`player-position` does not apply).
 *   The stream tier feeds it through MSE (or a service worker) in the browser
 *   and on Android; iOS's WebView has no `MediaSource`, so there the player
 *   downloads, then plays.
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
 * const cache = await MediaCache.create({ ... });
 * for (const el of document.querySelectorAll('media-cache-player')) {
 *   (el as MediaCachePlayerElement).cache = cache;
 * }
 * ```
 *
 * Events: `player-update` (`VideoPlaybackEvent`), `player-error` and
 * `player-cache-progress` (`VideoCacheProgressEvent`, stream tier).
 */
export class MediaCachePlayerElement extends HTMLElement {
  static get observedAttributes(): string[] {
    return ['player-id', 'player-position', 'muted', 'loop', 'volume', 'rate'];
  }

  private _cache: MediaCache | null = null;
  private _session: PlayerSession | null = null;
  private _creating: Promise<void> | null = null;
  private _resizeObserver: ResizeObserver | null = null;
  private _scrollHandler: (() => void) | null = null;
  private _rafId: number | null = null;
  private _lastBounds = { x: 0, y: 0, w: 0, h: 0 };
  private _destroyed = false;
  private _boundsSendPending = false;

  // Public state
  currentTime = 0;
  duration = 0;
  isPlaying = false;
  error: string | null = null;

  /**
   * The cache this player reads from - set it before `create()` (or before
   * the first `play()`, which creates on demand). Required: there is no
   * ambient cache to fall back to.
   */
  get cache(): MediaCache | null {
    return this._cache;
  }

  set cache(cache: MediaCache | null) {
    this._cache = cache;
    this._syncPresentation();
    this._adoptFromAttribute();
  }

  get playerId(): string | null { return this._session?.playerId ?? null; }
  get cacheKey(): string | null { return this._session?.cacheKey || null; }

  /**
   * Whether the video is a native view the element positions, rather than a
   * `<video>` inside it. Only then do the overlay / cut-out presentation and
   * bounds tracking apply.
   */
  private get _nativeView(): boolean {
    return this._cache instanceof NativeMediaCache;
  }

  attributeChangedCallback(name: string, _old: string | null, value: string | null): void {
    if (name === 'player-id') {
      this._adoptFromAttribute();
    } else if (name === 'player-position') {
      this._syncPresentation();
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
   * Take over a native player created elsewhere (`cache.createPlayer(...)`),
   * named by the `player-id` attribute, so this element keeps its view lined
   * up. Waits for a `NativeMediaCache` - a JS engine's player lives inside its
   * element and has no id to adopt.
   */
  private _adoptFromAttribute(): void {
    const playerId = this.getAttribute('player-id');
    const cache = this._cache;
    if (!playerId || !(cache instanceof NativeMediaCache)) return;
    if (this._session?.playerId === playerId) return;
    this._session = cache._adoptPlayer(playerId);
    this._destroyed = false;
    this._lastBounds = { x: 0, y: 0, w: 0, h: 0 };
    this._sendBoundsNow();
  }

  /**
   * Apply or undo the native presentation: a transparent element so the view
   * shows through, and for `player-position="behind"` the transparent page
   * chain that makes the cut-out.
   */
  private _syncPresentation(): void {
    if (!this.isConnected) return;
    const native = this._nativeView;
    this.style.backgroundColor = native ? 'transparent' : '';
    if (native && this.getAttribute('player-position') === 'behind') {
      this._applyBehindTransparency();
    } else {
      this._removeBehindTransparency();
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
    // Clips a JS engine's `<video>` to the element; the native view is clipped
    // separately, to the element's clipping ancestors.
    this.style.overflow = 'hidden';

    // If player-position="behind" or the cache was set before the element was
    // connected, there were no DOM ancestors to style yet. Apply now.
    this._syncPresentation();

    this._startObserving();
  }

  disconnectedCallback(): void {
    this._stopObserving();
    this._removeBehindTransparency();
    if (this._session || this._creating) {
      this.destroy().catch(() => {});
    }
  }

  // ── Public API ────────────────────────────────────────────────

  create(): Promise<void> {
    if (this._session) return Promise.resolve();
    this._creating ??= this._create().finally(() => {
      this._creating = null;
    });
    return this._creating;
  }

  private async _create(): Promise<void> {
    const cache = this._cache;
    const url = this.getAttribute('url');
    if (!cache || !url) {
      console.error(`<${PLAYER_TAG}>: the 'cache' property and the 'url' attribute are required`);
      return;
    }
    const host = cache as MediaCache & Partial<PlayerHost>;
    if (typeof host._openPlayer !== 'function') {
      console.error(`<${PLAYER_TAG}>: the cache has no player - pass a NativeMediaCache or JsMediaCache`);
      return;
    }
    this._destroyed = false;
    this.error = null;

    const downloadMode =
      (this.getAttribute('prefetch-strategy') as 'progressive' | 'full') ?? 'progressive';
    const cacheStrategy = (this.getAttribute('cache-strategy') as CacheStrategy | null) ?? undefined;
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

    // Fold the streaming-tier knobs into a single `StreamingSessionOptions`
    // bundle. `downloadMode` and the `cache-strategy` shorthand seed it; the
    // parsed `stream-options` attribute wins (so `strategy` from there overrides
    // the shorthand), and the dedicated `video-eviction-mode` attribute wins
    // last. Unused on the download tier, which plays the resolved local file.
    const streamOptions: StreamingSessionOptions = {
      downloadMode,
      ...(cacheStrategy ? { strategy: cacheStrategy } : {}),
      ...(streamOptionsAttr ?? {}),
      ...(videoEvictionMode ? { videoEvictionMode } : {}),
    };

    const request: PlayerRequest = {
      url,
      mimeType,
      playerPosition,
      playbackMode: isDownload ? 'download' : 'stream',
      strategy: cacheStrategy,
      options: streamOptions,
      ...this._readPlaybackAttrs(),
      onPlayback: (evt) => this._onPlayback(evt),
      // Both engines deliver the same `{ cachedBytes, totalSize, percent,
      // ranges }` payload, so component users get a buffer-bar feed without
      // wiring a second listener.
      onCacheProgress: (evt: VideoCacheProgressEvent) => {
        this.dispatchEvent(new CustomEvent('player-cache-progress', { detail: evt }));
      },
    };

    let session: PlayerSession;
    try {
      session = await host._openPlayer(this, request);
    } catch (e) {
      this.error = (e as Error)?.message ?? (isDownload ? 'Download failed' : 'Player failed');
      this.dispatchEvent(new CustomEvent('player-error', { detail: { error: this.error } }));
      return;
    }
    if (this._destroyed) {
      await session.destroy().catch(() => {});
      return;
    }
    this._session = session;
    this._sendBoundsNow();
  }

  private _onPlayback(evt: VideoPlaybackEvent): void {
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
  }

  async play(): Promise<void> {
    if (!this._session) await this.create();
    await this._session?.play();
  }

  async pause(): Promise<void> {
    await this._session?.pause();
  }

  async seek(positionMs: number): Promise<void> {
    await this._session?.seek(positionMs);
  }

  async setFullscreen(fullscreen: boolean): Promise<void> {
    await this._session?.setFullscreen(fullscreen);
  }

  async setMuted(muted: boolean): Promise<void> {
    await this._session?.setMuted(muted);
  }

  async setVolume(volume: number): Promise<void> {
    await this._session?.setVolume(volume);
  }

  async setRate(rate: number): Promise<void> {
    await this._session?.setRate(rate);
  }

  async setLoop(loop: boolean): Promise<void> {
    await this._session?.setLoop(loop);
  }

  async destroy(): Promise<void> {
    if (this._destroyed) return;
    this._destroyed = true;

    const session = this._session;
    this._session = null;
    if (session) await session.destroy().catch(() => {});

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
    const session = this._session;
    if (!session?.updateBounds || this._destroyed) return;

    const rect = this.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const x = Math.round(rect.left * dpr);
    const y = Math.round(rect.top * dpr);
    const w = Math.round(rect.width * dpr);
    const h = Math.round(rect.height * dpr);

    this._lastBounds = { x, y, w, h };

    session.updateBounds({
      x, y, width: w, height: h,
      ...this._getClipRect(),
    }).catch(() => {});
  }

  /**
   * Throttled bounds sender - coalesces rapid scroll/resize events
   * into one native call per animation frame.
   */
  private _scheduleBoundsUpdate = (): void => {
    if (this._boundsSendPending || !this._session?.updateBounds || this._destroyed) return;
    this._boundsSendPending = true;
    this._rafId = requestAnimationFrame(() => {
      this._boundsSendPending = false;
      this._rafId = null;

      const session = this._session;
      if (!session?.updateBounds || this._destroyed) return;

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

      session.updateBounds({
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
