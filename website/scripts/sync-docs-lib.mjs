/**
 * sync-docs-lib.mjs - the pure half of sync-docs.
 *
 * Split out from `sync-docs.mjs` for one reason: that file reads the README,
 * builds every page and writes to disk as a side effect of being imported, so
 * none of its logic could be unit tested. The parsing rules are the part most
 * likely to break on a README edit and were the part with no tests, only the
 * `--check` diff to catch a regression after the fact.
 *
 * Nothing here touches the filesystem or the process. Errors throw
 * `SyncDocsError`; the CLI turns that into the `sync-docs: ERROR -` line and a
 * non-zero exit.
 *
 * ── Section names, and why ids exist ────────────────────────────────────────
 *
 * `docs-map.json` has to name README sections, and its only handle used to be
 * the heading's display text. That made two same-titled H2s a hard failure -
 * without the check the block Map would silently drop the earlier one - so the
 * README could not have two sections called "Configuration" even though they
 * are for different platforms, and retitling a section meant editing the
 * manifest in lockstep.
 *
 * A heading can now carry an invisible id:
 *
 *     <!-- docs:id web-config -->
 *     ## Configuration (Web)
 *
 * The marker is consumed, so the rendered README is unchanged and so is the
 * generated output - adding an id is a no-op until something references it.
 * `docs-map.json` refs (`h2`, `fromH2`, `h3s`) accept an id or a heading text,
 * and `sectionId` names one explicitly.
 *
 * ── What ids deliberately do NOT do ─────────────────────────────────────────
 *
 * They do not become anchors. The README is canonical and is read on GitHub,
 * which derives heading anchors from the text and supports no id syntax of its
 * own - neither an HTML comment nor the `{#id}` suffix. An id that changed the
 * site's anchor would break every `#link` in the README on GitHub, which is the
 * copy most people read. So anchors stay text-derived on both, and the
 * ambiguity that creates (five README links currently point at a slug shared by
 * several headings, each resolving to whichever comes first) is reported by the
 * CLI rather than silently resolved.
 */

/** Sentinels appended to heading lines, in this order:
 *      `## Text` + ID_MARK + id + SLUG_MARK + slug
 *  Id before slug so that the slug is always the last field. JSX_MARK is the
 *  odd one out - it prefixes script-inserted lines that must not be escaped. */
export const SLUG_MARK = "\u0000";
export const JSX_MARK = "\u0001";
export const ID_MARK = "\u0002";

export class SyncDocsError extends Error {
  constructor(message) {
    super(message);
    this.name = "SyncDocsError";
  }
}

export function fail(msg) {
  throw new SyncDocsError(msg);
}

// ── Slugger (mirrors GitHub/Docusaurus github-slugger for our headings) ──
export function slugify(text) {
  let t = text.replace(/`/g, "");
  t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1"); // links → text
  t = t.trim().toLowerCase();
  t = t.replace(/[^\w\- ]/g, "");
  return t.replace(/ /g, "-");
}

export const isFenceLine = (l) => /^\s*(>\s*)*(```|~~~)/.test(l);

/** Strip every sentinel field, leaving the line as the README wrote it. */
export const stripMarks = (l) => l.split(ID_MARK)[0].split(SLUG_MARK)[0];

export const slugOf = (l) => {
  const i = l.indexOf(SLUG_MARK);
  return i === -1 ? null : l.slice(i + 1);
};

export const idOf = (l) => {
  const i = l.indexOf(ID_MARK);
  if (i === -1) return null;
  const rest = l.slice(i + 1);
  const j = rest.indexOf(SLUG_MARK);
  return j === -1 ? rest : rest.slice(0, j);
};

export function headingOf(l) {
  const m = /^(#{1,6})\s+(.*)$/.exec(l);
  if (!m) return null;
  return {
    level: m[1].length,
    text: stripMarks(m[2]),
    id: idOf(l),
    slug: slugOf(l),
    raw: m[2],
  };
}

const ID_MARKER = /^<!--\s*docs:id\s+(.+?)\s*-->$/;
const VALID_ID = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Annotate every heading with its README-global slug and any explicit id, and
 * consume the `docs:id` markers.
 *
 * Returns the rewritten lines plus `slugCounts`, which the CLI uses to tell an
 * author that a `#link` of theirs is ambiguous.
 */
export function annotate(rawLines) {
  const lines = [];
  const slugCounts = new Map();
  const seenIds = new Set();
  let inFence = false;
  let pendingId = null;

  for (const l of rawLines) {
    if (isFenceLine(l)) {
      inFence = !inFence;
      lines.push(l);
      continue;
    }

    if (!inFence) {
      const m = ID_MARKER.exec(l.trim());
      if (m) {
        const id = m[1];
        if (pendingId) fail(`two docs:id markers in a row: ${pendingId}, then ${id}`);
        if (!VALID_ID.test(id))
          fail(`docs:id must be lowercase letters, digits and dashes: ${id}`);
        if (seenIds.has(id)) fail(`duplicate docs:id: ${id}`);
        seenIds.add(id);
        pendingId = id;
        continue; // consumed - never reaches the output
      }
    }

    const h = !inFence && headingOf(l);
    if (!h) {
      // Blank lines between marker and heading are fine; anything else means
      // the marker is not attached to what the author thinks it is.
      if (pendingId && l.trim() !== "")
        fail(`<!-- docs:id ${pendingId} --> must sit directly before a heading`);
      lines.push(l);
      continue;
    }

    const base = slugify(h.text);
    const n = slugCounts.get(base) ?? 0;
    slugCounts.set(base, n + 1);
    const slug = n === 0 ? base : `${base}-${n}`;

    let out = l;
    if (pendingId) {
      out += ID_MARK + pendingId;
      pendingId = null;
    }
    lines.push(`${out}${SLUG_MARK}${slug}`);
  }

  if (pendingId) fail(`<!-- docs:id ${pendingId} --> is not followed by a heading`);
  return { lines, slugCounts };
}

/** Drop docs:skip regions (outside fences). */
export function stripSkips(src) {
  const out = [];
  let fence = false;
  let skipping = false;
  for (const l of src) {
    if (isFenceLine(l)) fence = !fence;
    if (!fence && /^<!--\s*docs:skip\s*-->/.test(l.trim())) {
      skipping = true;
      continue;
    }
    if (!fence && /^<!--\s*docs:\/skip\s*-->/.test(l.trim())) {
      skipping = false;
      continue;
    }
    if (!skipping) out.push(l);
  }
  if (skipping) fail("unclosed <!-- docs:skip --> region");
  return out;
}

/**
 * Split into preamble + H2 blocks, keyed by `id ?? text`.
 *
 * `keysByText` carries the display text of each block so a manifest that names
 * a section by its title keeps working after that section gains an id. Two
 * same-titled H2s are only an error when neither has an id, which is the case
 * where their keys would collide and one block would be lost.
 */
export function splitBlocks(src) {
  const preamble = [];
  const blocks = new Map();
  const keysByText = new Map();
  let current = preamble;
  let fence = false;

  for (const l of src) {
    if (isFenceLine(l)) fence = !fence;
    const h = !fence && headingOf(l);
    if (h && h.level === 2) {
      current = [];
      const key = h.id ?? h.text;
      if (blocks.has(key))
        fail(
          `duplicate H2 in README: ${h.text} - give one of them an explicit ` +
            `<!-- docs:id … --> marker and reference it by that`,
        );
      blocks.set(key, current);
      keysByText.set(h.text, [...(keysByText.get(h.text) ?? []), key]);
    }
    current.push(l);
  }

  return { preamble, blocks, keysByText };
}

/**
 * Resolve a manifest reference to a block key. An exact key wins - so a
 * section named by its own text still resolves even when a same-titled
 * neighbour has an id - then a unique text match, then it is ambiguous.
 */
export function resolveSection({ blocks, keysByText }, ref, what = "H2") {
  if (blocks.has(ref)) return ref;
  const keys = keysByText.get(ref) ?? [];
  if (keys.length === 1) return keys[0];
  if (keys.length > 1)
    fail(
      `ambiguous ${what} reference "${ref}" - ${keys.length} sections share that ` +
        `title; name one by its docs:id (${keys.join(", ")})`,
    );
  fail(`${what} not found in README: ${ref}`);
}

/** Index a block's H3s the same way splitBlocks indexes H2s. */
function indexH3s(blockLines) {
  const blocks = new Map();
  const keysByText = new Map();
  let fence = false;
  for (const l of blockLines) {
    if (isFenceLine(l)) {
      fence = !fence;
      continue;
    }
    const h = !fence && headingOf(l);
    if (!h || h.level !== 3) continue;
    const key = h.id ?? h.text;
    blocks.set(key, true);
    keysByText.set(h.text, [...(keysByText.get(h.text) ?? []), key]);
  }
  return { blocks, keysByText };
}

/**
 * Lift the named H3 sections out of a block. `wanted` entries are ids or
 * heading texts, resolved exactly as H2 refs are.
 */
export function extractH3s(blockLines, wanted) {
  const index = indexH3s(blockLines);
  const wantedKeys = new Set(wanted.map((w) => resolveSection(index, w, "H3")));

  const kept = [];
  const extracted = [];
  const found = new Set();
  let fence = false;
  let extracting = false;

  for (const l of blockLines) {
    if (isFenceLine(l)) fence = !fence;
    const h = !fence && headingOf(l);
    if (h && h.level <= 3) {
      const key = h.level === 3 ? (h.id ?? h.text) : null;
      if (key !== null && wantedKeys.has(key)) {
        extracting = true;
        found.add(key);
      } else {
        extracting = false;
      }
    }
    (extracting ? extracted : kept).push(l);
  }

  const missing = [...wantedKeys].filter((k) => !found.has(k));
  if (missing.length) fail(`H3 sections not found for extraction: ${missing.join(", ")}`);
  return { kept, extracted };
}

export function shiftHeadings(src, delta) {
  let fence = false;
  return src.map((l) => {
    if (isFenceLine(l)) {
      fence = !fence;
      return l;
    }
    const m = !fence && /^(#{1,6})(\s+.*)$/.exec(l);
    if (!m) return l;
    const level = Math.max(1, Math.min(6, m[1].length + delta));
    return "#".repeat(level) + m[2];
  });
}

export function tidy(src) {
  const out = [...src];
  while (out.length && out[0].trim() === "") out.shift();
  while (out.length && (out[out.length - 1].trim() === "" || out[out.length - 1].trim() === "---"))
    out.pop();
  return out;
}

/**
 * Rewrite intra-README anchors to site routes, and repo-relative links to the
 * repo tree (or to the site's own copy of that file, where it has one).
 */
export function rewriteLinks(
  line,
  { page, anchorMap, repoTreeUrl, repoFileRoutes = {}, onUnknownAnchor = () => {}, onAnchor = () => {} },
) {
  return line
    .replace(/\]\(#([^)\s]+)\)/g, (all, anchor) => {
      const hit = anchorMap.get(anchor);
      if (!hit) {
        onUnknownAnchor(anchor);
        return all;
      }
      onAnchor(anchor, hit);
      if (hit.page === page) return hit.local ? `](#${hit.local})` : `](${page.route})`;
      return hit.local ? `](${hit.page.route}#${hit.local})` : `](${hit.page.route})`;
    })
    .replace(/\]\((?!#|\/|[a-z][a-z0-9+.-]*:)([^)\s]+)\)/g, (all, rel) => {
      return `](${repoFileRoutes[rel] ?? `${repoTreeUrl}/${rel}`})`;
    });
}

/** Lines that start a block other than a prose paragraph. */
const NON_PROSE = /^(\s{2,}|\t|\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|>|\||<|:::|!\[|---|\*\*\*|___))/;

/** Markdown inline syntax → the plain text a search snippet shows. */
function plainText(md) {
  return md
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
    .replace(/\*\*/g, "")
    .split("`")
    .map((seg, i) =>
      i % 2 === 1
        ? seg
        : seg
            .replace(/<[^>]+>/g, "")
            .replace(/(^|[^\w*])\*(?!\s)([^*]+?)\*(?!\w)/g, "$1$2")
            .replace(/(^|\W)_(?!\s)([^_]+?)_(?!\w)/g, "$1$2")
            .replace(/\\([<{*_`[\]])/g, "$1"),
    )
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The page's `description` front matter: its opening prose, as plain text,
 * cut at a word boundary to fit a search-result snippet. Without it Docusaurus
 * takes the first paragraph of the file, which for a generated page is the
 * do-not-edit banner. Paragraphs are joined until the text says something,
 * so a one-line lead-in ("Install the package:") is not the whole snippet.
 * Returns null for a page with no prose before its first table, list or code.
 */
export function pageDescription(pageLines, { maxLength = 160, minLength = 100 } = {}) {
  // Each paragraph records whether a list, table, code block or component sat
  // between it and the one before. Joining across one of those reads as a non
  // sequitur ("…one injection point. MediaCache is the disk cache…").
  const paragraphs = [];
  let current = [];
  let fence = false;
  let inList = false;
  let interrupted = false;
  const flush = () => {
    const text = current.length ? plainText(current.join(" ")) : "";
    if (text) {
      paragraphs.push({ text, interrupted });
      interrupted = false;
    }
    current = [];
  };
  const interrupt = () => {
    flush();
    interrupted = true;
  };
  for (const raw of pageLines) {
    if (raw.startsWith(JSX_MARK)) {
      interrupt();
      continue;
    }
    const l = stripMarks(raw);
    if (isFenceLine(l)) {
      interrupt();
      fence = !fence;
      continue;
    }
    if (fence) continue;
    if (l.trim() === "" || headingOf(l)) {
      flush();
      continue;
    }
    if (/^\s*([-*+]|\d+[.)])\s/.test(l)) inList = true;
    else if (inList && /^\s/.test(l)) continue;
    else inList = false;
    if (NON_PROSE.test(l)) {
      interrupt();
      continue;
    }
    current.push(l.trim());
  }
  flush();

  let text = "";
  for (const p of paragraphs) {
    if (text && p.interrupted) break;
    text = text ? `${text.replace(/:$/, ".")} ${p.text}` : p.text;
    if (text.length >= minLength) break;
  }
  text = text.replace(/:$/, ".");
  if (!text) return null;
  if (text.length <= maxLength) return text;
  const cut = text.slice(0, maxLength - 1);
  const atWord = cut.slice(0, cut.lastIndexOf(" ")) || cut;
  return `${atWord.replace(/[\s,;:.–-]+$/, "")}…`;
}

/** Escape `<` and `{` outside inline-code spans (MDX pages only). */
export function escapeMdxProse(line) {
  return line
    .split("`")
    .map((seg, i) => (i % 2 === 1 ? seg : seg.replace(/</g, "\\<").replace(/\{/g, "\\{")))
    .join("`");
}
