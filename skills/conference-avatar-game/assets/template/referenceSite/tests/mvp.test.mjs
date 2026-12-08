// 核心业务不变量与 HTTP/SSE 端到端回归测试
// 保护契约：
// 1. 四类独立 DIY 参数合法性校验；
// 2. requestId 幂等与单账号单在场限制；
// 3. 60 秒展示结束后账号绝不锁死，支持修改穿搭并生成新序号再次入场；
// 4. 80 人容量上限下真实嘉宾自动置换演练角色，且真实/演练分开计数；
// 5. HTTP 入场与跳跃互动能通过 SSE 实时广播，二维码接口返回有效 SVG。

import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { VenueStore } from '../server/store.mjs';
import { createMvpServer } from '../server/index.mjs';
import { QcaImageGenService } from '../server/qcaImageGen.mjs';
import { createEntrancePlan } from '../public/js/stageEffects.mjs';
import { isValidAvatarConfig } from '../public/js/catalog.mjs';

test('多点位进场路线具备方向多样性且连续进场保持迎宾落点间距', () => {
  const recent = [];
  const routes = new Set();
  for (let seq = 1; seq <= 6; seq++) {
    const plan = createEntrancePlan(seq, recent);
    routes.add(plan.routeType);
    for (const prev of recent) {
      assert.ok(
        Math.hypot(prev.x - plan.greetX, prev.y - plan.greetY) >= 0.08,
        '连续进场嘉宾迎宾点不应重叠'
      );
    }
    recent.push({ x: plan.greetX, y: plan.greetY });
  }
  assert.ok(routes.size >= 4, `6 次连续进场应覆盖至少 4 种不同进场路径，实际: ${routes.size}`);
});

test('默认常驻不硬踢：嘉宾入场后超时仍保持在场，且可主动换装重进', () => {
  let fakeNow = 1_700_000_000_000;
  const store = new VenueStore({
    persistPath: null,
    now: () => fakeNow
  });

  const res = store.enter({
    guestId: 'guest_stay',
    nickname: '常驻极客',
    avatar: { face: 'face-03', hair: 'hair-03', body: 'body-03', accessories: ['acc-06'] },
    requestId: 'stay_1'
  });
  assert.equal(res.entry.expiresAt, null);

  // 推进 10 分钟后依然在场，不会被 60 秒硬踢
  fakeNow += 600_000;
  store.pruneExpired();
  assert.equal(store.getGuestStatus('guest_stay').activeEntry.entryId, res.entry.entryId);

  // 嘉宾主动点更换装扮离场后可换造型重新入场
  store.leave({ guestId: 'guest_stay' });
  assert.equal(store.getGuestStatus('guest_stay').activeEntry, null);
  const re = store.enter({
    guestId: 'guest_stay',
    nickname: '常驻极客2',
    avatar: { face: 'face-qoduck', hair: 'hair-01', body: 'body-10', accessories: ['acc-01'] },
    requestId: 'stay_2'
  });
  assert.equal(re.entry.seq, 2);
});

test('可选限时模式（供后续并发压测开启）：单账号幂等入场、到期解锁并修改装扮再次入场', () => {
  let fakeNow = 1_700_000_000_000;
  const store = new VenueStore({
    persistPath: null,
    defaultDurationMs: 60_000,
    maxCrowd: 80,
    now: () => fakeNow
  });

  const avatar1 = {
    face: 'happy',
    hair: 'red-ponytail',
    body: 'yellow-jacket',
    accessory: 'ai-glasses',
    skin: 'peach'
  };

  const first = store.enter({
    guestId: 'guest_alice',
    nickname: 'Alice',
    avatar: avatar1,
    requestId: 'req_1'
  });
  assert.equal(first.deduplicated, false);
  assert.equal(first.entry.seq, 1);

  // 重复点击或双标签页同时确认：返回同一在场实例，不重复入场
  const dup = store.enter({
    guestId: 'guest_alice',
    nickname: 'Alice',
    avatar: avatar1,
    requestId: 'req_2'
  });
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.entry.entryId, first.entry.entryId);
  assert.equal(store.getSnapshot().venue.realActiveCount, 1);

  // 推进 61 秒后展示自然结束
  fakeNow += 61_000;
  const statusAfterExpire = store.getGuestStatus('guest_alice');
  assert.equal(statusAfterExpire.activeEntry, null);
  assert.equal(statusAfterExpire.lastEntry.status, 'expired');

  // 结束后修改四类穿搭并跨槽位叠戴多件配饰再次入场：不应锁死，获得全新 entryId 与递增序号
  const avatar2 = {
    face: 'face-02',
    hair: 'hair-07',
    body: 'body-07',
    accessories: ['acc-10', 'acc-01']
  };
  const second = store.enter({
    guestId: 'guest_alice',
    nickname: 'Alice2',
    avatar: avatar2,
    requestId: 'req_3'
  });
  assert.equal(second.deduplicated, false);
  assert.notEqual(second.entry.entryId, first.entry.entryId);
  assert.equal(second.entry.seq, 2);
  assert.equal(second.entry.avatar.hair, 'hair-07');
  assert.deepEqual(second.entry.avatar.accessories, ['acc-10', 'acc-01']);
  assert.equal(store.getGuestStatus('guest_alice').entryCount, 2);
  assert.equal(store.getSnapshot().venue.uniqueRealGuestCount, 1);
  assert.equal(store.getSnapshot().venue.totalRealEntries, 2);
});

test('80 人容量上限保护：演练与真实嘉宾独立计数且真实嘉宾优先', () => {
  const store = new VenueStore({ persistPath: null, maxCrowd: 80 });
  store.seedRehearsalCrowd(80);
  let snap = store.getSnapshot().venue;
  assert.equal(snap.totalActiveCount, 80);
  assert.equal(snap.rehearsalActiveCount, 80);
  assert.equal(snap.realActiveCount, 0);

  store.enter({
    guestId: 'real_coder_1',
    nickname: '真嘉宾一号',
    avatar: {
      face: 'neutral',
      hair: 'silver-bob',
      body: 'green-cargo',
      accessory: 'ai-backpack'
    },
    requestId: 'r1'
  });

  snap = store.getSnapshot().venue;
  assert.equal(snap.totalActiveCount, 80);
  assert.equal(snap.realActiveCount, 1);
  assert.equal(snap.rehearsalActiveCount, 79);
});

test('HTTP + SSE 实时广播与二维码生成链路正常', async () => {
  const tmpFile = path.join(os.tmpdir(), `mvp-venue-test-${Date.now()}.json`);
  const app = createMvpServer({ persistPath: tmpFile, seedInitialCrowd: false });

  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 校验二维码 SVG
    const qrRes = await fetch(`${baseUrl}/api/qrcode.svg?text=${encodeURIComponent(baseUrl + '/join')}`);
    assert.equal(qrRes.status, 200);
    const svg = await qrRes.text();
    assert.match(svg, /<svg /);

    // 建立真实 SSE 监听
    const controller = new AbortController();
    const ssePromise = (async () => {
      const res = await fetch(`${baseUrl}/api/events`, { signal: controller.signal });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        if (buf.includes('event: participant_action')) {
          return buf;
        }
      }
      return buf;
    })();

    // 调用入场与跳跃互动
    const enterRes = await fetch(`${baseUrl}/api/enter`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        guestId: 'sse_guest',
        nickname: '大屏测试员',
        avatar: {
          face: 'happy',
          hair: 'orange-wave',
          body: 'red-hoodie',
          accessory: 'purple-headphones'
        },
        requestId: 'sse_req_1'
      })
    });
    assert.equal(enterRes.status, 200);

    const actRes = await fetch(`${baseUrl}/api/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        guestId: 'sse_guest',
        type: 'jump',
        text: 'Hello 2027!'
      })
    });
    assert.equal(actRes.status, 200);

    const rawEvents = await ssePromise;
    controller.abort();
    assert.match(rawEvents, /event: participant_entered/);
    assert.match(rawEvents, /event: participant_action/);
    assert.match(rawEvents, /Hello 2027!/);

    // 校验上下左右走位与边界钳制 + 聚光灯定位
    const moveRes = await fetch(`${baseUrl}/api/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guestId: 'sse_guest', dx: 1, dy: -1, moving: true })
    });
    assert.equal(moveRes.status, 200);
    const moveJson = await moveRes.json();
    assert.equal(moveJson.ok, true);
    assert.ok(moveJson.move.x >= 0.06 && moveJson.move.x <= 0.94);
    assert.ok(moveJson.move.y >= 0.36 && moveJson.move.y <= 0.91);

    const locRes = await fetch(`${baseUrl}/api/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guestId: 'sse_guest', type: 'locate' })
    });
    assert.equal(locRes.status, 200);
    const locJson = await locRes.json();
    assert.equal(locJson.action.type, 'locate');
    assert.equal(locJson.action.x, moveJson.move.x);

    // 校验用户侧与管理员侧严格鉴权隔离：未登录调用管理接口必须返回 401
    const unauthAdmin = await fetch(`${baseUrl}/api/admin/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scene: 'outdoor' })
    });
    assert.equal(unauthAdmin.status, 401);

    const badLogin = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: 'wrong' })
    });
    assert.equal(badLogin.status, 401);

    const okLogin = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: 'qoder2027' })
    });
    assert.equal(okLogin.status, 200);
    const cookie = okLogin.headers.get('set-cookie')?.split(';')[0] || '';
    assert.match(cookie, /^mvp_admin_session=/);

    const authAdmin = await fetch(`${baseUrl}/api/admin/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ scene: 'outdoor' })
    });
    assert.equal(authAdmin.status, 200);

    // 校验隐藏彩蛋动作（easter）与现场音效预设切换契约
    const easterRes = await fetch(`${baseUrl}/api/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guestId: 'sse_guest', type: 'easter' })
    });
    assert.equal(easterRes.status, 200);
    const easterJson = await easterRes.json();
    assert.equal(easterJson.action.type, 'easter');

    const soundRes = await fetch(`${baseUrl}/api/admin/sound`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ spawnPreset: 'fanfare-coin', bubbleSound: true, bgmEnabled: true })
    });
    assert.equal(soundRes.status, 200);
    const soundJson = await soundRes.json();
    assert.equal(soundJson.sound.spawnPreset, 'fanfare-coin');
    assert.equal(soundJson.sound.bgmEnabled, true);
  } finally {
    app.close();
    await new Promise((resolve) => app.server.close(resolve));
    fs.rmSync(tmpFile, { force: true });
  }
});

test('默认先展示会场内场主舞台，并支持每 2 分钟自动轮播外围场景', () => {
  let fakeNow = 1_700_000_000_000;
  const store = new VenueStore({
    persistPath: null,
    defaultSceneIntervalMs: 120_000,
    now: () => fakeNow
  });
  assert.equal(store.getSnapshot().venue.scene, 'indoor');
  assert.equal(store.getSnapshot().venue.autoRotateScene, true);

  // 未满 2 分钟保持内场主舞台
  fakeNow += 119_000;
  store.pruneExpired();
  assert.equal(store.getSnapshot().venue.scene, 'indoor');

  // 满 2 分钟自动切至户外广场
  fakeNow += 2_000;
  store.pruneExpired();
  assert.equal(store.getSnapshot().venue.scene, 'outdoor');

  // 再满 2 分钟切回会场内场主舞台
  fakeNow += 120_000;
  store.pruneExpired();
  assert.equal(store.getSnapshot().venue.scene, 'indoor');
});

test('Qoduck 素材选项合法性与 QCA ImageGen 全链路契约（含云端临时资源清理）', async () => {
  // 验证新版 40 件官方设计素材与跨槽位多配饰叠戴（渔夫帽 + 墨镜 + 大金链 + 手提收音机）
  assert.equal(
    isValidAvatarConfig({
      face: 'face-qoduck',
      hair: 'hair-07',
      body: 'body-10',
      accessories: ['acc-10', 'acc-01', 'acc-03', 'acc-08']
    }),
    true
  );
  // 禁止注入站外任意图片地址充当精灵图
  assert.equal(
    isValidAvatarConfig({
      face: 'qoduck',
      hair: 'red-ponytail',
      body: 'yellow-jacket',
      accessory: 'none',
      aiSpriteUrl: 'https://evil.example.com/sprite.png'
    }),
    false
  );
  assert.equal(
    isValidAvatarConfig({
      face: 'qoduck',
      hair: 'red-ponytail',
      body: 'yellow-jacket',
      accessory: 'none',
      aiSpriteUrl: '/api/generated/img_abc123.png'
    }),
    true
  );

  // 模拟 QCA Managed API ImageGen + DeliverArtifacts 完整往返与清理
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qca-test-'));
  const calls = [];
  const fakePng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );

  const mockFetch = async (url, init = {}) => {
    const u = new URL(url);
    calls.push(`${init.method || 'GET'} ${u.pathname}`);
    if (u.pathname === '/api/v1/cloud/models') {
      return new Response(JSON.stringify({ data: [{ id: 'fast', is_enabled: true }] }), { status: 200 });
    }
    if (u.pathname === '/api/v1/cloud/environments') {
      return new Response(JSON.stringify({ id: 'env_test1' }), { status: 200 });
    }
    if (u.pathname === '/api/v1/cloud/agents') {
      return new Response(JSON.stringify({ id: 'agent_test1', version: 1 }), { status: 200 });
    }
    if (u.pathname === '/api/v1/cloud/files' && init.method === 'POST') {
      return new Response(JSON.stringify({ id: 'file_ref1' }), { status: 200 });
    }
    if (u.pathname === '/api/v1/cloud/sessions' && init.method === 'POST') {
      return new Response(JSON.stringify({ id: 'sess_test1' }), { status: 200 });
    }
    if (u.pathname === '/api/v1/cloud/sessions/sess_test1/events' && init.method === 'POST') {
      return new Response(JSON.stringify({ data: [{ id: 'evt_user1' }] }), { status: 200 });
    }
    if (u.pathname === '/api/v1/cloud/sessions/sess_test1/events') {
      return new Response(
        JSON.stringify({
          data: [
            { id: 'evt_1', type: 'agent.tool_use', name: 'ImageGen' },
            { id: 'evt_2', type: 'agent.tool_result', tool_use_id: 'evt_1', is_error: false },
            { id: 'evt_3', type: 'agent.artifact_delivered', file_id: 'file_out1' },
            { id: 'evt_4', type: 'session.status_idle' }
          ]
        }),
        { status: 200 }
      );
    }
    if (u.pathname === '/api/v1/cloud/files/file_out1') {
      return new Response(JSON.stringify({ id: 'file_out1', mime_type: 'image/png' }), { status: 200 });
    }
    if (u.pathname === '/api/v1/cloud/files/file_out1/content') {
      return new Response(JSON.stringify({ url: 'https://cdn.example.com/out.png' }), { status: 200 });
    }
    if (u.hostname === 'cdn.example.com') {
      return new Response(fakePng, { status: 200 });
    }
    if (init.method === 'DELETE') {
      return new Response(null, { status: 204 });
    }
    return new Response('{}', { status: 200 });
  };

  try {
    const svc = new QcaImageGenService({
      dataDir: tmpDir,
      fetchImpl: mockFetch,
      getToken: () => 'fake_test_token'
    });
    const created = svc.createJob({
      guestId: 'guest_qca',
      photoDataUrl: `data:image/png;base64,${fakePng.toString('base64')}`,
      styleMode: 'qoduck-cosplay'
    });
    assert.equal(created.status, 'running');

    // 等待异步轮询完成
    let settled = null;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 250));
      settled = svc.getPublicJob(created.jobId, 'guest_qca');
      if (settled.status !== 'running') break;
    }
    assert.equal(settled.status, 'ready');
    assert.match(settled.spriteUrl, /^\/api\/generated\/img_.*\.png$/);
    assert.ok(calls.includes('DELETE /api/v1/cloud/sessions/sess_test1'), '应自动清理云端临时会话');
    assert.ok(calls.includes('DELETE /api/v1/cloud/files/file_ref1'), '应自动清理云端用户参考原图');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
