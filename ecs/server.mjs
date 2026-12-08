import { createServer } from 'node:https';
import { createReadStream } from 'node:fs';
import { readFile, readdir, mkdir } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import pg from 'pg';
import { venueApplication } from '../function/venue/routes.mjs';
import { trustedProjectOwnerId, cloudAgentsOrigin } from '../function/config.mjs';
import { postgresDatabase } from './postgres.mjs';
import { diskStorage } from './storage.mjs';

const env = process.env;
const origin = new URL(env.PUBLIC_ORIGIN).origin;
if (!origin.startsWith('https://') || origin !== env.PUBLIC_ORIGIN) throw Error('PUBLIC_ORIGIN must be a canonical https origin');
if ((env.ADMIN_ACCESS_KEY?.trim().length || 0) < 16) throw Error('ADMIN_ACCESS_KEY must contain at least 16 characters');
const files = new Map();
const dist = resolve('dist');
async function indexStatic(dir, prefix = '') {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const key = prefix + '/' + entry.name, path = join(dir, entry.name);
    if (entry.isDirectory()) await indexStatic(path, key);
    if (entry.isFile()) files.set(key, path);
  }
}
await indexStatic(dist);
const mime = { '.html':'text/html; charset=utf-8', '.mjs':'text/javascript', '.js':'text/javascript', '.css':'text/css', '.svg':'image/svg+xml', '.png':'image/png', '.webp':'image/webp', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.gif':'image/gif', '.woff2':'font/woff2', '.json':'application/json', '.mp3':'audio/mpeg', '.wav':'audio/wav', '.ogg':'audio/ogg', '.ico':'image/x-icon', '.wasm':'application/wasm' };
const data = resolve(env.OBJECT_DIR || 'var/objects');
if (data === dist || data.startsWith(dist + '/')) throw Error('Object directory must be private');
await mkdir(data, { recursive: true, mode: 0o700 });
const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 20, connectionTimeoutMillis: 5000 });
pool.on('error', e => console.error('Idle PostgreSQL connection error', e.code));
await pool.query('SELECT id,version,state FROM app.event_world LIMIT 0');
const venue = venueApplication({ db: postgresDatabase(pool), storage: diskStorage(data),
  owner: trustedProjectOwnerId, origin, adminKey: env.ADMIN_ACCESS_KEY, getCurrentUser: async () => null,
  imageCloudOptions: { origin: cloudAgentsOrigin, getToken: () => env.QODER_PAT || '' }
}); // venueApplication defaults to disabled nickname moderation.
const maxBody = 12 * 1024 * 1024;
const server = createServer({ key: await readFile(env.TLS_KEY_FILE), cert: await readFile(env.TLS_CERT_FILE), requestTimeout: 30000, headersTimeout: 15000 }, async (req, res) => {
  try {
    const url = new URL(req.url, origin);
    if (url.origin !== origin) { res.writeHead(400).end(); return; }
    if (url.pathname.startsWith('/functions/v1/app/venue/')) {
      if (!['GET','POST'].includes(req.method)) { res.writeHead(405).end(); return; }
      let body;
      if (req.method === 'POST') {
        if (req.headers.origin !== origin) { res.writeHead(403).end(); return; }
        const chunks = []; let size = 0;
        if (Number(req.headers['content-length']) > maxBody) { res.writeHead(413).end(); return; }
        for await (const chunk of req) {
          size += chunk.length;
          if (size > maxBody) { res.writeHead(413).end(); return; }
          chunks.push(chunk);
        }
        body = Buffer.concat(chunks);
      }
      const response = await venue({ request: new Request(url, { method: req.method, headers: req.headers, body }) });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) await pipeline(Readable.fromWeb(response.body), res); else res.end();
      return;
    }
    if (!['GET','HEAD'].includes(req.method)) { res.writeHead(405).end(); return; }
    const path = files.get(url.pathname) || files.get(url.pathname.replace(/\/?$/, '/index.html'));
    if (!path) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': mime[extname(path)] || 'application/octet-stream', 'x-content-type-options':'nosniff', 'cache-control':'no-cache' });
    if (req.method === 'HEAD') res.end(); else await pipeline(createReadStream(path), res);
  } catch {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});
server.listen(Number(env.PORT || 8443), env.HOST || '0.0.0.0', () => console.log('Venue ready', origin));
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close(() => pool.end()));
