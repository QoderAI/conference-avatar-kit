import test from 'node:test';
import assert from 'node:assert/strict';
import { venueApplication } from '../function/venue/routes.mjs';
import { createRandomAvatar } from '../function/venue/catalog.mjs';
import { memoryDatabase } from '../tools/venue-fixture.mjs';

// 昵称拦截只发生在入场：被判违规不得入库，检测不可用不得阻塞现场入场。
function fixture(moderation) {
  const db = memoryDatabase(), storage = { upload: async () => {}, download: async () => new Response('') };
  const handle = venueApplication({ db, storage, owner: 'site-owner', getCurrentUser: () => null, clock: () => 1800000000000, origin: 'http://site.test', moderation });
  const call = (path, body, cookie) => handle({ request: new Request('http://site.test/functions/v1/app/venue' + path, {
    method: body === undefined ? 'GET' : 'POST', headers: { origin: 'http://site.test', 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) }) });
  const enter = async nickname => {
    const cookie = (await call('/session')).headers.get('set-cookie').split(';')[0];
    return call('/enter', { requestId: crypto.randomUUID(), nickname, avatar: createRandomAvatar(4) }, cookie);
  };
  return { enter, call };
}

test('风险判定命中时拒绝入场且不产生脏数据', async () => {
  const seen = [];
  const f = fixture({ probe: async () => ({}), check: async text => { seen.push(text); return { decision: 'reject', reason: 'political_content' }; } });
  const response = await f.enter('客户端传入文本被忽略');
  assert.equal(response.status, 403);
  const body = await response.json();
  assert.equal(body.code, 'nickname_rejected');
  assert.match(body.error, /不适合现场大屏/);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /^[\u4e00-\u9fa5]{4}$/);
  const state = await (await f.call('/state')).json();
  assert.equal(state.participants.length, 0);
});

test('正常昵称正常入场，检测只调用一次', async () => {
  let calls = 0;
  const f = fixture({ probe: async () => ({}), check: async () => { calls++; return { decision: 'pass' }; } });
  const response = await f.enter('极客阿泽');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
  assert.equal(calls, 1);
});

test('检测超时或未配置时放行，不把现场入场锁死', async () => {
  for (const decision of ['uncertain', 'pass']) {
    const f = fixture({ probe: async () => ({}), check: async () => ({ decision, reason: 'timeout' }) });
    const response = await f.enter('极客阿泽');
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ok, true);
  }
});

test('管理探测仅持有管理会话者可调用', async () => {
  const seen = [];
  const moderation = { probe: async () => { seen.push(1); return { configured: false, reachable: null }; }, check: async () => ({ decision: 'pass' }) };
  const db = memoryDatabase(), storage = { upload: async () => {}, download: async () => new Response('') };
  const handle = venueApplication({ db, storage, owner: 'site-owner', adminKey: 'probe-admin-key-fixture-1234', getCurrentUser: context => context.user || null, clock: () => 1800000000000, origin: 'http://site.test', moderation });
  const call = (path, body, cookie, user = null) => handle({ user, request: new Request('http://site.test/functions/v1/app/venue' + path, {
    method: 'POST', headers: { origin: 'http://site.test', 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) }) });
  assert.equal((await call('/admin/moderation-probe', {}, '', { id: 'site-owner' })).status, 401);
  assert.equal(seen.length, 0);
  const login = await call('/admin/login', { passcode: 'probe-admin-key-fixture-1234' });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const authed = await call('/admin/moderation-probe', {}, cookie);
  assert.equal(authed.status, 200);
  assert.deepEqual((await authed.json()).moderation, { configured: false, reachable: null });
  assert.equal(seen.length, 1);
});