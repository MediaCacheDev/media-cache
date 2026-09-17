/**
 * jsdom does not implement `URL.createObjectURL` (confirmed absent on jsdom
 * 26.1.0), so every test that opts into the jsdom environment and exercises
 * the blob path used to hit the catch and log a warning - around 90 of them,
 * for years, purely as noise.
 *
 * A real browser has the API, so degrading is not the behaviour under test.
 * Back it with Node's implementation, which is spec-compatible and lets
 * `fetch(blobUrl)` resolve, so a test can load the `src` it was handed.
 *
 * Node's own environment is left alone: it already has the function, and the
 * point of the `src` work is that having it is not a reason to use it.
 */
if (typeof document !== "undefined" && typeof URL.createObjectURL !== "function") {
  const { URL: NodeURL } = await import("node:url");
  URL.createObjectURL = (obj: Blob | MediaSource) =>
    (NodeURL as unknown as typeof URL).createObjectURL(obj as Blob);
  URL.revokeObjectURL = (url: string) =>
    (NodeURL as unknown as typeof URL).revokeObjectURL(url);
}
