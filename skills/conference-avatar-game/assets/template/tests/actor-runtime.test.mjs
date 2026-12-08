import test from 'node:test';
import assert from 'node:assert/strict';
import { venueApplication } from '../function/venue/routes.mjs';
import { createRandomAvatar } from '../function/venue/catalog.mjs';
import { memoryDatabase } from '../tools/venue-fixture.mjs';
import { actorRuntime } from '../function/venue/actorRuntime.mjs';
import { venueRepository } from '../function/venue/repository.mjs';

function fixture() {
  const db = memoryDatabase(); let now = 1800000000000;
  const create = () => venueApplication({ db, storage: {}, owner: 'owner', getCurrentUser: ctx => ctx.user, clock: () => now, origin: 'http://venue.test' });
  let handle = create();
  async function call(path, body, id = 'a') {
    const response = await handle({ user: { id }, request: new Request('http://venue.test/functions/v1/app/venue' + path, {
      method: body === undefined ? 'GET' : 'POST', headers: { origin: 'http://venue.test', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }) });
    return { status: response.status, data: await response.json() };
  }
  const enter = id => call('/enter', { requestId: `entry-${id}`, nickname: `嘉宾${id}`, avatar: createRandomAvatar(5) }, id);
  return { db, call, enter, advance: ms => { now += ms; }, reopen: () => { handle = create(); } };
}

test('不同角色的移动不改写世界行，位置与增量事件在重新创建实例后一起恢复', async () => {
  const f = fixture(); const a = await f.enter('a'); await f.enter('b');
  const before = await f.call('/state');
  const version = f.db.rows.get('venue-v2').version;
  const results = await Promise.all([f.call('/move', { x: .2, y: .7 }, 'a'), f.call('/move', { x: .8, y: .7 }, 'b')]);
  assert.ok(results.every(r => r.status === 200));
  assert.equal(f.db.rows.get('venue-v2').version, version);
  f.reopen();
  const snapshot = await f.call('/state?guestId=me');
  assert.deepEqual(snapshot.data.guest.activeEntry.spawnSlot, { tx: .2, ty: .7 });
  const events = await f.call('/events?after=' + before.data.cursor);
  assert.equal(events.data.reset, null);
  assert.equal(events.data.events.filter(e => e.type === 'participant_moved').length, 2);
  assert.equal(events.data.events.find(e => e.data.entryId === a.data.entry.entryId).data.x, .2);
});

test('读取过期事件和限流窗口不落库，过期游标仍恢复最终位置', async () => {
  const f = fixture(); await f.enter('a');
  const before = await f.call('/state');
  await f.call('/move', { x: .3, y: .8 });
  f.advance(21000);
  const versions = [...f.db.rows].map(([id, row]) => [id, row.version]);
  const recovered = await f.call('/events?after=' + before.data.cursor);
  assert.deepEqual(recovered.data.reset.participants[0].spawnSlot, { tx: .3, ty: .8 });
  await f.call('/state?guestId=me');
  assert.deepEqual([...f.db.rows].map(([id, row]) => [id, row.version]), versions);
});

test('离场后旧角色的局部事件不能复活该角色', async () => {
  const f = fixture(); await f.enter('a'); await f.call('/move', { x: .3, y: .7 });
  const before = await f.call('/state');
  await f.call('/leave', {});
  const events = await f.call('/events?after=' + before.data.cursor);
  assert.deepEqual(events.data.reset.participants, []);
  assert.equal((await f.call('/move', { x: .4, y: .7 })).status, 409);
});

test('写入响应丢失后只读恢复位置和事件，不需要重放移动', async () => {
  const f = fixture(); await f.enter('a');
  const before = await f.call('/state');
  const original = f.db.from.bind(f.db);
  let dropped = false;
  f.db.from = (...args) => {
    const query = original(...args), eq = query.eq, update = query.update, then = query.then;
    let actor = false, writing = false;
    query.eq = function(key, value) { if (key === 'id' && String(value).startsWith('actor-slot-v4-')) actor = true; return eq.call(this, key, value); };
    query.update = function(value) { writing = true; return update.call(this, value); };
    query.then = (resolve, reject) => then(result => {
      if (actor && writing && result.data.length && !dropped) { dropped = true; reject(new Error('response_lost')); }
      else resolve(result);
    }, reject);
    return query;
  };
  assert.equal((await f.call('/move', { x: .6, y: .8 })).status, 503);
  f.reopen();
  assert.deepEqual((await f.call('/state?guestId=me')).data.guest.activeEntry.spawnSlot, { tx: .6, ty: .8 });
  const events = (await f.call('/events?after=' + before.data.cursor)).data.events;
  assert.equal(events.filter(event => event.type === 'participant_moved').length, 1);
});

test('角色限流相互独立，畸形游标被拒绝', async () => {
  const f = fixture(); await f.enter('a'); await f.enter('b');
  for (let i = 0; i < 2; i++) assert.equal((await f.call('/move', { x: .4, y: .7 }, 'a')).status, 200);
  assert.equal((await f.call('/move', { x: .4, y: .7 }, 'a')).status, 429);
  assert.equal((await f.call('/move', { x: .4, y: .7 }, 'b')).status, 200);
  assert.equal((await f.call('/events?after=v3.invalid')).status, 400);
});

test('槽位复用后旧角色的迟到写入不能覆盖新角色', async () => {
  const f = fixture();
  const old = (await f.enter('a')).data.entry;
  await f.call('/move', { x: .2, y: .7 }, 'a');
  await f.call('/leave', {}, 'a');
  const next = (await f.enter('b')).data.entry;
  assert.equal(next.runtimeSlot, old.runtimeSlot);
  await f.call('/move', { x: .8, y: .7 }, 'b');
  const runtime = actorRuntime(f.db, venueRepository(f.db, 'owner'), 'owner');
  await assert.rejects(runtime.transact(old, f.db.rows.get('venue-v2').state.domain,
    store => store.moveParticipant({ guestId: old.guestId, x: .4, y: .7 })), { code: 'not_on_stage' });
  assert.deepEqual((await f.call('/state?guestId=me', undefined, 'b')).data.guest.activeEntry.spawnSlot, { tx: .8, ty: .7 });
});

test('旧版角色行保持可读，首次动作分配槽位时保留最终位置和版本', async () => {
  const f = fixture(); const entry = (await f.enter('a')).data.entry;
  const world = f.db.rows.get('venue-v2');
  delete world.state.domain.participants[0].runtimeSlot;
  f.db.rows.set('actor-v3-' + entry.entryId, { id: 'actor-v3-' + entry.entryId, version: 9,
    state: { owner: 'owner', schema: 3, entryId: entry.entryId, actor: { spawnSlot: { tx: .7, ty: .8 }, moveVersion: 8, lastActiveAt: 1800000000001 }, events: [], rate: [] } });
  const version = world.version;
  assert.deepEqual((await f.call('/state?guestId=me')).data.guest.activeEntry.spawnSlot, { tx: .7, ty: .8 });
  assert.equal(f.db.rows.get('venue-v2').version, version);
  const moved = await f.call('/move', { x: .6, y: .8 });
  assert.equal(moved.status, 200); assert.equal(moved.data.move.version, 9);
  assert.deepEqual((await f.call('/state?guestId=me')).data.guest.activeEntry.spawnSlot, { tx: .6, ty: .8 });
});

test('在场角色重新编辑装扮后原位更新且保留本人专属昵称、槽位与已移动坐标', async () => {
  const f = fixture();
  const initial = (await f.enter('a')).data.entry;
  await f.call('/move', { x: .68, y: .74 }, 'a');
  const before = await f.call('/state');
  const nextAvatar = createRandomAvatar(42);
  const edited = await f.call('/enter', { requestId: 'edit-a-1', nickname: '试图篡改昵称', avatar: nextAvatar }, 'a');
  assert.equal(edited.status, 200);
  assert.equal(edited.data.updated, true);
  assert.equal(edited.data.entry.entryId, initial.entryId);
  assert.equal(edited.data.entry.runtimeSlot, initial.runtimeSlot);
  assert.equal(edited.data.entry.nickname, initial.nickname);
  const after = await f.call('/state?guestId=me', undefined, 'a');
  assert.equal(after.data.participants.length, 1);
  assert.equal(after.data.venue.totalRealEntries, 1);
  assert.equal(after.data.guest.activeEntry.nickname, initial.nickname);
  assert.deepEqual(after.data.guest.activeEntry.avatar, nextAvatar);
  assert.deepEqual(after.data.guest.activeEntry.spawnSlot, { tx: .68, ty: .74 });
  const events = await f.call('/events?after=' + before.data.cursor);
  const updateEvent = events.data.events.find(e => e.type === 'participant_entered' && e.data.entry.entryId === initial.entryId);
  assert.ok(updateEvent);
  assert.equal(updateEvent.data.updated, true);
  assert.equal(updateEvent.data.entry.nickname, initial.nickname);
});

test('角色 /move 与 /action 仅精准失效该槽位缓存，不得清空全局 venue-v2 读缓存', async () => {
  const f = fixture();
  await f.enter('a');
  // 先预热 venue-v2 缓存
  const s1 = await f.call('/state?guestId=me&lite=1', undefined, 'a');
  assert.equal(s1.status, 200);
  // 统计后续对 venue-v2 的真实 DB 读取次数
  const origFrom = f.db.from.bind(f.db);
  let venueV2Reads = 0;
  f.db.from = (table) => {
    const q = origFrom(table);
    const origEq = q.eq.bind(q);
    q.eq = (col, val) => {
      if (col === 'id' && val === 'venue-v2') venueV2Reads++;
      return origEq(col, val);
    };
    return q;
  };
  const act = await f.call('/action', { type: 'jump' }, 'a');
  assert.equal(act.status, 200);
  const mv = await f.call('/move', { x: .55, y: .72 }, 'a');
  assert.equal(mv.status, 200);
  // 1 秒 TTL 内再拉 /state?lite=1 必须命中 venue-v2 内存缓存，不额外查库
  const s2 = await f.call('/state?guestId=me&lite=1', undefined, 'a');
  assert.equal(s2.status, 200);
  assert.equal(venueV2Reads, 0, '互动与移动不应失效 venue-v2 全局读缓存');
});

