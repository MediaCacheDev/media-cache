/**
 * The Alpha tab on react-native-web: alpha-video and alpha-video-gpu read their
 * files through the cache, registered as the range-source data source
 * 'mediacache', and a reload reads from the cache what the first load fetched.
 */
import { test, expect, type Page, type Request } from '@playwright/test';

const CLIPS = ['manta_1080p_yuva.webm', 'test_stream.ktx2'];

/** The status names the load it's from, so a reload can't pass on the last one's. */
async function expectBothLoaded(page: Page, load: number) {
  for (const id of ['alpha-webm-status', 'alpha-ktx2-status']) {
    await expect(page.getByTestId(id)).toHaveText(new RegExp(`^Load ${load}: .*frames`), { timeout: 60_000 });
  }
}

interface Fetch {
  clip: string;
  method: string;
  from: number;
  to: number;
}

/** A request for one of the clips, as the bytes it asks for (a HEAD asks for none). */
function asFetch(request: Request): Fetch | null {
  const clip = CLIPS.find((c) => request.url().endsWith(`/alpha/${c}`));
  if (!clip) return null;
  const range = (request.headers()['range'] ?? '').match(/bytes=(\d+)-(\d*)/);
  const from = range ? Number(range[1]) : 0;
  const to = range?.[2] ? Number(range[2]) + 1 : Infinity;
  return { clip, method: request.method(), from, to };
}

const overlaps = (a: Fetch, b: Fetch) =>
  a.clip === b.clip && (a.method === 'HEAD' ? b.method === 'HEAD' : b.method !== 'HEAD' && a.from < b.to && b.from < a.to);

const describe = (f: Fetch) => `${f.method} ${f.clip}${f.method === 'HEAD' ? '' : ` ${f.from}-${f.to - 1}`}`;

// The players read as they play, alpha-video only ahead of playback, so a reload
// may ask for bytes the first load never reached. What it must not do is fetch
// again anything the first load did.
test('both players play through the cache, and a reload refetches nothing', async ({ page }) => {
  test.setTimeout(90_000);
  let load: 1 | 2 = 1;
  const fetches: Record<1 | 2, Fetch[]> = { 1: [], 2: [] };
  let inFlight = 0;
  let lastActivity = Date.now();
  page.context().on('request', (request) => {
    const f = asFetch(request);
    if (!f) return;
    fetches[load].push(f);
    inFlight++;
    lastActivity = Date.now();
  });
  const settled = (request: Request) => {
    if (!asFetch(request)) return;
    inFlight--;
    lastActivity = Date.now();
  };
  page.context().on('requestfinished', settled);
  page.context().on('requestfailed', settled);

  await page.goto('/');
  await page.getByText('Alpha', { exact: true }).click();
  await expectBothLoaded(page, 1);
  for (const clip of CLIPS) expect(fetches[1].some((f) => f.clip === clip), clip).toBe(true);
  // Reloading mid-request would drop bytes the first load asked for, and the
  // second would rightly ask again.
  await expect.poll(() => inFlight === 0 && Date.now() - lastActivity > 2000, { timeout: 60_000 }).toBe(true);

  load = 2;
  await page.getByTestId('alpha-reload').click();
  await expectBothLoaded(page, 2);
  await expect.poll(() => inFlight === 0 && Date.now() - lastActivity > 2000, { timeout: 60_000 }).toBe(true);

  const refetched = fetches[2].filter((f) => fetches[1].some((g) => overlaps(f, g)));
  expect(refetched.map(describe)).toEqual([]);
});
