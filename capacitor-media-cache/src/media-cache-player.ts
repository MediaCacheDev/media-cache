import { Capacitor } from '@capacitor/core';
import { getPluginRef } from './plugin-ref';
import type { MediaCachePlugin, VideoPlaybackEvent } from './definitions';

const PLAYER_TAG = 'media-cache-player';

/**
 * `<media-cache-player>` — inline native video player web component.
 *
 * On native (iOS/Android) the component positions a native AVPlayer / ExoPlayer
 * overlay at the exact screen coordinates of this element and keeps it in sync
 * with scrolling and resizing.  On web, an HTML `<video>` is embedded directly.
 *
 * Usage:
 * ```html
 * <media-cache-player
 *   url="https://cdn.example.com/video.mp4"
 *   cache-id="my-cache"
 *   style="width: 100%; aspect-ratio: 16/9;"
 * ></media-cache-player>
 * ```
 */
export class MediaCachePlayerElement extends HTMLElement {
  static get observedAttributes(): string[] {
    return ['player-id'];
  }

  private _playerId: string | null = null;
  private _cacheKey: string | null = null;
  private _resizeObserver: ResizeObserver | null = null;
  private _scrollHandler: (() => void) | null = null;
  private _rafId: number | null = null;
  private _eventRemover: (() => Promise<void>) | null = null;
  private _lastBounds = { x: 0, y: 0, w: 0, h: 0 };
  private _isNative = Capacitor.isNativePlatform();
  private _destroyed = false;
  private _boundsSendPending = false;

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
    }
  }

  connectedCallback(): void {
    this.style.display = this.style.display || 'block';
    this.style.position = this.style.position || 'relative';
    this.style.overflow = 'hidden';

    if (this._isNative) {
      this.style.backgroundColor = 'transparent';
    }

    this._startObserving();
  }

  disconnectedCallback(): void {
    this._stopObserving();
    if (this._playerId) {
      this.destroy().catch(() => {});
    }
  }

  // ── Public API ────────────────────────────────────────────────

  async create(): Promise<void> {
    if (this._playerId) return;

    const cacheId = this.getAttribute('cache-id');
    const url = this.getAttribute('url');
    if (!cacheId || !url) {
      console.error(`<${PLAYER_TAG}>: cache-id and url attributes are required`);
      return;
    }

    const plugin = this._getPlugin();
    if (!plugin) {
      console.error(`<${PLAYER_TAG}>: MediaCache plugin not available`);
      return;
    }

    const prefetchStrategy =
      (this.getAttribute('prefetch-strategy') as 'progressive' | 'full') ?? 'progressive';
    const cacheStrategy = this.getAttribute('cache-strategy') as any;
    const mimeType = this.getAttribute('mime-type') ?? undefined;

    const result = await plugin.createPlayer({
      cacheId,
      url,
      prefetchStrategy,
      cacheStrategy: cacheStrategy || undefined,
      mimeType,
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

  async destroy(): Promise<void> {
    if (this._destroyed) return;
    this._destroyed = true;

    if (this._eventRemover) {
      await this._eventRemover();
      this._eventRemover = null;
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
    }).catch(() => {});
  }

  /**
   * Throttled bounds sender — coalesces rapid scroll/resize events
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
      }).catch(() => {});
    });
  };

  private _startObserving(): void {
    this._resizeObserver = new ResizeObserver(this._scheduleBoundsUpdate);
    this._resizeObserver.observe(this);

    this._scrollHandler = this._scheduleBoundsUpdate;

    // Ionic uses a shadow-DOM scroll container — enable scrollEvents on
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
}

if (typeof customElements !== 'undefined' && !customElements.get(PLAYER_TAG)) {
  customElements.define(PLAYER_TAG, MediaCachePlayerElement);
}
