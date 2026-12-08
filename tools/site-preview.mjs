// 运行实际 Site 适配层，使用隔离内存数据库与 Storage，不读取云端凭据。
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { venueApplication } from '../function/venue/routes.mjs';
import { adminKeyVerifier } from '../function/venue/adminVerifier.mjs';
import { memoryDatabase } from './venue-fixture.mjs';
const root = path.resolve(fileURLToPath(new URL('../dist/', import.meta.url)));
const port = Number(process.env.VENUE_PREVIEW_PORT || 43911), origin = `http://127.0.0.1:${port}`;
const db = memoryDatabase(), files = new Map();
const storage = { async upload(p, bytes, { contentType }) { files.set(p, { bytes, contentType }); },
  async download(p) { const file = files.get(p); return new Response(file.bytes, { headers: { 'content-type': file.contentType } }); } };
const handle = venueApplication({ db, storage, owner: 'fixture-owner', origin, adminVerifier: adminKeyVerifier, getCurrentUser: context => context.user });
const types = { '.mjs': 'text/javascript', '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.webp': 'image/webp' };
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, origin); let response;
    if (url.pathname.startsWith('/functions/v1/app/venue/')) {
      const chunks = []; let length = 0;
      for await (const chunk of req) { length += chunk.length; if (length > 13 * 1024 * 1024) throw Error('payload_too_large'); chunks.push(chunk); }
      const request = new Request(url, { method: req.method, headers: req.headers, ...(['GET', 'HEAD'].includes(req.method) ? {} : { body: Buffer.concat(chunks) }) });
      response = await handle({ request, user: null });
    } else {
      const name = ({ '/': 'index.html', '/join': 'join.html', '/screen': 'screen.html', '/qr': 'qr.html', '/admin': 'admin.html' })[url.pathname] || url.pathname.slice(1);
      const file = path.resolve(root, name);
      if (!file.startsWith(root + path.sep)) { res.writeHead(403); res.end(); return; }
      response = new Response(await readFile(file), { headers: { 'content-type': types[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' } });
    }
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) Readable.fromWeb(response.body).pipe(res); else res.end();
  } catch (error) { res.writeHead(500); res.end(error.message); }
});
server.listen(port, '127.0.0.1', () => console.log('SITE ADAPTER READY ' + origin));
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { server.closeAllConnections(); server.close(); });
