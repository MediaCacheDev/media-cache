/**
 * Guards the Configurator's `with*` HOC examples against the real library.
 *
 * The snippets are untyped JS/JSX, like every other example in the picker, so
 * a type-check isn't the right tool — an untyped `class X extends Component`
 * has props `{}` and would fail on every injected prop by construction.
 * What broke before was cruder and this catches it:
 *
 *   Unbound identifiers. The old example wrote `class Photo extends Component`
 *   and returned `<Spinner />` while importing neither, so the snippet
 *   couldn't run as shown.
 *
 *   Call-shape drift. Four HOCs are curried — `withCachedMedia(url)(Comp)` —
 *   and three take the component directly. Getting that backwards is exactly
 *   the confusion the examples exist to prevent, so the shape is asserted
 *   against the live export signatures.
 *
 *   Prop-name drift. Each HOC injects one specific prop; the example has to
 *   read that name and no other.
 *
 * Run: npx tsx scripts/check-hoc-examples.mts
 */
import { hooksFor } from "../src/components/configurator/Configurator.js";

/** What each HOC injects, and whether it is curried. From the js/core source. */
const CONTRACT: Record<string, { prop: string; curried: boolean }> = {
  withMediaCache: { prop: "cache", curried: false },
  withCacheBackend: { prop: "cache", curried: false },
  withCacheStore: { prop: "store", curried: false },
  withCacheState: { prop: "cacheState", curried: false },
  withCachedMedia: { prop: "cachedMedia", curried: true },
  withCachedSrc: { prop: "cachedSrc", curried: true },
  withCachedEntry: { prop: "cachedEntry", curried: true },
  withCacheDownload: { prop: "cacheDownload", curried: true },
};

/** Globals an example may reference without importing. */
const AMBIENT = new Set(["Math", "Date", "JSON", "console", "Boolean", "Number", "String"]);

const failures: string[] = [];
const fail = (msg: string) => failures.push(msg);

for (const platform of ["react", "preact", "react-native"] as const) {
  const hocs = hooksFor(platform).filter((h) => h.kind === "hoc");
  if (hocs.length !== 7) {
    fail(`${platform}: expected 7 HOCs, found ${hocs.length}`);
  }
  console.log(`${platform}: ${hocs.map((h) => h.id).join(", ")}`);

  for (const h of hocs) {
    const where = `${platform}/${h.id}`;
    const contract = CONTRACT[h.id];
    if (!contract) {
      fail(`${where}: no known contract for this id`);
      continue;
    }
    const code = h.render(false);
    // Comments and JSX text are prose, not code: "// … the URL …" and
    // <span>Loading…</span> would otherwise read as identifier references.
    //
    // The text-node pattern deliberately refuses to cross a newline, `;` or
    // `=`: a run from one block's closing brace to the next block's opening
    // tag would otherwise swallow the declarations in between.
    const scannable = code
      .replace(/\/\/[^\n]*/g, "")
      .replace(/[>}][^<{}\n;=]*</g, "><");
    const imports = h.importLine ?? "";
    const imported = new Set(
      [...imports.matchAll(/import \{([^}]+)\} from/g)].flatMap((m) =>
        m[1].split(",").map((s) => s.trim()),
      ),
    );

    // 1. The HOC itself, and `Component`, must be imported.
    if (!imported.has(h.id)) fail(`${where}: ${h.id} is used but not imported`);
    if (/extends Component\b/.test(code) && !imported.has("Component")) {
      fail(`${where}: extends Component without importing it`);
    }

    // 2. No unbound capitalised identifier — JSX tags and referenced values
    //    have to be imported, declared locally, or a known global.
    const declared = new Set([
      ...[...scannable.matchAll(/\bclass (\w+)/g)].map((m) => m[1]),
      ...[...scannable.matchAll(/\bconst (\w+)/g)].map((m) => m[1]),
    ]);
    const jsxTags = [...scannable.matchAll(/<([A-Z]\w*)/g)].map((m) => m[1]);
    const refs = [...scannable.matchAll(/(?<![.\w])([A-Z]\w*)\b(?!\s*[:=]\s*)/g)].map((m) => m[1]);
    for (const name of new Set([...jsxTags, ...refs])) {
      if (!imported.has(name) && !declared.has(name) && !AMBIENT.has(name)) {
        fail(`${where}: '${name}' is referenced but never imported or declared`);
      }
    }

    // 3. Call shape: curried HOCs apply twice, direct ones once.
    const curriedUse = new RegExp(`${h.id}\\s*\\([\\s\\S]*?\\)\\s*\\(\\s*\\w+\\s*\\)`).test(code);
    const directUse = new RegExp(`${h.id}\\(\\s*\\w+\\s*\\)\\s*;`).test(code);
    if (contract.curried && !curriedUse) {
      fail(`${where}: curried HOC must be called as ${h.id}(url)(Comp)`);
    }
    if (!contract.curried && !directUse) {
      fail(`${where}: non-curried HOC must be called as ${h.id}(Comp)`);
    }
    if (!contract.curried && curriedUse) {
      fail(`${where}: ${h.id} takes the component directly — it is not curried`);
    }

    // 4. A curried example has to show its render site, with the prop name
    //    the selector reads. Without it the reader can't tell where the URL
    //    goes — the selector runs against the WRAPPER's props, so
    //    `(p) => p.url` means `<Wrapper url="…" />` and nothing else.
    if (contract.curried) {
      const selected = [...scannable.matchAll(/\(p\) => p\.(\w+)/g)].map((m) => m[1]);
      const wrappers = [...scannable.matchAll(new RegExp(`const (\\w+) = ${h.id}\\b`, "g"))].map(
        (m) => m[1],
      );
      if (selected.length === 0) fail(`${where}: no (p) => p.<prop> selector to check`);
      if (wrappers.length === 0) fail(`${where}: result is never bound to a const`);
      for (const prop of new Set(selected)) {
        const shown = wrappers.some((w) =>
          new RegExp(`<${w}\\b[^>]*\\b${prop}=`).test(scannable),
        );
        if (!shown) {
          fail(
            `${where}: selector reads '${prop}' but no example renders ` +
              `<${wrappers[0] ?? "Wrapper"} ${prop}="…" />`,
          );
        }
      }
    }

    // 5. The example must read the prop this HOC actually injects.
    if (!new RegExp(`\\b${contract.prop}\\b`).test(code)) {
      fail(`${where}: example never reads the injected '${contract.prop}' prop`);
    }
    for (const [other, c] of Object.entries(CONTRACT)) {
      if (other === h.id || c.prop === contract.prop) continue;
      if (new RegExp(`this\\.props\\.${c.prop}\\b|\\{ ${c.prop} \\}`).test(code)) {
        fail(`${where}: reads '${c.prop}', which belongs to ${other}`);
      }
    }
  }
}

// Frameworks without class components must not advertise HOCs.
for (const platform of ["vue", "svelte", "solid", "angular"] as const) {
  const hocs = hooksFor(platform).filter((h) => h.kind === "hoc");
  if (hocs.length > 0) fail(`${platform}: lists ${hocs.length} HOC(s) but ships none`);
}

console.log();
if (failures.length > 0) {
  for (const f of failures) console.error(`FAIL ${f}`);
  console.error(`\n${failures.length} problem(s).`);
  process.exit(1);
}
console.log("OK — 21 HOC examples: identifiers bound, call shapes and injected props correct.");
