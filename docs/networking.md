# Networking Configuration

MediaCache uses a pluggable `Fetcher` interface for all HTTP requests. By default it uses `globalThis.fetch`, but you can swap in any HTTP library.

## The Fetcher Interface

```typescript
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>
```

Any function matching the standard `fetch` signature works. The library passes `RequestInit` options (headers, signal for abort, method) and expects a standard `Response` back. If your HTTP library doesn't return `Response` objects natively, wrap it to construct one.

---

## fetch (Built-in Default)

The default — if you don't provide `request`, the library uses `globalThis.fetch`:

```javascript
import { createMediaCache } from "media-cache"
import { IndexedDBStorageAdapter } from "media-cache/web"

const cache = createMediaCache({
  storage: new IndexedDBStorageAdapter(),
  headers: {
    "Authorization": "Bearer my-token",
    "X-App-Version": "2.1.0",
  },
})
```

The `headers` config option adds default headers to every request. Per-request headers can be set via `cache.get(url, { headers: { ... } })`.

---

## axios

```javascript
import axios from "axios"
import { createMediaCache } from "media-cache"
import { IndexedDBStorageAdapter } from "media-cache/web"

const api = axios.create({
  baseURL: "https://cdn.example.com",
  headers: { "Authorization": "Bearer my-token" },
  timeout: 30000,
})

const cache = createMediaCache({
  storage: new IndexedDBStorageAdapter(),
  request: async (url, init) => {
    const response = await api.get(url, {
      headers: init?.headers
        ? Object.fromEntries(new Headers(init.headers).entries())
        : undefined,
      signal: init?.signal,
      responseType: "arraybuffer",
    })
    return new Response(response.data, {
      status: response.status,
      statusText: response.statusText,
      headers: new Headers(
        typeof response.headers?.toJSON === "function"
          ? response.headers.toJSON()
          : response.headers
      ),
    })
  },
})
```

### Notes

- `responseType: "arraybuffer"` ensures binary data is handled correctly.
- Axios interceptors (request/response) still fire — auth refresh, logging, etc. all work.
- `init?.signal` is passed through for abort/cancellation support.
- Axios headers may be an `AxiosHeaders` object; the `toJSON()` call normalises them.

---

## apisauce

```javascript
import { create } from "apisauce"
import { createMediaCache } from "media-cache"
import { IndexedDBStorageAdapter } from "media-cache/web"

const api = create({
  baseURL: "https://cdn.example.com",
  headers: { "Authorization": "Bearer my-token" },
  timeout: 30000,
})

const cache = createMediaCache({
  storage: new IndexedDBStorageAdapter(),
  request: async (url, init) => {
    const response = await api.get(url, undefined, {
      headers: init?.headers
        ? Object.fromEntries(new Headers(init.headers).entries())
        : undefined,
      responseType: "arraybuffer",
    })
    if (!response.ok) {
      return new Response(null, {
        status: response.status ?? 500,
        statusText: response.problem ?? "Unknown error",
      })
    }
    return new Response(response.data, {
      status: response.status ?? 200,
      headers: new Headers(response.headers ?? {}),
    })
  },
})
```

### Notes

- apisauce wraps axios with a friendlier API — `response.ok`, `response.problem`.
- The adapter constructs a `Response` object from apisauce's response shape.
- Error responses are returned as non-ok `Response` objects (MediaCache handles HTTP errors internally).

---

## ky

```javascript
import ky from "ky"
import { createMediaCache } from "media-cache"
import { IndexedDBStorageAdapter } from "media-cache/web"

const api = ky.create({
  prefixUrl: "https://cdn.example.com",
  headers: { "Authorization": "Bearer my-token" },
  timeout: 30000,
})

const cache = createMediaCache({
  storage: new IndexedDBStorageAdapter(),
  request: async (url, init) => {
    return api.get(url, {
      headers: init?.headers,
      signal: init?.signal,
    })
  },
})
```

### Notes

- ky returns a standard `Response` object — no wrapping needed.
- ky's retry, timeout, and hooks all work alongside MediaCache's own retry logic.
- If you use both ky's retry and MediaCache's retry, consider disabling one to avoid double-retry.

---

## Dynamic Auth Headers

When auth tokens change over time (e.g., token refresh), inject them dynamically:

```javascript
import { createMediaCache } from "media-cache"
import { IndexedDBStorageAdapter } from "media-cache/web"

async function getLatestAuthToken() {
  // Your auth logic — read from store, refresh if expired, etc.
  return localStorage.getItem("auth_token") ?? ""
}

const cache = createMediaCache({
  storage: new IndexedDBStorageAdapter(),
  request: async (url, init) => {
    const token = await getLatestAuthToken()
    return fetch(url, {
      ...init,
      headers: {
        ...Object.fromEntries(new Headers(init?.headers).entries()),
        "Authorization": `Bearer ${token}`,
      },
    })
  },
})
```

This pattern works with any HTTP library — the key is wrapping the `request` function to inject fresh headers before each call.

---

## XMLHttpRequest

For legacy environments where `fetch` isn't available:

```javascript
import { createMediaCache } from "media-cache"
import { IndexedDBStorageAdapter } from "media-cache/web"

function xhrFetch(url, init) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open(init?.method ?? "GET", url)
    xhr.responseType = "arraybuffer"

    if (init?.headers) {
      const headers = new Headers(init.headers)
      headers.forEach((value, key) => xhr.setRequestHeader(key, value))
    }

    if (init?.signal) {
      init.signal.addEventListener("abort", () => xhr.abort())
    }

    xhr.onload = () => {
      resolve(new Response(xhr.response, {
        status: xhr.status,
        statusText: xhr.statusText,
        headers: parseXHRHeaders(xhr.getAllResponseHeaders()),
      }))
    }
    xhr.onerror = () => reject(new TypeError("Network request failed"))
    xhr.ontimeout = () => reject(new TypeError("Network request timed out"))
    xhr.send(init?.body ?? null)
  })
}

function parseXHRHeaders(raw) {
  const headers = new Headers()
  raw.trim().split(/[\r\n]+/).forEach(line => {
    const [key, ...rest] = line.split(": ")
    if (key) headers.append(key, rest.join(": "))
  })
  return headers
}

const cache = createMediaCache({
  storage: new IndexedDBStorageAdapter(),
  request: xhrFetch,
})
```

---

## React Native fetch

React Native's built-in `fetch` works out of the box:

```javascript
import { createMediaCache } from "media-cache"

const cache = createMediaCache({
  storage: myNativeStorageAdapter,
  // React Native's global fetch is used by default — no config needed
})
```

To add auth headers or interceptors, wrap the fetch as shown in the [Dynamic Auth Headers](#dynamic-auth-headers) section.

---

## Node.js (node-fetch / undici)

Node.js 18+ has a built-in `fetch` (via undici). For older Node.js:

```javascript
import fetch from "node-fetch"
import { createMediaCache } from "media-cache"
import { FileSystemStorageAdapter } from "media-cache/node"

const cache = createMediaCache({
  storage: new FileSystemStorageAdapter({ directory: "/tmp/media-cache" }),
  request: fetch,
})
```

---

## Tips

1. **One adapter per cache instance**: Each `createMediaCache` call gets its own `request` function. If you need different networking for different cache instances, create separate instances.

2. **Range request support**: MediaCache uses `Range` headers for resumable downloads and streaming. Ensure your adapter passes through the `Range` header from `init.headers` — don't strip or override it.

3. **Abort signal**: Always pass `init?.signal` through to the underlying HTTP library. This enables download cancellation and timeout handling.

4. **Binary data**: Ensure the response body is the raw binary data (ArrayBuffer), not a parsed JSON object. Most libraries need explicit configuration for this (`responseType: "arraybuffer"` for axios, etc.).

5. **Error vs non-ok response**: Return non-ok `Response` objects (status >= 400) rather than throwing. MediaCache handles HTTP error codes internally and needs the status code for retry logic.
