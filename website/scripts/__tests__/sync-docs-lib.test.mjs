/**
 * Unit tests for the README → docs parsing rules.
 *
 * These had no tests at all: the only guard was `sync-docs --check` diffing
 * generated output, which tells you something broke but not what, and only for
 * the one README in the repo. Everything here works on a few lines of inline
 * Markdown instead, so the edge cases (fenced code that looks like a heading,
 * two sections with one title, an id attached to the wrong line) can be stated
 * directly.
 */
import { describe, expect, it, vi } from "vitest";
import {
  SyncDocsError,
  annotate,
  escapeMdxProse,
  extractH3s,
  headingOf,
  JSX_MARK,
  pageDescription,
  resolveSection,
  rewriteLinks,
  shiftHeadings,
  slugify,
  splitBlocks,
  stripMarks,
  stripSkips,
  tidy,
} from "../sync-docs-lib.mjs";

/** Annotate a Markdown string the way the CLI does before anything else. */
const ann = (md) => annotate(md.split("\n")).lines;
/** The full pipeline up to blocks, which is what the manifest resolves against. */
const index = (md) => splitBlocks(stripSkips(ann(md)));

describe("slugify", () => {
  it("matches GitHub for the shapes our headings actually use", () => {
    // The em dash here is test data, not prose, and is exempt from the
    // repo-wide em-dash sweep: it is the third dropped character this test
    // pins, and the only one that a naive sweep would silently convert into a
    // *kept* character. A hyphen survives slugify, so the same heading written
    // with one slugifies to `---`, not `--`, and every anchor pointing at it
    // moves. Keeping it here is what makes that difference visible.
    expect(slugify("Checking What's Cached — `has()`")).toBe("checking-whats-cached--has");
    // A dropped character leaves its spaces behind, so `&` and `/` both widen
    // the gap to a double dash. GitHub does the same; our anchors must match it.
    expect(slugify("Pluggable Storage & Index")).toBe("pluggable-storage--index");
    expect(slugify("Ionic / Capacitor")).toBe("ionic--capacitor");
  });

  it("uses a link's text, not its target", () => {
    expect(slugify("See [the plan](./ci-plan.md)")).toBe("see-the-plan");
  });
});

describe("annotate", () => {
  it("gives every heading its README-global slug", () => {
    const [h] = ann("## Configuration");
    expect(headingOf(h)).toMatchObject({ level: 2, text: "Configuration", slug: "configuration" });
  });

  it("numbers repeated slugs in document order, as GitHub does", () => {
    const lines = ann("## Setup\n### Setup\n#### Setup");
    expect(lines.map((l) => headingOf(l).slug)).toEqual(["setup", "setup-1", "setup-2"]);
  });

  it("ignores anything inside a code fence", () => {
    const lines = ann("```md\n## Not A Heading\n```\n## Real");
    expect(headingOf(lines[1]).slug).toBeNull(); // fenced: never annotated
    expect(headingOf(lines[3]).slug).toBe("real");
  });

  it("attaches a docs:id to the next heading and consumes the marker", () => {
    const lines = ann("<!-- docs:id web-config -->\n## Configuration (Web)");
    expect(lines).toHaveLength(1); // the marker is gone
    expect(headingOf(lines[0])).toMatchObject({ id: "web-config", text: "Configuration (Web)" });
  });

  it("tolerates blank lines between the marker and its heading", () => {
    const lines = ann("<!-- docs:id web-config -->\n\n## Configuration");
    expect(headingOf(lines.at(-1)).id).toBe("web-config");
  });

  it("leaves the heading text and slug untouched, so an id changes no output", () => {
    const withId = headingOf(ann("<!-- docs:id cfg -->\n## Configuration")[0]);
    const without = headingOf(ann("## Configuration")[0]);
    expect(withId.text).toBe(without.text);
    expect(withId.slug).toBe(without.slug);
  });

  it("strips every sentinel before the line is written out", () => {
    const line = ann("<!-- docs:id cfg -->\n## Configuration")[0];
    expect(stripMarks(line)).toBe("## Configuration");
  });

  it("rejects an id that is not slug-shaped", () => {
    expect(() => ann("<!-- docs:id Web Config -->\n## X")).toThrow(SyncDocsError);
    expect(() => ann("<!-- docs:id WebConfig -->\n## X")).toThrow(/lowercase/);
  });

  it("rejects a duplicate id", () => {
    expect(() => ann("<!-- docs:id a -->\n## One\n<!-- docs:id a -->\n## Two")).toThrow(
      /duplicate docs:id: a/,
    );
  });

  it("rejects a marker that is not attached to a heading", () => {
    expect(() => ann("<!-- docs:id a -->\nsome prose\n## One")).toThrow(/directly before a heading/);
    expect(() => ann("## One\n<!-- docs:id a -->")).toThrow(/not followed by a heading/);
    expect(() => ann("<!-- docs:id a -->\n<!-- docs:id b -->\n## One")).toThrow(/two docs:id/);
  });
});

describe("stripSkips", () => {
  it("drops a skip region and keeps the rest", () => {
    expect(stripSkips(["a", "<!-- docs:skip -->", "b", "<!-- docs:/skip -->", "c"])).toEqual([
      "a",
      "c",
    ]);
  });

  it("does not treat a fenced marker as one", () => {
    const src = ["```", "<!-- docs:skip -->", "```", "kept"];
    expect(stripSkips(src)).toEqual(src);
  });

  it("fails on an unclosed region rather than swallowing the rest of the file", () => {
    expect(() => stripSkips(["<!-- docs:skip -->", "b"])).toThrow(/unclosed/);
  });
});

describe("splitBlocks", () => {
  it("separates the preamble from the H2 blocks", () => {
    const { preamble, blocks } = index("# Title\nintro\n\n## One\na\n\n## Two\nb");
    expect(preamble.map(stripMarks)).toEqual(["# Title", "intro", ""]);
    expect([...blocks.keys()]).toEqual(["One", "Two"]);
    expect(blocks.get("Two").map(stripMarks)).toEqual(["## Two", "b"]);
  });

  it("keys a section by its id when it has one, and still knows its title", () => {
    const { blocks, keysByText } = index("<!-- docs:id web-cfg -->\n## Configuration\na");
    expect([...blocks.keys()]).toEqual(["web-cfg"]);
    expect(keysByText.get("Configuration")).toEqual(["web-cfg"]);
  });

  it("allows two sections to share a title once one carries an id", () => {
    const { blocks } = index("<!-- docs:id web-cfg -->\n## Configuration\na\n\n## Configuration\nb");
    expect([...blocks.keys()]).toEqual(["web-cfg", "Configuration"]);
  });

  it("allows two sections to share a title when both carry ids", () => {
    const { blocks } = index(
      "<!-- docs:id a -->\n## Configuration\n1\n\n<!-- docs:id b -->\n## Configuration\n2",
    );
    expect([...blocks.keys()]).toEqual(["a", "b"]);
  });

  it("still refuses two same-titled sections when neither has an id", () => {
    expect(() => index("## Configuration\na\n\n## Configuration\nb")).toThrow(
      /duplicate H2 in README: Configuration/,
    );
  });

  it("does not split on a heading inside a fence", () => {
    const { blocks } = index("## One\n```\n## Two\n```\n");
    expect([...blocks.keys()]).toEqual(["One"]);
  });
});

describe("resolveSection", () => {
  const withBoth = () =>
    index("<!-- docs:id web-cfg -->\n## Configuration\na\n\n## Configuration\nb");

  it("resolves a plain title, which is all the manifest used to have", () => {
    const i = index("## Configuration\na");
    expect(resolveSection(i, "Configuration")).toBe("Configuration");
  });

  it("resolves an id", () => {
    const i = index("<!-- docs:id web-cfg -->\n## Configuration\na");
    expect(resolveSection(i, "web-cfg")).toBe("web-cfg");
  });

  it("resolves a title through to the id when only the idded section has it", () => {
    const i = index("<!-- docs:id web-cfg -->\n## Configuration\na");
    expect(resolveSection(i, "Configuration")).toBe("web-cfg");
  });

  it("prefers an exact key, so the un-idded twin keeps its own name", () => {
    expect(resolveSection(withBoth(), "Configuration")).toBe("Configuration");
    expect(resolveSection(withBoth(), "web-cfg")).toBe("web-cfg");
  });

  it("reports ambiguity when both twins are idded and the ref is the title", () => {
    const i = index("<!-- docs:id a -->\n## Cfg\n1\n\n<!-- docs:id b -->\n## Cfg\n2");
    expect(() => resolveSection(i, "Cfg")).toThrow(/ambiguous H2 reference "Cfg".*\(a, b\)/s);
  });

  it("names what it could not find", () => {
    expect(() => resolveSection(index("## One\na"), "Two")).toThrow(/H2 not found in README: Two/);
  });
});

describe("extractH3s", () => {
  const block = (md) => {
    const { blocks } = index(md);
    return blocks.values().next().value;
  };

  it("lifts the named H3s out and leaves the rest behind", () => {
    const src = block("## Packaging\nlead\n\n### Keep\nk\n\n### Lift\nl\n\n### Also Keep\nak");
    const { kept, extracted } = extractH3s(src, ["Lift"]);
    expect(extracted.map(stripMarks)).toEqual(["### Lift", "l", ""]);
    expect(kept.map(stripMarks)).toEqual([
      "## Packaging",
      "lead",
      "",
      "### Keep",
      "k",
      "",
      "### Also Keep",
      "ak",
    ]);
  });

  it("takes H4s along with the H3 that owns them", () => {
    const src = block("## P\n\n### Lift\nl\n\n#### Deeper\nd\n\n### Keep\nk");
    const { extracted } = extractH3s(src, ["Lift"]);
    expect(extracted.map(stripMarks)).toContain("#### Deeper");
    expect(extracted.map(stripMarks)).not.toContain("### Keep");
  });

  it("lifts by id, which is how two same-titled H3s become addressable", () => {
    const src = block("## P\n\n<!-- docs:id lift-me -->\n### Examples\nfirst\n\n### Examples\nsecond");
    const { extracted, kept } = extractH3s(src, ["lift-me"]);
    expect(extracted.map(stripMarks)).toEqual(["### Examples", "first", ""]);
    expect(kept.map(stripMarks)).toContain("second");
  });

  it("reports an H3 ref that matches nothing", () => {
    expect(() => extractH3s(block("## P\n\n### One\na"), ["Two"])).toThrow(
      /H3 not found in README: Two/,
    );
  });

  it("reports an ambiguous H3 title rather than lifting the wrong one", () => {
    const src = block("## P\n\n<!-- docs:id a -->\n### Ex\n1\n\n<!-- docs:id b -->\n### Ex\n2");
    expect(() => extractH3s(src, ["Ex"])).toThrow(/ambiguous H3 reference "Ex"/);
  });
});

describe("rewriteLinks", () => {
  const here = { route: "/guide/one" };
  const there = { route: "/guide/two" };
  const ctx = (over = {}) => ({
    page: here,
    anchorMap: new Map([
      ["local-bit", { page: here, local: "local-bit" }],
      ["far-bit", { page: there, local: "far-bit" }],
      ["far-page", { page: there, local: null }],
      ["this-page", { page: here, local: null }],
    ]),
    repoTreeUrl: "https://example.test/tree/main",
    repoFileRoutes: { "logging/EVENTS.md": "/reference/log-event-reference" },
    ...over,
  });

  it("keeps a same-page anchor as an anchor", () => {
    expect(rewriteLinks("see [x](#local-bit)", ctx())).toBe("see [x](#local-bit)");
  });

  it("turns a cross-page anchor into a route plus anchor", () => {
    expect(rewriteLinks("see [x](#far-bit)", ctx())).toBe("see [x](/guide/two#far-bit)");
  });

  it("points at the page root when the heading became that page's title", () => {
    expect(rewriteLinks("[x](#far-page)", ctx())).toBe("[x](/guide/two)");
    expect(rewriteLinks("[x](#this-page)", ctx())).toBe("[x](/guide/one)");
  });

  it("leaves an unknown anchor alone and says so", () => {
    const onUnknownAnchor = vi.fn();
    expect(rewriteLinks("[x](#nope)", ctx({ onUnknownAnchor }))).toBe("[x](#nope)");
    expect(onUnknownAnchor).toHaveBeenCalledWith("nope");
  });

  it("reports each anchor it resolved, which is how ambiguity is spotted", () => {
    const onAnchor = vi.fn();
    rewriteLinks("[a](#local-bit) and [b](#far-bit)", ctx({ onAnchor }));
    expect(onAnchor.mock.calls.map((c) => c[0])).toEqual(["local-bit", "far-bit"]);
  });

  it("sends a repo-relative link to the repo tree", () => {
    expect(rewriteLinks("[x](examples/rn/)", ctx())).toBe(
      "[x](https://example.test/tree/main/examples/rn/)",
    );
  });

  it("prefers the site's own page over the repo tree where it has one", () => {
    expect(rewriteLinks("[x](logging/EVENTS.md)", ctx())).toBe(
      "[x](/reference/log-event-reference)",
    );
  });

  it("leaves absolute and external links alone", () => {
    const line = "[a](/already//absolute) [b](https://example.com/x) [c](mailto:a@b.c)";
    expect(rewriteLinks(line, ctx())).toBe(line);
  });
});

describe("shiftHeadings", () => {
  it("promotes headings but not fenced lookalikes", () => {
    expect(shiftHeadings(["## Two", "```", "## Fenced", "```"], -1)).toEqual([
      "# Two",
      "```",
      "## Fenced",
      "```",
    ]);
  });

  it("clamps at the ends of the range", () => {
    expect(shiftHeadings(["# One"], -1)).toEqual(["# One"]);
    expect(shiftHeadings(["###### Six"], 1)).toEqual(["###### Six"]);
  });
});

describe("tidy", () => {
  it("trims blank lines at both ends and a trailing rule", () => {
    expect(tidy(["", "a", "", "b", "", "---", ""])).toEqual(["a", "", "b"]);
  });
});

describe("pageDescription", () => {
  const desc = (md, opts) => pageDescription(md.split("\n"), opts);

  it("reduces inline Markdown to plain text, keeping code spans literal", () => {
    expect(
      desc("Plays through **`<video>`**, [AVPlayer](/x) and *ExoPlayer* - `a_b_c` stays."),
    ).toBe("Plays through <video>, AVPlayer and ExoPlayer - a_b_c stays.");
  });

  it("skips headings, fences, tables, quotes and components to reach prose", () => {
    const md = [
      `${JSX_MARK}<PlatformTabs>`,
      "> A callout.",
      "```",
      "Not prose.",
      "```",
      "| a | b |",
      "## Heading",
      "The first paragraph.",
    ].join("\n");
    expect(desc(md)).toBe("The first paragraph.");
  });

  it("joins a short lead-in with the next paragraph", () => {
    expect(desc("Short lead-in:\n\nThe paragraph after it.", { minLength: 30 })).toBe(
      "Short lead-in. The paragraph after it.",
    );
  });

  it("does not join across a list, and drops a trailing colon", () => {
    const md = "One injection point:\n\n- **JS** - the option\n  continues here.\n\nUnrelated.";
    expect(desc(md)).toBe("One injection point.");
  });

  it("cuts at a word boundary with an ellipsis", () => {
    expect(desc("alpha beta gamma, delta epsilon", { maxLength: 20 })).toBe("alpha beta gamma…");
  });

  it("is null when the page has no prose", () => {
    expect(desc("```\ncode\n```\n\n- a list")).toBeNull();
  });
});

describe("escapeMdxProse", () => {
  it("escapes MDX-hostile characters in prose only", () => {
    // Only the opening characters need escaping - a bare `>` or `}` parses fine.
    expect(escapeMdxProse("a <T> and {x}")).toBe("a \\<T> and \\{x}");
    expect(escapeMdxProse("`<T>` stays")).toBe("`<T>` stays");
  });
});
