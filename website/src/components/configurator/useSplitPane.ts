import { useCallback, useEffect, useRef, useState } from "react";

/**
 * The two panes - selections on the left, generated code on the right - and
 * the three shapes they take.
 *
 * On a wide screen both are visible and the divider between them is
 * draggable, which is where the Configurator spends nearly all its life.
 * Dragging the divider hard against either edge parks it there and gives the
 * remaining pane the whole width; the same tab that appears at the edge
 * brings it back. Below `NARROW_MAX` there is no room for two, so exactly one
 * is on screen at a time and the code pane slides in over the selections.
 */
export type PaneMode = "split" | "code-only" | "pickers-only";

/** Bumped from `cfg-code-panel-w`: widths saved under the old key were
 *  clamped by rules this file no longer uses, and a stale one would pin a
 *  returning reader to a code pane far narrower than the current default. */
const WIDTH_KEY = "cfg-code-w";
const MODE_KEY = "cfg-pane-mode";

/**
 * Share of the row the code pane takes when nobody has dragged it. A fixed
 * pixel default cannot be right twice: 520px is a comfortable code column on
 * a 15" laptop and leaves 100px of pickers on a half-width window.
 */
const CODE_SHARE = 0.38;
/** Used for the very first paint only, before the row has been measured. */
export const CODE_PANEL_DEFAULT_W = 440;
export const CODE_PANEL_MIN_W = 300;
/** However wide the window, more code column than this is just whitespace. */
export const CODE_PANEL_MAX_W = 620;
/**
 * Width the pickers keep when the code pane grows - the point where dragging
 * left stops, short of parking the pickers entirely. Low enough that the code
 * pane can be made clearly dominant, high enough that the pills and the
 * numeric fields still lay out.
 */
export const PICKERS_MIN_W = 340;
/**
 * Distance from the divider's line to the code column's left edge - half of
 * the divider's track, and the same gutter every other edge in the layout
 * keeps (`--cfg-gutter` in configurator.css).
 */
export const CODE_PANEL_GUTTER = 16;
/**
 * How far past a pane's minimum the drag has to go before that pane is parked
 * rather than clamped. Wide enough that you cannot collapse a pane by
 * overshooting, narrow enough that deliberately shoving the divider at the
 * edge does what it looks like it should.
 */
const COLLAPSE_SLOP = 64;

/**
 * Matches Docusaurus's own sidebar breakpoint, so single-pane mode begins at
 * exactly the width where the docs sidebar folds into the hamburger and the
 * Configurator inherits the full page.
 */
const NARROW_MAX = 996;

/** How wide the code pane is allowed to be in a row of `available` px. */
function codeBounds(available: number) {
  const max = Math.max(CODE_PANEL_MIN_W, available - PICKERS_MIN_W);
  return { min: Math.min(CODE_PANEL_MIN_W, max), max };
}

/** Where it sits when the reader has expressed no preference. */
function preferredCodeW(available: number) {
  const { min, max } = codeBounds(available);
  const share = Math.round(available * CODE_SHARE);
  return Math.min(Math.max(share, min), Math.min(max, CODE_PANEL_MAX_W));
}

export interface SplitPane {
  /** Grid container - measured while dragging. */
  layoutRef: React.RefObject<HTMLDivElement | null>;
  /** Width of the code column in px, fed to the grid as `--cfg-code-w`. */
  codePanelW: number;
  mode: PaneMode;
  /** True once the viewport is too narrow for two panes. */
  narrow: boolean;
  /** Which pane the tab would reveal, and therefore how it is labelled. */
  tabTarget: "code" | "pickers";
  /** Whether the tab should be on screen at all. */
  tabVisible: boolean;
  /** The code changed while the code pane was out of sight. */
  unseenChanges: boolean;
  toggleTab: () => void;
  onResizeStart: (e: React.PointerEvent<HTMLDivElement>) => void;
  onResizeMove: (e: React.PointerEvent<HTMLDivElement>) => void;
  onResizeEnd: (e: React.PointerEvent<HTMLDivElement>) => void;
  onResizeReset: () => void;
}

/**
 * @param codeSignature Anything that changes when the generated code does.
 *   Used to light up the tab when a selection changed output the reader
 *   cannot currently see.
 */
export function useSplitPane(codeSignature: string): SplitPane {
  // Defaults, not storage: this runs during the static render too, where
  // there is no localStorage and no viewport. The stored preferences are
  // adopted in an effect below, once there is a browser to ask.
  //
  // `pinnedW` is null until the reader drags the divider: until then the code
  // pane follows the window instead of holding a pixel width that suits one
  // screen and starves another. Even once pinned it is a request, clamped
  // below against what the row can currently give.
  const [pinnedW, setPinnedW] = useState<number | null>(null);
  const [available, setAvailable] = useState(0);
  const [mode, setMode] = useState<PaneMode>("split");
  const [narrow, setNarrow] = useState(false);
  const [unseenChanges, setUnseenChanges] = useState(false);

  const layoutRef = useRef<HTMLDivElement>(null);
  const resizeDrag = useRef<{ pointerId: number; startPinned: number | null } | null>(null);

  const bounds = codeBounds(available);
  const codePanelW =
    available === 0
      ? CODE_PANEL_DEFAULT_W
      : Math.min(Math.max(pinnedW ?? preferredCodeW(available), bounds.min), bounds.max);

  useEffect(() => {
    const savedW = Number(localStorage.getItem(WIDTH_KEY));
    if (Number.isFinite(savedW) && savedW >= CODE_PANEL_MIN_W) setPinnedW(savedW);
    const savedMode = localStorage.getItem(MODE_KEY);
    if (savedMode === "code-only" || savedMode === "pickers-only") setMode(savedMode);
  }, []);

  // Resizing the window re-derives the width rather than leaving the panes at
  // whatever suited the old one - which is how the pickers ended up at 100px
  // on a half-width window.
  useEffect(() => {
    const el = layoutRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setAvailable(entry.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const mq = window.matchMedia(`(max-width: ${NARROW_MAX}px)`);
    const apply = () => setNarrow(mq.matches);
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);

  // Narrow screens start on the selections: the code is what you go and look
  // at once you have chosen something, and a reader who lands on a wall of
  // generated code has no idea what produced it.
  useEffect(() => {
    if (narrow) setMode("pickers-only");
  }, [narrow]);

  const codeHidden = mode === "pickers-only";

  // Skips the first run: arriving at a page is not a change to it.
  const lastSignature = useRef(codeSignature);
  useEffect(() => {
    if (lastSignature.current === codeSignature) return;
    lastSignature.current = codeSignature;
    if (codeHidden) setUnseenChanges(true);
  }, [codeSignature, codeHidden]);

  useEffect(() => {
    if (!codeHidden) setUnseenChanges(false);
  }, [codeHidden]);

  const persistMode = useCallback((next: PaneMode) => {
    setMode(next);
    // Only the wide-screen choice is a preference. Which pane a phone was
    // last looking at says nothing about the next visit, and restoring it
    // would open some readers straight into code.
    if (window.innerWidth > NARROW_MAX) {
      if (next === "split") localStorage.removeItem(MODE_KEY);
      else localStorage.setItem(MODE_KEY, next);
    }
  }, []);

  const toggleTab = useCallback(() => {
    if (narrow) {
      persistMode(codeHidden ? "code-only" : "pickers-only");
      return;
    }
    // Wide: the tab only exists while a pane is parked, so it restores.
    persistMode("split");
  }, [narrow, codeHidden, persistMode]);

  const onResizeStart = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      // The width as it was before the drag, kept in case the drag ends at an
      // edge - see onResizeEnd.
      resizeDrag.current = { pointerId: e.pointerId, startPinned: pinnedW };
      e.currentTarget.classList.add("dragging");
    },
    [pinnedW],
  );

  const onResizeMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!resizeDrag.current || resizeDrag.current.pointerId !== e.pointerId) return;
      const layout = layoutRef.current;
      if (!layout) return;
      const rect = layout.getBoundingClientRect();
      // Width the pointer is asking for, measured to the grid's right edge.
      const wanted = rect.right - e.clientX - CODE_PANEL_GUTTER;
      const { min, max } = codeBounds(rect.width);

      if (wanted < min - COLLAPSE_SLOP) {
        setMode("pickers-only");
        return;
      }
      if (wanted > max + COLLAPSE_SLOP) {
        setMode("code-only");
        return;
      }
      setMode("split");
      setPinnedW(Math.round(Math.min(max, Math.max(min, wanted))));
    },
    [],
  );

  const onResizeEnd = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = resizeDrag.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      resizeDrag.current = null;
      e.currentTarget.classList.remove("dragging");

      if (mode === "split") {
        setPinnedW(codePanelW);
        localStorage.setItem(WIDTH_KEY, String(codePanelW));
      } else {
        // Parked. On its way to the edge the drag swept through the clamped
        // zone and pinned the pane at its minimum, but that width is a side
        // effect of the gesture, not a size anybody picked - restoring the
        // pane from the tab would bring it back at its narrowest. Put back
        // whatever was there when the drag started instead.
        setPinnedW(drag.startPinned);
        if (drag.startPinned === null) localStorage.removeItem(WIDTH_KEY);
        else localStorage.setItem(WIDTH_KEY, String(drag.startPinned));
      }
      persistMode(mode);
    },
    [codePanelW, mode, persistMode],
  );

  // Double-click gives up the pinned width as well as the parked pane, so the
  // divider goes back to following the window.
  const onResizeReset = useCallback(() => {
    setPinnedW(null);
    localStorage.removeItem(WIDTH_KEY);
    persistMode("split");
  }, [persistMode]);

  return {
    layoutRef,
    codePanelW,
    mode,
    narrow,
    tabTarget: codeHidden ? "code" : "pickers",
    tabVisible: narrow || mode !== "split",
    unseenChanges,
    toggleTab,
    onResizeStart,
    onResizeMove,
    onResizeEnd,
    onResizeReset,
  };
}
