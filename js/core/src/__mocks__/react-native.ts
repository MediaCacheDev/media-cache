/**
 * Stand-in for `react-native` under vitest.
 *
 * The package's real entry is Flow-typed (`import typeof …`), which vite cannot
 * parse, so any test that reaches `src/react-native/index.ts` - the video
 * components import `View` and `StyleSheet` from it - would fail to load. React
 * Native is an optional peer here and never runs in these tests; the components
 * are exercised on a device by the RN tester app's Detox suite.
 *
 * Aliased in `vitest.config.ts`. The binding has a much larger equivalent
 * (`js/react-native/src/__mocks__/react-native.ts`) because its tests drive the
 * native module; these only need the view surface to exist at module-eval time.
 */

export const StyleSheet = {
  create: <T extends Record<string, unknown>>(styles: T): T => styles,
  flatten: (style: unknown): unknown => style,
  hairlineWidth: 1,
};

export const View = "View";

export const Platform = {
  OS: "ios" as "ios" | "android" | "web",
  select: <T,>(options: { ios?: T; android?: T; web?: T; default?: T }): T | undefined =>
    options.ios ?? options.default,
};
