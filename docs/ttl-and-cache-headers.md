# TTL & Cache Headers

MediaCache follows a **user-first control** philosophy: your explicit settings always
win. Server cache headers are only consulted as a fallback — they never override
anything you set.

## Three Modes of Operation

### 1. Explicit TTL Mode

Set `defaultTTL` (config-level) or `ttl` (per-request) to a number ≥ 0.

```ts
const cache = createMediaCache({ defaultTTL: 3600 }); // 1 hour
// or per-request:
cache.get(url, { ttl: 300 }); // 5 minutes
```

Server headers are **completely ignored** — your number is the TTL, period.

| Value | Meaning |
|-------|---------|
| `0` | Expire immediately — forces revalidation on every access |
| `> 0` | Seconds until the entry is considered stale |

### 2. Server-Driven Mode (default)

Leave `defaultTTL` and `ttl` unset (`undefined` / `null`).

```ts
const cache = createMediaCache(); // no defaultTTL
cache.get(url); // no ttl
```

MediaCache reads the response's `Cache-Control` and `Expires` headers and acts
accordingly:

| Header | Behaviour |
|--------|-----------|
| `max-age=N` | TTL = N seconds |
| `immutable` | Never expires (no TTL) |
| `no-cache` | Cached but marked **stale** — revalidated before every use |
| `must-revalidate` | Same as `no-cache` |
| `no-store` | **Ignored** — cached like any other response (any co-present `max-age` applies). Use the `network-only` strategy to opt out of storage |
| `Expires: <date>` | TTL = seconds until that date (fallback when no `Cache-Control`) |
| No headers | Cached indefinitely (until evicted by size/policy) |

### 3. Cache-Everything Mode

Set `ignoreServerHeaders: true` (with no explicit TTL).

```ts
const cache = createMediaCache({ ignoreServerHeaders: true });
```

All server headers are bypassed. Content is cached indefinitely regardless of what
the server says. The chosen fetching **strategy** still applies — `network-first`
will still fetch from the network, but the response will be stored with no expiry.

## Resolution Cascade

When MediaCache needs to decide the TTL for a response, it walks this cascade
top-to-bottom and stops at the first match:

```
┌─────────────────────────────────────────────────┐
│  1. Per-request `ttl` set?                      │
│     YES → use it (headers ignored)              │
│                                                 │
│  2. Config-level `defaultTTL` set?              │
│     YES → use it (headers ignored)              │
│                                                 │
│  3. `ignoreServerHeaders` = true?               │
│     YES → no TTL (cache indefinitely)           │
│                                                 │
│  4. Read response Cache-Control / Expires       │
│     ├─ immutable      → no TTL (never expires)  │
│     ├─ no-cache /     → stale flag = true       │
│     │  must-revalidate  (TTL from max-age if    │
│     │                    present, else null)     │
│     │  (no-store is ignored — cache normally)   │
│     ├─ max-age=N      → TTL = N seconds         │
│     └─ Expires: date  → TTL = seconds to date   │
│                                                 │
│  5. No TTL, no headers                          │
│     → cache indefinitely (eviction by policy)   │
└─────────────────────────────────────────────────┘
```

## `no-cache` + `must-revalidate` in Detail

These directives tell MediaCache: "you may cache this, but always check with the
server before serving it." In practice:

1. The response **is** stored in the cache.
2. The metadata entry is flagged `stale = true`.
3. On the next `cache-first` or `swr` access, the stale flag forces a network
   revalidation before serving — effectively behaving like `network-first` for
   that entry.
4. If `max-age` is also present (e.g. `no-cache, max-age=60`), the TTL is still
   recorded but the stale flag takes precedence.

## `no-store` in Detail

`no-store` is **intentionally ignored**. Fetching a resource through MediaCache is
treated as intent to cache, so a `no-store` response is stored like any other:

1. The data is fetched, returned to the caller, **and** written to storage.
2. Any co-present `max-age` still applies as the TTL (e.g. `no-store, max-age=60`
   → TTL 60). `immutable` still wins if present.

To fetch **without** persisting, choose the `network-only` strategy — that is the
explicit, predictable way to opt out of storage. This keeps read/write behaviour
driven entirely by the chosen strategy rather than by origin headers.

## `pin` vs TTL

`pin: true` prevents an entry from being evicted by size/policy pressure, but it is
**orthogonal to TTL**. A pinned entry can still expire (become stale) based on its
TTL — it simply won't be removed to make room for other content.

## Common Pitfalls

### "My app never caches!"

**Cause**: The server sends `Cache-Control: no-cache` (or `max-age=0`), and you have
no explicit TTL set, so entries are marked stale and revalidated on every access.
(Note: `no-store` is ignored and does **not** prevent caching.)

**Fix**: Set an explicit `defaultTTL` or per-request `ttl`. Alternatively, enable
`ignoreServerHeaders: true` to bypass headers entirely.

### "My app caches forever and shows stale content!"

**Cause**: The server sends long `max-age` values or `immutable`, and you have no
explicit TTL set.

**Fix**: Set your own `defaultTTL` to a shorter value. Your explicit TTL always
overrides server headers.

### "I set `ignoreServerHeaders` but my app still fetches from the network!"

**Cause**: `ignoreServerHeaders` only affects **TTL resolution** — it tells the cache
to ignore header-driven expiry. It does not change the **fetching strategy**.

**Fix**: If you want to avoid network fetches entirely, use `strategy: 'cache-only'`.

## SDK Mapping

| Concept | JS / TS | Dart / Flutter | Kotlin | Swift | C++ (internal) |
|---------|---------|----------------|--------|-------|----------------|
| "No TTL set" | `undefined` / `null` | `null` | `null` | `nil` | `-1` (`MC_TTL_UNSET` / `kTtlUnset`) |
| Explicit TTL | `number` (seconds) | `int` (seconds) | `Long` (seconds) | `Int64` (seconds) | `int64_t` (seconds) |
| Expire immediately | `0` | `0` | `0L` | `0` | `0` |

The C++ engine and its C-ABI (`include/mediacache/mediacache.h`) use the
`-1` sentinel because plain `int64_t` has no natural absent state. Every
public binding (Swift / Kotlin / Dart / JS) exposes the language-idiomatic
absent value (`nil` / `null` / `undefined`); the translation `nil/null →
-1` happens at the C-API call boundary and is never seen by users.
