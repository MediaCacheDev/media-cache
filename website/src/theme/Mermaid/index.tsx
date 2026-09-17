import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Mermaid from "@theme-original/Mermaid";
import type MermaidType from "@theme/Mermaid";
import type { WrapperProps } from "@docusaurus/types";
import {
  TransformWrapper,
  TransformComponent,
  type ReactZoomPanPinchRef,
} from "react-zoom-pan-pinch";
import styles from "./styles.module.css";

type Props = WrapperProps<typeof MermaidType>;

/** Duration of the fit animation, and of the toolbar's reset. */
const FIT_MS = 150;

/** Ceiling for zooming in, and therefore for the derived floor as well. */
const MAX_SCALE = 12;

/**
 * The floor to use before a diagram has been measured. Low enough never to
 * clamp the first fit, which is what establishes the real floor.
 */
const UNMEASURED_FLOOR = 0.05;

/**
 * The scale at which the whole diagram is on screen - the same calculation
 * `zoomToElement` does, so fitting never has to fight the floor we derive
 * from it. Not 1: the overlay lets the SVG past its inline `max-width`, so a
 * wide diagram fits well below 1 and a small one above it.
 */
function fitScaleOf(api: ReactZoomPanPinchRef, svg: SVGElement): number | null {
  const wrapper = api.instance.wrapperComponent;
  if (!wrapper) return null;
  const rect = svg.getBoundingClientRect();
  const scale = api.instance.state.scale || 1;
  const width = rect.width / scale;
  const height = rect.height / scale;
  if (!width || !height) return null;
  return Math.min(wrapper.offsetWidth / width, wrapper.offsetHeight / height);
}

/**
 * Wraps the theme's Mermaid renderer so any diagram can be opened in a
 * full-viewport overlay with zoom / pan / reset (like a maximised image
 * preview). The inline diagram is left exactly as the theme renders it; the
 * overlay mounts a *second* Mermaid instance (each gets its own random id, so
 * there's no clash) only while open.
 */
export default function MermaidWrapper(props: Props): React.JSX.Element {
  const [open, setOpen] = useState(false);
  // Zooming out past the fitted view only shrinks the diagram into the middle
  // of an increasingly empty panel - nothing more of it comes into view - so
  // the fit is where zooming out stops.
  const [minScale, setMinScale] = useState(UNMEASURED_FLOOR);
  const apiRef = useRef<ReactZoomPanPinchRef | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);

  const openLightbox = useCallback(() => setOpen(true), []);
  const close = useCallback(() => setOpen(false), []);

  /** Show the whole diagram, and make that scale the new floor. */
  const fitToViewport = useCallback(() => {
    const api = apiRef.current;
    if (!api) return;
    const svg = hostRef.current?.querySelector("svg");
    if (!svg) {
      api.resetTransform();
      return;
    }
    const fit = fitScaleOf(api, svg);
    if (fit) {
      // Capped, so a diagram small enough to fit several times over cannot put
      // the floor above the ceiling.
      const floor = Math.min(fit, MAX_SCALE);
      // Applied to the live instance as well as to state: the fit below runs
      // before React re-renders with the new prop, and a floor left over from
      // a larger window would otherwise clamp it.
      api.instance.setup.minScale = floor;
      setMinScale(floor);
    }
    api.zoomToElement(svg as unknown as HTMLElement, undefined, FIT_MS);
  }, []);

  // Lock body scroll + close on Escape while the overlay is open.
  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKey);
    };
  }, [open, close]);

  // Mermaid renders its SVG asynchronously; once it lands, fit it to the
  // viewport so the diagram opens large and centred.
  useEffect(() => {
    if (!open) return;
    const host = hostRef.current;
    if (!host) return;
    let fitted = false;
    const fit = () => {
      if (fitted) return;
      if (host.querySelector("svg") && apiRef.current) {
        fitted = true;
        requestAnimationFrame(fitToViewport);
      }
    };
    fit();
    const mo = new MutationObserver(fit);
    mo.observe(host, { childList: true, subtree: true });
    return () => {
      mo.disconnect();
      // The next diagram - or this one at a different window size - measures
      // its own floor, and must not inherit this one.
      setMinScale(UNMEASURED_FLOOR);
    };
  }, [open, fitToViewport]);

  return (
    <>
      <div
        className={styles.inlineWrap}
        role="button"
        tabIndex={0}
        aria-label="Maximise diagram (zoom & pan)"
        title="Click to maximise (zoom & pan)"
        onClick={openLightbox}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            openLightbox();
          }
        }}
      >
        <Mermaid {...props} />
        <span className={styles.expandBadge} aria-hidden="true">
          <ExpandIcon />
        </span>
      </div>

      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className={styles.backdrop}
            role="dialog"
            aria-modal="true"
            onClick={(e) => {
              if (e.target === e.currentTarget) close();
            }}
          >
            <div className={styles.panel}>
              <div className={styles.toolbar}>
                <button
                  type="button"
                  onClick={() => apiRef.current?.zoomIn()}
                  aria-label="Zoom in"
                  title="Zoom in"
                >
                  +
                </button>
                <button
                  type="button"
                  onClick={() => apiRef.current?.zoomOut()}
                  aria-label="Zoom out"
                  title="Zoom out"
                >
                  −
                </button>
                <button
                  type="button"
                  onClick={fitToViewport}
                  aria-label="Reset view"
                  title="Reset / fit"
                >
                  ⤢
                </button>
                <button
                  type="button"
                  className={styles.closeBtn}
                  onClick={close}
                  aria-label="Close (Esc)"
                  title="Close (Esc)"
                >
                  ✕
                </button>
              </div>

              {/* Double-click anywhere in the stage refits, rather than the
                  library's reset-to-1 - with a floor at the fitted scale, 1 is
                  an arbitrary place to land and can sit below the floor. */}
              <div className={styles.stage} onDoubleClick={fitToViewport}>
                <TransformWrapper
                  ref={apiRef}
                  minScale={minScale}
                  maxScale={MAX_SCALE}
                  limitToBounds={false}
                  centerOnInit
                  doubleClick={{ disabled: true }}
                  wheel={{ step: 0.15 }}
                >
                  <TransformComponent
                    wrapperStyle={{ width: "100%", height: "100%" }}
                    contentStyle={{
                      width: "100%",
                      height: "100%",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <div ref={hostRef} className={styles.diagramHost}>
                      <Mermaid {...props} />
                    </div>
                  </TransformComponent>
                </TransformWrapper>
              </div>

              <div className={styles.hint}>
                scroll to zoom · drag to pan · double-click to fit · Esc to close
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

function ExpandIcon(): React.JSX.Element {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M15 3h6v6" />
      <path d="M9 21H3v-6" />
      <path d="M21 3l-7 7" />
      <path d="M3 21l7-7" />
    </svg>
  );
}
