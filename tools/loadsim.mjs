// 高并发模拟：带延迟的内存 DB + 真实 venueApplication，统计失败率与耗时分位
import { fileURLToPath } from 'node:url';
const ROOT = process.env.ROOT || fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '');
const { venueApplication } = await import(`${ROOT}/function/venue/routes.mjs`);
const { createRandomAvatar } = await import(`${ROOT}/function/venue/catalog.mjs`);
const { memoryDatabase } = await import(`${ROOT}/tools/venue-fixture.mjs`);

const GUESTS = Number(process.env.GUESTS || 300);
const MAX_CROWD = Number(process.env.MAX_CROWD || 30);
const LEASE_MS = Number(process.env.LEASE_MS || 8000);
const DURATION_MS = Number(process.env.DURATION_MS || 40000);
const ARRIVE_MS = Number(process.env.ARRIVE_MS || 6000);
const LAT = Number(process.env.LAT || 25);
const SCREENS = Number(process.env.SCREENS || 6);

const base = memoryDatabase();
let dbOps = 0;
const lat = () => LAT + Math.random() * LAT * 0.8;
const db = { rows: base.rows, from(table) {
  const q = base.from(table);
  const wrapped = new Proxy(q, { get(target, prop) {
    if (prop === 'then') return (res, rej) => { dbOps++; return new Promise(r => setTimeout(r, lat())).then(() => target.then(res, rej)); };
    const v = target[prop];
    return typeof v === 'function' ? (...a) => { const out = v.apply(target, a); return out === target ? wrapped : out; } : v;
  } });
  return wrapped;
} };
const files = new Map();
const storage = { async upload(p, b) { files.set(p, b); }, async download(p) { return new Response(files.get(p)); } };
const ROOT_INSTANCES = Number(process.env.INSTANCES || 1);
const makeApp = () => venueApplication({ db, storage, owner: 'sim-owner', adminKey: 'sim-admin-key-0123456789abcdef', getCurrentUser: () => null, origin: 'http://site.test' });
const apps = Array.from({ length: ROOT_INSTANCES }, makeApp);
const handle = ctx => apps[Math.floor(Math.random() * apps.length)](ctx);

const stats = new Map();
function record(name, status, ms, code) {
  const s = stats.get(name) || { n: 0, ok: 0, lat: [], codes: {} };
  s.n++; if (status < 400) s.ok++; s.lat.push(ms);
  if (status >= 400) s.codes[`${status}:${code}`] = (s.codes[`${status}:${code}`] || 0) + 1;
  stats.set(name, s);
}
async function call(name, path, { cookie, body } = {}) {
  const t = performance.now();
  let res;
  try {
    res = await handle({ user: null, request: new Request('http://site.test/functions/v1/app/venue' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { origin: 'http://site.test', ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    }) });
  } catch (e) { record(name, 599, performance.now() - t, 'throw:' + e.message); return { status: 599 }; }
  let data = null; try { data = await res.clone().json(); } catch {}
  record(name, res.status, performance.now() - t, data?.code);
  return { status: res.status, data, res };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const end = Date.now() + DURATION_MS;

// 初始化管理设置
const login = await call('admin', '/admin/login', { body: { passcode: 'sim-admin-key-0123456789abcdef' } });
const adminCookie = login.res.headers.get('set-cookie').split(';')[0];
await call('admin', '/admin/settings', { cookie: adminCookie, body: { maxCrowd: MAX_CROWD, stageLeaseMs: LEASE_MS } });

let entered = 0, everQueued = 0, gaveUp = 0;
async function guest(i) {
  await sleep(Math.random() * ARRIVE_MS);
  const s = await call('session', '/session');
  if (s.status !== 200) return;
  const cookie = s.res.headers.get('set-cookie').split(';')[0];
  const gid = s.data.guestId;
  let r;
  for (let a = 0; a < 3; a++) {
    r = await call('enter', '/enter', { cookie, body: { requestId: `req-${i}-${a}-xxxxxxxx`, nickname: s.data.nickname, avatar: createRandomAvatar(i) } });
    if (r.status === 200) break;
    await sleep(1500 + Math.random() * 1500);
  }
  if (r.status !== 200) { gaveUp++; return; }
  if (!r.data.queued) entered++; else everQueued++;
  let cursor = '0'; let onStage = !r.data.queued;
  while (Date.now() < end) {
    await sleep(3800 + Math.random() * 1600);
    if (Date.now() >= end) break;
    if (!onStage || Math.random() < 0.5) {
      const p = await call('queue/poll', '/queue/poll', { cookie, body: {} });
      if (p.data?.entry && !p.data.queued) onStage = true;
      else if (p.data?.queued) onStage = false;
    }
    const e = await call('events', '/events?after=' + encodeURIComponent(cursor));
    if (e.data?.cursor) cursor = e.data.cursor;
    if (onStage && Math.random() < 0.25) await call('action', '/action', { cookie, body: { type: 'jump' } });
    if (onStage && Math.random() < 0.15) await call('move', '/move', { cookie, body: { x: 0.2 + Math.random() * 0.6, y: 0.5 + Math.random() * 0.3 } });
  }
}
async function screen() {
  let cursor = '0';
  while (Date.now() < end) {
    await call('screen/state', '/state');
    for (let k = 0; k < 6 && Date.now() < end; k++) {
      await sleep(3000 + Math.random() * 1000);
      const e = await call('screen/events', '/events?after=' + encodeURIComponent(cursor));
      if (e.data?.cursor) cursor = e.data.cursor;
      if (Math.random() < 0.4) await call('queue/advance', '/queue/advance', { body: {} });
    }
  }
}
await Promise.all([...Array.from({ length: GUESTS }, (_, i) => guest(i)), ...Array.from({ length: SCREENS }, screen)]);

const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))] || 0; };
console.log(`\n=== LOADSIM instances=${ROOT_INSTANCES} guests=${GUESTS} maxCrowd=${MAX_CROWD} lease=${LEASE_MS}ms dbLatency≈${LAT}ms ===`);
console.log(`entered直接=${entered} 先排队=${everQueued} 放弃=${gaveUp} dbOps=${dbOps}`);
for (const [name, s] of [...stats].sort()) {
  console.log(`${name.padEnd(16)} n=${String(s.n).padStart(5)} ok=${((s.ok / s.n) * 100).toFixed(1).padStart(5)}% p50=${pct(s.lat, .5).toFixed(0).padStart(5)}ms p95=${pct(s.lat, .95).toFixed(0).padStart(5)}ms p99=${pct(s.lat, .99).toFixed(0).padStart(5)}ms ${Object.keys(s.codes).length ? JSON.stringify(s.codes) : ''}`);
}
const world = base.rows.get('venue-v2');
console.log('world row bytes:', JSON.stringify(world?.state || {}).length, 'version:', world?.version);
if (world) {
  const d = world.state.domain;
  const sz = o => JSON.stringify(o ?? null).length;
  console.log('  sizes:', JSON.stringify({ participants: sz(d.participants), waitQueue: sz(d.waitQueue), rotationPool: sz(d.rotationPool), guestNicknames: sz(d.guestNicknames), events: sz(world.state.events), receipts: sz(world.state.receipts), rate: sz(world.state.rate) }));
}
const snap = await (await handle({ user: null, request: new Request('http://site.test/functions/v1/app/venue/state') })).json();
console.log('final venue:', JSON.stringify(snap.venue));
process.exit(0);
