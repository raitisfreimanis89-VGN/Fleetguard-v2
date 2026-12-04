// Serves the CRM working copy, but swaps js/supabase.min.js for the in-memory fake.
// Nothing reaches Supabase. Local only.
const http = require('http'), fs = require('fs'), path = require('path');
const ROOT = path.resolve(__dirname, '../../../..');   // repository root
const FAKE = path.join(__dirname, 'fake-supabase.js');
const PORT = +process.env.PORT || 4341;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.json': 'application/json', '.webp': 'image/webp' };
http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  const f = p === '/js/supabase.min.js' ? FAKE : path.normalize(path.join(ROOT, p));
  if (f !== FAKE && !f.startsWith(path.normalize(ROOT))) { res.writeHead(403); return res.end(); }
  fs.readFile(f, (e, buf) => {
    if (e) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(buf);
  });
}).listen(PORT, '127.0.0.1', () => console.log('CRM harness on http://localhost:' + PORT));
