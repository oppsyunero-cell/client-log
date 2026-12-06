// A tiny preview server for your computer. Run:  node serve.mjs
// Then open http://localhost:8080 (the app) or http://localhost:8080/tests/ (the tests).
// Only reachable from this computer. Not needed on GitHub Pages.

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT) || 8080;
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

http.createServer(async (req, res) => {
  try {
    let urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (urlPath.endsWith('/')) urlPath += 'index.html';
    const file = path.join(root, path.normalize(urlPath));
    const blocked = !file.startsWith(root + path.sep)
      || urlPath.split('/').some((part) => part.startsWith('.'))
      || path.basename(file).startsWith('client-log-backup-');
    if (blocked) { res.writeHead(403).end('Not allowed'); return; }
    const body = await fs.readFile(file);
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(body);
  } catch {
    res.writeHead(404).end('Not found');
  }
}).listen(port, '127.0.0.1', () => {
  console.log(`Client Log preview: http://localhost:${port}   (tests: http://localhost:${port}/tests/)`);
});
