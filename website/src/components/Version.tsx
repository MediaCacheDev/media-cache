/**
 * Version-conditional content block.
 *
 * Compares against the selected version of the current platform's primary
 * package by default; pin a specific package with `pkg` for cross-cutting
 * notes (e.g. a JS-core feature mentioned on a React Native page).
 *
 * MDX usage (registered globally, no import needed):
 *   <Version since="1.2">new API …</Version>
 *   <Version until="1.2">legacy API …</Version>
 *   <Version since="1.2" pkg="media-cache"> … </Version>
 */
import React, { type ReactNode } from "react";
import { usePlatform } from "@site/src/lib/platform-context";
import { useGate, versionBadgeLabel } from "@site/src/lib/gates";
import { primaryPackage } from "@site/src/platforms";

export default function Version({
  since,
  until,
  pkg,
  badge = true,
  children,
}: {
  since?: string;
  until?: string;
  pkg?: string;
  badge?: boolean;
  children: ReactNode;
}): ReactNode {
  const { platform } = usePlatform();
  const gate = { since, until, pkg };
  const visible = useGate(gate);

  return (
    <div
      hidden={!visible}
      className="mc-version-block"
      data-since={since}
      data-until={until}
      data-pkg={pkg}
    >
      {badge && (
        <div className="mc-gate-badge mc-gate-badge--version" aria-hidden="true">
          {versionBadgeLabel(gate, primaryPackage(platform))}
        </div>
      )}
      {children}
    </div>
  );
}
