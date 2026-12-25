/**
 * Global platform + version selection.
 *
 * TWO selection modes, one context:
 *
 *   Single-select (classic): the selected platform lives in the SAME storage
 *   slot Docusaurus `<Tabs groupId="platform">` uses
 *   (`docusaurus.tab.platform`), so the navbar dropdown, in-article platform
 *   tabs, and `<PlatformSection>` blocks stay in sync automatically.
 *
 *   Multi-select (navbar checkboxes): any mix of platform / family ids in a
 *   second slot (`mediacache.platforms`, comma-separated). The effective
 *   selection is the UNION of the checked platforms; `<PlatformTabs>` then
 *   hides tabs irrelevant to the checked set. Un-checking everything drops
 *   back to single-select mode. The primary slot keeps tracking the first
 *   checked platform so tab auto-selection still works.
 *
 * Version selections are per publishable package (`mediacache.version.<pkg>`),
 * so switching platform remembers each package's chosen version.
 *
 * A `?platform=` URL param overrides the stored selection on navigation and,
 * since the sync is bidirectional, is rewritten whenever the user changes the
 * selection (navbar dropdown, checkboxes, or an in-article platform tab) via
 * `history.replace` - so the address bar always reflects and can share the
 * active selection. The param distinguishes the two selection modes:
 *
 *   ?platform=react          single-select - shows every tab, React active
 *   ?platform=[react]        multi-select of one - shows only that tab
 *   ?platform=[react,ios]    multi-select of several
 *   ?platform=[native,web]   multi-select of families
 *   ?platform=ios,android    legacy bare-comma multi - still accepted on read
 *
 * Commas and brackets are written literally (not `%2C` / `%5B`) so the URL
 * stays readable.
 */
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createStorageSlot, useStorageSlot } from "@docusaurus/theme-common";
import { useLocation } from "@docusaurus/router";
import {
  DEFAULT_PLATFORM_ID,
  getPlatform,
  multiSelection,
  versionsOf,
  type SelectionDef,
} from "../platforms";

/** Shared with `<Tabs groupId="platform">` - do not rename. */
export const PLATFORM_STORAGE_KEY = "docusaurus.tab.platform";
/** Comma-separated checked ids; empty/absent = single-select mode. */
export const MULTI_STORAGE_KEY = "mediacache.platforms";

/**
 * Holds only an older release the reader picked; absent means "the latest", so
 * the selection moves on with each release. (The previous `mediacache.version.*`
 * slots stored whatever was latest at the time, and the API reference wrote them
 * on every visit, which would have kept those readers on a superseded release.)
 */
const versionStorageKey = (pkgId: string) => `mediacache.pinnedVersion.${pkgId}`;

interface PlatformContextValue {
  /**
   * The effective selection: a platform, a family superset ("All Web"), or -
   * in multi-select mode - the union of the checked platforms.
   */
  platform: SelectionDef;
  /** True when the navbar checkboxes are driving the selection. */
  multi: boolean;
  /** Raw checked ids (platform and/or family ids); empty in single mode. */
  checkedIds: string[];
  /** Single-select: clears any multi-set and selects one id. */
  setPlatformId: (id: string) => void;
  /**
   * Checkbox toggle: enters/updates multi-select mode. On a family id this is
   * select-all / deselect-all over the family's members.
   */
  toggleCheckedId: (id: string) => void;
  /** Whether every member of a family is in the checked set. */
  familyChecked: (familyId: string) => boolean;
}

const PlatformContext = createContext<PlatformContextValue | null>(null);

const parseIds = (raw: string | null): string[] =>
  (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((id) => !!getPlatform(id));

export function PlatformVersionProvider({ children }: { children: ReactNode }): ReactNode {
  const [storedId, slot] = useStorageSlot(PLATFORM_STORAGE_KEY);
  const [storedMulti, multiSlot] = useStorageSlot(MULTI_STORAGE_KEY);

  const checkedIds = useMemo(() => parseIds(storedMulti), [storedMulti]);
  const multi = checkedIds.length > 0;
  const single = getPlatform(storedId) ?? getPlatform(DEFAULT_PLATFORM_ID)!;
  const platform = multi ? (multiSelection(checkedIds) ?? single) : single;

  const setPlatformId = useCallback(
    (id: string) => {
      if (!getPlatform(id)) return;
      multiSlot.set("");
      slot.set(id);
    },
    [slot, multiSlot],
  );

  /**
   * True when a family id is satisfied by the checked set - either listed
   * outright (which is what a `?platform=[native,web]` deep link writes) or
   * with every one of its members checked individually.
   *
   * Both representations have to count. The UI only ever writes members, so
   * that checking a family and then unchecking one platform leaves the other
   * members checked and the family simply no longer full; a stored family id
   * cannot express that. But deep links predate this and are still honoured,
   * so a family id in the set means the family is checked.
   */
  const familyIsFull = useCallback((familyId: string, checked: string[]) => {
    if (checked.includes(familyId)) return true;
    const members = getPlatform(familyId)?.members ?? [];
    return members.length > 0 && members.every((m) => checked.includes(m));
  }, []);

  const toggleCheckedId = useCallback(
    (id: string) => {
      const selection = getPlatform(id);
      if (!selection) return;
      const current = parseIds(multiSlot.get());
      const members = selection.kind === "family" ? (selection.members ?? []) : [];

      let next: string[];
      if (members.length > 0) {
        // A family row is select-all / deselect-all over its members, not one
        // more token in the set. Either way the family id itself is dropped,
        // leaving the set in a single representation - members - whichever of
        // the two it arrived in.
        const without = current.filter((c) => c !== id && !members.includes(c));
        next = familyIsFull(id, current) ? without : [...without, ...members];
      } else if (current.includes(id)) {
        // Unchecking one platform must not leave a family id standing that
        // still claims it - that is what made a stored family id unable to
        // express "all of native except iOS". Any family this platform
        // belongs to expands into its remaining members.
        next = current
          .filter((c) => c !== id)
          .flatMap((c) => {
            const def = getPlatform(c);
            const siblings = def?.kind === "family" ? (def.members ?? []) : [];
            return siblings.includes(id) ? siblings.filter((m) => m !== id) : [c];
          });
      } else {
        next = [...current, id];
      }

      next = [...new Set(next)];
      multiSlot.set(next.join(","));
      // keep the primary slot on a checked platform so <Tabs> auto-selects
      // something relevant (first checked, resolving families to members)
      if (next.length > 0) {
        const first = getPlatform(next[0])!;
        slot.set(first.members?.[0] ?? first.id);
      }
    },
    [slot, multiSlot, familyIsFull],
  );

  // Deep links: ?platform=flutter selects Flutter on every navigation that
  // carries the param (homepage cards, external links, shared URLs);
  // ?platform=ios,android checks a multi-set.
  const location = useLocation();
  // The last `?platform=` value this provider itself wrote (or observed to be
  // already in sync). Lets the reader below ignore its own write-back echo, so
  // mirroring a single-item multi-set (e.g. `?platform=react-native`) is not
  // misread as a fresh single-select that would collapse the checkbox set.
  const syncedParamRef = useRef<string | null>(null);

  // Mirror a selection into the URL *without* going through the router. A
  // router `history.replace` would drive Docusaurus's `<PendingNavigation>`
  // (preload + `onRouteUpdate`/`onRouteDidUpdate` → the top nprogress bar) on
  // what is really just a cosmetic query-string edit. `window.history` updates
  // the address bar silently; the router never sees it, so no progress bar and
  // no extra route cycle. Reads from `window.location` (the live URL) since the
  // router's `location` can lag a raw replaceState.
  const writeParam = useCallback((value: string) => {
    if (typeof window === "undefined" || !value) return;
    const params = new URLSearchParams(window.location.search);
    params.delete("platform");
    const rest = params.toString();
    const url =
      `${window.location.pathname}?platform=${value}` +
      `${rest ? `&${rest}` : ""}${window.location.hash}`;
    syncedParamRef.current = value;
    window.history.replaceState(window.history.state, "", url);
  }, []);
  useEffect(() => {
    const param = new URLSearchParams(location.search).get("platform");
    if (!param) return;
    if (param === syncedParamRef.current) return; // our own echo - ignore
    // A bracketed value (`[a,b]`) or a bare comma list (`a,b`, legacy deep
    // links) selects a multi-set - even for one id, which shows only that tab.
    // A single bare id (`react`) is single-select and shows every tab.
    const bracketed = param.startsWith("[") && param.endsWith("]");
    const ids = parseIds(bracketed ? param.slice(1, -1) : param);
    if (bracketed || param.includes(",")) {
      const joined = ids.join(",");
      if (joined && joined !== storedMulti) {
        multiSlot.set(joined);
        const first = getPlatform(ids[0])!;
        slot.set(first.members?.[0] ?? first.id);
      }
    } else if (ids.length === 1 && (ids[0] !== storedId || multi)) {
      multiSlot.set("");
      slot.set(ids[0]);
    }
    syncedParamRef.current = param;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.search]);

  // Canonical `?platform=` value for the current selection: a bracketed array
  // in multi mode (so a one-item multi-set - which shows only that tab - is
  // distinct from a single-select that shows all tabs), otherwise the bare
  // single id. Empty when nothing has been chosen so we never pollute a
  // pristine URL.
  const selectionParam = multi
    ? `[${checkedIds.join(",")}]`
    : storedId && getPlatform(storedId)
      ? storedId
      : "";

  // Write-back: mirror the active selection into the URL query string so the
  // address bar is shareable. Keyed on `selectionParam` only, so it fires on a
  // real selection change (dropdown / checkbox / tab click all flow through the
  // storage slots above) but NOT on plain page navigation. Commas/brackets are
  // kept literal so the value stays readable (`?platform=[react,vue]`).
  useEffect(() => {
    if (!selectionParam) return;
    if (new URLSearchParams(window.location.search).get("platform") === selectionParam) {
      syncedParamRef.current = selectionParam;
      return;
    }
    writeParam(selectionParam);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionParam]);

  // Keep the `?platform=` param visible across in-app navigation: Docusaurus
  // internal links drop the query string, so when we land on a new page that
  // has no param (but a selection exists) re-attach it. Keyed on the router
  // pathname and - crucially - only ADDS when the param is MISSING, so an
  // explicit param on the destination (a homepage/deep link) is left untouched
  // for the reader above and never clobbered by a stale selection mid-nav.
  useEffect(() => {
    if (typeof window === "undefined" || !selectionParam) return;
    if (new URLSearchParams(window.location.search).has("platform")) return;
    writeParam(selectionParam);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.pathname]);

  return (
    <PlatformContext.Provider
      value={{
        platform,
        multi,
        checkedIds,
        setPlatformId,
        toggleCheckedId,
        familyChecked: (familyId) => familyIsFull(familyId, checkedIds),
      }}
    >
      {children}
    </PlatformContext.Provider>
  );
}

export function usePlatform(): PlatformContextValue {
  const ctx = useContext(PlatformContext);
  if (!ctx) throw new Error("usePlatform must be used inside PlatformVersionProvider");
  return ctx;
}

/**
 * Selected version of a package (default: latest). Returns the version plus a
 * setter; reads/writes a per-package storage slot so components across the
 * page (navbar dropdown, `<Version>` blocks, sidebar gates) stay in sync.
 *
 * NOT built on Docusaurus's `useStorageSlot`: that hook caches the slot for
 * the key it saw on FIRST render ("assumes storage slot config is constant"),
 * but our key changes whenever the platform switches (gates re-target the new
 * platform's primary package), which left components listening on a stale
 * slot. We recreate the slot per key instead.
 */
export function usePackageVersion(pkgId: string): [string, (v: string) => void] {
  const slot = useMemo(() => createStorageSlot(versionStorageKey(pkgId)), [pkgId]);
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (typeof window === "undefined") return () => {};
      return slot.listen(onChange);
    },
    [slot],
  );
  const stored = useSyncExternalStore(subscribe, () => slot.get(), () => null);
  const versions = versionsOf(pkgId);
  const version = stored && versions.includes(stored) ? stored : (versions[0] ?? "0.0.0");
  const setVersion = useCallback(
    (v: string) => {
      if (v === versions[0]) slot.del();
      else if (versions.includes(v)) slot.set(v);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [slot, versions.join(",")],
  );
  return [version, setVersion];
}

/**
 * Selected versions of ALL the top-level packages of a selection, as a
 * `pkgId -> version` map (default: latest). One hook call regardless of how
 * many top packages the selection has (family selections union several), so
 * gate evaluation stays hook-order-safe across selection changes.
 */
export function useSelectedVersionMap(selection: SelectionDef): Record<string, string> {
  const topsKey = selection.packages.join(",");
  const slots = useMemo(
    () =>
      selection.packages.map((pkgId) => ({
        pkgId,
        slot: createStorageSlot(versionStorageKey(pkgId)),
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [topsKey],
  );
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (typeof window === "undefined") return () => {};
      const unsubs = slots.map(({ slot }) => slot.listen(onChange));
      return () => unsubs.forEach((u) => u());
    },
    [slots],
  );
  // String snapshot => stable value equality for useSyncExternalStore.
  const snapshot = useSyncExternalStore(
    subscribe,
    () => slots.map(({ slot }) => slot.get() ?? "").join("\u0000"),
    () => "",
  );
  return useMemo(() => {
    const storedValues = snapshot.split("\u0000");
    const map: Record<string, string> = {};
    slots.forEach(({ pkgId }, i) => {
      const versions = versionsOf(pkgId);
      const stored = storedValues[i];
      map[pkgId] =
        stored && versions.includes(stored) ? stored : (versions[0] ?? "0.0.0");
    });
    return map;
  }, [slots, snapshot]);
}
