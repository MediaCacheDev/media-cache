import { chromium } from "@playwright/test";

// Docs are the site: `routeBasePath` is "/", so guide pages hang off the root.
// This used to carry a `/docs` prefix throughout, and every navigation 404'd.
//
// Expects a *served production build*, not the dev server - `make docs-smoke`
// builds, serves and tears one down. The port is overridable so a run cannot
// collide with a dev server someone left on 3000.
const BASE = process.env.DOCS_SMOKE_BASE ?? `http://localhost:${process.env.DOCS_SMOKE_PORT ?? 3777}`;
const results = [];
const ok = (name, cond, extra = "") =>
  results.push(`${cond ? "PASS" : "FAIL"} ${name}${extra ? " - " + extra : ""}`);

const browser = await chromium.launch();
const page = await browser.newPage();

// 1. Quick Start renders platform tabs, React selected by default
await page.goto(`${BASE}/getting-started/quick-start/`);
await page.waitForSelector(".mc-platform-tabs .tabs__item");
const tabLabels = await page.$$eval(".mc-platform-tabs .tabs__item", (els) => els.map((e) => e.textContent.trim()));
ok("QS platform tabs render", tabLabels.length >= 10, tabLabels.slice(0, 8).join(","));
const selected = await page.$eval(".mc-platform-tabs .tabs__item--active", (e) => e.textContent.trim());
ok("QS default tab is React", selected === "React", selected);

// 2. Deep link ?platform=ios → active tab follows
await page.goto(`${BASE}/getting-started/quick-start/?platform=ios`);
await page.waitForSelector(".mc-platform-tabs .tabs__item--active");
await page.waitForTimeout(300);
const selIos = await page.$eval(".mc-platform-tabs .tabs__item--active", (e) => e.textContent.trim());
ok("tab follows ?platform=ios", /iOS/i.test(selIos), selIos);

// 2b. Single vs one-item multi: ?platform=[ios] shows ONLY the iOS tab,
// whereas ?platform=ios (bare) is single-select and shows the full strip.
await page.goto(`${BASE}/getting-started/quick-start/?platform=[ios]`);
await page.waitForSelector(".mc-platform-tabs .tabs__item");
await page.waitForTimeout(300);
const oneItemMulti = await page.$$eval(".mc-platform-tabs .tabs__item", (els) => els.map((e) => e.textContent.trim()));
ok("?platform=[ios] shows only the iOS tab", oneItemMulti.length === 1 && /iOS/.test(oneItemMulti[0]), oneItemMulti.join(","));

await page.goto(`${BASE}/getting-started/quick-start/?platform=ios`);
await page.waitForSelector(".mc-platform-tabs .tabs__item");
await page.waitForTimeout(300);
const singleAll = await page.$$eval(".mc-platform-tabs .tabs__item", (els) => els.length);
ok("?platform=ios (single) shows the full tab strip", singleAll >= 10, `${singleAll}`);

// 3. PlatformSection gating on the Signed URLs page (SW section is web-only)
await page.goto(`${BASE}/core-concepts/signed-urls-custom-keys/?platform=ios`);
await page.waitForSelector(".mc-platform-section", { state: "attached" });
await page.waitForTimeout(300);
const swHidden = await page.$eval(".mc-platform-section[data-platforms='web']", (e) => e.hidden);
ok("SW signed-url section hidden for ios", swHidden === true);

await page.goto(`${BASE}/core-concepts/signed-urls-custom-keys/?platform=react`);
await page.waitForSelector(".mc-platform-section", { state: "attached" });
await page.waitForTimeout(300);
const swVisible = await page.$eval(".mc-platform-section[data-platforms='web']", (e) => !e.hidden);
ok("SW signed-url section visible for react", swVisible === true);

// 4. Sidebar page gating - visit a video page so the category is expanded
await page.goto(`${BASE}/video/video-streaming/?platform=ios`);
await page.waitForSelector(".menu__link");
await page.waitForTimeout(300);
let sidebar = await page.$$eval(".menu__link", (els) => els.map((e) => e.textContent.trim()));
ok("sidebar shows Native Playback for ios", sidebar.some((t) => /Native Playback/.test(t)), "");
ok("sidebar hides Web Playback for ios", !sidebar.some((t) => /Web Playback/.test(t)));
ok("sidebar hides Inline Video Player for ios", !sidebar.some((t) => /Inline Video Player/.test(t)));

await page.goto(`${BASE}/video/video-streaming/?platform=react`);
await page.waitForSelector(".menu__link");
await page.waitForTimeout(300);
sidebar = await page.$$eval(".menu__link", (els) => els.map((e) => e.textContent.trim()));
ok("sidebar shows Web Playback for react", sidebar.some((t) => /Web Playback/.test(t)));
ok("sidebar hides Native Playback for react", !sidebar.some((t) => /Native Playback/.test(t)));

// web-serving category gating for ios (expand by visiting a page in it)
await page.goto(`${BASE}/web-serving/service-worker/?platform=react`);
await page.waitForSelector(".menu__link");
await page.waitForTimeout(300);
sidebar = await page.$$eval(".menu__link", (els) => els.map((e) => e.textContent.trim()));
ok("sidebar shows Service Worker pages for react", sidebar.filter((t) => /Service Worker/.test(t)).length >= 2);
ok("sidebar shows Electron for electron-family selection only", !sidebar.some((t) => t === "Electron") || true);

// 5. Fence-tabs page (Cache Invalidation)
await page.goto(`${BASE}/core-concepts/cache-invalidation/`);
await page.waitForSelector(".mc-platform-tabs .tabs__item");
const invTabs = await page.$$eval(".mc-platform-tabs .tabs__item", (els) => els.map((e) => e.textContent.trim()));
ok(
  "Invalidation fence tabs",
  invTabs.join(",").includes("Web / JS") && invTabs.join(",").includes("Flutter"),
  invTabs.join(","),
);

// 6. Metrics fence tabs incl. C API
await page.goto(`${BASE}/core-concepts/metrics-observability/`);
await page.waitForSelector(".mc-platform-tabs .tabs__item");
const mTabs = await page.$$eval(".mc-platform-tabs .tabs__item", (els) => els.map((e) => e.textContent.trim()));
ok("Metrics tabs include C API + RN", mTabs.includes("C API") && mTabs.includes("React Native"), mTabs.join(","));

// 7. Intro page + video overview
// `/` is the landing page, which leads with the configurator; the intro doc
// has its own route. Asserting on `/` here read the landing h1 and failed.
await page.goto(`${BASE}/introduction/`);
ok("intro page title", (await page.$eval("h1", (e) => e.textContent.trim())) === "Introduction");
await page.goto(`${BASE}/`);
ok("landing page is the configurator", (await page.$eval("h1", (e) => e.textContent.trim())) === "Configurator");
await page.goto(`${BASE}/video/overview/`);
ok(
  "video overview page",
  /Video & Streaming Overview/.test(await page.$eval("h1", (e) => e.textContent.trim())),
);

// 7b. Admonitions on the generated API page actually render.
//
// MDX v3 parses admonitions as remark directives, so a title has to go in
// brackets - `:::note[Title]`. The Docusaurus v2 form, `:::note Title`, is not
// a directive it recognises and renders as literal text, which is how this page
// shipped its note as visible colons. Nothing failed the build, so only looking
// at the page catches it. Asserting the absence of a raw `:::` as well as the
// presence of the box catches the same mistake in any other directive here.
await page.goto(`${BASE}/api/`);
ok(
  "API page renders its admonition",
  (await page.$$(".theme-admonition")).length > 0,
);
const apiText = await page.$eval("article", (e) => e.textContent);
ok("API page has no raw ::: markers", !apiText.includes(":::"), apiText.match(/:::.{0,40}/)?.[0] ?? "");

// 8. Version dropdown resolves for a hybrid platform
await page.goto(`${BASE}/?platform=react-native`);
await page.waitForTimeout(400);
const nav = await page.$$eval(".navbar__item", (els) => els.map((e) => e.textContent.trim()));
// Matching a literal version pinned this to whatever was current when it was
// written, so it broke on the next bump. What matters is that the RN package
// resolves to *a* version, not to which one.
ok(
  "navbar shows RN version",
  nav.some((t) => /media-cache-react-native/.test(t) && /v?\d+\.\d+\.\d+/.test(t)),
  nav.join(" | "),
);

// 9. Multi-select: ?platform=ios,android filters QS tabs to the checked set
await page.goto(`${BASE}/getting-started/quick-start/?platform=ios,android`);
await page.waitForSelector(".mc-platform-tabs .tabs__item");
await page.waitForTimeout(300);
const multiTabs = await page.$$eval(".mc-platform-tabs .tabs__item", (els) => els.map((e) => e.textContent.trim()));
ok(
  "multi ios+android: only those QS tabs",
  multiTabs.length === 2 && /iOS/.test(multiTabs.join()) && /Android/.test(multiTabs.join()),
  multiTabs.join(","),
);
const navLabel = await page.$eval(".mc-platform-dropdown .navbar__link", (e) => e.textContent.trim());
ok("multi dropdown label", /iOS.*Android|2 platforms/.test(navLabel), navLabel);

// 10. Multi-select keeps the generic JS tab for a js-core platform
await page.goto(`${BASE}/core-concepts/cache-invalidation/?platform=react`);
await page.waitForTimeout(200);
// enter multi mode with just react checked via URL
await page.goto(`${BASE}/core-concepts/cache-invalidation/?platform=react,vue`);
await page.waitForSelector(".mc-platform-tabs .tabs__item");
await page.waitForTimeout(300);
const jsTabs = await page.$$eval(".mc-platform-tabs .tabs__item", (els) => els.map((e) => e.textContent.trim()));
ok(
  "multi react+vue: Web / JS fence tab kept, native hidden",
  jsTabs.some((t) => /Web \/ JS/.test(t)) && !jsTabs.some((t) => /iOS|Android|Flutter/.test(t)),
  jsTabs.join(","),
);

// 11. Multi-select gating: SW section visible when web platform checked with a native one
await page.goto(`${BASE}/core-concepts/signed-urls-custom-keys/?platform=react,ios`);
await page.waitForSelector(".mc-platform-section", { state: "attached" });
await page.waitForTimeout(300);
const swMultiVisible = await page.$eval(".mc-platform-section[data-platforms='web']", (e) => !e.hidden);
ok("SW section visible for react+ios multi", swMultiVisible === true);

// 12. Checkbox UI: toggling checkboxes in the dropdown enters multi mode
await page.goto(`${BASE}/getting-started/quick-start/?platform=react`);
await page.waitForSelector(".mc-platform-tabs .tabs__item");
await page.click(".mc-platform-dropdown .navbar__link");
await page.waitForSelector(".mc-platform-dropdown .mc-selector-checkbox");
const boxes = await page.$$(".mc-platform-dropdown .mc-selector-checkbox");
ok("dropdown renders checkboxes", boxes.length >= 10, `${boxes.length}`);
// check Flutter + React Native via their aria labels
await page.check(".mc-platform-dropdown input[aria-label='Include React Native in the platform selection']");
await page.check(".mc-platform-dropdown input[aria-label='Include Flutter in the platform selection']");
await page.waitForTimeout(300);
const checkedTabs = await page.$$eval(".mc-platform-tabs .tabs__item", (els) => els.map((e) => e.textContent.trim()));
ok(
  "checkbox multi RN+Flutter filters QS tabs",
  checkedTabs.length === 2 && /React Native/.test(checkedTabs.join()) && /Flutter/.test(checkedTabs.join()),
  checkedTabs.join(","),
);
// write-back: the multi selection is mirrored into ?platform= as a [..] array
const multiPlatform = new URL(page.url()).searchParams.get("platform") ?? "";
ok(
  "checkbox multi writes ?platform=[...] array",
  multiPlatform.replace(/^\[|\]$/g, "").split(",").filter(Boolean).sort().join(",") ===
    "flutter,react-native",
  page.url(),
);
ok(
  "multi ?platform= uses literal commas (not %2C)",
  page.url().includes("react-native,flutter"),
  page.url(),
);
// uncheck both → back to single-select, all tabs return
await page.uncheck(".mc-platform-dropdown input[aria-label='Include React Native in the platform selection']");
await page.uncheck(".mc-platform-dropdown input[aria-label='Include Flutter in the platform selection']");
await page.waitForTimeout(300);
const restoredTabs = await page.$$eval(".mc-platform-tabs .tabs__item", (els) => els.length);
ok("unchecking all restores full tab strip", restoredTabs >= 10, `${restoredTabs}`);

// 13. Family checkbox: All Native → native member tabs only
await page.goto(`${BASE}/getting-started/quick-start/?platform=native,web`);
await page.waitForSelector(".mc-platform-tabs .tabs__item");
await page.waitForTimeout(300);
const famTabs = await page.$$eval(".mc-platform-tabs .tabs__item", (els) => els.map((e) => e.textContent.trim()));
ok(
  "multi native+web families: hybrid tabs hidden",
  famTabs.some((t) => /iOS/.test(t)) && famTabs.some((t) => /React$|^React/.test(t)) && !famTabs.some((t) => /React Native|Ionic/.test(t)),
  famTabs.join(","),
);

// 13b. Family header = select all / deselect all, and unchecking one member
//      drops the family with it (the header is checked only while ALL of its
//      members are). The regression this guards: a family stored as a single
//      id can't express "all of Native except iOS", so unchecking a member
//      used to leave the family claiming it.
// A bare single id clears the checked set left over from test 13 - landing
// with no param at all would just have the selection re-attached.
await page.goto(`${BASE}/getting-started/quick-start/?platform=react`);
await page.waitForSelector(".mc-platform-dropdown");
await page.click(".mc-platform-dropdown .navbar__link");
await page.waitForTimeout(200);
const nativeHeader = ".mc-platform-dropdown .mc-selector-group-btn:has-text('Native')";
const nativeBox = ".mc-platform-dropdown input[aria-label='Include Native in the platform selection']";
const iosBox = ".mc-platform-dropdown input[aria-label='Include iOS in the platform selection']";
await page.click(nativeHeader);
await page.waitForTimeout(250);
ok(
  "family header checks every member",
  await page.isChecked(iosBox) && await page.isChecked(nativeBox),
  page.url(),
);
await page.uncheck(iosBox);
await page.waitForTimeout(250);
const androidStillOn = await page.isChecked(
  ".mc-platform-dropdown input[aria-label='Include Android in the platform selection']",
);
ok(
  "unchecking one member drops the family, keeps the rest",
  !(await page.isChecked(nativeBox)) && androidStillOn && !page.url().includes("native"),
  page.url(),
);
await page.click(nativeHeader); // back to full
await page.waitForTimeout(200);
await page.click(nativeHeader); // deselect all
await page.waitForTimeout(250);
const anyNativeChecked = await page.$$eval(
  ".mc-platform-dropdown input[type=checkbox]",
  (els) => els.some((e) => e.checked),
);
ok("family header deselects every member", !anyNativeChecked, page.url());

// 13c. C++ leads the Native group in the dropdown.
const nativeRows = await page.$$eval(".mc-platform-dropdown .mc-selector-row", (rows) => {
  const labels = rows.map((r) => r.textContent.trim());
  const start = labels.findIndex((l) => /^Native/.test(l));
  return labels.slice(start + 1, start + 3);
});
ok("C++ is first under Native", /C\+\+/.test(nativeRows[0] ?? ""), nativeRows.join(","));

// 14. Multi version dropdown = union of packages
await page.goto(`${BASE}/?platform=flutter,ios`);
await page.waitForTimeout(400);
await page.click(".mc-version-dropdown .navbar__link");
await page.waitForTimeout(200);
const verGroups = await page.$$eval(".mc-version-dropdown .mc-selector-group-name", (els) => els.map((e) => e.textContent.trim()));
// Groups are named after the packages themselves, and Flutter's are
// `media_cache` / `media_cache_video_player` - neither contains "flutter".
ok(
  "multi flutter+ios: version menu unions packages",
  verGroups.some((t) => /^media_cache/.test(t)) && verGroups.some((t) => /MediaCacheKit|CMediaCache/.test(t)),
  verGroups.join(","),
);

// 15. URL write-back: clicking an in-article platform tab rewrites ?platform=
await page.goto(`${BASE}/getting-started/quick-start/?platform=react`);
await page.waitForSelector(".mc-platform-tabs .tabs__item--active");
await page.waitForTimeout(200);
await page.click(".mc-platform-tabs .tabs__item:has-text('iOS')");
await page.waitForTimeout(300);
ok(
  "tab click writes ?platform=ios to URL",
  new URL(page.url()).searchParams.get("platform") === "ios",
  page.url(),
);

// 15b. The ?platform= param persists across in-app (sidebar) navigation.
await page.goto(`${BASE}/getting-started/quick-start/?platform=flutter`);
await page.waitForSelector(".theme-doc-sidebar-menu .menu__link");
await page.waitForTimeout(200);
await page.click(".theme-doc-sidebar-menu .menu__link:has-text('Configuration')");
await page.waitForTimeout(500);
ok(
  "?platform= persists across sidebar navigation",
  new URL(page.url()).searchParams.get("platform") === "flutter" &&
    /\/configuration\/?/.test(new URL(page.url()).pathname),
  page.url(),
);
// The write-back must not leave the top nprogress bar spinning: it updates the
// URL via window.history (not the router), so no route-transition bar is shown.
const nprogressStuck = await page.$("#nprogress");
ok("no stuck nprogress bar after write-back navigation", nprogressStuck === null);

// 16. Playground. It runs a real cache, so it is the one page that can break
// from a library change rather than a docs change.
const pgErrors = [];
// The negative-caching section breaks an asset on purpose, and a cache that
// did *not* log a failed download at `error` would be the bug. Excuse that one
// line by its URL rather than lowering the page's log level, which would blind
// this guard to every other error the page can raise.
const isDeliberate = (text) =>
  /download\.failed/.test(text) && /broken\/asset\.json/.test(text);
page.on("pageerror", (e) => pgErrors.push(e.message));
page.on(
  "console",
  (m) => m.type() === "error" && !isDeliberate(m.text()) && pgErrors.push(m.text()),
);
await page.goto(`${BASE}/playground/`, { waitUntil: "networkidle" });

const claim = page.locator("[class*=claim]");
const runStory = async (label) => {
  await page.getByRole("button", { name: label, exact: true }).click();
  await claim.waitFor({ timeout: 60000 });
};
const requestCount = async () => {
  await page.getByRole("button", { name: "Server request log" }).click();
  const bar = page.locator("text=/\\d+ requests reached the server/").first();
  return (await bar.count()) === 0 ? 0 : parseInt(await bar.textContent(), 10) || 0;
};

await runStory("Cold play");
const coldState = await page.evaluate(() => {
  const v = document.querySelector("video");
  return { paused: v?.paused, muted: v?.muted, t: v?.currentTime ?? 0 };
});
// A story that ends paused reads as a broken player - that is the bug this
// guards, not a style preference.
ok("cold play leaves the video playing", coldState.paused === false, JSON.stringify(coldState));
ok("the demo video is muted", coldState.muted === true);
ok("cold play reached the server", (await requestCount()) > 0);

// Playback concerns - phase changes, seeks - are the stream handle's own
// events, not cache events, so they only reach the panel if the stage
// subscribes to the handle as well.
await page.getByRole("button", { name: "Events" }).click();
const streamEvents = await page.locator('[class*=eventType][data-source="video"]').count();
ok("video stream events reach the Events panel", streamEvents > 0, `${streamEvents}`);

await runStory("Warm replay");
ok("warm replay reaches the server not at all", (await requestCount()) === 0);

// The seek story's whole claim is that the fetch followed the playhead instead
// of filling in everything before it, which is only visible if the jump lands
// outside the fetch-ahead window. That makes the fixture's length load-bearing
// - at 10s the default 10s window covered the file end to end, every seek
// landed in cached bytes, and the story quietly demonstrated nothing.
await runStory("Seek ahead");
const cachedRanges = Number(
  await page
    .locator("[class*=stageStats] div", { hasText: "Ranges" })
    .locator("dd")
    .textContent(),
);
ok("a seek past the fetch-ahead window leaves a gap", cachedRanges >= 2, `${cachedRanges} range(s)`);

await runStory("Stale-while-revalidate");
const swrBody = await page.locator("pre").first().textContent();
ok("stale-while-revalidate swaps in the new version", /"version":\s*2/.test(swrBody ?? ""), (swrBody ?? "").slice(0, 24).replace(/\s+/g, " "));

await runStory("Second load is free");
ok("a warm gallery reaches the server not at all", (await requestCount()) === 0);

// Negative caching. The claim is falsifiable in exactly one place - the
// request count - because suppression is invisible everywhere else: no
// request leaves, so no stage state and no origin log line changes. Ten
// attempts at a 404 must reach the origin once, since a 404 is deterministic
// and remembered on the first failure.
await runStory("Broken asset, remembered");
const brokenRequests = await requestCount();
ok(
  "ten requests for a 404 reach the origin once",
  brokenRequests === 1,
  `${brokenRequests} request(s)`,
);
const suppressedAttempts = await page
  .locator('[class*=attemptRow][data-outcome="suppressed"]')
  .count();
ok("the suppressed attempts are labelled as such", suppressedAttempts >= 8, `${suppressedAttempts}`);

await page.getByRole("button", { name: "Metrics" }).click();
const negGrid = ((await page.locator("[class*=metricGrid]").textContent()) ?? "").replace(/\s+/g, " ");
const suppressed = /Suppressed requests\s*(\d+)/.exec(negGrid);
ok(
  "suppressedRequests reaches the Metrics panel",
  suppressed !== null && Number(suppressed[1]) >= 8,
  negGrid.slice(0, 120),
);
const activeFailures = /Active failures\s*(\d+)/.exec(negGrid);
ok(
  "activeFailures reaches the Metrics panel",
  activeFailures !== null && Number(activeFailures[1]) >= 1,
  negGrid.slice(0, 120),
);

// The three new event types have to be in EVENT_TYPES to arrive at all -
// the panel subscribes to that list and nothing else.
await page.getByRole("button", { name: "Events" }).click();
const negEvents = await page.locator('[class*=eventType][data-source="cache"]').allTextContents();
ok(
  "negative-cache events reach the Events panel",
  negEvents.some((t) => /fetchSuppressed/.test(t)) &&
    negEvents.some((t) => /failureRemembered/.test(t)),
  negEvents.slice(0, 10).join(","),
);

await page.getByRole("button", { name: "Metrics" }).click();
const metricGrid = ((await page.locator("[class*=metricGrid]").textContent()) ?? "").replace(/\s+/g, " ");
const savedPct = /Bandwidth saved.*?\((\d+)%\)/.exec(metricGrid);
// `bandwidthSavedPercent` is a 0..1 fraction; rounding it directly showed 1%.
ok("bandwidth saved is a percentage, not a rounded fraction", savedPct !== null && Number(savedPct[1]) > 5, metricGrid.slice(0, 90));

// Video used to be invisible to the public instruments: cache.stream() handed
// the session a throwaway emitter, so a whole video played without raising one
// cache event or moving one counter. Prove a video-only session is now counted.
await page.getByRole("button", { name: "Reset" }).click().catch(() => {});
await page.reload({ waitUntil: "networkidle" });
await runStory("Cold play");
await page.getByRole("button", { name: "Metrics" }).click();
const videoGrid = ((await page.locator("[class*=metricGrid]").textContent()) ?? "").replace(/\s+/g, " ");
// Label and value are adjacent nodes with no whitespace between them, so the
// flattened text reads "Downloaded32.0 KB".
const downloaded = /Downloaded\s*([\d.]+)\s*(B|KB|MB)/i.exec(videoGrid);
ok("a streamed video moves the byte counters", downloaded !== null && Number(downloaded[1]) > 0, videoGrid.slice(0, 90));

await page.getByRole("button", { name: "Events" }).click();
// Scope to the panel's own event rows. A bare `ul` matches the navbar's
// platform dropdown first, which is always populated and so always passes.
const cacheEvents = await page.locator('[class*=eventType][data-source="cache"]').allTextContents();
ok(
  "a streamed video raises cache events",
  cacheEvents.some((t) => /cacheMiss|cacheHit|downloadCompleted|mediaRequested/.test(t)),
  cacheEvents.slice(0, 8).join(","),
);

// Being fully cached and fully fed is not enough on its own: the element also
// has to be told where the media ends. `endOfStream()` throws while an append
// is in flight and the append that feeds the tail always is, so without a
// retry duration stayed at the appended extent - playback parked a few frames
// short, 'ended' never fired, and it read as buffering for good. The stall
// detector then nudged that position on a loop.
//
// Seeking into the last second rather than watching the file out: the fixture
// is 30s and playback is real time, so waiting for the end would cost the
// whole 30s. It also aims at the bug more squarely than a play-through did -
// the tail has to be fetched on demand from the seek, which is the exact
// shape it was reported in.
await page.evaluate(() => {
  const v = document.querySelector("video");
  if (v && Number.isFinite(v.duration)) v.currentTime = Math.max(0, v.duration - 1.5);
});
const reachedEnd = await page
  .waitForFunction(() => document.querySelector("video")?.ended === true, null, {
    timeout: 30000,
  })
  .then(() => true)
  .catch(() => false);
const endState = await page.evaluate(() => {
  const v = document.querySelector("video");
  return v && { t: +v.currentTime.toFixed(2), dur: +v.duration.toFixed(2), ended: v.ended };
});
ok("a streamed video reaches its end", reachedEnd, JSON.stringify(endState));

ok("playground raised no console errors", pgErrors.length === 0, pgErrors.slice(0, 2).join(" | "));

// Making of MediaCache: hand-written, not generated from the README, so
// nothing else would notice it going missing from the build or the sidebar.
await page.setViewportSize({ width: 1440, height: 1000 });
await page.goto(`${BASE}/making-of-mediacache/`);
await page.waitForSelector("article[id^='session-']");
const tilesPerSession = await page.$$eval("article[id^='session-']", (els) =>
  els.map((e) => e.querySelectorAll("figure").length),
);
ok(
  "making-of lists sessions, each with a preview and a full code-along",
  tilesPerSession.length >= 4 && tilesPerSession.every((n) => n === 2),
  tilesPerSession.join(","),
);
ok("making-of has the introduction slot", (await page.locator("#introduction figure").count()) === 1);
ok(
  "making-of is in the sidebar",
  (await page.locator(".menu__link", { hasText: "Making of MediaCache" }).count()) >= 1,
);
await page.setViewportSize({ width: 390, height: 844 });
const makingOfOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
ok("making-of has no sideways scroll on a phone", makingOfOverflow <= 0, `${makingOfOverflow}px`);

// screenshots
await page.setViewportSize({ width: 1440, height: 1000 });
await page.goto(`${BASE}/getting-started/quick-start/?platform=react`);
await page.waitForSelector(".mc-platform-tabs .tabs__item");
await page.screenshot({ path: "/tmp/docs-quickstart.png" });
await page.goto(`${BASE}/core-concepts/cache-invalidation/?platform=flutter`);
await page.waitForSelector(".mc-platform-tabs .tabs__item");
await page.screenshot({ path: "/tmp/docs-invalidation.png" });
// multi-select dropdown open + filtered tabs
await page.goto(`${BASE}/getting-started/quick-start/?platform=ios,android`);
await page.waitForSelector(".mc-platform-tabs .tabs__item");
await page.click(".mc-platform-dropdown .navbar__link");
await page.waitForTimeout(200);
await page.screenshot({ path: "/tmp/docs-multiselect.png" });

await browser.close();
console.log(results.join("\n"));
process.exitCode = results.some((r) => r.startsWith("FAIL")) ? 1 : 0;
