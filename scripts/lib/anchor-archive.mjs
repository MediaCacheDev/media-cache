/**
 * Pin a generated HTML archive's relative links to where the site serves it.
 *
 * Dokka and dartdoc write relative links to their own CSS, JS and pages, which
 * only resolve correctly when the document URL ends in a slash. `/api/kotlin`
 * and `/api/kotlin/` are the same page to a reader but not to a browser: on the
 * bare form the last segment counts as a file, so `styles/main.css` resolves to
 * `/api/styles/main.css` and `media-cache/dev.mediacache/index.html` to
 * `/api/media-cache/dev.mediacache/index.html`. The archive renders unstyled
 * with dead navigation.
 *
 * Static hosts hide this by 301-ing the bare form to the slashed one, so it
 * surfaces on the dev server and nowhere else - the worst place for it to be
 * found, since it looks like the docs themselves are broken.
 *
 * A `<base href>` on each directory index fixes it for good: relative URLs then
 * resolve against the declared base however the URL was spelled. DocC output is
 * left alone - `--hosting-base-path` already makes it absolute.
 *
 * Only directory indexes need treating. Every other page is addressed by a real
 * filename, which a browser cannot mistake for a directory.
 */

import fs from "node:fs";
import path from "node:path";

/**
 * @param {string} dir     Directory holding the archive.
 * @param {string} prefix  Site-absolute path this directory is served at, no
 *                         trailing slash (e.g. `/api/kotlin`).
 * @returns {number} How many files were rewritten.
 */
export function anchorRelativeArchive(dir, prefix) {
  let patched = 0;
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name);
    if (item.isDirectory()) {
      patched += anchorRelativeArchive(full, `${prefix}/${item.name}`);
      continue;
    }
    if (item.name !== "index.html") continue;

    const html = fs.readFileSync(full, "utf8");
    // Idempotent: a second pass over an already-anchored tree is a no-op, so
    // this is safe to run over output that may or may not be freshly generated.
    if (/<base\s/i.test(html)) continue;
    const anchored = html.replace(/<head([^>]*)>/i, `<head$1><base href="${prefix}/">`);
    if (anchored === html) continue; // no <head> - not a page we can anchor
    fs.writeFileSync(full, anchored);
    patched += 1;
  }
  return patched;
}
