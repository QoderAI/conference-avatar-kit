// Standalone HTTPS smoke test for a disposable local PostgreSQL database prepared with schema.sql.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRandomAvatar } from '../function/venue/catalog.mjs';

const origin = process.env.PUBLIC_ORIGIN;
if (!origin?.startsWith('https://127.0.0.1:') || !process.env.ECS_SMOKE_DB) throw Error('requires disposable loopback environment');
const api = origin + '/functions/v1/app/venue';
async function start() {
  const child = spawn(process.execPath, ['ecs/server.mjs'], { env: { ...process.env, HOST:'127.0.0.1', QODER_PAT:'' }, stdio:['ignore','pipe','inherit'] });
  await new Promise((ok, fail) => {
    child.once('exit', code => fail(Error('server exited ' + code)));
    child.stdout.on('data', data => { if (String(data).includes('Venue ready')) ok(); });
  });
  return child;
}
async function stop(p) { const ended = once(p, 'exit'); p.kill('SIGTERM'); await ended; }
async function call(route, cookie, body) {
  const res = await fetch(api + route, { method:body ? 'POST':'GET', headers: { origin, cookie:cookie || '', 'content-type':'application/json' }, body:body && JSON.stringify(body) });
  assert.equal(res.status, 200, `${route}: ${res.status}`);
  return res;
}
let app = await start();
try {
  for (const page of ['join','screen','admin','qr']) assert.equal((await fetch(`${origin}/${page}.html`)).status, 200);
  const session = await call('/session');
  const guest = session.headers.get('set-cookie').split(';')[0], { guestId } = await session.json();
  const entry = (await (await call('/enter', guest, { requestId:crypto.randomUUID(), avatar:createRandomAvatar(8) })).json()).entry;
  assert.ok(entry.entryId);
  assert.equal((await (await call('/action', guest, { type:'jump' })).json()).action.entryId, entry.entryId);
  const login = await call('/admin/login', '', { passcode:process.env.ADMIN_ACCESS_KEY });
  const admin = login.headers.get('set-cookie').split(';')[0];
  const probe = await (await call('/admin/moderation-probe', admin, {})).json();
  assert.equal(probe.moderation.configured, false);
  const bytes = Buffer.from('test-audio');
  const {sound} = await (await call('/admin/audio-upload', admin, {slot:'bubble', dataUrl:'data:audio/mpeg;base64,' + bytes.toString('base64')})).json();
  const url = sound.customFiles.bubble;
  await stop(app); app = await start();
  assert.equal((await (await call('/session', guest)).json()).guestId, guestId);
  assert.equal((await (await call('/state?guestId=self', guest)).json()).guest.activeEntry.entryId, entry.entryId);
  assert.equal((await (await call('/admin/session', admin)).json()).authenticated, true);
  assert.deepEqual(Buffer.from(await (await fetch(origin + url)).arrayBuffer()), bytes);
  console.log('PASS HTTPS pages, session, entry, action, admin, disabled nickname moderation, persistent upload and restart');
} finally { await stop(app); }
