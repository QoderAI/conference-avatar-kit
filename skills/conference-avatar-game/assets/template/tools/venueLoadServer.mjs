// 隔离压测入口：仅绑定回环地址，不使用云端凭据，不进入发布包。
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import path from 'node:path';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import { venueApplication } from '../function/venue/routes.mjs';
import { VenueStore } from '../function/venue/portableStore.mjs';
import { digest } from '../function/venue/repository.mjs';
import { createRandomAvatar } from '../function/venue/catalog.mjs';
import { memoryDatabase } from './venue-fixture.mjs';

const port = Number(process.env.VENUE_LOAD_PORT || 43913);
const origin = `http://127.0.0.1:${port}`;
const root = new URL('../dist/', import.meta.url);
const MAX_PEOPLE = 1600;
const raw = memoryDatabase();
let latencyMs = 0;
let metrics;
let start;
let cpuStart;
const loop = monitorEventLoopDelay({ resolution: 20 });
loop.enable();
function resetMetrics() {
  metrics = { reads: 0, updates: 0, inserts: 0, conflicts: 0, inFlight: 0, peakInFlight: 0 };
  start = performance.now(); cpuStart = process.cpuUsage(); loop.reset();
}
resetMetrics();
const db = { from(table) {
  const query = raw.from(table);
  let operation = 'reads';
  const wrapper = {
    select(...args) { query.select(...args); return wrapper; },
    limit(...args) { query.limit(...args); return wrapper; },
    gte(...args) { query.gte(...args); return wrapper; },
    lte(...args) { query.lte(...args); return wrapper; },
    eq(...args) { query.eq(...args); return wrapper; },
    update(...args) { operation = 'updates'; query.update(...args); return wrapper; },
    insertIfAbsent(...args) { operation = 'inserts'; query.insertIfAbsent(...args); return wrapper; },
    then(resolve, reject) {
      metrics[operation]++;
      metrics.inFlight++;
      metrics.peakInFlight = Math.max(metrics.peakInFlight, metrics.inFlight);
      const run = () => Promise.resolve(query).then(result => {
        metrics.inFlight--;
        if (operation === 'updates' && result.data.length === 0) metrics.conflicts++;
        resolve(result);
      }, error => { metrics.inFlight--; reject(error); });
      if (latencyMs) setTimeout(run, latencyMs); else run();
    }
  };
  return wrapper;
} };
const handle = venueApplication({ db, owner: 'load-fixture-owner', origin,
  storage: {}, getCurrentUser: async () => null });
const types = { '.mjs': 'text/javascript', '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.webp': 'image/webp' };
function person(index) { return { guestId: `load-person-${index}`, nickname: `压测嘉宾${index}`, avatar: createRandomAvatar(index), requestId: `load-entry-${index}` }; }
async function reset({ people = MAX_PEOPLE, latency = 0 } = {}) {
  if (!Number.isInteger(people) || people < 0 || people > MAX_PEOPLE || ![0, 10, 30].includes(latency)) throw Error('invalid_load_configuration');
  raw.rows.clear();
  const store = new VenueStore();
  for (let i = 0; i < people; i++) store.enter(person(i));
  store.state.participants.filter(p => p.status === 'active').forEach((entry, slot) => { entry.runtimeSlot = slot; });
  raw.rows.set('venue-v2', { id: 'venue-v2', version: 1, state: { owner: 'load-fixture-owner', schema: 2, domain: store.state, cursor: 0, events: [], rate: [], receipts: {} } });
  // 固定令牌仅用于本机夹具，模拟匿名会话的真实索引读取。
  for (let i = 0; i < MAX_PEOPLE; i++) {
    const id = 'device-' + await digest((i + 1).toString(16).padStart(64, '0'));
    raw.rows.set(id, { id, version: 1, state: { guestId: person(i).guestId, expiresAt: Date.now() + 86400000 } });
  }
  latencyMs = latency;
  resetMetrics();
  return status();
}
function status() {
  const world = raw.rows.get('venue-v2');
  const cpu = process.cpuUsage(cpuStart), elapsedMs = performance.now() - start;
  return { metrics, elapsedMs, serverCpuMs: (cpu.user + cpu.system) / 1000,
    cpuPercentOneCore: (cpu.user + cpu.system) / (elapsedMs * 10), rssBytes: process.memoryUsage().rss,
    eventLoopP95Ms: loop.percentile(95) / 1e6, latencyMs,
    worldBytes: Buffer.byteLength(JSON.stringify(world.state)), rows: raw.rows.size,
    activePeople: world.state.domain.participants.filter(p => p.status === 'active').length,
    queuedPeople: (world.state.domain.waitQueue || []).length,
    totalEntries: world.state.domain.totalRealEntries, cursor: world.state.cursor };
}
async function body(req) {
  const chunks = []; let bytes = 0;
  for await (const chunk of req) { bytes += chunk.length; if (bytes > 32768) throw Error('body_too_large'); chunks.push(chunk); }
  return Buffer.concat(chunks);
}
await reset();
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, origin);
    let response;
    if (url.pathname === '/__load/reset' && req.method === 'POST') response = Response.json(await reset(JSON.parse((await body(req)).toString())));
    else if (url.pathname === '/__load/metrics/reset' && req.method === 'POST') { resetMetrics(); response = Response.json(status()); }
    else if (url.pathname === '/__load/status') response = Response.json(status());
    else if (url.pathname === '/__load/render') {
      const count = Number(url.searchParams.get('count'));
      if (![0, 80, 300, 1000, 1600].includes(count)) throw Error('invalid_render_count');
      const store = new VenueStore({ maxCrowd: 2000 });
      for (let i = 0; i < count; i++) store.enter(person(i));
      response = Response.json({ ...store.getSnapshot(), cursor: 0 });
    } else if (url.pathname.startsWith('/functions/v1/app/venue/')) {
      const request = new Request(url, { method: req.method, headers: req.headers,
        ...(['GET', 'HEAD'].includes(req.method) ? {} : { body: await body(req) }) });
      response = await handle({ request });
    } else {
      const name = ({ '/': 'index.html', '/join': 'join.html', '/screen': 'screen.html' })[url.pathname] || url.pathname.slice(1);
      const file = new URL(name, root);
      if (!file.href.startsWith(root.href)) throw Error('invalid_path');
      response = new Response(await readFile(file), { headers: { 'content-type': types[path.extname(name)] || 'application/octet-stream', 'cache-control': 'no-store' } });
    }
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) Readable.fromWeb(response.body).pipe(res); else res.end();
  } catch (error) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: error.message })); }
});
server.listen(port, '127.0.0.1', () => console.log(`LOAD SERVER READY ${origin}`));
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { loop.disable(); server.closeAllConnections(); server.close(); });
