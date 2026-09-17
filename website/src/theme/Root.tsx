/**
 * Theme Root - wraps the entire app (never unmounts across navigations) with
 * the global platform/version selection provider.
 * https://docusaurus.io/docs/swizzling#wrapper-your-site-with-root
 */
import React, { type ReactNode } from "react";
import { PlatformVersionProvider } from "@site/src/lib/platform-context";
import TocGateSync from "@site/src/components/TocGateSync";

export default function Root({ children }: { children: ReactNode }): ReactNode {
  return (
    <PlatformVersionProvider>
      <TocGateSync />
      {children}
    </PlatformVersionProvider>
  );
}
