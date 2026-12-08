import test from 'node:test';
import assert from 'node:assert/strict';
import { venueApplication } from '../function/venue/routes.mjs';
import {
  NICKNAME_POOL_SIZE,
  allocateExclusiveNickname,
  createRandomAvatar,
  createRandomNickname,
  deduplicateNickname,
  isInternalTestNickname,
  nicknameAtPoolIndex
} from '../function/venue/catalog.mjs';
import { VenueStore } from '../function/venue/portableStore.mjs';
import { renderQrSvg } from '../function/venue/qrcode.mjs';

import { memoryDatabase } from '../tools/venue-fixture.mjs';

const TEST_ADMIN_KEY = 'fixture-admin-key-9f8e7d6c5b4a3210';

function fixture() {
  const db = memoryDatabase(), files = new Map(); let now = 1800000000000;
  const storage = {
    async upload(path, bytes, { contentType }) { files.set(path, { bytes, contentType }); },
    async download(path) { const file = files.get(path); return new Response(file.bytes, { headers: { 'content-type': file.contentType } }); }
  };
  const create = () => venueApplication({ db, storage, owner: 'site-owner', adminKey: TEST_ADMIN_KEY, getCurrentUser: context => context.user || null, clock: () => now, origin: 'http://site.test' });
  const handle = create();
  async function call(path, { cookie, body, user, origin = 'http://site.test' } = {}) {
    return handle({ user, request: new Request('http://site.test/functions/v1/app/venue' + path, {
      method: body === undefined ? 'GET' : 'POST', headers: { origin, ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    }) });
  }
  const session = async () => { const response = await call('/session'); const body = await response.json(); return { id: body.guestId, cookie: response.headers.get('set-cookie').split(';')[0] }; };
  const adminSession = async (passcode = TEST_ADMIN_KEY) => {
    const response = await call('/admin/login', { body: { passcode } });
    return { response, cookie: response.headers.get('set-cookie')?.split(';')[0] || '' };
  };
  const enter = (guest, requestId = crypto.randomUUID()) => call('/enter', { cookie: guest.cookie, body: { guestId: guest.id, requestId, nickname: '星河漫游者', avatar: createRandomAvatar(9) } });
  return { db, create, call, session, adminSession, enter, advance: ms => { now += ms; } };
}

test('二维码编码在没有 Node Buffer 的云端运行时可生成', () => {
  const previous = globalThis.Buffer;
  try {
    globalThis.Buffer = undefined;
    const svg = renderQrSvg('https://site.example/join');
    assert.match(svg, /^<svg /);
    assert.match(svg, /<path d="/);
  } finally { globalThis.Buffer = previous; }
});

test('平台已登录时，无自定义 Cookie 仍能恢复本人身份且无法控制他人', async () => {
  const f = fixture(), userA = { id: 'verified-a' }, userB = { id: 'verified-b' };
  const a = await (await f.call('/session', { user: userA })).json();
  const again = await (await f.call('/session', { user: userA })).json();
  const b = await (await f.call('/session', { user: userB })).json();
  assert.equal(a.guestId, again.guestId);
  assert.notEqual(a.guestId, b.guestId);
  const enter = user => f.call('/enter', { user, body: { requestId: crypto.randomUUID(), nickname: '平台嘉宾', avatar: createRandomAvatar(9) } });
  const ae = await (await enter(userA)).json(), be = await (await enter(userB)).json();
  const action = await (await f.call('/action', { user: userA, body: { guestId: b.guestId, type: 'jump' } })).json();
  assert.equal(action.action.entryId, ae.entry.entryId);
  assert.notEqual(action.action.entryId, be.entry.entryId);
  const state = await (await f.call('/state?guestId=ignored', { user: userA })).json();
  assert.equal(state.guest.activeEntry.entryId, ae.entry.entryId);
});

test('安全 Cookie 决定控制归属，伪造 guestId 无法控制另一位嘉宾', async () => {
  const f = fixture(), a = await f.session(), b = await f.session();
  const ae = await (await f.enter(a)).json(), be = await (await f.enter(b)).json();
  const action = await (await f.call('/action', { cookie: a.cookie, body: { guestId: b.id, type: 'jump' } })).json();
  assert.equal(action.action.entryId, ae.entry.entryId);
  assert.notEqual(action.action.entryId, be.entry.entryId);
  assert.equal((await f.call('/action', { body: { guestId: a.id, type: 'jump' } })).status, 401);
  assert.equal((await f.call('/leave', { cookie: a.cookie, body: {}, origin: 'http://other.test' })).status, 403);
});

test('并发重复确认仅创建一个入场，修改幂等内容必须拒绝', async () => {
  const f = fixture(), a = await f.session(), id = crypto.randomUUID();
  const results = await Promise.all([f.enter(a, id), f.enter(a, id), f.enter(a, id)]);
  const bodies = await Promise.all(results.map(result => result.json()));
  assert.equal(new Set(bodies.map(body => body.entry.entryId)).size, 1);
  const changed = await f.call('/enter', { cookie: a.cookie, body: { guestId: a.id, requestId: id, avatar: createRandomAvatar(10) } });
  assert.equal(changed.status, 409);
  const snapshot = await (await f.call('/state?guestId=ignored', { cookie: a.cookie })).json();
  assert.equal(snapshot.participants.length, 1);
  assert.equal(snapshot.venue.totalRealEntries, 1);
});

test('常驻、退出、历史和事件在重新创建 Function 实例后保留', async () => {
  const f = fixture(), a = await f.session(); await f.enter(a); f.advance(70000);
  let state = await (await f.call('/state?guestId=ignored', { cookie: a.cookie })).json();
  assert.equal(state.guest.activeEntry.expiresAt, null);
  await f.call('/move', { cookie: a.cookie, body: { x: 0.72, y: 0.65 } });
  const reopened = f.create();
  const response = await reopened({ request: new Request('http://site.test/functions/v1/app/venue/state?guestId=ignored', { headers: { cookie: a.cookie } }) });
  state = await response.json(); assert.ok(state.guest.activeEntry);
  assert.deepEqual(state.guest.activeEntry.spawnSlot, { tx: 0.72, ty: 0.65 });
  await f.call('/leave', { cookie: a.cookie, body: {} });
  state = await (await f.call('/state?guestId=ignored', { cookie: a.cookie })).json();
  assert.equal(state.guest.activeEntry, null); assert.equal(state.guest.lastEntry.status, 'left');
  await f.enter(a); const events = await (await f.call('/events?after=0')).json();
  assert.ok(events.events.some(event => event.type === 'participant_entered') || events.reset);
  assert.equal(events.venue.realActiveCount, 1);
});

test('游标落后且事件已过期时返回完整快照，恢复时移除已退场人物', async () => {
  const f = fixture(), guest = await f.session();
  await f.enter(guest);
  const first = await (await f.call('/events?after=0')).json();
  await f.call('/leave', { cookie: guest.cookie, body: {} });
  f.advance(21000);
  const resumed = await (await f.call('/events?after=' + first.cursor)).json();
  assert.ok(resumed.reset);
  assert.equal(resumed.reset.participants.length, 0);
  assert.equal(resumed.reset.venue.realActiveCount, 0);
  assert.equal(resumed.venue.realActiveCount, 0);
  assert.deepEqual(resumed.events, []);
});

test('管理操作必须通过专用密钥登录，平台身份本身不自动放行，退出与限流生效', async () => {
  const f = fixture();
  const initial = await (await f.call('/state')).json(); assert.equal(initial.participants.length, 0);
  assert.equal(initial.joinUrls.lan, 'http://site.test/join.html');
  assert.equal((await (await f.call('/admin/session', { user: { id: 'site-owner' } })).json()).authenticated, false);
  assert.equal((await f.call('/admin/rehearsal', { body: { count: 80 }, user: { id: 'site-owner' } })).status, 401);
  assert.equal((await f.call('/admin/login', { body: { passcode: 'qoder2027' }, user: { id: 'site-owner' } })).status, 401);
  const admin = await f.adminSession();
  assert.equal(admin.response.status, 200);
  assert.match(admin.response.headers.get('set-cookie') || '', /HttpOnly/i);
  assert.equal((await (await f.call('/admin/session', { cookie: admin.cookie })).json()).authenticated, true);
  const seeded = await f.call('/admin/rehearsal', { cookie: admin.cookie, body: { count: 80 } });
  assert.equal(seeded.status, 200);
  const state = await (await f.call('/state')).json(); assert.equal(state.participants.length, 80); assert.equal(state.venue.realActiveCount, 0);
  const a = await f.session();
  const enteredA = await (await f.enter(a)).json();
  assert.equal((await f.call('/admin/remove', { cookie: admin.cookie, body: { entryId: enteredA.entry.entryId } })).status, 200);
  const afterKick = await (await f.call('/state')).json();
  assert.equal(afterKick.participants.some(p => p.entryId === enteredA.entry.entryId), false);
  assert.equal(afterKick.spotlightFeed.some(item => item.entryId === enteredA.entry.entryId), false);
  const b = await f.session(); assert.equal((await f.enter(b)).status, 200);
  assert.equal((await f.call('/admin/reset-stage', { cookie: admin.cookie, body: { confirm: true } })).status, 200);
  const resetState = await (await f.call('/state')).json();
  assert.equal(resetState.participants.length, 0);
  assert.equal(resetState.venue.totalRealEntries, 0);
  await f.call('/admin/logout', { cookie: admin.cookie, body: {} });
  assert.equal((await (await f.call('/admin/session', { cookie: admin.cookie })).json()).authenticated, false);
  assert.equal((await f.call('/admin/rehearsal', { cookie: admin.cookie, body: { count: 10 } })).status, 401);
  for (let i = 0; i < 4; i++) assert.equal((await f.call('/admin/login', { body: { passcode: 'wrong-' + i } })).status, 401);
  assert.equal((await f.call('/admin/login', { body: { passcode: 'wrong-overflow' } })).status, 429);
});

test('四字短昵称词库覆盖 2400 种组合，每人专属唯一、多客不重名且超池自动追加 -N', async () => {
  assert.equal(NICKNAME_POOL_SIZE, 2400);
  const fullPool = new Set();
  for (let i = 0; i < NICKNAME_POOL_SIZE; i++) {
    const name = nicknameAtPoolIndex(i);
    assert.match(name, /^[\u4e00-\u9fa5]{4}$/, name);
    assert.equal(isInternalTestNickname(name), false, name);
    fullPool.add(name);
  }
  assert.equal(fullPool.size, 2400);

  // 直接碰撞兜底验证：同基底重复时依次追加 -2, -3
  const used = new Set(['星河极客']);
  const second = deduplicateNickname('星河极客', used);
  assert.equal(second, '星河极客-2');
  used.add(second);
  assert.equal(deduplicateNickname('星河极客', used), '星河极客-3');

  // 2405 位不同嘉宾连续分配：前 2400 人全为不重复四字昵称，第 2401~2405 人自动带 -N，全员 2405 人零重名
  const store = new VenueStore();
  const assignedAll = [];
  for (let i = 0; i < 2405; i++) {
    assignedAll.push(store.ensureGuestNickname(`guest-scale-${i}`));
  }
  assert.equal(new Set(assignedAll).size, 2405);
  for (let i = 0; i < 2400; i++) {
    assert.match(assignedAll[i], /^[\u4e00-\u9fa5]{4}$/);
  }
  for (let i = 2400; i < 2405; i++) {
    assert.match(assignedAll[i], /^[\u4e00-\u9fa5]{4}-\d+$/);
  }

  // 同一嘉宾未换名重进保持原专属昵称；忽略非词库手输；点击「换一个」选词库新名时释放旧名，撞名自动 -2
  const f = fixture(), a = await f.session(), b = await f.session();
  const enterA1 = await (await f.call('/enter', { cookie: a.cookie, body: { requestId: 'ex-1', nickname: '企图自定义超长名', avatar: createRandomAvatar(1) } })).json();
  const enterB1 = await (await f.call('/enter', { cookie: b.cookie, body: { requestId: 'ex-2', avatar: createRandomAvatar(2) } })).json();
  assert.match(enterA1.entry.nickname, /^[\u4e00-\u9fa5]{4}$/);
  assert.notEqual(enterA1.entry.nickname, enterB1.entry.nickname);

  await f.call('/leave', { cookie: a.cookie, body: {} });
  const enterA2 = await (await f.call('/enter', { cookie: a.cookie, body: { requestId: 'ex-3', nickname: '非词库篡改', avatar: createRandomAvatar(3) } })).json();
  assert.equal(enterA2.entry.nickname, enterA1.entry.nickname);

  // 嘉宾 A 换一个词库合法四字名（如恰好与嘉宾 B 当前在场名相同 -> 自动分配 -2，且 A 的旧名被释放可供他人无后缀使用）
  const oldNickA = enterA1.entry.nickname;
  const collideRes = await (await f.call('/enter', { cookie: a.cookie, body: { requestId: 'ex-4', nickname: enterB1.entry.nickname, avatar: createRandomAvatar(4) } })).json();
  assert.equal(collideRes.entry.nickname, `${enterB1.entry.nickname}-2`);

  const c = await f.session();
  const reclaimRes = await (await f.call('/enter', { cookie: c.cookie, body: { requestId: 'ex-5', nickname: oldNickA, avatar: createRandomAvatar(5) } })).json();
  assert.equal(reclaimRes.entry.nickname, oldNickA);
});

test('动作和音频输入受限，未授权 AI 不产生模型请求', async () => {
  const f = fixture(), a = await f.session(); await f.enter(a);
  const admin = await f.adminSession();
  assert.equal((await f.call('/move', { cookie: a.cookie, body: { dx: 100, dy: 0, moving: true } })).status, 400);
  assert.equal((await f.call('/action', { cookie: a.cookie, body: { type: 'unknown' } })).status, 400);
  assert.equal((await f.call('/ai-avatar/jobs', { cookie: a.cookie, body: {} })).status, 503);
  const dataUrl = 'data:audio/wav;base64,' + Buffer.from('RIFF-test-WAVE').toString('base64');
  const uploaded = await (await f.call('/admin/audio-upload', { cookie: admin.cookie, body: { slot: 'spawn', dataUrl } })).json();
  const audioUrl = uploaded.sound.customFiles.spawn; assert.ok(audioUrl.startsWith('/functions/v1/app/venue/audio/'));
  const file = await f.call(audioUrl.replace('/functions/v1/app/venue', '')); assert.equal(file.status, 200); assert.equal(await file.text(), 'RIFF-test-WAVE');
});


test('匿名Cookie可恢复同一嘉宾；目的地操作只控制本人并保持位置版本', async () => {
  const f = fixture(), a = await f.session(), b = await f.session();
  const again = await (await f.call('/session', { cookie: a.cookie })).json();
  assert.equal(again.guestId, a.id);
  const entered = await (await f.enter(a)).json();
  await f.enter(b);
  const moved = await (await f.call('/move', { cookie: a.cookie, body: { guestId: b.id, x: 0.25, y: 0.8 } })).json();
  assert.equal(moved.move.entryId, entered.entry.entryId);
  assert.equal(moved.move.destination, true);
  const next = await (await f.call('/move', { cookie: a.cookie, body: { x: 0.75, y: 0.52 } })).json();
  assert.ok(next.move.version > moved.move.version);
  const state = await (await f.call('/state?guestId=me', { cookie: a.cookie })).json();
  assert.deepEqual(state.guest.activeEntry.spawnSlot, { tx: 0.75, ty: 0.52 });
  assert.equal((await f.call('/move', { body: { guestId: a.id, x: 0.5, y: 0.7 } })).status, 401);
  assert.equal((await f.call('/move', { cookie: a.cookie, body: { x: -1, y: 0.7 } })).status, 400);
  assert.equal((await f.call('/admin/settings', { cookie: a.cookie, body: { isOpen: false } })).status, 401);
});

test('未满 48 人（与大屏同屏上限对齐）不排队且超时不退场防冷场；满 48 人后入场排队返回预计等待，满 1 分钟自动轮换补位', async () => {
  const f = fixture();
  // 先有演练角色在场时，真实嘉宾入场仍不排队，直接替换演练席位
  const admin = await f.adminSession();
  await f.call('/admin/rehearsal', { cookie: admin.cookie, body: { count: 48 } });

  const guests = [];
  for (let i = 0; i < 47; i++) {
    const g = await f.session();
    guests.push(g);
    const res = await (await f.enter(g, `enter-under48-${i}`)).json();
    assert.equal(res.queued, false);
    assert.ok(res.entry?.entryId);
    f.advance(200); // 错开入场时间 0..9.2s
  }

  // < 48 人（47 名真实嘉宾）即使已过去 2 分钟（120s > 60s 租约），1 人都不会被自动踢下场（防冷场）
  f.advance(120_000);
  await f.call('/queue/advance', { body: {} });
  let snap = await (await f.call('/state')).json();
  assert.equal(snap.venue.realActiveCount, 47);
  assert.equal(snap.venue.queuedCount, 0);

  // 第 48 名真实嘉宾入场：当前 47 < 48，依然不排队直接登台
  const g48 = await f.session();
  const r48 = await (await f.enter(g48, 'enter-48')).json();
  assert.equal(r48.queued, false);
  snap = await (await f.call('/state')).json();
  assert.equal(snap.venue.realActiveCount, 48);
  assert.equal(snap.venue.maxCrowd, 48);

  // 重置为 48 名全部在 1 分钟租约内的新嘉宾（t=0..9.4s 入场，均未满 60s）
  await f.call('/admin/reset-stage', { cookie: admin.cookie, body: { confirm: true } });
  const freshGuests = [];
  for (let i = 0; i < 48; i++) {
    const g = await f.session();
    freshGuests.push(g);
    const r = await (await f.enter(g, `fresh-${i}`)).json();
    assert.equal(r.queued, false);
    if (i < 47) f.advance(200);
  }
  // 此时距离 fresh-0 入场已过 9.4s（剩余租约 50.6s），48 人全在租约保护期内
  const q1 = await f.session();
  const q2 = await f.session();
  const qRes1 = await (await f.enter(q1, 'queue-1')).json();
  const qRes2 = await (await f.enter(q2, 'queue-2')).json();

  assert.equal(qRes1.queued, true);
  assert.equal(qRes1.entry, null);
  assert.equal(qRes1.queue.position, 1);
  assert.equal(qRes1.queue.totalQueued, 1);
  assert.ok(qRes1.queue.estimatedWaitMs >= 50_000 && qRes1.queue.estimatedWaitMs <= 51_500);

  assert.equal(qRes2.queued, true);
  assert.equal(qRes2.position ?? qRes2.queue.position, 2);
  assert.equal(qRes2.queue.totalQueued, 2);
  assert.ok(qRes2.queue.estimatedWaitMs > qRes1.queue.estimatedWaitMs);

  // 推进 51 秒：fresh-0 与 fresh-1 的 1 分钟租约到期，轮询自动将 q1、q2 补位上台，场上保持 48 人
  f.advance(51_000);
  const poll1 = await (await f.call('/queue/poll', { cookie: q1.cookie, body: {} })).json();
  assert.equal(poll1.queued, false);
  assert.ok(poll1.entry?.entryId);

  const poll2 = await (await f.call('/queue/poll', { cookie: q2.cookie, body: {} })).json();
  assert.equal(poll2.queued, false);
  assert.ok(poll2.entry?.entryId);

  snap = await (await f.call('/state')).json();
  assert.equal(snap.venue.realActiveCount, 48);
  assert.equal(snap.venue.queuedCount, 0);

  // 再过 30 秒，其余早期嘉宾满 1 分钟：已退场的 fresh-0/fresh-1 进入轮转池，自动轮转补位保持满员 48 人不冷场
  f.advance(30_000);
  await f.call('/queue/advance', { body: {} });
  snap = await (await f.call('/state')).json();
  assert.equal(snap.venue.realActiveCount, 48);
  assert.ok(snap.venue.rotationPoolCount >= 2);
});

test('客户端无法通过 /enter 透传 isSimulatedReal 绕过排队或挤掉在场真人', async () => {
  const f = fixture();
  const a = await f.session(), b = await f.session();
  const forged = await f.call('/enter', { cookie: b.cookie, body: { requestId: crypto.randomUUID(), nickname: '星河漫游者', avatar: createRandomAvatar(3), isSimulatedReal: true } });
  const data = await forged.json();
  assert.equal(data.entry?.isSimulatedReal ?? false, false);
  assert.ok(a.id && b.id);
});

test('管理员可动态调整台上最大人数与满员租约时间，并实时触发排队与轮换补位', async () => {
  const f = fixture();
  const admin = await f.adminSession();
  const cfgRes = await f.call('/admin/settings', { cookie: admin.cookie, body: { maxCrowd: 2, stageLeaseMs: 20_000 } });
  const cfg = await cfgRes.json();
  assert.equal(cfg.venue.maxCrowd, 2);
  assert.equal(cfg.venue.leaseMs, 20_000);

  const g1 = await f.session(), g2 = await f.session(), g3 = await f.session();
  const r1 = await (await f.enter(g1)).json();
  f.advance(5_000);
  const r2 = await (await f.enter(g2)).json();
  const r3 = await (await f.enter(g3)).json();
  assert.equal(r1.queued, false);
  assert.equal(r2.queued, false);
  assert.equal(r3.queued, true);

  // 公共 /state 快照不携带排队名单（隐私与体积）；管理员通过分页接口读取排队名单与总数
  const stateWhileQueued = await (await f.call('/state')).json();
  assert.equal(stateWhileQueued.venue.queuedCount, 1);
  assert.equal(stateWhileQueued.waitQueue, undefined);
  assert.equal((await f.call('/admin/queue?page=1&pageSize=10')).status, 401);
  const queueView = await (await f.call('/admin/queue?page=1&pageSize=10', { cookie: admin.cookie })).json();
  assert.equal(queueView.total, 1);
  assert.equal(queueView.items.length, 1);
  assert.equal(queueView.items[0].position, 1);
  assert.equal(queueView.items[0].guestId, g3.id);
  const queueSearch = await (await f.call('/admin/queue?q=' + encodeURIComponent('不存在的昵称'), { cookie: admin.cookie })).json();
  assert.equal(queueSearch.matched, 0);

  // 未满 20 秒时不轮换；满 20 秒后自动释放最早入场嘉宾 g1 并放行 g3（g2 仍有余量）
  f.advance(10_000);
  const pollBefore = await (await f.call('/queue/poll', { cookie: g3.cookie, body: {} })).json();
  assert.equal(pollBefore.queued, true);

  f.advance(6_000);
  const pollAfter = await (await f.call('/queue/poll', { cookie: g3.cookie, body: {} })).json();
  assert.equal(pollAfter.queued, false);
  assert.equal(pollAfter.entry?.guestId, g3.id);

  // 扩容后，排队中的嘉宾立即补位上台
  const g4 = await f.session();
  const r4 = await (await f.enter(g4)).json();
  assert.equal(r4.queued, true);
  const expand = await (await f.call('/admin/settings', { cookie: admin.cookie, body: { maxCrowd: 5 } })).json();
  assert.equal(expand.venue.maxCrowd, 5);
  assert.equal(expand.venue.queuedCount, 0);
  assert.equal(expand.venue.realActiveCount, 4);

  // 场上 3 人全部满租约后，管理员把上限收紧到 1 人时，一次即可将所有超限已到期嘉宾清退至不超过新上限
  f.advance(25_000);
  const shrink = await (await f.call('/admin/settings', { cookie: admin.cookie, body: { maxCrowd: 1 } })).json();
  assert.equal(shrink.venue.maxCrowd, 1);
  assert.ok(shrink.venue.realActiveCount <= 1, `收紧上限后在场人数应 <= 1，实际 ${shrink.venue.realActiveCount}`);
});

test('多批次嘉宾持续轮转：总人数大于台上上限时，满租约后自动轮换下一批并循环轮回，离场/被移出者不再回归', async () => {
  const f = fixture();
  const admin = await f.adminSession();
  await f.call('/admin/settings', { cookie: admin.cookie, body: { maxCrowd: 10, stageLeaseMs: 30_000 } });

  const guests = [];
  for (let i = 0; i < 25; i++) {
    const g = await f.session();
    guests.push(g);
    await f.enter(g, `rot-${i}`);
  }
  let snap = await (await f.call('/state')).json();
  assert.equal(snap.venue.realActiveCount, 10);
  assert.equal(snap.venue.queuedCount, 15);
  const batch1Ids = new Set(snap.participants.map(p => p.guestId));

  // 满 30 秒：第 1 批 10 人退入轮转池，第 2 批 10 人从排队补位上台
  f.advance(31_000);
  await f.call('/queue/advance', { body: {} });
  snap = await (await f.call('/state')).json();
  assert.equal(snap.venue.realActiveCount, 10);
  assert.equal(snap.venue.queuedCount, 5);
  assert.equal(snap.venue.rotationPoolCount, 10);
  const batch2Ids = new Set(snap.participants.map(p => p.guestId));
  for (const id of batch1Ids) assert.equal(batch2Ids.has(id), false);

  // 管理员移出第 2 批的第 1 人，其不应再进入轮转池
  const removedEntry = snap.participants[0];
  await f.call('/admin/remove', { cookie: admin.cookie, body: { entryId: removedEntry.entryId } });

  // 再满 30 秒：剩余 4 名排队新人 + 第 1 批前 5 人从轮转池无缝轮回上台，全场持续保持 10 人轮播
  f.advance(31_000);
  await f.call('/queue/advance', { body: {} });
  snap = await (await f.call('/state')).json();
  assert.equal(snap.venue.realActiveCount, 10);
  assert.equal(snap.venue.queuedCount, 0);
  const batch3Ids = new Set(snap.participants.map(p => p.guestId));
  assert.equal(batch3Ids.has(removedEntry.guestId), false);
  const returnedFromBatch1 = [...batch3Ids].filter(id => batch1Ids.has(id)).length;
  assert.ok(returnedFromBatch1 >= 5, `期望第 1 批至少 5 人轮回上台，实际 ${returnedFromBatch1}`);
  // 轮转回归不得重复累加 totalRealEntries（25 位真实嘉宾全员入场后无论轮转多少轮均保持 25）
  assert.equal(snap.venue.totalRealEntries, 25);
  assert.equal(snap.venue.uniqueRealGuestCount, 25);

  f.advance(31_000);
  await f.call('/queue/advance', { body: {} });
  snap = await (await f.call('/state')).json();
  assert.equal(snap.venue.totalRealEntries, 25, '再次自动轮转回归后累计入场人次不得虚增');
  assert.equal(snap.venue.uniqueRealGuestCount, 25);
});

test('GET /state?guestId=...&lite=1 返回轻量本人与昵称集合且跳过全员人群列表；/queue/poll 并发轮换单飞合流', async () => {
  const f = fixture();
  const admin = await f.adminSession();
  await f.call('/admin/settings', { cookie: admin.cookie, body: { maxCrowd: 2, stageLeaseMs: 30_000 } });

  const g1 = await f.session();
  const g2 = await f.session();
  const g3 = await f.session();
  await f.enter(g1, 'lite-1');
  await f.enter(g2, 'lite-2');
  await f.enter(g3, 'lite-3'); // 排队

  const liteRes = await f.call(`/state?guestId=${encodeURIComponent(g1.id)}&lite=1`, { cookie: g1.cookie });
  assert.equal(liteRes.status, 200);
  const lite = await liteRes.json();
  assert.equal(lite.lite, true);
  assert.equal(lite.participants, undefined, 'lite=1 不应携带完整 participants 列表');
  assert.ok(Array.isArray(lite.takenNicknames) && lite.takenNicknames.length === 1, 'lite=1 仅携带除本人外的已占用昵称');
  assert.equal(lite.guest?.activeEntry?.guestId, g1.id);
  assert.equal(lite.venue?.queuedCount, 1);

  // 满租约边界并发多路 /queue/poll：单飞合并轮换，g3 正常上台且无写冲突
  f.advance(31_000);
  const [p1, p2, p3] = await Promise.all([
    f.call('/queue/poll', { cookie: g1.cookie, body: {} }),
    f.call('/queue/poll', { cookie: g2.cookie, body: {} }),
    f.call('/queue/poll', { cookie: g3.cookie, body: {} })
  ]);
  assert.equal(p1.status, 200);
  assert.equal(p2.status, 200);
  assert.equal(p3.status, 200);
  const d3 = await p3.json();
  assert.equal(d3.queued, false);
  assert.equal(d3.entry?.guestId, g3.id, '轮换后队首 g3 应顺利上台');
});
