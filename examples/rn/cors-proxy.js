const http = require('http');
const https = require('https');

const PORT = 3999;

http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const target = 'https://download.blender.org' + req.url;
  const headers = {};
  if (req.headers.range) headers.range = req.headers.range;

  https.get(target, { headers }, (upstream) => {
    const fwd = { ...upstream.headers };
    fwd['access-control-allow-origin'] = '*';
    fwd['access-control-expose-headers'] = 'Content-Length, Content-Range, Accept-Ranges';
    res.writeHead(upstream.statusCode, fwd);
    upstream.pipe(res);
  }).on('error', () => {
    res.writeHead(502);
    res.end('proxy error');
  });
}).listen(PORT, () => console.log(`CORS proxy on http://localhost:${PORT}`));
