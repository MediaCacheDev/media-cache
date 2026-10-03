/**
 * `/playground/*`: one route component for every tab, registered as the parent
 * of the per-tab routes in docusaurus.config.ts.
 *
 * Being the parent is what keeps the live cache alive across tabs. Each tab
 * still gets its own URL and its own prerendered page, but moving between them
 * only changes the location this component reads - it is never unmounted, so
 * the cache, the request log and the stories carry on.
 */

import React, { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import Layout from "@theme/Layout";
import NotFoundContent from "@theme/NotFound/Content";
import { useHistory, useLocation } from "@docusaurus/router";
import Colophon from "@site/src/components/Colophon";

import Playground from "./index";
import { STAGES, stageFromPath, stagePath, type StageId } from "./routes";

export default function PlaygroundRoute() {
  const { pathname } = useLocation();
  const history = useHistory();
  const stage = stageFromPath(pathname);

  const onStage = useCallback(
    (next: StageId) => history.push(stagePath(next)),
    [history],
  );

  // A tab switch is a navigation, and Docusaurus treats it like any other: it
  // scrolls to the top in an ancestor's layout effect, and its skip-to-content
  // handler moves focus to the top of the page in a descendant's passive
  // effect. Switching tabs halfway down the page must leave the reader where
  // they were, so capture the scroll position and focused element before
  // either runs (this layout effect precedes the ancestor's), then put both
  // back: on the next frame, ahead of paint, and again after the descendant's
  // effect (a parent's effects run after its children's).
  const mounted = useRef(false);
  const restore = useRef<{ y: number; focus: Element | null } | null>(null);
  useLayoutEffect(() => {
    if (!mounted.current) {
      mounted.current = true;
      return;
    }
    const y = window.scrollY;
    restore.current = { y, focus: document.activeElement };
    const frame = requestAnimationFrame(() => window.scrollTo(0, y));
    return () => cancelAnimationFrame(frame);
  }, [pathname]);
  useEffect(() => {
    const saved = restore.current;
    if (!saved) return;
    restore.current = null;
    if (saved.focus instanceof HTMLElement && saved.focus.isConnected) {
      saved.focus.focus({ preventScroll: true });
    }
    window.scrollTo(0, saved.y);
  }, [pathname]);

  if (stage === null) {
    return (
      <Layout title="Page Not Found">
        <NotFoundContent />
      </Layout>
    );
  }

  const meta = STAGES.find((entry) => entry.id === stage)!;
  return (
    <Layout title={meta.title} description={meta.description}>
      <main className="container margin-vert--lg">
        <Playground stage={stage} onStage={onStage} />
        <Colophon />
      </main>
    </Layout>
  );
}
