/**
 * Which engine the demo runs on a device: the native plugin, or the JS core
 * inside the WebView. The browser only has the JS core.
 *
 * Kept in localStorage so a choice survives the reload that applies it. Set
 * from the Test tab's toggle, or by the e2e suites with the
 * `mctest://engine/<native|js>` deep link.
 */
import { Capacitor } from '@capacitor/core';

export type Engine = 'native' | 'js';

const STORAGE_KEY = 'media-cache-demo.engine';

export function currentEngine(): Engine {
  if (Capacitor.getPlatform() === 'web') return 'js';
  try {
    return localStorage.getItem(STORAGE_KEY) === 'js' ? 'js' : 'native';
  } catch {
    return 'native';
  }
}

/** Persist the choice and reload, so the app cache is rebuilt on it. */
export function switchEngine(engine: Engine): void {
  if (engine === currentEngine()) return;
  localStorage.setItem(STORAGE_KEY, engine);
  window.location.reload();
}

/** `mctest://engine/js` → `'js'`; anything else → null. */
export function parseEngineUrl(url: string | null | undefined): Engine | null {
  if (!url) return null;
  const m = /^mctest:\/\/engine\/(native|js)\b/.exec(url);
  return m ? (m[1] as Engine) : null;
}
