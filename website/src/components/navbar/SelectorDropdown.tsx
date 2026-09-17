/**
 * Shared machinery for the custom navbar selector dropdowns (Platform,
 * Version). Reuses Infima's navbar dropdown classes on desktop and the
 * mobile sidebar's menu classes on mobile, so both selectors look native
 * to the theme without swizzling the whole navbar.
 *
 * Menu content comes either from a flat `entries` list (headers + items)
 * or from custom `children` - the latter lets callers render stateful
 * groups (e.g. one version group per package, each backed by its own
 * storage-slot hook). Children can close the menu via `useSelectorDropdown`.
 */
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import clsx from "clsx";

export interface SelectorEntry {
  /**
   * Group header when true. Headers are decorative by default; set
   * `selectable` to make the header itself a selectable entry too (used by
   * the Platform dropdown's "All Web / Hybrid / Native" family rows).
   */
  header?: boolean;
  selectable?: boolean;
  /**
   * The row's label toggles the whole group (`onToggle`) rather than
   * single-selecting it (`onSelect`), and the menu stays open so the
   * selection can be refined. Only meaningful with `selectable`.
   */
  selectAll?: boolean;
  id: string;
  label: string;
  active?: boolean;
  /** Render a multi-select checkbox beside the row (needs `onToggle`). */
  checkbox?: boolean;
  /** Checkbox state when `checkbox` is set. */
  checked?: boolean;
}

interface SelectorDropdownState {
  /** Closes the menu (no-op in the mobile sidebar, which is always open). */
  close: () => void;
  /** True when rendering inside the mobile sidebar (menu__* classes). */
  mobile: boolean;
}

const SelectorDropdownContext = createContext<SelectorDropdownState>({
  close: () => {},
  mobile: false,
});

/** Multi-select checkbox rendered beside a row (sibling of the row button -
 *  inputs can't nest inside buttons). Toggling never closes the menu. */
function RowCheckbox({
  entry,
  onToggle,
}: {
  entry: SelectorEntry;
  onToggle?: (id: string) => void;
}): ReactNode {
  // Rows without a checkbox (e.g. "All Platforms") still reserve the column
  // so their label lines up with every checkboxed row below.
  if (!entry.checkbox)
    return <span className="mc-selector-checkbox-spacer" aria-hidden="true" />;
  return (
    // The <label> is its own hover/click zone (bigger hit target than the
    // tiny box) and is a sibling of the row button, so hovering the checkbox
    // vs the label highlights each independently. stopPropagation keeps a
    // toggle from bubbling into the row's single-select handler.
    <label
      className="mc-selector-checkbox-zone"
      onClick={(e) => e.stopPropagation()}
    >
      <input
        type="checkbox"
        className="mc-selector-checkbox"
        checked={!!entry.checked}
        aria-label={`Include ${entry.label} in the platform selection`}
        onChange={() => onToggle?.(entry.id)}
      />
    </label>
  );
}

export function useSelectorDropdown(): SelectorDropdownState {
  return useContext(SelectorDropdownContext);
}

export function SelectorDropdown({
  label,
  entries,
  onSelect,
  onToggle,
  children,
  mobile,
  className,
  align,
}: {
  label: string;
  entries?: SelectorEntry[];
  onSelect?: (id: string) => void;
  /** Checkbox toggles for entries with `checkbox: true` (multi-select). */
  onToggle?: (id: string) => void;
  children?: ReactNode;
  mobile?: boolean;
  className?: string;
  /**
   * "center": center the menu under the trigger, clamped so it never
   * crosses the viewport edges (a wide menu near the right edge slides
   * left until its right edge touches the browser edge). Default: theme
   * positioning (left-anchored).
   */
  align?: "center";
}): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);
  const [show, setShow] = useState(false);

  // A select-all header edits the checked set, so it behaves like the
  // checkbox beside it - no single-select, and the menu stays open.
  const clickHeader = (entry: SelectorEntry) => {
    if (entry.selectAll) {
      onToggle?.(entry.id);
      return;
    }
    onSelect?.(entry.id);
    setShow(false);
  };

  useEffect(() => {
    const close = (e: Event) => {
      if (!ref.current || ref.current.contains(e.target as Node)) return;
      setShow(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("touchstart", close);
    document.addEventListener("focusin", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("touchstart", close);
      document.removeEventListener("focusin", close);
    };
  }, []);

  const reposition = useCallback(() => {
    const container = ref.current;
    const menu = menuRef.current;
    if (!container || !menu) return;
    // Infima hides the menu with visibility/opacity, not display, so it is
    // measurable while closed - hover-opens get the right position too.
    const menuWidth = menu.offsetWidth;
    if (!menuWidth) return;
    const trigger = container.getBoundingClientRect();
    const margin = 8;
    const desired = trigger.left + trigger.width / 2 - menuWidth / 2;
    const clamped = Math.min(
      Math.max(desired, margin),
      window.innerWidth - margin - menuWidth,
    );
    menu.style.left = `${clamped - trigger.left}px`;
    menu.style.right = "auto";
  }, []);

  // Runs after every render: menu width changes as its content changes
  // (packages per selection, expanded dependency trees).
  // eslint-disable-next-line react-hooks/rules-of-hooks
  const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;
  useIsomorphicLayoutEffect(() => {
    if (mobile || align !== "center") return;
    reposition();
  });

  useEffect(() => {
    if (mobile || align !== "center") return;
    window.addEventListener("resize", reposition);
    return () => window.removeEventListener("resize", reposition);
  }, [mobile, align, reposition]);

  if (mobile) {
    return (
      <li className="menu__list-item">
        <div className="menu__link menu__link--sublist" style={{ cursor: "default" }}>
          {label}
        </div>
        <ul className="menu__list">
          {entries?.map((e) =>
            e.header ? (
              <li key={`h-${e.id}`} className="menu__list-item mc-selector-group mc-selector-row">
                <RowCheckbox entry={e} onToggle={onToggle} />
                {e.selectable ? (
                  <button
                    type="button"
                    className={clsx("mc-selector-item", "mc-selector-group-btn", {
                      "mc-selector-group-btn--active": e.active,
                    })}
                    data-all-checked={e.selectAll ? String(!!e.checked) : undefined}
                    onClick={() => clickHeader(e)}
                  >
                    {e.label}
                  </button>
                ) : (
                  e.label
                )}
              </li>
            ) : (
              <li key={e.id} className="menu__list-item mc-selector-row">
                <RowCheckbox entry={e} onToggle={onToggle} />
                <button
                  type="button"
                  className={clsx("menu__link", "mc-selector-item", {
                    "menu__link--active": e.active,
                  })}
                  onClick={() => onSelect?.(e.id)}
                >
                  {e.label}
                </button>
              </li>
            ),
          )}
          <SelectorDropdownContext.Provider value={{ close: () => {}, mobile: true }}>
            {children}
          </SelectorDropdownContext.Provider>
        </ul>
      </li>
    );
  }

  return (
    <div
      ref={ref}
      className={clsx("navbar__item", "dropdown", "dropdown--hoverable", className, {
        "dropdown--show": show,
      })}
    >
      <a
        href="#"
        role="button"
        aria-haspopup="true"
        aria-expanded={show}
        className="navbar__link"
        onClick={(e) => {
          e.preventDefault();
          setShow((s) => !s);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setShow((s) => !s);
          }
        }}
      >
        {label}
      </a>
      <ul className="dropdown__menu" ref={menuRef}>
        {entries?.map((e) =>
          e.header ? (
            <li key={`h-${e.id}`} className="mc-selector-group mc-selector-row">
              <RowCheckbox entry={e} onToggle={onToggle} />
              {e.selectable ? (
                <button
                  type="button"
                  className={clsx("mc-selector-item", "mc-selector-group-btn", {
                    "mc-selector-group-btn--active": e.active,
                  })}
                  data-all-checked={e.selectAll ? String(!!e.checked) : undefined}
                  onClick={() => clickHeader(e)}
                >
                  {e.label}
                </button>
              ) : (
                e.label
              )}
            </li>
          ) : (
            <li key={e.id} className="mc-selector-row">
              <RowCheckbox entry={e} onToggle={onToggle} />
              <button
                type="button"
                className={clsx("dropdown__link", "mc-selector-item", {
                  "dropdown__link--active": e.active,
                })}
                onClick={() => {
                  onSelect?.(e.id);
                  setShow(false);
                }}
              >
                {e.label}
              </button>
            </li>
          ),
        )}
        <SelectorDropdownContext.Provider
          value={{ close: () => setShow(false), mobile: false }}
        >
          {children}
        </SelectorDropdownContext.Provider>
      </ul>
    </div>
  );
}
