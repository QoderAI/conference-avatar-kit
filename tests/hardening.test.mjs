import test from 'node:test';
import assert from 'node:assert/strict';
import { venueRepository, VenueError } from '../function/venue/repository.mjs';
import { memoryDatabase } from '../tools/venue-fixture.mjs';

// 保护高并发下世界行写入的不变量：同实例并发事务不丢更新、失败命令互不污染、读缓存不读到本实例的旧写入。
const repo = (db = memoryDatabase()) => ({ db, repository: venueRepository(db, 'owner-test', () => 1_800_000_000_000) });

test('同实例并发事务合并提交：命令全部成功、顺序不丢更新，且提交次数远少于命令数', async () => {
  const { db, repository } = repo();
  const values = await Promise.all(Array.from({ length: 100 }, () => repository.transact((_store, state) => {
    state.counter = (state.counter || 0) + 1;
    return state.counter;
  })));
  assert.deepEqual([...values].sort((a, b) => a - b), Array.from({ length: 100 }, (_, i) => i + 1));
  const row = db.rows.get('venue-v2');
  assert.equal(row.state.counter, 100);
  assert.ok(row.version <= 8, `100 条并发命令应合并为少量提交，实际版本 ${row.version}`);
});

test('同一批次内单条命令失败只回滚自身，其余命令照常提交且失败命令的半成品修改不落库', async () => {
  const { db, repository } = repo();
  const jobs = Array.from({ length: 12 }, (_, i) => repository.transact((_store, state) => {
    if (i === 5) { state.poison = 'half-written'; state.counter = 9999; throw new VenueError('boom', 418); }
    state.counter = (state.counter || 0) + 1;
    return i;
  }).then(value => ({ ok: true, value }), error => ({ ok: false, code: error.code })));
  const results = await Promise.all(jobs);
  assert.deepEqual(results.filter(item => !item.ok), [{ ok: false, code: 'boom' }]);
  assert.equal(results.filter(item => item.ok).length, 11);
  const row = db.rows.get('venue-v2');
  assert.equal(row.state.poison, undefined);
  assert.equal(row.state.counter, 11);
});

test('公共读缓存对并发读单飞合并，本实例写入后立即失效，事务路径永远直读数据库', async () => {
  const base = memoryDatabase();
  let reads = 0;
  const db = { rows: base.rows, from(table) { reads++; return base.from(table); } };
  const repository = venueRepository(db, 'owner-test', () => 1_800_000_000_000);
  await repository.transact((_store, state) => { state.marker = 1; });
  reads = 0;
  const rows = await Promise.all(Array.from({ length: 30 }, () => repository.readCached('venue-v2')));
  assert.equal(reads, 1);
  assert.equal(rows[0].state.marker, 1);
  await repository.transact((_store, state) => { state.marker = 2; });
  const fresh = await repository.readCached('venue-v2');
  assert.equal(fresh.state.marker, 2);
});

test('合并后超过单行容量时逐条独占重试，只有真正导致超限的命令失败', async () => {
  const { db, repository } = repo();
  const big = 'x'.repeat(900 * 1024);
  const results = await Promise.all([0, 1, 2].map(i => repository.transact((_store, state) => {
    state['blob' + i] = big;
    return i;
  }).then(value => ({ ok: true, value }), error => ({ ok: false, code: error.code }))));
  assert.equal(results.filter(item => item.ok).length, 2);
  assert.deepEqual(results.filter(item => !item.ok).map(item => item.code), ['venue_capacity']);
  assert.ok(JSON.stringify(db.rows.get('venue-v2').state).length <= 2 * 1024 * 1024);
});

test('旧版 WebView 缺少 AbortSignal.timeout 时，网络超时信号仍可用且按时中止（避免轮询请求根本发不出去）', async () => {
  const { timeoutSignal } = await import('../referenceSite/public/js/netUtil.mjs');
  const original = AbortSignal.timeout;
  try {
    AbortSignal.timeout = undefined;
    const signal = timeoutSignal(20);
    assert.equal(signal.aborted, false);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(signal.aborted, true);
  } finally { AbortSignal.timeout = original; }
  assert.equal(typeof timeoutSignal(1000).aborted, 'boolean');
});
