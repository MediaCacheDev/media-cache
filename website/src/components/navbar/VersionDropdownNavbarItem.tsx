/**
 * Navbar "Versions" selector.
 *
 * Only the selected platform's TOP-LEVEL package(s) offer a version choice —
 * installing e.g. media-cache-react-native pins the media-cache /
 * mediacache-android / MediaCacheKit versions its release declared, so those
 * appear in a read-only, expandable "dependencies" tree under the version
 * list (nested: MediaCacheKit → CMediaCache). Most platforms have one top
 * package; Flutter has two independent installables, and family selections
 * ("All Hybrid") list each member's top package.
 *
 * Single top package: the trigger shows its version ("v1.2.0") and the menu
 * is one column. Multiple top packages: the trigger says "Versions" (no
 * single number is honest there) and the menu lays the package groups out
 * side by side as columns (wrapping on narrow screens; stacked on mobile).
 */
import React, { useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  PACKAGES,
  dependencyTree,
  primaryPackage,
  type DepNode,
} from "@site/src/platforms";
import { usePlatform, usePackageVersion } from "@site/src/lib/platform-context";
import { SelectorDropdown, useSelectorDropdown } from "./SelectorDropdown";

function DepRows({ nodes, depth, mobile }: { nodes: DepNode[]; depth: number; mobile: boolean }): ReactNode {
  return (
    <>
      {nodes.map((node) => (
        <React.Fragment key={node.pkgId}>
          <li className={clsx({ "menu__list-item": mobile })}>
            <div
              className="mc-selector-dep"
              style={{ paddingLeft: `${0.75 + depth * 0.8}rem` }}
            >
              <span className="mc-selector-dep-name">
                {PACKAGES[node.pkgId]?.label ?? node.pkgId}
              </span>
              <span className="mc-selector-dep-version">v{node.version}</span>
            </div>
          </li>
          <DepRows nodes={node.children} depth={depth + 1} mobile={mobile} />
        </React.Fragment>
      ))}
    </>
  );
}

/**
 * One top-level package: header + selectable versions + expandable read-only
 * dependency tree for the selected version. A separate component per package
 * so each gets its own storage-slot hook while the number of top packages
 * varies by selection.
 */
function PackageVersionGroup({ pkgId }: { pkgId: string }): ReactNode {
  const [version, setVersion] = usePackageVersion(pkgId);
  const [depsOpen, setDepsOpen] = useState(false);
  const { close, mobile } = useSelectorDropdown();
  const pkg = PACKAGES[pkgId];
  if (!pkg) return null;

  const itemClass = mobile ? "menu__link" : "dropdown__link";
  const activeClass = mobile ? "menu__link--active" : "dropdown__link--active";
  const deps = dependencyTree(pkgId, version);

  return (
    <>
      <li className={clsx("mc-selector-group", "mc-selector-group--pkg", { "menu__list-item": mobile })}>
        <span className="mc-selector-group-name">{pkg.label}</span>
        <span className="mc-selector-group-registry">({pkg.registry})</span>
      </li>
      {pkg.releases.map((release, i) => (
        <li key={release.version} className={clsx({ "menu__list-item": mobile })}>
          <button
            type="button"
            className={clsx(itemClass, "mc-selector-item", {
              [activeClass]: release.version === version,
            })}
            onClick={() => {
              setVersion(release.version);
              close();
            }}
          >
            {i === 0 ? `${release.version} (latest)` : release.version}
          </button>
        </li>
      ))}
      {deps.length > 0 && (
        <>
          <li className={clsx({ "menu__list-item": mobile })}>
            <button
              type="button"
              className={clsx("mc-selector-dep-toggle", {
                "mc-selector-dep-toggle--open": depsOpen,
              })}
              aria-expanded={depsOpen}
              onClick={() => setDepsOpen((o) => !o)}
            >
              <span className="mc-selector-dep-caret" aria-hidden="true">
                {depsOpen ? "▾" : "▸"}
              </span>
              dependencies of v{version}
            </button>
          </li>
          {depsOpen && <DepRows nodes={deps} depth={0} mobile={mobile} />}
        </>
      )}
    </>
  );
}

export default function VersionDropdownNavbarItem({
  mobile,
}: {
  mobile?: boolean;
}): ReactNode {
  const { platform } = usePlatform();
  const tops = platform.packages;
  const [primaryVersion] = usePackageVersion(primaryPackage(platform));
  const label = tops.length === 1 ? `v${primaryVersion}` : "Versions";

  return (
    <SelectorDropdown label={label} mobile={mobile} className="mc-version-dropdown" align="center">
      {mobile || tops.length === 1 ? (
        tops.map((pkgId) => <PackageVersionGroup key={pkgId} pkgId={pkgId} />)
      ) : (
        <li
          className="mc-version-columns"
          // fit-content: each column occupies only what its content needs
          // (media-cache is narrow, flutter_cached_video_player wide), capped
          // at 14rem after which text wraps at word boundaries. Below the cap
          // a column can't shrink under its longest unbroken token, so when
          // the sum still doesn't fit, the menu scrolls horizontally.
          style={{ gridTemplateColumns: `repeat(${tops.length}, fit-content(14rem))` }}
        >
          {tops.map((pkgId) => (
            <ul className="mc-version-col" key={pkgId}>
              <PackageVersionGroup pkgId={pkgId} />
            </ul>
          ))}
        </li>
      )}
    </SelectorDropdown>
  );
}
