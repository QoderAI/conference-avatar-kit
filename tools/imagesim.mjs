// 生图任务表高并发模拟：带延迟的内存 DB + 真实 createImageJobs + 伪造 QCA 云端
import { fileURLToPath } from 'node:url';
const ROOT = process.env.ROOT || fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '');
const { createImageJobs } = await import(`${ROOT}/function/venue/imageJobs.mjs`);
const { venueRepository } = await import(`${ROOT}/function/venue/repository.mjs`);
const { memoryDatabase } = await import(`${ROOT}/tools/venue-fixture.mjs`);

const USERS = Number(process.env.USERS || 200);
const ARRIVE_MS = Number(process.env.ARRIVE_MS || 5000);
const LAT = Number(process.env.LAT || 25);
const RENDER_MS = Number(process.env.RENDER_MS || 4000);
const MAXC = Number(process.env.MAXC || 50);
const UPSTREAM_CAP = Number(process.env.UPSTREAM_CAP || 0); // >0 时模拟上游仅放行 N 路并发，超出返回 429
const MAX_POLLS = Number(process.env.MAX_POLLS || 40);
let rendering = 0, throttled429 = 0;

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
const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/i1sAAAAASUVORK5CYII='), c => c.charCodeAt(0));
const photoDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/i1sAAAAASUVORK5CYII=';
const files = new Map();
const storage = { async upload(p, b) { files.set(p, b); }, async download(p) { return new Response(files.get(p), { headers: { 'content-type': 'image/png' } }); } };
let seq = 0; const sessions = new Map();
const cloud = {
  configured: () => true,
  setup: async () => ({ agent: { type: 'agent', id: 'agent_x', version: 1 }, environment_id: 'env_x' }),
  async request(path, options = {}) {
    await new Promise(r => setTimeout(r, 40 + Math.random() * 40));
    if (options.method === 'DELETE') return null;
    if (path === '/api/v1/cloud/files') return { id: 'file_ref' + (++seq) };
    if (path === '/api/v1/cloud/sessions') { const id = 'sess_' + (++seq); sessions.set(id, { at: 0 }); return { id, metadata: options.body.metadata }; }
    if (options.method === 'POST' && path.endsWith('/events')) {
      const sess = sessions.get(path.split('/')[5]);
      sess.at = Date.now(); sess.throttled = UPSTREAM_CAP > 0 && rendering >= UPSTREAM_CAP;
      if (sess.throttled) throttled429++; else { rendering++; sess.counted = true; }
      return { data: [{ id: 'evt1', type: 'user.message' }] };
    }
    if (path.includes('/events?')) {
      const s = sessions.get(path.split('/')[5]);
      if (s?.throttled && Date.now() - s.at > 1500) return { data: [{ id: 'evt9', type: 'agent.message', content: [{ type: 'text', text: 'ImageGen failed: HTTP 429 provider_error All backends failed' }] }, { id: 'evt10', type: 'session.status_idle' }], last_id: 'evt10', has_more: false };
      if (!s?.at || s.throttled || Date.now() - s.at < RENDER_MS) return { data: [], has_more: false };
      if (s.counted) { rendering--; s.counted = false; }
      return { data: [{ id: 'evt1', type: 'user.message' }, { id: 'evt2', type: 'agent.tool_use', name: 'ImageGen' }, { id: 'evt3', type: 'agent.artifact_delivered', file_id: 'file_out' + (++seq), content_type: 'image/png' }], last_id: 'evt3', has_more: false };
    }
    throw Error('unexpected ' + path);
  },
  async download() { return { bytes: png, mime: 'image/png', ext: 'png' }; }
};
const repository = venueRepository(db, 'sim-owner', Date.now, { worldId: 'venue-images-v1' });
const world = venueRepository(db, 'sim-owner', Date.now);
const service = createImageJobs({ repository, storage, cloud, referencedUrls: async () => new Set() });
await service.setMaxConcurrent?.(MAXC);

const stats = new Map();
const rec = (n, ms, code) => { const s = stats.get(n) || { n: 0, lat: [], codes: {} }; s.n++; s.lat.push(ms); if (code) s.codes[code] = (s.codes[code] || 0) + 1; stats.set(n, s); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = { ready: 0, failed: 0, gaveUp: 0 }; const doneMs = [];
async function user(i) {
  await sleep(Math.random() * ARRIVE_MS);
  const owner = 'owner-' + i; const t0 = performance.now();
  let job;
  for (let a = 0; a < 6 && !job; a++) {
    const t = performance.now();
    try { job = await service.create(owner, { requestId: 'req-' + i + '-xxxxxxxx', consent: true, photoDataUrl, styleMode: 'human-pixel' }); rec('create', performance.now() - t); }
    catch (e) { rec('create', performance.now() - t, e.code || e.message); await sleep(2500 + Math.random() * 2000); }
  }
  if (!job) { results.gaveUp++; return; }
  for (let k = 0; k < MAX_POLLS; k++) {
    if (job.status === 'ready') { results.ready++; doneMs.push(performance.now() - t0); return; }
    if (job.status === 'failed') { results.failed++; return; }
    await sleep(job.pollAfterMs > 0 ? job.pollAfterMs + Math.random() * 400 : 3800 + Math.random() * 1000);
    const t = performance.now();
    try { job = await service.advance(owner, job.jobId); rec('advance', performance.now() - t); }
    catch (e) { rec('advance', performance.now() - t, e.code || e.message); }
  }
  results.gaveUp++;
}
await Promise.all(Array.from({ length: USERS }, (_, i) => user(i)));
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))] || 0; };
console.log(`\n=== IMAGESIM users=${USERS} maxConcurrent=${MAXC} render=${RENDER_MS}ms dbLatency≈${LAT}ms root=${ROOT.split('/').pop()} ===`);
console.log(JSON.stringify(results), 'dbOps=' + dbOps, 'upstream429=' + throttled429, 'status=' + JSON.stringify(await service.queueStatus()));
console.log('完成耗时(从点击到成片) p50=' + pct(doneMs, .5).toFixed(0) + 'ms p95=' + pct(doneMs, .95).toFixed(0) + 'ms p99=' + pct(doneMs, .99).toFixed(0) + 'ms');
for (const [n, s] of stats) console.log(`${n.padEnd(8)} n=${s.n} p50=${pct(s.lat, .5).toFixed(0)}ms p95=${pct(s.lat, .95).toFixed(0)}ms ${JSON.stringify(s.codes)}`);
const row = base.rows.get('venue-images-v1');
console.log('images row bytes:', JSON.stringify(row?.state || {}).length, 'jobs:', Object.keys(row?.state?.ai?.jobs || {}).length);
process.exit(0);
