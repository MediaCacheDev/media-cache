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

/**
 * Wraps the theme's Mermaid renderer so any diagram can be opened in a
 * full-viewport overlay with zoom / pan / reset (like a maximised image
 * preview). The inline diagram is left exactly as the theme renders it; the
 * overlay mounts a *second* Mermaid instance (each gets its own random id, so
 * there's no clash) only while open.
 */
export default function MermaidWrapper(props: Props): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const apiRef = useRef<ReactZoomPanPinchRef | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);

  const openLightbox = useCallback(() => setOpen(true), []);
  const close = useCallback(() => setOpen(false), []);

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
      const svg = host.querySelector("svg");
      if (svg && apiRef.current) {
        fitted = true;
        requestAnimationFrame(() =>
          apiRef.current?.zoomToElement(svg as unknown as HTMLElement, undefined, 150),
        );
      }
    };
    fit();
    const mo = new MutationObserver(fit);
    mo.observe(host, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, [open]);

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
                  onClick={() => {
                    const svg = hostRef.current?.querySelector("svg");
                    if (svg)
                      apiRef.current?.zoomToElement(svg as unknown as HTMLElement, undefined, 150);
                    else apiRef.current?.resetTransform();
                  }}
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

              <TransformWrapper
                ref={apiRef}
                minScale={0.2}
                maxScale={12}
                limitToBounds={false}
                centerOnInit
                doubleClick={{ mode: "reset" }}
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

              <div className={styles.hint}>
                scroll to zoom · drag to pan · double-click to reset · Esc to close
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
