/**
 * Platform-conditional content block.
 *
 * Targets can be at any granularity — family (`web`, `hybrid`, `native`),
 * platform (`react-native`, `ios`, …), or core (`js`, `cpp`). The section is
 * visible when any target intersects the selected platform's attribute set.
 *
 * Hidden variants stay in the DOM with the `hidden` attribute (same approach
 * as Docusaurus Tabs) so search indexing and anchors keep working.
 *
 * MDX usage (registered globally, no import needed):
 *   <PlatformSection platforms="react-native flutter"> … </PlatformSection>
 *   <PlatformSection platforms={["cpp"]} badge={false}> … </PlatformSection>
 */
import React, { type ReactNode } from "react";
import { usePlatform } from "@site/src/lib/platform-context";
import { normalizeTargets, targetLabel, useGate } from "@site/src/lib/gates";

export default function PlatformSection({
  platforms,
  badge = true,
  children,
}: {
  platforms: string | string[];
  badge?: boolean;
  children: ReactNode;
}): ReactNode {
  const targets = normalizeTargets(platforms);
  const visible = useGate({ platforms: targets });
  // Subscribe so the badge re-renders on selection change even when hidden.
  usePlatform();

  return (
    <div
      hidden={!visible}
      className="mc-platform-section"
      data-platforms={targets.join(" ")}
    >
      {badge && (
        <div className="mc-gate-badge" aria-hidden="true">
          {targets.map(targetLabel).join(" · ")}
        </div>
      )}
      {children}
    </div>
  );
}
