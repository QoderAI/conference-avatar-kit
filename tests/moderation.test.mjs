import test from 'node:test';
import assert from 'node:assert/strict';
import { createModeration } from '../function/venue/moderation.mjs';

const env = name => ({
  MODERATION_WEBHOOK_URL: 'https://moderation.example.test/v1/text',
  MODERATION_API_KEY: 'fixture-moderation-secret'
})[name] || '';
const reply = payload => async () => ({ status: 200, json: async () => payload });
const risky = { decision: 'reject', reason: 'risky_content' };
const clean = { decision: 'pass' };

test('未配置审核地址时直接放行，不发起请求', async () => {
  let calls = 0;
  const moderation = createModeration({ env: () => '', request: async () => { calls++; } });
  assert.deepEqual(await moderation.check('极客阿泽'), { decision: 'pass', skipped: 'unconfigured' });
  assert.equal(calls, 0);
  assert.equal(moderation.configured(), false);
});

test('正常昵称放行，风险昵称拒绝，判定按文本缓存', async () => {
  let calls = 0;
  let payload = clean;
  const moderation = createModeration({
    env,
    request: async () => { calls++; return { status: 200, json: async () => payload }; }
  });
  assert.equal((await moderation.check('极客阿泽')).decision, 'pass');
  assert.equal((await moderation.check('极客阿泽')).decision, 'pass');
  assert.equal(calls, 1);
  payload = risky;
  assert.equal((await moderation.check('坏昵称')).decision, 'reject');
  assert.equal(calls, 2);
});

test('超时、传输失败和无法解析的响应都不误判为违规', async () => {
  const timedOut = createModeration({
    env,
    request: async () => { const error = new Error('aborted'); error.name = 'AbortError'; throw error; }
  });
  assert.deepEqual(await timedOut.check('极客阿泽'), { decision: 'uncertain', reason: 'timeout' });
  const broken = createModeration({
    env,
    request: async () => { throw new TypeError('fetch failed'); }
  });
  assert.deepEqual(await broken.check('极客阿泽'), { decision: 'uncertain', reason: 'transport' });
  for (const payload of [{ code: 400 }, { ok: false }, {}, null]) {
    assert.equal((await createModeration({ env, request: reply(payload) }).check('极客阿泽')).decision, 'uncertain');
  }
});

test('失败结果不进入缓存，恢复后可以重新判定', async () => {
  let attempts = 0;
  const moderation = createModeration({
    env,
    request: async () => {
      attempts++;
      if (attempts === 1) throw new TypeError('fetch failed');
      return { status: 200, json: async () => risky };
    }
  });
  assert.equal((await moderation.check('极客阿泽')).decision, 'uncertain');
  assert.equal((await moderation.check('极客阿泽')).decision, 'reject');
});

test('探测只回报可达性与状态码，不携带也不泄露密钥', async () => {
  const moderation = createModeration({
    env,
    request: async (url, init) => {
      assert.equal(url, 'https://moderation.example.test/v1/text');
      assert.equal(init.headers.authorization, undefined);
      return { status: 200, json: async () => ({ code: 'OK' }) };
    }
  });
  const result = await moderation.probe();
  assert.equal(result.reachable, true);
  assert.equal(result.code, 'OK');
  assert.equal(JSON.stringify(result).includes('fixture-moderation-secret'), false);
});
