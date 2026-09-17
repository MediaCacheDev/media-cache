/**
 * Node `http` ⇄ Fetch, so the isomorphic origin in `origin/synthetic.js` can be
 * served over a real socket without knowing anything about `http`.
 *
 * Deliberately the only file in test-server that has to understand both, and
 * deliberately small - the routes are the interesting part, and they get to
 * stay portable because this exists.
 */

/**
 * Build a `Request` from an incoming Node message.
 *
 * Body-less by design: every route in the synthetic origin dispatches on
 * method, path, query and headers alone, and constructing a `Request` with a
 * body would mean buffering the stream on the off-chance a route wants it.
 */
function toRequest(req, origin = 'http://localhost') {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    // Node hands back an array for repeated headers (set-cookie, and any header
    // a client chose to send twice); Headers wants them appended one by one.
    if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    else headers.set(name, value);
  }
  return new Request(new URL(req.url, origin), { method: req.method, headers });
}

/** Write a `Response` out to a Node `ServerResponse`. */
async function sendResponse(res, response) {
  const headers = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });

  // 204 and 304 must not carry a body, and Node will complain about a
  // Content-Length that no bytes follow.
  if (response.status === 204 || response.status === 304) {
    delete headers['content-length'];
    res.writeHead(response.status, headers);
    res.end();
    return;
  }

  const body = Buffer.from(await response.arrayBuffer());
  res.writeHead(response.status, headers);
  res.end(body);
}

module.exports = { toRequest, sendResponse };
