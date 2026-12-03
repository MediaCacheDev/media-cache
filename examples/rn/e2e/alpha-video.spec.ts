/**
 * The Alpha tab on react-native-web: alpha-video and alpha-video-gpu read their
 * files through the cache, registered as the range-source data source
 * 'mediacache', and a reload plays from the cache without asking the server.
 */
import { test, expect, type Page } from '@playwright/test';

const SERVER = 'http://localhost:4567';
const CLIPS = ['/media/alpha/manta_1080p_yuva.webm', '/media/alpha/test_stream.ktx2'];

async function requestsFor(path: string): Promise<number> {
  const r = await fetch(`${SERVER}/_counts?url=${encodeURIComponent(path)}`);
  return ((await r.json()) as { count: number }).count;
}

/** The status names the load it's from, so a reload can't pass on the last one's. */
async function expectBothLoaded(page: Page, load: number) {
  for (const id of ['alpha-webm-status', 'alpha-ktx2-status']) {
    await expect(page.getByTestId(id)).toHaveText(new RegExp(`^Load ${load}: .*frames`), { timeout: 60_000 });
  }
}

/** alpha-video reads ahead of playback and then stops; wait for it to. */
async function waitForRequestsToStop(quietMs = 3000, timeoutMs = 60_000) {
  const total = async () => (await Promise.all(CLIPS.map(requestsFor))).reduce((a, b) => a + b, 0);
  const deadline = Date.now() + timeoutMs;
  let last = await total();
  let quietSince = Date.now();
  while (Date.now() < deadline && Date.now() - quietSince < quietMs) {
    await new Promise((r) => setTimeout(r, 250));
    const now = await total();
    if (now !== last) [last, quietSince] = [now, Date.now()];
  }
}

test('both players play through the cache, and a reload asks the server for nothing', async ({ page }) => {
  // Two loads plus waiting out the first: about 15 s locally, double the default on a CI runner.
  test.setTimeout(90_000);
  await fetch(`${SERVER}/_counts/reset`, { method: 'POST' });
  await page.goto('/');
  await page.getByText('Alpha', { exact: true }).click();
  await expectBothLoaded(page, 1);
  for (const clip of CLIPS) expect(await requestsFor(clip), clip).toBeGreaterThan(0);
  // The players fetch as they play, so a reload too soon would ask for what the first load
  // hadn't reached yet. alpha-video-gpu reads its whole file, which takes longest.
  await expect(page.getByTestId('alpha-ktx2-cached')).toHaveText('KTX2 cached in full: yes', { timeout: 60_000 });
  await waitForRequestsToStop();

  await fetch(`${SERVER}/_counts/reset`, { method: 'POST' });
  await page.getByTestId('alpha-reload').click();
  await expectBothLoaded(page, 2);
  for (const clip of CLIPS) expect(await requestsFor(clip), clip).toBe(0);
});
