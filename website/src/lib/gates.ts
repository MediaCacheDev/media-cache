/**
 * Conditional-content gate evaluation, shared by the MDX components
 * (`<PlatformSection>`, `<Version>`) and the sidebar item swizzle
 * (whole-page gating via `sidebar_custom_props`).
 *
 * Gate semantics:
 *   platforms — target list at ANY granularity (family / platform / core);
 *               matches when it intersects the selected platform's expanded
 *               attribute set.
 *   since     — visible when the resolved version >= since (inclusive).
 *   until     — visible when the resolved version <  until (exclusive).
 *   pkg       — which package's version to compare against; defaults to the
 *               selected platform's primary (top-level) package. Non-top
 *               packages are RESOLVED through the selected release's pinned
 *               dependency tree (users don't pick sub-dependency versions) —
 *               a package absent from the tree fails the gate.
 *
 * `platforms` is used throughout the generated doc set. `since` / `until`
 * are currently used by NOTHING — the fixture page that exercised them went
 * with `docs/docs-toolkit/`. Kept on purpose, for the first "new in x.y"
 * section at the next release; this note exists so it doesn't read as dead
 * code and get swept.
 */
import { usePlatform, useSelectedVersionMap } from "./platform-context";
import {
  FAMILIES,
  PACKAGES,
  compareVersions,
  getPlatform,
  matchesTargets,
  primaryPackage,
  resolveVersionIn,
  type SelectionDef,
} from "../platforms";

export interface ContentGate {
  platforms?: string[];
  since?: string;
  until?: string;
  pkg?: string;
}

/** Normalize `platforms="ios android"` / `platforms={["ios"]}` to an array. */
export function normalizeTargets(input?: string | string[]): string[] {
  if (!input) return [];
  return (Array.isArray(input) ? input : input.split(/[\s,]+/)).filter(Boolean);
}

/**
 * The version `pkgId` resolves to under the current selection: the selected
 * version if it's a top package, otherwise the version pinned by one of the
 * selected top releases' dependency trees. Undefined = not in the picture.
 */
function resolveVersionForSelection(
  selection: SelectionDef,
  selectedVersions: Record<string, string>,
  pkgId: string,
): string | undefined {
  if (selectedVersions[pkgId]) return selectedVersions[pkgId];
  for (const topId of selection.packages) {
    const found = resolveVersionIn(topId, selectedVersions[topId]!, pkgId);
    if (found) return found;
  }
  return undefined;
}

/** True when the gate passes for the current platform + version selection. */
export function useGate(gate: ContentGate): boolean {
  const { platform } = usePlatform();
  const selectedVersions = useSelectedVersionMap(platform);

  if (gate.platforms && gate.platforms.length > 0 && !matchesTargets(platform, gate.platforms)) {
    return false;
  }
  if (!gate.since && !gate.until) return true;

  const pkgId = gate.pkg ?? primaryPackage(platform);
  const version = resolveVersionForSelection(platform, selectedVersions, pkgId);
  if (version === undefined) return false;
  if (gate.since && compareVersions(version, gate.since) < 0) return false;
  if (gate.until && compareVersions(version, gate.until) >= 0) return false;
  return true;
}

/** Human label for a target id at any granularity (for badges). */
export function targetLabel(id: string): string {
  const family = FAMILIES.find((f) => f.id === id);
  if (family) return `${family.label} (all)`;
  if (id === "js") return "JS core";
  if (id === "cpp") return "C++ core";
  return getPlatform(id)?.label ?? id;
}

/** Badge text for version gates, e.g. "Since v1.2.0 · media-cache-react-native". */
export function versionBadgeLabel(gate: ContentGate, defaultPkg: string): string {
  const pkg = PACKAGES[gate.pkg ?? defaultPkg];
  const parts: string[] = [];
  if (gate.since) parts.push(`Since v${gate.since}`);
  if (gate.until) parts.push(`Until v${gate.until}`);
  return `${parts.join(" · ")}${pkg ? ` · ${pkg.label}` : ""}`;
}
