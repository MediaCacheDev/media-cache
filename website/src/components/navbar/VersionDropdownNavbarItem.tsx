/**
 * Navbar "Versions" selector.
 *
 * It works two different ways depending on where the reader is, because the
 * question "which version?" means two different things on the guides and on
 * the generated API reference.
 *
 * ── On the guides (default) ─────────────────────────────────────────────────
 *
 * The dropdown is the source of truth: the URL does not change, and
 * `<Version since/until>` blocks and gated sidebar entries re-render against
 * the selection. Only the selected platform's TOP-LEVEL package(s) offer a
 * choice - installing e.g. media-cache-react-native pins the media-cache /
 * media-cache-android / MediaCacheKit versions its release declared, so those
 * appear in a read-only, expandable "dependencies" tree under the version list
 * (nested: MediaCacheKit → CMediaCache). Most platforms have one top package;
 * Flutter has two independent installables, and family selections ("All
 * Hybrid") list each member's top package.
 *
 * Single top package: the trigger shows its version ("v1.2.0") and the menu is
 * one column. Multiple: the trigger says "Versions" (no single number is honest
 * there) and the menu lays the package groups out side by side as columns
 * (wrapping on narrow screens; stacked on mobile).
 *
 * ── On /api/** (route-aware) ────────────────────────────────────────────────
 *
 * The ROUTE is the source of truth and the dropdown mirrors it, because a
 * search hit, a bookmark or a link in a bug report carries a version in its
 * path and that has to beat whatever is left in the reader's storage from a
 * previous visit. The package likewise comes from the path rather than the
 * platform selection: the two are unrelated, and reading them from the platform
 * meant `/api/media-cache-capacitor/` offered versions of `media-cache` because
 * the default platform is React.
 *
 * An older release without a reference of its own (see `archived` in
 * api-packages.mjs) is read from the current one: picking it keeps the URL,
 * the trigger shows the release, and `DocVersionBanner` says which release the
 * page documents.
 */
import React, { useEffect, useMemo, useState, type ReactNode } from "react";
import clsx from "clsx";
import { useHistory, useLocation } from "@docusaurus/router";
import { useAllDocsData } from "@docusaurus/plugin-content-docs/client";
import {
  PACKAGES,
  dependencyTree,
  primaryPackage,
  type DepNode,
} from "@site/src/platforms";
import {
  apiEntryHref,
  apiHrefAtVersion,
  apiLocation,
  hasArchive,
  hasOwnReference,
  type ApiLocation,
} from "@site/src/lib/api-docs";
import { usePlatform, usePackageVersion } from "@site/src/lib/platform-context";
import { SelectorDropdown, useSelectorDropdown } from "./SelectorDropdown";

function PackageName({ pkgId, className }: { pkgId: string; className: string }): ReactNode {
  const pkg = PACKAGES[pkgId];
  if (!pkg) return <span className={className}>{pkgId}</span>;
  return (
    <a
      className={clsx(className, "mc-selector-pkg-link")}
      href={pkg.url}
      target="_blank"
      rel="noopener noreferrer"
      title={`${pkg.label} on ${pkg.registry}`}
    >
      {pkg.label}
    </a>
  );
}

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
              <PackageName pkgId={node.pkgId} className="mc-selector-dep-name" />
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
function PackageVersionGroup({
  pkgId,
  onSelect,
}: {
  pkgId: string;
  /**
   * What picking a version does. Defaults to just recording the choice, which
   * is all the guides need. The API reference passes a handler that navigates,
   * since there the version is part of the URL.
   */
  onSelect?: (version: string) => void;
}): ReactNode {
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
        <PackageName pkgId={pkgId} className="mc-selector-group-name" />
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
              if (onSelect) onSelect(release.version);
              else setVersion(release.version);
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

/**
 * The `/api/**` mode: one package - the one the route names - and picking a
 * version navigates rather than just re-rendering.
 */
function ApiVersionDropdown({
  location,
  mobile,
}: {
  location: ApiLocation;
  mobile?: boolean;
}): ReactNode {
  const { pkg } = location;
  const [selected, setVersion] = usePackageVersion(pkg.id);
  const { pathname } = useLocation();
  const history = useHistory();
  const allDocs = useAllDocsData();
  // A selected release the current reference stands in for, if any.
  const readingFromLatest = !location.pinned && !hasOwnReference(pkg, selected);

  // Route wins. Landing on a pinned URL adopts its version, so the trigger
  // cannot read v2.0.0 from a previous visit while the page below shows 1.0.0,
  // and so leaving for the guides carries the version being read along. An
  // unversioned URL only overrides a selection that has an archive of its own:
  // it serves the latest and every release without one. (Writing on every
  // visit would also clobber a stored choice during hydration, when the
  // selection still reads as the default.)
  useEffect(() => {
    if (location.pinned || hasArchive(pkg, selected)) setVersion(location.version);
  }, [setVersion, location.pinned, location.version, pkg, selected]);

  // Every page the `api` docs plugin built, which is how we can tell whether a
  // symbol survives into the version being switched to without guessing or
  // probing the network.
  const knownPaths = useMemo(() => {
    const versions = allDocs?.api?.versions ?? [];
    return new Set(
      versions.flatMap((v) => v.docs.map((d) => d.path.replace(/\/$/, ""))),
    );
  }, [allDocs]);

  const onSelect = (version: string) => {
    setVersion(version);
    const href = apiHrefAtVersion(location, version);
    if (href.replace(/\/$/, "") === pathname.replace(/\/$/, "")) return;
    if (pkg.kind === "archive") {
      // DocC and Dokka archives are static files, not router routes.
      window.location.assign(href);
      return;
    }
    // A symbol need not exist in the version being switched to - added later,
    // renamed, or removed since. Across a major that is the common case rather
    // than an error, so fall back to the package's own index instead of a 404.
    const exists = knownPaths.has(href.replace(/\/$/, ""));
    history.push(exists ? href : apiEntryHref(pkg, version));
  };

  return (
    <SelectorDropdown
      label={`v${readingFromLatest ? selected : location.version}`}
      mobile={mobile}
      className="mc-version-dropdown"
      align="center"
    >
      <PackageVersionGroup pkgId={pkg.id} onSelect={onSelect} />
    </SelectorDropdown>
  );
}

/** The guides mode: the selected platform's top-level packages. */
function PlatformVersionDropdown({ mobile }: { mobile?: boolean }): ReactNode {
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
          // (media-cache is narrow, media-cache-react-native wide), capped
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

export default function VersionDropdownNavbarItem({
  mobile,
}: {
  mobile?: boolean;
}): ReactNode {
  const { pathname } = useLocation();
  // `/api` itself is the index of every package and belongs to none of them,
  // so it keeps the platform-driven dropdown.
  const location = apiLocation(pathname);
  return location ? (
    <ApiVersionDropdown location={location} mobile={mobile} />
  ) : (
    <PlatformVersionDropdown mobile={mobile} />
  );
}
