# Security policy

## Reporting a vulnerability

Please report security problems privately, through GitHub's private vulnerability
reporting: open the repository's **Security** tab and choose **Report a
vulnerability**, or go to
<https://github.com/MediaCacheDev/media-cache/security/advisories/new>.

Don't open a public issue or pull request for a vulnerability before it is fixed.

A useful report says:

- which package and version (`media-cache`, `media-cache-react-native`,
  `media-cache-capacitor`, `MediaCacheKit`, `dev.mediacache:media-cache`,
  `media_cache`, or the video player packages) and which platform;
- what an attacker can do, and what they need first (a malicious origin, a
  compromised CDN, local access to the device, ...);
- steps or a small project that reproduces it.

You'll get an acknowledgement within a week. Once the problem is confirmed, the fix
is released for every affected package together, and the advisory is published
with credit to you unless you'd rather not be named.

## Supported versions

| Version | Supported |
| :-- | :-- |
| 1.x | Yes |
| below 1.0 | No (the 0.0.x packages were name reservations) |

## Scope

MediaCache sits between an app and the network, and stores what it fetches. These
are in scope:

- Cached data reaching a context it shouldn't: another cache instance, another
  origin on the web, or another app's storage.
- Credentials leaking: cookies, `Authorization` and other request headers, or
  signed-URL tokens written to disk, to logs, or to a different origin. Log
  output is meant to redact URLs and headers.
- Cache poisoning: a response stored under the wrong key, or served for a request
  it doesn't match.
- Path traversal or arbitrary file writes through cache keys, filenames or
  storage layouts.
- Memory-safety bugs in the C++ core or the native bindings.

Out of scope: the tester apps under `examples/`, the local test server in
`test-server/`, the documentation site, and the example C++ plugins in
`cpp/tester-plugins/`. These are not shipped to users.
