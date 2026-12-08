import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../siteAdapter/siteBoot.mjs', import.meta.url), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));

// 执行真实适配层，虚拟网络与时钟只验证请求预算、游标恢复和事件完整性。
async function fixture() {
  const timers = new Map(), requests = [], pending = [], listeners = {};
  let timerId = 0;
  const document = { hidden: false, addEventListener: (name, fn) => { listeners[name] = fn; } };
  const window = {
    EventSource: class {},
    addEventListener: (name, fn) => { listeners[name] = fn; },
    fetch: async (input, options = {}) => {
      const url = String(input);
      if (!url.includes('/events?')) return Response.json({ guestId: 'fixture-user', cursor: 0 });
      requests.push(url);
      return new Promise((resolve, reject) => {
        const request = { resolve, reject }; pending.push(request);
        options.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      });
    }
  };
  const fakeTimeout = (fn, delay) => { const id = ++timerId; timers.set(id, { fn, delay }); return id; };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  await new AsyncFunction('window', 'document', 'location', 'localStorage', 'sessionStorage', 'setTimeout', 'clearTimeout', source)(
    window, document, { href: 'https://fixture.example/screen.html', origin: 'https://fixture.example' },
    { setItem() {} }, { setItem() {} }, fakeTimeout, id => timers.delete(id)
  );
  return { window, document, requests, timers,
    reply(batch) { pending.shift().resolve(Response.json(batch)); },
    visibility(hidden) { document.hidden = hidden; listeners.visibilitychange(); },
    closePage() { listeners.pagehide(); },
    nextPoll() {
      const next = [...timers].find(([, value]) => value.delay >= 1000 && value.delay <= 1500);
      assert.ok(next, '大屏下次查询必须安排在1–1.5秒范围内');
      timers.delete(next[0]); next[1].fn(); return next[1].delay;
    }
  };
}

test('事件批次保持顺序并携带人数，大屏 1–1.5 秒查询下一游标且不重叠', async () => {
  const f = await fixture(), stream = new f.window.EventSource('/api/events');
  const seen = [];
  for (const type of ['participant_entered', 'participant_removed', 'venue_updated']) stream.addEventListener(type, event => seen.push([type, JSON.parse(event.data)]));
  assert.equal(stream.providesVenueUpdates, true);
  await stream.poll();
  assert.equal(f.requests.length, 1);
  f.reply({ cursor: 12, events: [
    { type: 'participant_entered', data: { entryId: 'entry-a' } },
    { type: 'participant_removed', data: { entryId: 'entry-b' } }
  ], venue: { totalActiveCount: 1 } });
  await settle();
  assert.deepEqual(seen.map(([type]) => type), ['participant_entered', 'participant_removed', 'venue_updated']);
  assert.equal(seen[2][1].totalActiveCount, 1);
  f.nextPoll();
  assert.match(f.requests[1], /after=12$/);
  stream.close(); await settle();
  assert.equal(f.timers.size, 0);
});

test('隐藏时停止查询，恢复后从已确认游标补拉，关闭后释放计时器', async () => {
  const f = await fixture(), stream = new f.window.EventSource('/api/events');
  f.reply({ cursor: 7, events: [], venue: { totalActiveCount: 0 } }); await settle();
  f.visibility(true); await settle();
  assert.equal(f.timers.size, 0);
  await stream.poll();
  assert.equal(f.requests.length, 1);
  f.visibility(false);
  assert.equal(f.requests.length, 2);
  assert.match(f.requests[1], /after=7$/);
  f.closePage(); await settle();
  assert.equal(f.timers.size, 0);
});
