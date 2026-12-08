import test from 'node:test';
import assert from 'node:assert/strict';
import { requestEntry } from '../referenceSite/public/js/entryRequest.mjs';

test('明确未提交的入场冲突最多重试一次，保留同一意图和内容', async () => {
  const bodies = [];
  const result = await requestEntry({ requestId: 'same-intent', nickname: '嘉宾' }, {
    pause: async () => {}, request: async (_url, options) => {
      bodies.push(options.body);
      return bodies.length === 1 ? Response.json({ code: 'write_conflict' }, { status: 409 }) : Response.json({ ok: true });
    }
  });
  assert.equal(result.data.ok, true);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0], bodies[1]);
});

test('网络结果未知或其他业务拒绝不自动重放入场', async () => {
  let calls = 0;
  await assert.rejects(requestEntry({}, { request: async () => { calls++; throw Error('network'); } }));
  assert.equal(calls, 1);
  const result = await requestEntry({}, { request: async () => { calls++; return Response.json({ code: 'nickname_rejected' }, { status: 403 }); } });
  assert.equal(result.response.status, 403);
  assert.equal(calls, 2);
});

test('网关返回非 JSON 429 限流时携带原意图自动退避重试一次，连续 429 返回友好中文提示不抛解析异常', async () => {
  const bodies = [];
  const recovered = await requestEntry({ requestId: 'gw-429-ok' }, {
    pause: async () => {},
    request: async (_url, options) => {
      bodies.push(options.body);
      return bodies.length === 1
        ? new Response('Too Many Requests', { status: 429, headers: { 'content-type': 'text/plain' } })
        : Response.json({ ok: true });
    }
  });
  assert.equal(recovered.data.ok, true);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0], bodies[1]);

  const exhausted = await requestEntry({ requestId: 'gw-429-busy' }, {
    pause: async () => {},
    request: async () => new Response('Too Many Requests', { status: 429, headers: { 'content-type': 'text/plain' } })
  });
  assert.equal(exhausted.response.status, 429);
  assert.equal(exhausted.data.code, 'rate_limited');
  assert.match(exhausted.data.error, /请稍候/);
});
