/**
 * The boundary between Docusaurus and a live cache.
 *
 * Two guards, and both are needed. `BrowserOnly` keeps the tree off the
 * prerenderer - Docusaurus statically renders every page, and
 * `MediaCache` touches storage APIs the moment it is constructed.
 * `React.lazy` keeps the library out of the shared docs bundle, so only this
 * route pays for it.
 *
 * (The bindings' own `isSSR` is not a substitute: it guards what the hooks do
 * once they are running on a client, not whether the module is evaluated on a
 * server.)
 */

import React, { Suspense } from "react";
import BrowserOnly from "@docusaurus/BrowserOnly";

import type { StageId } from "./routes";

const Workbench = React.lazy(() => import("./Workbench"));

export default function Playground({
  stage,
  onStage,
}: {
  stage: StageId;
  onStage(stage: StageId): void;
}) {
  return (
    <BrowserOnly fallback={<Loading />}>
      {() => (
        <Suspense fallback={<Loading />}>
          <Workbench stage={stage} onStage={onStage} />
        </Suspense>
      )}
    </BrowserOnly>
  );
}

function Loading() {
  return <p style={{ padding: "48px 0", textAlign: "center" }}>Loading the playground…</p>;
}
