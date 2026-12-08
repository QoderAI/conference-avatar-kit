import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageJobs } from '../function/venue/imageJobs.mjs';
import { computeGatewayRateLimitDelayMs, isGatewayRateLimit429 } from '../referenceSite/public/js/rateLimitBackoff.mjs';
import { imageState } from '../function/venue/imageState.mjs';
import { venueRepository } from '../function/venue/repository.mjs';
import { venueApplication } from '../function/venue/routes.mjs';
import { createRandomAvatar } from '../function/venue/catalog.mjs';
import { memoryDatabase } from '../tools/venue-fixture.mjs';

// 保护收费写入不重放、归属校验和已交付图片可恢复；图片只作协议夹具。
const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/i1sAAAAASUVORK5CYII=';
const photoDataUrl = 'data:image/png;base64,' + base64;
function fixture({ loseDispatch = false, loseSession = false, uploadInvalid = false } = {}) {
  const db = memoryDatabase(), files = new Map(), calls = [], sessions = [];
  let now = 1800000000000, events = [];
  const storage = {
    async upload(path, bytes, { contentType }) { files.set(path, { bytes, contentType }); },
    async download(path) { const file = files.get(path); return new Response(file?.bytes, { status: file ? 200 : 404, headers: { 'content-type': uploadInvalid ? 'text/plain' : file?.contentType || 'text/plain' } }); }
  };
  const unknown = () => Object.assign(new Error('transport'), { outcome: 'unknown', status: 503 });
  const cloud = {
    configured: () => true,
    setup: async () => ({ agent: { type: 'agent', id: 'agent_fixture', version: 1 }, environment_id: 'env_fixture' }),
    async request(path, options = {}) {
      calls.push({ path, method: options.method || 'GET' });
      if (options.method === 'DELETE') return null;
      if (path === '/api/v1/cloud/files') {
        const uploaded = Buffer.from(await options.body.get('file').arrayBuffer());
        assert.equal(uploaded.toString('base64'), base64);
        assert.equal(options.body.get('file').type, 'image/png');
        assert.equal(options.body.get('name'), 'reference.png');
        return { id: 'file_reference' };
      }
      if (path === '/api/v1/cloud/sessions') {
        assert.equal(options.body.resources[0].mount_path, '/data/reference.png');
        sessions.push({ id: 'sess_fixture', metadata: options.body.metadata });
        if (loseSession) { loseSession = false; throw unknown(); }
        return sessions[0];
      }
      if (path.startsWith('/api/v1/cloud/sessions?')) return { data: sessions, has_more: false };
      if (options.method === 'POST' && path.endsWith('/events')) {
        events = [{ id: 'evt_message', type: 'user.message' }, { id: 'evt_tool', type: 'agent.tool_use', name: 'ImageGen' },
          { id: 'evt_image', type: 'agent.artifact_delivered', file_id: 'file_output', content_type: 'image/png' }];
        if (loseDispatch) { loseDispatch = false; throw unknown(); }
        return { data: [events[0]] };
      }
      if (path.includes('/events?')) return { data: events, last_id: events.at(-1)?.id, has_more: false };
      throw Error('unexpected_fixture_request');
    },
    async download() { return { bytes: Buffer.from(base64, 'base64'), mime: 'image/png', ext: 'png' }; }
  };
  const repository = () => venueRepository(db, 'fixture-owner', () => now, { worldId: 'venue-images-v1' });
  const service = (extra = {}) => createImageJobs({ repository: repository(), storage, cloud, clock: () => now, ...extra });
  const handle = () => venueApplication({ db, storage, imageCloud: cloud, owner: 'fixture-owner', adminKey: 'fixture-admin-audit-key-123456', getCurrentUser: context => context.user || null, clock: () => now, origin: 'http://site.test' });
  const request = async (path, user, body, cookie) => handle()({ user, request: new Request('http://site.test/functions/v1/app/venue' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { origin: 'http://site.test', ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  }) });
  const guestSession = async () => {
    const res = await request('/session', null);
    const data = await res.json();
    return { guestId: data.guestId, cookie: res.headers.get('set-cookie').split(';')[0] };
  };
  return { db, calls, service, repository, request, guestSession, now: () => now, advanceTime: ms => { now += ms; } };
}
const input = requestId => ({ requestId, consent: true, photoDataUrl, styleMode: 'human-pixel' });
async function finish(f, owner, job) {
  for (let step = 0; step < 6 && job.status !== 'ready'; step++) job = await f.service().advance(owner, job.jobId);
  return job;
}

test('并发重复生成只提交一次，重建 Function 后仍能取得交付图片', async () => {
  const f = fixture();
  const jobs = await Promise.all([f.service().create('owner-a', input('request-001')), f.service().create('owner-a', input('request-001'))]);
  assert.equal(jobs[0].jobId, jobs[1].jobId);
  const job = await finish(f, 'owner-a', jobs[0]);
  assert.equal(job.status, 'ready');
  assert.equal(f.calls.filter(call => call.path === '/api/v1/cloud/files').length, 1);
  assert.equal(f.calls.filter(call => call.method === 'POST' && call.path.endsWith('/events')).length, 1);
  assert.equal((await f.service().image('owner-a', job.spriteUrl.split('/').at(-1))).headers.get('content-type'), 'image/png');
  assert.ok(!JSON.stringify(job).includes('agent_fixture'));
  assert.ok(!JSON.stringify(f.db.rows.get('venue-images-v1')).includes(base64));
  await assert.rejects(f.service().read('owner-b', job.jobId), error => error.status === 404);
});

test('发送结果未知时从历史恢复，不重复触发收费生图', async () => {
  const f = fixture({ loseDispatch: true });
  let job = await f.service().create('owner-a', input('request-002'));
  job = await f.service().advance('owner-a', job.jobId);
  job = await f.service().advance('owner-a', job.jobId);
  assert.equal(job.status, 'unknown');
  job = await finish(f, 'owner-a', job);
  assert.equal(job.status, 'ready');
  assert.equal(f.calls.filter(call => call.method === 'POST' && call.path.endsWith('/events')).length, 1);
});

test('会话创建返回丢失后按自有元数据恢复，不创建第二个会话', async () => {
  const f = fixture({ loseSession: true });
  let job = await f.service().create('owner-a', input('request-003'));
  job = await f.service().advance('owner-a', job.jobId);
  assert.equal(job.status, 'unknown');
  job = await finish(f, 'owner-a', job);
  assert.equal(job.status, 'ready');
  assert.equal(f.calls.filter(call => call.path === '/api/v1/cloud/sessions').length, 1);
});

test('同一意图改变图片参数、缺少同意和同一用户并发新任务都被拒绝', async () => {
  const f = fixture();
  await assert.rejects(f.service().create('owner-a', { ...input('request-004'), consent: false }), error => error.code === 'photo_consent_required');
  await f.service().create('owner-a', input('request-004'));
  await assert.rejects(f.service().create('owner-a', { ...input('request-004'), styleMode: 'qoduck-cosplay' }), error => error.code === 'idempotency_conflict');
  await assert.rejects(f.service().create('owner-a', input('request-005')), error => error.code === 'image_busy');
});

test('保存后的图片验证不通过时不能交付为成功；取消可结束本人任务', async () => {
  const f = fixture({ uploadInvalid: true });
  let job = await f.service().create('owner-a', input('request-006'));
  for (let i = 0; i < 4; i++) job = await f.service().advance('owner-a', job.jobId);
  assert.equal(job.status, 'unknown');
  assert.equal(job.spriteUrl, null);
  job = await f.service().cancel('owner-a', job.jobId);
  assert.equal(job.status, 'failed');
  assert.equal((await f.service().advance('owner-a', job.jobId)).status, 'failed');
});

test('无会话请求不能调用收费生图，生成结果仅在本人入场后向大屏与其他观众公开', async () => {
  const f = fixture(), a = { id: 'user-a' }, b = { id: 'user-b' };
  assert.equal((await f.request('/ai-avatar/jobs', null, input('request-007'))).status, 401);
  assert.equal(f.calls.length, 0);
  const first = await (await f.request('/ai-avatar/jobs', a, input('request-007'))).json();
  let job = first.job;
  for (let i = 0; i < 4; i++) job = (await (await f.request('/ai-avatar/jobs/' + job.jobId + '/advance', a, {})).json()).job;
  assert.equal(job.status, 'ready');
  const path = job.spriteUrl.replace('/functions/v1/app/venue', '');
  assert.equal((await f.request(path, b)).status, 404);
  assert.equal((await f.request(path, null)).status, 404);
  const avatar = { ...createRandomAvatar(5), useAiSprite: true, aiSpriteUrl: job.spriteUrl };
  const enter = user => f.request('/enter', user, { requestId: 'entry-001', nickname: '测试嘉宾', avatar });
  assert.equal((await enter(b)).status, 404);
  assert.equal((await enter(a)).status, 200);
  assert.equal((await f.request(path, b)).status, 200);
  assert.equal((await f.request(path, null)).status, 200);
  assert.equal(f.db.rows.get('venue-v2').state.ai, undefined);
});

test('免登录参会嘉宾凭匿名会话 Cookie 可多次完成 AI 生图与入场，且受全局并发保护', async () => {
  const f = fixture();
  const activeNoCookie = await (await f.request('/ai-avatar/active', null)).json();
  assert.deepEqual(activeNoCookie, { ok: true, job: null });

  const guestA = await f.guestSession();
  const guestB = await f.guestSession();
  const createRes = await f.request('/ai-avatar/jobs', null, input('anon-req-001'), guestA.cookie);
  assert.equal(createRes.status, 200);
  let job = (await createRes.json()).job;
  for (let i = 0; i < 4; i++) {
    job = (await (await f.request('/ai-avatar/jobs/' + job.jobId + '/advance', null, {}, guestA.cookie)).json()).job;
  }
  assert.equal(job.status, 'ready');
  const spritePath = job.spriteUrl.replace('/functions/v1/app/venue', '');
  assert.equal((await f.request(spritePath, null, undefined, guestA.cookie)).status, 200);
  assert.equal((await f.request(spritePath, null, undefined, guestB.cookie)).status, 404);

  const avatar = { ...createRandomAvatar(3), useAiSprite: true, aiSpriteUrl: job.spriteUrl };
  assert.equal((await f.request('/enter', null, { requestId: 'anon-enter-b', nickname: '星河极客', avatar }, guestB.cookie)).status, 404);
  assert.equal((await f.request('/enter', null, { requestId: 'anon-enter-a', nickname: '星河极客', avatar }, guestA.cookie)).status, 200);
  assert.equal((await f.request(spritePath, null)).status, 200);

  for (let i = 2; i <= 7; i++) {
    const nextRes = await f.request('/ai-avatar/jobs', null, input(`anon-req-00${i}`), guestA.cookie);
    assert.equal(nextRes.status, 200);
    const nextJob = (await nextRes.json()).job;
    await finish(f, guestA.guestId, nextJob);
  }

  for (let i = 0; i < 50; i++) {
    await f.service().create(`concurrent-owner-${i}`, input(`conc-req-${i}`));
  }
  const busyStatus = await (await f.request('/ai-avatar/status', null)).json();
  assert.equal(busyStatus.busy, true);
  assert.equal(busyStatus.maxConcurrent, 50);
  // 自适应放行数从安全起点起步、每成功一张 +1，不会一次把 50 个请求全部压给上游
  assert.ok(busyStatus.effectiveConcurrent < 50);
  assert.equal(busyStatus.activeCount, busyStatus.effectiveConcurrent);
  // 超出放行数的请求不报错，进入排队并返回排位、并发负载与预计等待
  const overflow = await f.service().create('concurrent-overflow', input('conc-req-overflow'));
  assert.equal(overflow.status, 'queued');
  assert.equal(overflow.queue.position, 50 - busyStatus.effectiveConcurrent + 1);
  assert.equal(overflow.queue.activeCount, busyStatus.effectiveConcurrent);
  assert.ok(overflow.queue.estimatedWaitMs > 0);
  assert.equal((await (await f.request('/ai-avatar/status', null)).json()).queuedCount, 50 - busyStatus.effectiveConcurrent + 1);
  f.advanceTime(361_000);
  const idleStatus = await (await f.request('/ai-avatar/status', null)).json();
  assert.equal(idleStatus.busy, false);
  const afterWindow = await f.service().create('concurrent-after-window', input('conc-req-after'));
  assert.ok(afterWindow.jobId.startsWith('img_'));
});

test('上游模型触发 Throttling.RateQuota (HTTP 429) 时自动在同一会话内退避续跑，不直接判败', async () => {
  const db = memoryDatabase(), files = new Map();
  let now = 1800000000000, dispatchCount = 0;
  const storage = {
    async upload(p, bytes, { contentType }) { files.set(p, { bytes, contentType }); },
    async download(p) { const f = files.get(p); return new Response(f?.bytes, { status: f ? 200 : 404, headers: { 'content-type': f?.contentType || 'image/png' } }); }
  };
  const cloud = {
    configured: () => true,
    setup: async () => ({ agent: { type: 'agent', id: 'agent_fixture', version: 1 }, environment_id: 'env_fixture' }),
    async request(path, options = {}) {
      if (options.method === 'DELETE') return null;
      if (path === '/api/v1/cloud/files') return { id: 'file_ref' };
      if (path === '/api/v1/cloud/sessions') return { id: 'sess_throttle' };
      if (options.method === 'POST' && path.endsWith('/events')) { dispatchCount++; return { data: [] }; }
      if (path.includes('/events?')) {
        if (dispatchCount === 1) {
          return {
            data: [
              { id: 'e1', type: 'agent.tool_use', name: 'ImageGen' },
              { id: 'e2', type: 'agent.message', content: [{ type: 'text', text: 'Both ImageGen attempts failed with HTTP 429 — Throttling.RateQuota, All backends failed.' }] },
              { id: 'e3', type: 'session.status_idle' }
            ],
            last_id: 'e3',
            has_more: false
          };
        }
        return {
          data: [
            { id: 'e4', type: 'agent.tool_use', name: 'ImageGen' },
            { id: 'e5', type: 'agent.artifact_delivered', file_id: 'file_ok', content_type: 'image/png' },
            { id: 'e6', type: 'session.status_idle' }
          ],
          last_id: 'e6',
          has_more: false
        };
      }
      throw new Error('unexpected ' + path);
    },
    async download() { return { bytes: Buffer.from(base64, 'base64'), mime: 'image/png', ext: 'png' }; }
  };
  const svc = () => createImageJobs({ repository: venueRepository(db, 'owner', () => now, { worldId: 'venue-images-v1' }), storage, cloud, clock: () => now });
  let job = await svc().create('guest-1', input('throttle-req-1'));
  job = await svc().advance('guest-1', job.jobId); // uploaded -> session_created
  job = await svc().advance('guest-1', job.jobId); // session_created -> running (dispatch #1)
  job = await svc().advance('guest-1', job.jobId); // reads 429 -> 回到排队（保留排位与原会话，不判失败）
  assert.equal(job.status, 'queued');
  assert.match(job.phaseText, /保留排位/);
  assert.equal(job.queue.requeued, 1);
  now += 12_000;
  job = await svc().advance('guest-1', job.jobId); // 出队并在原会话内重新下发（dispatch #2，不重传照片、不新建会话）
  assert.equal(job.status, 'running');
  job = await svc().advance('guest-1', job.jobId); // running -> artifact_ready
  job = await svc().advance('guest-1', job.jobId); // artifact_ready -> ready
  assert.equal(job.status, 'ready');
  assert.equal(dispatchCount, 2);
});

test('非真人照片与内容安全审核拦截均返回友好中文引导并标记 rejectedByModeration，且错误码无英文裸露', async () => {
  const db = memoryDatabase(), files = new Map();
  let now = 1800000000000, mode = 'non_person';
  const storage = {
    async upload(p, bytes, { contentType }) { files.set(p, { bytes, contentType }); },
    async download(p) { const f = files.get(p); return new Response(f?.bytes, { status: f ? 200 : 404, headers: { 'content-type': f?.contentType || 'image/png' } }); }
  };
  const cloud = {
    configured: () => true,
    setup: async () => ({ agent: { type: 'agent', id: 'agent_fixture', version: 1 }, environment_id: 'env_fixture' }),
    async request(path, options = {}) {
      if (options.method === 'DELETE') return null;
      if (path === '/api/v1/cloud/files') return { id: 'file_ref' };
      if (path === '/api/v1/cloud/sessions') return { id: 'sess_mod' };
      if (options.method === 'POST' && path.endsWith('/events')) return { data: [] };
      if (path.includes('/events?')) {
        const text = mode === 'non_person'
          ? 'REJECTED_SUBJECT: non_person'
          : mode === 'multiple_people'
            ? 'REJECTED_SUBJECT: multiple_people'
            : 'ImageGen failed with DataInspectionFailed: Input data may contain inappropriate content.';
        return {
          data: [
            { id: 'm1', type: 'agent.message', content: [{ type: 'text', text }] },
            { id: 'm2', type: 'session.status_idle' }
          ],
          last_id: 'm2',
          has_more: false
        };
      }
      throw new Error('unexpected ' + path);
    },
    async download() { return { bytes: Buffer.from(base64, 'base64'), mime: 'image/png', ext: 'png' }; }
  };
  const svc = () => createImageJobs({ repository: venueRepository(db, 'owner', () => now, { worldId: 'venue-images-v1' }), storage, cloud, clock: () => now });

  let cupJob = await svc().create('guest-cup', input('cup-req-1'));
  for (let i = 0; i < 3; i++) cupJob = await svc().advance('guest-cup', cupJob.jobId);
  assert.equal(cupJob.status, 'failed');
  assert.equal(cupJob.rejectedByModeration, true);
  assert.match(cupJob.error, /真实人物|套装搭配/);

  mode = 'multiple_people';
  let groupJob = await svc().create('guest-group', input('group-req-1'));
  for (let i = 0; i < 3; i++) groupJob = await svc().advance('guest-group', groupJob.jobId);
  assert.equal(groupJob.status, 'failed');
  assert.equal(groupJob.rejectedByModeration, true);
  assert.match(groupJob.error, /多位人物|单人照片/);

  mode = 'safety';
  let unsafeJob = await svc().create('guest-unsafe', input('unsafe-req-1'));
  for (let i = 0; i < 3; i++) unsafeJob = await svc().advance('guest-unsafe', unsafeJob.jobId);
  assert.equal(unsafeJob.status, 'failed');
  assert.equal(unsafeJob.rejectedByModeration, true);
  assert.match(unsafeJob.error, /内容安全审核|套装搭配/);
});

test('管理员可分页审计所有已存储用户小人图并读取未入场图像，未鉴权请求一律拒绝', async () => {
  const f = fixture();
  const g1 = await f.guestSession();
  const g2 = await f.guestSession();
  const j1 = await finish(f, g1.guestId, await f.service().create(g1.guestId, input('audit-req-01')));
  f.advanceTime(1000);
  const j2 = await finish(f, g2.guestId, await f.service().create(g2.guestId, input('audit-req-02')));
  const file2 = j2.spriteUrl.split('/').pop();

  // 未登录管理员不可访问审计列表与审计原图
  assert.equal((await f.request('/admin/audit/images?page=1&pageSize=1', null)).status, 401);
  assert.equal((await f.request('/admin/audit/image/' + file2, null)).status, 401);

  // 登录管理员后可分页查询并读取尚未上大屏的私密生图
  const loginRes = await f.request('/admin/login', null, { passcode: 'fixture-admin-audit-key-123456' });
  assert.equal(loginRes.status, 200);
  const adminCookie = loginRes.headers.get('set-cookie').split(';')[0];

  const page1 = await (await f.request('/admin/audit/images?page=1&pageSize=1&status=ready', null, undefined, adminCookie)).json();
  assert.equal(page1.ok, true);
  assert.equal(page1.total, 2);
  assert.equal(page1.readyTotal, 2);
  assert.equal(page1.totalPages, 2);
  assert.equal(page1.items.length, 1);
  assert.equal(page1.items[0].jobId, j2.jobId);

  const page2 = await (await f.request('/admin/audit/images?page=2&pageSize=1&status=ready', null, undefined, adminCookie)).json();
  assert.equal(page2.items[0].jobId, j1.jobId);

  const imgRes = await f.request('/admin/audit/image/' + file2, null, undefined, adminCookie);
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get('content-type'), 'image/png');

  // 管理员可动态调整 AI 生图并发上限，未鉴权拒绝
  assert.equal((await f.request('/admin/ai-concurrency', null, { maxConcurrent: 2 })).status, 401);
  const setRes = await (await f.request('/admin/ai-concurrency', null, { maxConcurrent: 2 }, adminCookie)).json();
  assert.equal(setRes.ok, true);
  assert.equal(setRes.maxConcurrent, 2);
  await f.service().create('dyn-1', input('dyn-req-01'));
  await f.service().create('dyn-2', input('dyn-req-02'));
  const queuedDyn = await f.service().create('dyn-3', input('dyn-req-03'));
  assert.equal(queuedDyn.status, 'queued');
  // 管理员调大并发后，排队任务在下一次轮询时自动开工
  await f.request('/admin/ai-concurrency', null, { maxConcurrent: 5 }, adminCookie);
  const promoted = await f.service().advance('dyn-3', queuedDyn.jobId);
  assert.notEqual(promoted.status, 'queued');
});


test('生图结束后任务记录压缩为最小字段，并按阶段下发轮询节奏提示', async () => {
  const f = fixture();
  let job = await f.service().create('owner-compact', input('compact-req-01'));
  assert.ok(job.pollAfterMs > 0 && job.pollAfterMs <= 3500);
  job = await finish(f, 'owner-compact', job);
  assert.equal(job.status, 'ready');
  assert.equal(job.pollAfterMs, 0);
  const stored = f.db.rows.get('venue-images-v1').state.ai.jobs[job.jobId];
  for (const field of ['binding', 'fileId', 'sessionId', 'artifactId', 'eventCursor', 'worker', 'lastAgentText', 'refFilename']) {
    assert.equal(stored[field], undefined, `已完成任务不应保留临时字段 ${field}`);
  }
  assert.equal(stored.status, 'ready');
  assert.ok(stored.spriteUrl && stored.path && stored.mime && stored.fingerprint);
  // 压缩后图片仍可读取，同一请求重放仍按幂等返回成片
  assert.equal((await f.service().image('owner-compact', job.spriteUrl.split('/').pop())).status, 200);
  assert.equal((await f.service().create('owner-compact', input('compact-req-01'))).status, 'ready');
});

test('任务表接近单行上限时只回收久远且会场不再引用的成片，仍被引用或较新的记录保留', async () => {
  const f = fixture();
  const state = imageState(f.repository(), f.now);
  const id = n => 'img_' + n.toString(16).padStart(32, '0');
  const url = n => `/functions/v1/app/venue/generated/${id(n)}.png`;
  const now = f.now();
  await state.transaction(ai => {
    for (let n = 1; n <= 1600; n++) {
      ai.jobs[id(n)] = { id: id(n), owner: 'o' + n, fingerprint: 'fp', style: 'human-pixel', status: 'ready', phase: 'ready',
        createdAt: now - 7_300_000, completedAt: now - (n <= 1500 ? 7_200_000 : 60_000) + n, spriteUrl: url(n), path: 'venue-ai/x.png', mime: 'image/png' };
    }
  });
  const kept = new Set([url(3), url(4)]);
  await f.service({ referencedUrls: async () => kept }).create('owner-prune', input('prune-req-001'));
  const jobs = f.db.rows.get('venue-images-v1').state.ai.jobs;
  assert.ok(Object.keys(jobs).length < 1500, `回收后任务数应低于阈值，实际 ${Object.keys(jobs).length}`);
  assert.ok(jobs[id(3)] && jobs[id(4)], '会场仍引用的成片记录必须保留');
  assert.ok(jobs[id(1550)], '近期完成的成片记录必须保留');
});

test('管理员可调整出图指令下发间隔，状态接口同步返回，越界值被拒绝', async () => {
  const f = fixture();
  const loginRes = await f.request('/admin/login', null, { passcode: 'fixture-admin-audit-key-123456' });
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  const ok = await (await f.request('/admin/ai-concurrency', null, { maxConcurrent: 40, sendSpacingMs: 250 }, cookie)).json();
  assert.equal(ok.maxConcurrent, 40);
  assert.equal(ok.sendSpacingMs, 250);
  const status = await (await f.request('/ai-avatar/status', null)).json();
  assert.equal(status.maxConcurrent, 40);
  assert.equal(status.sendSpacingMs, 250);
  assert.equal((await f.request('/admin/ai-concurrency', null, { maxConcurrent: 40, sendSpacingMs: -1 }, cookie)).status, 400);
  assert.equal((await f.request('/admin/ai-concurrency', null, { maxConcurrent: 1001 }, cookie)).status, 400);
  const hi = await (await f.request('/admin/ai-concurrency', null, { maxConcurrent: 750, sendSpacingMs: 0 }, cookie)).json();
  assert.equal(hi.maxConcurrent, 750);
  assert.equal(hi.sendSpacingMs, 0);
});

test('照片格式以文件头为准：扩展名/声明类型写成 jpg 但实际是 PNG/WebP 的真实照片不再被拒，非图片和不支持的编码仍被拒', async () => {
  const { parsePhotoBytes, parsePhoto } = await import('../function/venue/imageCloud.mjs');
  const png = Uint8Array.from(Buffer.from(base64, 'base64'));
  assert.equal(parsePhotoBytes(png, 'image/jpeg').mime, 'image/png');
  assert.equal(parsePhotoBytes(png, 'image/pjpeg').ext, 'png');
  assert.equal(parsePhotoBytes(png, '').mime, 'image/png');
  const webp = Uint8Array.from([...Buffer.from('RIFF'), 1, 0, 0, 0, ...Buffer.from('WEBPVP8 ')]);
  assert.equal(parsePhotoBytes(webp, 'image/jpeg').mime, 'image/webp');
  assert.equal(parsePhoto('data:image/jpeg;base64,' + base64).mime, 'image/png');
  const heic = Uint8Array.from([0, 0, 0, 24, ...Buffer.from('ftypheic')]);
  assert.throws(() => parsePhotoBytes(heic, 'image/jpeg'), error => error.code === 'invalid_photo');
  assert.throws(() => parsePhotoBytes(Uint8Array.from([1, 2, 3, 4]), 'image/png'), error => error.code === 'invalid_photo');
  assert.throws(() => parsePhoto('data:image/png;base64,' + Buffer.from('GIF89a....').toString('base64')), error => error.code === 'invalid_photo');
});


test('生图排队：先到先得、照片暂存后开工不重传、名额空出后队首自动开工并完成出图', async () => {
  const f = fixture();
  const loginRes = await f.request('/admin/login', null, { passcode: 'fixture-admin-audit-key-123456' });
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  await f.request('/admin/ai-concurrency', null, { maxConcurrent: 1 }, cookie);
  const first = await f.service().create('q-owner-1', input('queue-req-01'));
  assert.notEqual(first.status, 'queued');
  const second = await f.service().create('q-owner-2', input('queue-req-02'));
  const third = await f.service().create('q-owner-3', input('queue-req-03'));
  assert.equal(second.status, 'queued');
  assert.equal(third.status, 'queued');
  assert.equal(second.queue.position, 1);
  assert.equal(third.queue.position, 2);
  assert.equal(third.queue.ahead, 1);
  // 排队期间轮询不开工、不上传云端
  const uploadsBefore = f.calls.filter(call => call.path === '/api/v1/cloud/files').length;
  const stillQueued = await f.service().advance('q-owner-3', third.jobId);
  assert.equal(stillQueued.status, 'queued');
  assert.equal(stillQueued.queue.position, 2);
  assert.equal(f.calls.filter(call => call.path === '/api/v1/cloud/files').length, uploadsBefore);
  // 同一用户排队中不能重复提交新任务
  await assert.rejects(f.service().create('q-owner-3', input('queue-req-03b')), error => error.code === 'image_busy');
  // 第一位完成后，队首（第二位）自动开工；第三位仍排队且排位前移
  await finish(f, 'q-owner-1', first);
  const secondRun = await f.service().advance('q-owner-2', second.jobId);
  assert.notEqual(secondRun.status, 'queued');
  const thirdNow = await f.service().advance('q-owner-3', third.jobId);
  assert.equal(thirdNow.status, 'queued');
  assert.equal(thirdNow.queue.position, 1);
  const secondDone = await finish(f, 'q-owner-2', secondRun);
  assert.equal(secondDone.status, 'ready');
  // 排队任务取消后释放排位，且照片暂存被清理不影响后续
  const cancelled = await f.service().cancel('q-owner-3', third.jobId);
  assert.equal(cancelled.status, 'failed');
});

test('排队超时自动结束并给出可重新排队的友好提示；切走页面的排队者不堵塞队首、回来保留排位', async () => {
  const f = fixture();
  const loginRes = await f.request('/admin/login', null, { passcode: 'fixture-admin-audit-key-123456' });
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  await f.request('/admin/ai-concurrency', null, { maxConcurrent: 1 }, cookie);
  const running = await f.service().create('s-owner-1', input('stale-req-01'));
  const away = await f.service().create('s-owner-2', input('stale-req-02'));
  f.advanceTime(1000);
  const present = await f.service().create('s-owner-3', input('stale-req-03'));
  assert.equal(present.queue.position, 2);
  // s-owner-2 切走页面或断网超过 120 秒（模拟 135 秒断网）不再占队首，s-owner-3 成为第 1 位
  f.advanceTime(135_000);
  const presentNow = await f.service().advance('s-owner-3', present.jobId);
  assert.equal(presentNow.queue.position, 1);
  // s-owner-2 断网 135 秒后回来仍按原入队时间恢复到队首第 1 位
  const awayBack = await f.service().advance('s-owner-2', away.jobId);
  assert.equal(awayBack.status, 'queued');
  assert.equal(awayBack.queue.position, 1);
  assert.ok(running.jobId);
  // 排队超过 25 分钟自动结束，并提示可重新排队
  f.advanceTime(25 * 60_000);
  const expired = await f.service().advance('s-owner-3', present.jobId);
  assert.equal(expired.status, 'failed');
  assert.match(expired.error, /重新排队/);
});


test('上游持续限流时：并发放行数自动收缩、任务回队不失败；恢复后逐张成功并逐步放大放行数', async () => {
  const db = memoryDatabase(), files = new Map();
  let now = 1800000000000, throttle = true, sessionSeq = 0;
  const dispatched = new Map();
  const storage = {
    async upload(p, bytes, { contentType }) { files.set(p, { bytes, contentType }); },
    async download(p) { const f = files.get(p); return new Response(f?.bytes, { status: f ? 200 : 404, headers: { 'content-type': f?.contentType || 'image/png' } }); }
  };
  const cloud = {
    configured: () => true,
    setup: async () => ({ agent: { type: 'agent', id: 'agent_fixture', version: 1 }, environment_id: 'env_fixture' }),
    async request(path, options = {}) {
      if (options.method === 'DELETE') return null;
      if (path === '/api/v1/cloud/files') return { id: 'file_ref' };
      if (path === '/api/v1/cloud/sessions') return { id: 'sess_t' + (++sessionSeq) };
      const sid = path.split('/')[5];
      if (options.method === 'POST' && path.endsWith('/events')) { dispatched.set(sid, throttle); return { data: [] }; }
      if (path.includes('/events?')) {
        return dispatched.get(sid)
          ? { data: [{ id: 'x1', type: 'agent.message', content: [{ type: 'text', text: 'ImageGen failed: HTTP 429 All backends failed' }] }, { id: 'x2', type: 'session.status_idle' }], last_id: 'x2', has_more: false }
          : { data: [{ id: 'y1', type: 'agent.tool_use', name: 'ImageGen' }, { id: 'y2', type: 'agent.artifact_delivered', file_id: 'file_ok', content_type: 'image/png' }, { id: 'y3', type: 'session.status_idle' }], last_id: 'y3', has_more: false };
      }
      throw new Error('unexpected ' + path);
    },
    async download() { return { bytes: Buffer.from(base64, 'base64'), mime: 'image/png', ext: 'png' }; }
  };
  const svc = () => createImageJobs({ repository: venueRepository(db, 'owner', () => now, { worldId: 'venue-images-v1' }), storage, cloud, clock: () => now });
  const owners = Array.from({ length: 10 }, (_, i) => 'thr-' + i);
  const jobs = new Map();
  for (const owner of owners) jobs.set(owner, await svc().create(owner, input('throttle-' + owner + '-xx')));
  const startLimit = (await svc().queueStatus()).effectiveConcurrent;
  // 限流期间轮询数轮：没有任何任务失败，放行数被收缩
  for (let round = 0; round < 6; round++) {
    now += 11_000;
    for (const owner of owners) jobs.set(owner, await svc().advance(owner, jobs.get(owner).jobId));
  }
  assert.equal([...jobs.values()].filter(job => job.status === 'failed').length, 0);
  const shrunk = await svc().queueStatus();
  assert.ok(shrunk.effectiveConcurrent < startLimit, `限流后放行数应收缩：${startLimit} -> ${shrunk.effectiveConcurrent}`);
  assert.ok(shrunk.throttleCount > 0);
  // 上游恢复：继续轮询直至全部出图
  throttle = false;
  for (let round = 0; round < 40 && [...jobs.values()].some(job => job.status !== 'ready'); round++) {
    now += 4_000;
    for (const owner of owners) if (jobs.get(owner).status !== 'ready') jobs.set(owner, await svc().advance(owner, jobs.get(owner).jobId));
  }
  assert.equal([...jobs.values()].filter(job => job.status === 'ready').length, 10);
  assert.ok((await svc().queueStatus()).effectiveConcurrent > shrunk.effectiveConcurrent);
});

test('Plan C 方案 2A 抠图兜底：默认关闭且未限流不可用；管理员开启后仅在 ImageGen 限流时可用，成片通过正常入场鉴权', async () => {
  const db = memoryDatabase(), files = new Map();
  const storage = {
    async upload(p, bytes, { contentType }) { files.set(p, { bytes, contentType }); },
    async download(p) { const f = files.get(p); return new Response(f?.bytes, { status: f ? 200 : 404, headers: { 'content-type': f?.contentType || 'image/png' } }); },
    async remove(p) { files.delete(p); }
  };
  let now = 1_700_000_000_000;
  let throttle = false;
  let seq = 0;
  const cloud = {
    configured: () => true,
    setup: async () => ({ agent: { type: 'agent', id: 'agent_c', version: 1 }, environment_id: 'env_c' }),
    async request(path, options = {}) {
      if (options.method === 'DELETE') return null;
      if (path === '/api/v1/cloud/files') return { id: 'file_ref' };
      if (path === '/api/v1/cloud/sessions') return { id: 'sess_c' + (++seq) };
      if (options.method === 'POST' && path.endsWith('/events')) return { data: [] };
      if (path.includes('/events?')) {
        return throttle
          ? { data: [{ id: 'e1', type: 'agent.message', content: [{ type: 'text', text: 'ImageGen failed: HTTP 429 Throttling.Concurrency' }] }, { id: 'e2', type: 'session.status_idle' }], last_id: 'e2', has_more: false }
          : { data: [{ id: 'e1', type: 'agent.tool_use', name: 'ImageGen' }], last_id: 'e1', has_more: false };
      }
      throw new Error('unexpected ' + path);
    },
    async download() { return { bytes: Buffer.from(base64, 'base64'), mime: 'image/png', ext: 'png' }; }
  };
  const svc = () => createImageJobs({ repository: venueRepository(db, 'owner', () => now, { worldId: 'venue-images-v1' }), storage, cloud, clock: () => now });
  const pngBytes = Uint8Array.from(Buffer.from(base64, 'base64'));

  // 1) 默认关闭
  assert.equal((await svc().queueStatus()).cutoutFallbackEnabled, false);
  const job1 = await svc().create('owner-c1', input('planc-req-0001'));
  await assert.rejects(
    svc().completeCutoutFallback('owner-c1', job1.jobId, { imageBytes: pngBytes, imageMime: 'image/png' }),
    err => err.code === 'cutout_fallback_disabled' && err.status === 403
  );

  // 2) 开启开关但当前未触发限流 -> 仍不可走兜底
  const toggled = await svc().setMaxConcurrent(undefined, undefined, true);
  assert.equal(toggled.cutoutFallbackEnabled, true);
  assert.equal((await svc().queueStatus()).cutoutFallbackEnabled, true);
  await assert.rejects(
    svc().completeCutoutFallback('owner-c1', job1.jobId, { imageBytes: pngBytes, imageMime: 'image/png' }),
    err => err.code === 'cutout_fallback_not_throttled' && err.status === 409
  );

  // 3) 上游触发 429 限流并回队 -> cutoutFallbackAvailable 为 true，允许保存方案 2A 成片并通过入场鉴权
  throttle = true;
  let stateJob = job1;
  for (let i = 0; i < 6 && stateJob.status !== 'queued'; i++) {
    now += 1000;
    stateJob = await svc().advance('owner-c1', job1.jobId);
  }
  assert.equal(stateJob.status, 'queued');
  assert.equal(stateJob.cutoutFallbackAvailable, true);

  const ready = await svc().completeCutoutFallback('owner-c1', job1.jobId, { imageBytes: pngBytes, imageMime: 'image/png' });
  assert.equal(ready.status, 'ready');
  assert.equal(ready.cutoutFallback, true);
  assert.ok(ready.spriteUrl.endsWith('.png'));
  await svc().authorize('owner-c1', { useAiSprite: true, aiSpriteUrl: ready.spriteUrl });

  // 4) 管理员关闭后立刻失效
  const off = await svc().setMaxConcurrent(undefined, undefined, false);
  assert.equal(off.cutoutFallbackEnabled, false);
  assert.equal((await svc().queueStatus()).cutoutFallbackEnabled, false);

  // 5) 管理员异常与限流日志记录了 429 回队和 Plan C 兜底，支持筛选和清空，且自动脱敏 Bearer
  const allLogs = await svc().listErrorLogs({ level: 'all' });
  assert.ok(allLogs.counts.throttle >= 1, '应记录上游 429 限流回队日志');
  assert.ok(allLogs.counts.fallback >= 1, '应记录 Plan C 方案 2A 兜底日志');
  const onlyThrottle = await svc().listErrorLogs({ level: 'throttle' });
  assert.equal(onlyThrottle.items.length, allLogs.counts.throttle);
  assert.ok(onlyThrottle.items.every(item => item.level === 'throttle'));
  await svc().clearErrorLogs();
  assert.equal((await svc().listErrorLogs()).total, 0);
});

test('管理员生图日志接口受鉴权保护，未登录一律 401，登录后可查限流/拦截/报错日志并清空', async () => {
  const f = fixture();
  assert.equal((await f.request('/admin/ai-logs', null)).status, 401);
  assert.equal((await f.request('/admin/ai-logs/clear', null, {})).status, 401);
  const loginRes = await f.request('/admin/login', null, { passcode: 'fixture-admin-audit-key-123456' });
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  const emptyRes = await f.request('/admin/ai-logs', null, undefined, cookie);
  assert.equal(emptyRes.status, 200);
  const emptyJson = await emptyRes.json();
  assert.equal(emptyJson.ok, true);
  assert.equal(emptyJson.total, 0);
  const clearRes = await f.request('/admin/ai-logs/clear', null, {}, cookie);
  assert.equal(clearRes.status, 200);
});

test('running 任务超过 5 分钟返回时优先拉取最终云端事件：已出图则正常交付，真卡死才判 job_timeout', async () => {
  const db = memoryDatabase(), files = new Map();
  const storage = {
    async upload(p, bytes, { contentType }) { files.set(p, { bytes, contentType }); },
    async download(p) { const f = files.get(p); return new Response(f?.bytes, { status: f ? 200 : 404, headers: { 'content-type': f?.contentType || 'image/png' } }); },
    async remove(p) { files.delete(p); }
  };
  let now = 1_700_000_000_000;
  let seq = 0;
  const readySessions = new Set();
  const deleted = [];
  const cloud = {
    configured: () => true,
    setup: async () => ({ agent: { type: 'agent', id: 'agent_t', version: 1 }, environment_id: 'env_t' }),
    async request(path, options = {}) {
      if (options.method === 'DELETE') { deleted.push(path); return null; }
      if (path === '/api/v1/cloud/files') return { id: 'file_ref_' + (++seq) };
      if (path === '/api/v1/cloud/sessions') return { id: 'sess_t' + (++seq) };
      if (options.method === 'POST' && path.endsWith('/events')) return { data: [] };
      if (path.includes('/events?')) {
        const sid = path.match(/sessions\/(sess_[^/]+)/)?.[1];
        if (readySessions.has(sid)) {
          return {
            data: [
              { id: 'e1', type: 'agent.tool_use', name: 'ImageGen' },
              { id: 'e2', type: 'agent.artifact_delivered', file_id: 'file_art_late', content_type: 'image/png' },
              { id: 'e3', type: 'session.status_idle' }
            ],
            last_id: 'e3', has_more: false
          };
        }
        return { data: [{ id: 'e1', type: 'agent.tool_use', name: 'ImageGen' }], last_id: 'e1', has_more: false };
      }
      throw new Error('unexpected ' + path);
    },
    async download() { return { bytes: Buffer.from(base64, 'base64'), mime: 'image/png', ext: 'png' }; }
  };
  const svc = () => createImageJobs({ repository: venueRepository(db, 'owner', () => now, { worldId: 'venue-images-v1' }), storage, cloud, clock: () => now });

  const jobDoc = jobId => db.rows.get('imgjob-' + jobId)?.state?.job || db.rows.get('venue-images-v1').state.ai.jobs[jobId];
  const phaseOf = jobId => jobDoc(jobId)?.phase;

  // 场景 A：用户发完生图后切后台 10 分钟，期间云端已出图 -> 返回后仍成功交付成片，不误报 5min 超时
  let j1 = await svc().create('owner-late-ok', input('late-ok-req-0001'));
  for (let i = 0; i < 4 && phaseOf(j1.jobId) !== 'running'; i++) { now += 500; j1 = await svc().advance('owner-late-ok', j1.jobId); }
  assert.equal(phaseOf(j1.jobId), 'running');
  const sess1 = jobDoc(j1.jobId).sessionId;
  readySessions.add(sess1);
  now += 10 * 60_000; // 模拟锁屏 10 分钟后返回
  j1 = await svc().advance('owner-late-ok', j1.jobId);
  assert.equal(phaseOf(j1.jobId), 'artifact_ready');
  j1 = await svc().advance('owner-late-ok', j1.jobId);
  assert.equal(j1.status, 'ready');
  assert.ok(j1.spriteUrl.endsWith('.png'));
  assert.equal((await svc().listErrorLogs({ level: 'error' })).total, 0);

  // 场景 B：云端确实 9 分钟都没交付产物 -> 查完最终事件后正常清理并记录 job_timeout
  let j2 = await svc().create('owner-late-stuck', input('late-stuck-req-0001'));
  for (let i = 0; i < 4 && phaseOf(j2.jobId) !== 'running'; i++) { now += 500; j2 = await svc().advance('owner-late-stuck', j2.jobId); }
  assert.equal(phaseOf(j2.jobId), 'running');
  now += 9 * 60_000;
  j2 = await svc().advance('owner-late-stuck', j2.jobId);
  assert.equal(j2.status, 'failed');
  const logs = await svc().listErrorLogs({ level: 'error' });
  assert.equal(logs.total, 1);
  assert.equal(logs.items[0].code, 'job_timeout');
  assert.ok(deleted.some(p => p.includes('/sessions/')));
});

test('高并发异常自愈：initializing 建单重试、creating_session/sending 未落地确认后自动回退重试而非卡死 5 分钟', async () => {
  const db = memoryDatabase(), files = new Map();
  const storage = {
    async upload(p, bytes, { contentType }) { files.set(p, { bytes, contentType }); },
    async download(p) { const f = files.get(p); return new Response(f?.bytes, { status: f ? 200 : 404, headers: { 'content-type': f?.contentType || 'image/png' } }); },
    async remove(p) { files.delete(p); }
  };
  let now = 1_700_000_000_000;
  let failSessionOnce = true;
  let failSendOnce = true;
  let sessions = [];
  let events = [];
  const cloud = {
    configured: () => true,
    setup: async () => ({ agent: { type: 'agent', id: 'agent_r', version: 1 }, environment_id: 'env_r' }),
    async request(path, options = {}) {
      if (options.method === 'DELETE') return null;
      if (path === '/api/v1/cloud/files') return { id: 'file_ref_r' };
      if (path === '/api/v1/cloud/sessions') {
        if (failSessionOnce) { failSessionOnce = false; throw Object.assign(new Error('net'), { outcome: 'unknown', status: 503 }); }
        const s = { id: 'sess_r1', metadata: options.body.metadata };
        sessions.push(s);
        return s;
      }
      if (path.startsWith('/api/v1/cloud/sessions?')) return { data: sessions, has_more: false };
      if (options.method === 'POST' && path.endsWith('/events')) {
        if (failSendOnce) { failSendOnce = false; throw Object.assign(new Error('net'), { outcome: 'unknown', status: 503 }); }
        events = [
          { id: 'e1', type: 'user.message' },
          { id: 'e2', type: 'agent.tool_use', name: 'ImageGen' },
          { id: 'e3', type: 'agent.artifact_delivered', file_id: 'file_art_r', content_type: 'image/png' },
          { id: 'e4', type: 'session.status_idle' }
        ];
        return { data: [events[0]] };
      }
      if (path.includes('/events?')) return { data: events, last_id: events.at(-1)?.id, has_more: false };
      throw new Error('unexpected ' + path);
    },
    async download() { return { bytes: Buffer.from(base64, 'base64'), mime: 'image/png', ext: 'png' }; }
  };
  const svc = () => createImageJobs({ repository: venueRepository(db, 'owner', () => now, { worldId: 'venue-images-v1' }), storage, cloud, clock: () => now });

  // 1) creating_session 失败且云端实际 0 个会话 -> 对账后自动退回 uploaded 并重试成功；
  // 2) sending 失败且云端实际 0 条事件 -> 连续 2 次确认空后自动退回 session_created 并重发成功。
  let j = await svc().create('owner-rec-1', input('rec-req-0001'));
  for (let i = 0; i < 12 && j.status !== 'ready'; i++) {
    now += 1000;
    j = await svc().advance('owner-rec-1', j.jobId);
  }
  assert.equal(j.status, 'ready');
  assert.equal(sessions.length, 1);

  // 3) initializing 状态卡住（例如首请求中途断开）-> 同一 requestId 重试建单可直接接手并完成
  const stuckId = 'img_00000000000000000000000000000001';
  const req2 = 'rec-init-0002';
  let j2 = await svc().create('owner-rec-2', input(req2));
  // 模拟首请求只写完 initializing 就断掉且 worker 租约已过
  const j2Doc = db.rows.get('imgjob-' + j2.jobId).state.job;
  j2Doc.phase = 'initializing';
  j2Doc.status = 'unknown';
  delete j2Doc.fileId;
  j2Doc.workerUntil = 0;
  db.rows.get('venue-images-v1').state.ai.jobs[j2.jobId].phase = 'initializing';
  db.rows.get('venue-images-v1').state.ai.jobs[j2.jobId].status = 'unknown';
  // 客户端幂等重试建单应直接重新上传成功
  j2 = await svc().create('owner-rec-2', input(req2));
  assert.equal(db.rows.get('imgjob-' + j2.jobId).state.job.phase, 'uploaded');
  assert.ok(stuckId);
});

test('性能热路径：running 无新事件轮询与 queued 心跳期内轮询均为零 DB 写锁，成片交付时单次原子落库', async () => {
  const db = memoryDatabase(), files = new Map();
  const storage = {
    async upload(p, bytes, { contentType }) { files.set(p, { bytes, contentType }); },
    async download(p) { const f = files.get(p); return new Response(f?.bytes, { status: f ? 200 : 404, headers: { 'content-type': f?.contentType || 'image/png' } }); },
    async remove(p) { files.delete(p); }
  };
  let now = 1_700_000_000_000;
  let readyCloud = false;
  let seq = 0;
  const cloud = {
    configured: () => true,
    setup: async () => ({ agent: { type: 'agent', id: 'agent_perf', version: 1 }, environment_id: 'env_perf' }),
    async request(path, options = {}) {
      if (options.method === 'DELETE') return null;
      if (path === '/api/v1/cloud/files') return { id: 'file_p_' + (++seq) };
      if (path === '/api/v1/cloud/sessions') return { id: 'sess_p_' + (++seq) };
      if (options.method === 'POST' && path.endsWith('/events')) return { data: [] };
      if (path.includes('/events?')) {
        return readyCloud
          ? { data: [{ id: 'e1', type: 'agent.tool_use', name: 'ImageGen' }, { id: 'e2', type: 'agent.artifact_delivered', file_id: 'file_art_p', content_type: 'image/png' }, { id: 'e3', type: 'session.status_idle' }], last_id: 'e3', has_more: false }
          : { data: [], last_id: null, has_more: false };
      }
      throw new Error('unexpected ' + path);
    },
    async download() { return { bytes: Buffer.from(base64, 'base64'), mime: 'image/png', ext: 'png' }; }
  };
  const repo = venueRepository(db, 'owner', () => now, { worldId: 'venue-images-v1' });
  const svc = createImageJobs({ repository: repo, storage, cloud, clock: () => now });
  await svc.setMaxConcurrent(1, 100);

  // 任务 1 进入 running，任务 2 进入 queued
  let j1 = await svc.create('perf-1', input('perf-req-0001'));
  for (let i = 0; i < 3 && db.rows.get('venue-images-v1').state.ai.jobs[j1.jobId].phase !== 'running'; i++) {
    now += 500;
    j1 = await svc.advance('perf-1', j1.jobId);
  }
  const j2 = await svc.create('perf-2', input('perf-req-0002'));
  assert.equal(j2.status, 'queued');

  // 连续 5 次无事件 running 轮询 + 5 次心跳期（<20s）内 queued 轮询：DB version 必须零增长！
  const verBefore = db.rows.get('venue-images-v1').version;
  for (let k = 0; k < 5; k++) {
    now += 3000;
    const r1 = await svc.advance('perf-1', j1.jobId);
    const r2 = await svc.advance('perf-2', j2.jobId);
    assert.equal(r1.status, 'running');
    assert.equal(r2.status, 'queued');
  }
  assert.equal(db.rows.get('venue-images-v1').version, verBefore, '无状态变更的 running 与 queued 轮询不应触发任何 DB 写锁');

  // 云端成片交付：立即落库完成并自动放行队首任务 2
  readyCloud = true;
  j1 = await svc.advance('perf-1', j1.jobId);
  j1 = await svc.advance('perf-1', j1.jobId);
  assert.equal(j1.status, 'ready');
  const promoted = await svc.advance('perf-2', j2.jobId);
  assert.notEqual(promoted.status, 'queued');
});

test('优化方案步骤 2/3 与排队补传自愈：has_more 跨页拉取、session_created 零写错峰闸门、queued 缺图重试自愈', async () => {
  const db = memoryDatabase(), files = new Map();
  const storage = {
    async upload(p, bytes, { contentType }) { files.set(p, { bytes, contentType }); },
    async download(p) { const f = files.get(p); return new Response(f?.bytes, { status: f ? 200 : 404, headers: { 'content-type': f?.contentType || 'image/png' } }); },
    async remove(p) { files.delete(p); }
  };
  let now = 1_700_000_000_000;
  let seq = 0;
  let sendCount = 0;
  const cloud = {
    configured: () => true,
    setup: async () => ({ agent: { type: 'agent', id: 'agent_p23', version: 1 }, environment_id: 'env_p23' }),
    async request(path, options = {}) {
      if (options.method === 'DELETE') return null;
      if (path === '/api/v1/cloud/files') return { id: 'file_p23_' + (++seq) };
      if (path === '/api/v1/cloud/sessions') return { id: 'sess_p23_' + (++seq) };
      if (options.method === 'POST' && path.endsWith('/events')) { sendCount++; return { data: [] }; }
      if (path.includes('/events?')) {
        // 第 1 页（无 after_id）：满页无业务变化且 has_more=true；第 2 页（after_id=e_p1）：交付成片！
        if (!path.includes('after_id=e_p1')) {
          return { data: [{ id: 'e_p1', type: 'user.message' }], last_id: 'e_p1', has_more: true };
        }
        return {
          data: [
            { id: 'e_p2', type: 'agent.tool_use', name: 'ImageGen' },
            { id: 'e_p3', type: 'agent.artifact_delivered', file_id: 'file_art_p2', content_type: 'image/png' },
            { id: 'e_p4', type: 'session.status_idle' }
          ],
          last_id: 'e_p4', has_more: false
        };
      }
      throw new Error('unexpected ' + path);
    },
    async download() { return { bytes: Buffer.from(base64, 'base64'), mime: 'image/png', ext: 'png' }; }
  };
  const repo = venueRepository(db, 'owner', () => now, { worldId: 'venue-images-v1' });
  const svc = createImageJobs({ repository: repo, storage, cloud, clock: () => now });
  await svc.setMaxConcurrent(3, 500);

  // 1) session_created 错峰被挡时不写 DB，单事务放行只下发一次
  let j1 = await svc.create('g1', input('p23-req-0001'));
  let j2 = await svc.create('g2', input('p23-req-0002'));
  let j3 = await svc.create('g3', input('p23-req-0003'));
  j1 = await svc.advance('g1', j1.jobId); // session_created
  j2 = await svc.advance('g2', j2.jobId); // session_created
  j3 = await svc.advance('g3', j3.jobId); // session_created
  j1 = await svc.advance('g1', j1.jobId); // sending -> running (sets nextSendAt = now + 500)
  now += 500;
  j2 = await svc.advance('g2', j2.jobId); // sending -> running (sets nextSendAt = now + 500)
  const verBeforeBlock = db.rows.get('venue-images-v1').version;
  const blocked = await svc.advance('g3', j3.jobId);
  assert.equal(db.rows.get('venue-images-v1').version, verBeforeBlock, 'session_created 被错峰挡住时不应写入 DB');
  assert.ok(blocked.pollAfterMs >= 300);

  // 2) pollRunningLockFree 跨页翻页：第 1 页 has_more=true，第 2 页直接拿到 artifact_ready -> ready
  j1 = await svc.advance('g1', j1.jobId);
  assert.equal(db.rows.get('imgjob-' + j1.jobId).state.job.phase, 'artifact_ready');
  j1 = await svc.advance('g1', j1.jobId);
  assert.equal(j1.status, 'ready');

  // 3) queued 任务 photoStored=false 时，客户端幂等重试建单自动补传并置位 photoStored=true
  await svc.setMaxConcurrent(1, 500);
  const reqQ = 'p23-queued-recover-01';
  let jq = await svc.create('gq', input(reqQ));
  assert.equal(jq.status, 'queued');
  db.rows.get('venue-images-v1').state.ai.jobs[jq.jobId].photoStored = false;
  jq = await svc.create('gq', input(reqQ));
  assert.equal(db.rows.get('venue-images-v1').state.ai.jobs[jq.jobId].photoStored, true);
  assert.ok(sendCount >= 2);
});

test('并发上限支持 1-1000；reconcileCreated 在 has_more=true 时命中即恢复且 2 次未命中安全回退', async () => {
  const db = memoryDatabase(), files = new Map();
  const storage = {
    async upload(p, bytes, { contentType }) { files.set(p, { bytes, contentType }); },
    async download(p) { const f = files.get(p); return new Response(f?.bytes, { status: f ? 200 : 404, headers: { 'content-type': f?.contentType || 'image/png' } }); },
    async remove(p) { files.delete(p); }
  };
  let now = 1_700_000_000_000;
  let seq = 0;
  let listMode = 'hit';
  let createdSessionMeta = null;
  const cloud = {
    configured: () => true,
    setup: async () => ({ agent: { type: 'agent', id: 'agent_r500', version: 1 }, environment_id: 'env_r500' }),
    async request(path, options = {}) {
      if (options.method === 'DELETE') return null;
      if (path === '/api/v1/cloud/files') return { id: 'file_r500_' + (++seq) };
      if (path === '/api/v1/cloud/sessions') {
        createdSessionMeta = options.body?.metadata || null;
        throw Object.assign(new Error('net_timeout'), { outcome: 'unknown', status: 503 });
      }
      if (path.startsWith('/api/v1/cloud/sessions?')) {
        if (listMode === 'hit') {
          return {
            data: [{ id: 'sess_recovered_1', metadata: createdSessionMeta }],
            has_more: true,
            next_page: 'p2'
          };
        }
        return { data: [], has_more: true, next_page: 'p_' + (++seq) };
      }
      throw new Error('unexpected ' + path);
    },
    async download() { return { bytes: Buffer.from(base64, 'base64'), mime: 'image/png', ext: 'png' }; }
  };
  const repo = venueRepository(db, 'owner', () => now, { worldId: 'venue-images-v1' });
  const svc = createImageJobs({ repository: repo, storage, cloud, clock: () => now });

  // 1) 并发上限支持调至 1000，超过 1000 拒绝越界
  assert.equal((await svc.setMaxConcurrent(1000)).maxConcurrent, 1000);
  await assert.rejects(svc.setMaxConcurrent(1001), err => err.code === 'invalid_input' && err.status === 400);

  // 2) has_more=true 时首屏命中目标会话立即恢复，不因翻页未尽而卡死
  let j1 = await svc.create('r1', input('r500-hit-0001'));
  j1 = await svc.advance('r1', j1.jobId);
  assert.equal(j1.status, 'unknown');
  j1 = await svc.advance('r1', j1.jobId);
  assert.equal(j1.status, 'running');
  assert.equal(db.rows.get('imgjob-' + j1.jobId).state.job.sessionId, 'sess_recovered_1');
  assert.equal(db.rows.get('imgjob-' + j1.jobId).state.job.phase, 'session_created');

  // 3) has_more=true 且 5 页均未命中时，连续 2 次对账后安全回退到 uploaded 重试
  listMode = 'miss';
  let j2 = await svc.create('r2', input('r500-miss-0002'));
  j2 = await svc.advance('r2', j2.jobId);
  assert.equal(j2.status, 'unknown');
  j2 = await svc.advance('r2', j2.jobId); // miss 1
  assert.equal(j2.status, 'unknown');
  j2 = await svc.advance('r2', j2.jobId); // miss 2 -> rollback to uploaded
  assert.equal(j2.status, 'running');
  assert.equal(db.rows.get('imgjob-' + j2.jobId).state.job.phase, 'uploaded');
});

test('超时自动整流程重试：running 超过 4 分钟无成片自动清旧会话重建并成功交付，无需用户重选照片', async () => {
  const db = memoryDatabase(), files = new Map();
  const storage = {
    async upload(p, bytes, { contentType }) { files.set(p, { bytes, contentType }); },
    async download(p) { const f = files.get(p); return new Response(f?.bytes, { status: f ? 200 : 404, headers: { 'content-type': f?.contentType || 'image/png' } }); },
    async remove(p) { files.delete(p); }
  };
  let now = 1_700_000_000_000;
  let seq = 0;
  const deleted = [];
  const cloud = {
    configured: () => true,
    setup: async () => ({ agent: { type: 'agent', id: 'agent_ar', version: 1 }, environment_id: 'env_ar' }),
    async request(path, options = {}) {
      if (options.method === 'DELETE') { deleted.push(path); return null; }
      if (path === '/api/v1/cloud/files') return { id: 'file_ar_' + (++seq) };
      if (path === '/api/v1/cloud/sessions') return { id: 'sess_ar_' + (++seq) };
      if (options.method === 'POST' && path.endsWith('/events')) return { data: [] };
      if (path.includes('/events?')) {
        // 第一个会话一直空跑不出图；自动整流程重试建出的第二个会话正常交付成片
        if (path.includes('sess_ar_2')) {
          return { data: [{ id: 'e1', type: 'agent.tool_use', name: 'ImageGen' }], last_id: 'e1', has_more: false };
        }
        return {
          data: [
            { id: 'e1', type: 'agent.tool_use', name: 'ImageGen' },
            { id: 'e2', type: 'agent.artifact_delivered', file_id: 'file_art_ar', content_type: 'image/png' },
            { id: 'e3', type: 'session.status_idle' }
          ],
          last_id: 'e3', has_more: false
        };
      }
      throw new Error('unexpected ' + path);
    },
    async download() { return { bytes: Buffer.from(base64, 'base64'), mime: 'image/png', ext: 'png' }; }
  };
  const repo = venueRepository(db, 'owner', () => now, { worldId: 'venue-images-v1' });
  const svc = createImageJobs({ repository: repo, storage, cloud, clock: () => now });

  let job = await svc.create('ar-owner', input('auto-retry-req-01'));
  job = await svc.advance('ar-owner', job.jobId); // uploaded -> session_created (sess_ar_2)
  job = await svc.advance('ar-owner', job.jobId); // sending -> running
  assert.equal(db.rows.get('imgjob-' + job.jobId).state.job.phase, 'running');

  // 推进 4 分 10 秒：未达 8 分钟终态，触发自动整流程重试（删除旧会话、退回 uploaded 重建新会话）
  now += 250_000;
  job = await svc.advance('ar-owner', job.jobId);
  assert.equal(job.status, 'running');
  assert.equal(job.autoRetries, 1);
  assert.equal(db.rows.get('imgjob-' + job.jobId).state.job.phase, 'uploaded');
  assert.ok(deleted.some(p => p.includes('/sessions/sess_ar_2')));

  // 新会话无缝走完并成功交付成片
  for (let i = 0; i < 6 && job.status !== 'ready'; i++) {
    now += 500;
    job = await svc.advance('ar-owner', job.jobId);
  }
  assert.equal(job.status, 'ready');
  assert.ok(job.spriteUrl.endsWith('.png'));
});

test('分片拆行核心不变量：独立行零争用、占名额后进程退出恢复、云端已收响应丢失仅发一次、重复完成幂等与旧任务兼容', async () => {
  const db = memoryDatabase(), files = new Map();
  const storage = {
    async upload(p, bytes, { contentType }) { files.set(p, { bytes, contentType }); },
    async download(p) { const f = files.get(p); return new Response(f?.bytes, { status: f ? 200 : 404, headers: { 'content-type': f?.contentType || 'image/png' } }); },
    async remove(p) { files.delete(p); }
  };
  let now = 1_700_000_000_000;
  let seq = 0;
  let loseSendOnce = false;
  const sentBySession = new Map();
  const cloud = {
    configured: () => true,
    setup: async () => ({ agent: { type: 'agent', id: 'agent_sh', version: 1 }, environment_id: 'env_sh' }),
    async request(path, options = {}) {
      if (options.method === 'DELETE') return null;
      if (path === '/api/v1/cloud/files') return { id: 'file_sh_' + (++seq) };
      if (path === '/api/v1/cloud/sessions') return { id: 'sess_sh_' + (++seq) };
      if (options.method === 'POST' && path.endsWith('/events')) {
        const sid = path.split('/')[5];
        sentBySession.set(sid, (sentBySession.get(sid) || 0) + 1);
        if (loseSendOnce) {
          loseSendOnce = false;
          throw Object.assign(new Error('response_lost'), { outcome: 'unknown', status: 503 });
        }
        return { data: [] };
      }
      if (path.includes('/events?')) {
        return {
          data: [
            { id: 'e1', type: 'user.message' },
            { id: 'e2', type: 'agent.tool_use', name: 'ImageGen' },
            { id: 'e3', type: 'agent.artifact_delivered', file_id: 'file_art_sh', content_type: 'image/png' },
            { id: 'e4', type: 'session.status_idle' }
          ],
          last_id: 'e4', has_more: false
        };
      }
      throw new Error('unexpected ' + path);
    },
    async download() { return { bytes: Buffer.from(base64, 'base64'), mime: 'image/png', ext: 'png' }; }
  };
  const makeSvc = () => {
    const repo = venueRepository(db, 'owner', () => now, { worldId: 'venue-images-v1' });
    return { repo, svc: createImageJobs({ repository: repo, storage, cloud, clock: () => now }) };
  };
  const { svc } = makeSvc();
  await svc.setMaxConcurrent(40, 150);

  // 1) 单个任务从 uploaded -> session_created -> sending -> running -> artifact_ready 期间全局行零写入
  let j1 = await svc.create('sh-1', input('sh-req-0001'));
  const verAfterCreate = db.rows.get('venue-images-v1').version;
  j1 = await svc.advance('sh-1', j1.jobId); // uploaded -> session_created (独立行)
  j1 = await svc.advance('sh-1', j1.jobId); // session_created -> running (单人无并发竞争，独立行)
  j1 = await svc.advance('sh-1', j1.jobId); // running -> artifact_ready (独立行)
  assert.equal(db.rows.get('venue-images-v1').version, verAfterCreate, '在途阶段推进不得写入全局协调行');
  assert.ok(j1.stageTimings?.uploadedAt && j1.stageTimings?.creatingSessionAt && j1.stageTimings?.sessionCreatedAt && j1.stageTimings?.sentAt);
  j1 = await svc.advance('sh-1', j1.jobId); // artifact_ready -> ready (同步释放全局名额)
  assert.equal(j1.status, 'ready');
  assert.equal(db.rows.get('venue-images-v1').version, verAfterCreate + 1, '终态仅同步写一次全局协调行');

  // 2) 32 个独立实例并行推进 32 个分片任务的 uploaded -> session_created：全局行 0 冲突、独立行 32/32 零 miss 全部成功
  const batch = [];
  for (let i = 0; i < 32; i++) {
    const { svc: inst } = makeSvc();
    batch.push({ owner: `p32-${i}`, job: await inst.create(`p32-${i}`, input(`p32-req-${i}`)) });
  }
  const verBefore32 = db.rows.get('venue-images-v1').version;
  const results32 = await Promise.all(batch.map(async item => {
    const { repo, svc: inst } = makeSvc();
    const res = await inst.advance(item.owner, item.job.jobId);
    return { res, metrics: repo.getCasMetrics() };
  }));
  assert.equal(db.rows.get('venue-images-v1').version, verBefore32, '32 路并行 uploaded->session_created 不得写全局行');
  assert.equal(results32.every(r => r.metrics.rowCasMisses === 0 && r.res.status === 'running'), true);

  // 3) 场景 A：占到名额后进程退出（尚未写入 imgjob-<id> 行）-> 下次轮询自动物化并可回收名额
  const crashedId = 'img_' + 'c'.repeat(32);
  const crashedRow = db.rows.get('venue-images-v1');
  crashedRow.state.ai.jobs[crashedId] = {
    id: crashedId, owner: 'crash-owner', fingerprint: 'fp', style: 'human-pixel',
    sharded: true, slotEpoch: 1, slotToken: 'slot_1_deadbeef',
    status: 'running', phase: 'uploaded', fileId: 'file_crash_1',
    binding: { agent: { type: 'agent', id: 'agent_sh', version: 1 }, environment_id: 'env_sh' },
    createdAt: now, startedAt: now, worker: 'dead-worker', workerUntil: now - 1
  };
  const recovered = await svc.advance('crash-owner', crashedId);
  assert.equal(recovered.status, 'running');
  assert.ok(db.rows.get('imgjob-' + crashedId)?.state?.job?.sessionId, '缺失独立行时自动物化并继续推进');

  // 4) 场景 B：云端已接收指令但响应丢失 -> 仅发一次云端指令，从云端事件恢复并完成
  loseSendOnce = true;
  let jLost = await svc.create('lost-owner', input('lost-send-req-01'));
  jLost = await svc.advance('lost-owner', jLost.jobId); // uploaded -> session_created
  const lostSid = db.rows.get('imgjob-' + jLost.jobId).state.job.sessionId;
  jLost = await svc.advance('lost-owner', jLost.jobId); // sending 抛 unknown
  assert.equal(jLost.status, 'unknown');
  for (let i = 0; i < 4 && jLost.status !== 'ready'; i++) {
    now += 500;
    jLost = await svc.advance('lost-owner', jLost.jobId);
  }
  assert.equal(jLost.status, 'ready');
  assert.equal(sentBySession.get(lostSid), 1, '响应丢失恢复时云端指令严格只发一次');

  // 5) 场景 C：重复完成幂等（独立行已 ready 但全局同步前进程退出，多次 advance 幂等释放名额不重复计数）
  const dupId = 'img_' + 'd'.repeat(32);
  db.rows.get('venue-images-v1').state.ai.jobs[dupId] = {
    id: dupId, owner: 'dup-owner', fingerprint: 'fp', style: 'human-pixel',
    sharded: true, slotEpoch: 1, slotToken: 'slot_1_dup',
    status: 'running', phase: 'storing', createdAt: now, startedAt: now
  };
  db.rows.set('imgjob-' + dupId, {
    id: 'imgjob-' + dupId, version: 1,
    state: {
      owner: 'owner', schema: 1,
      job: {
        id: dupId, owner: 'dup-owner', fingerprint: 'fp', style: 'human-pixel',
        sharded: true, slotEpoch: 1, slotToken: 'slot_1_dup',
        status: 'ready', phase: 'ready', spriteUrl: `/functions/v1/app/venue/generated/${dupId}.png`,
        path: `venue-ai/${dupId}.png`, mime: 'image/png', bytes: 68, createdAt: now, completedAt: now
      }
    }
  });
  const dup1 = await svc.advance('dup-owner', dupId);
  const verAfterDup1 = db.rows.get('venue-images-v1').version;
  const dup2 = await svc.advance('dup-owner', dupId);
  assert.equal(dup1.status, 'ready');
  assert.equal(dup2.status, 'ready');
  assert.equal(db.rows.get('venue-images-v1').version, verAfterDup1, '重复完成严格幂等，不重复写全局行');

  // 6) 场景 D：旧版未分片任务（!sharded）按原路径完整收尾
  const legacyId = 'img_' + 'e'.repeat(32);
  db.rows.get('venue-images-v1').state.ai.jobs[legacyId] = {
    id: legacyId, owner: 'legacy-owner', fingerprint: 'fp', style: 'human-pixel',
    status: 'running', phase: 'uploaded', fileId: 'file_legacy_1',
    binding: { agent: { type: 'agent', id: 'agent_sh', version: 1 }, environment_id: 'env_sh' },
    createdAt: now, startedAt: now, workerUntil: 0
  };
  let jLegacy = await svc.advance('legacy-owner', legacyId);
  for (let i = 0; i < 6 && jLegacy.status !== 'ready'; i++) {
    now += 500;
    jLegacy = await svc.advance('legacy-owner', legacyId);
  }
  assert.equal(jLegacy.status, 'ready');
  assert.equal(db.rows.has('imgjob-' + legacyId), false, '旧任务不建分片行，沿原路径收尾');

  // 7) 排队后排 75s 心跳节流 + 事务内二次检查不重复写全局行
  await svc.setMaxConcurrent(1, 150);
  await svc.create('q-act', input('q-hb-act'));
  const qJob = await svc.create('q-wait', input('q-hb-wait'));
  assert.equal(qJob.status, 'queued');
  const verQ0 = db.rows.get('venue-images-v1').version;
  now += 30_000;
  await svc.advance('q-wait', qJob.jobId);
  assert.equal(db.rows.get('venue-images-v1').version, verQ0, '排队心跳未满周期时零写入全局行');
});

test('上游 ImageGen 传输超时自动保位回队，且 REJECTED_SUBJECT: none 不误判为审核拦截', async () => {
  const db = memoryDatabase(), files = new Map();
  const storage = {
    async upload(p, bytes, { contentType }) { files.set(p, { bytes, contentType }); },
    async download(p) { const f = files.get(p); return new Response(f?.bytes, { status: f ? 200 : 404, headers: { 'content-type': f?.contentType || 'image/png' } }); },
    async remove(p) { files.delete(p); }
  };
  let now = 1_700_000_000_000;
  let seq = 0;
  let eventRound = 0;
  const cloud = {
    configured: () => true,
    setup: async () => ({ agent: { type: 'agent', id: 'agent_tt', version: 1 }, environment_id: 'env_tt' }),
    async request(path, options = {}) {
      if (options.method === 'DELETE') return null;
      if (path === '/api/v1/cloud/files') return { id: 'file_tt_' + (++seq) };
      if (path === '/api/v1/cloud/sessions') return { id: 'sess_tt_' + (++seq) };
      if (options.method === 'POST' && path.endsWith('/events')) return { data: [] };
      if (path.includes('/events?')) {
        eventRound++;
        if (eventRound === 1) {
          return {
            data: [
              { id: 'e1', type: 'agent.message', content: [{ type: 'text', text: 'REJECTED_SUBJECT: none — image generation failed twice with a transport timeout (Client.Timeout exceeded while awaiting headers).' }] },
              { id: 'e2', type: 'session.status_idle' }
            ],
            last_id: 'e2', has_more: false
          };
        }
        return {
          data: [
            { id: 'e3', type: 'agent.tool_use', name: 'ImageGen' },
            { id: 'e4', type: 'agent.artifact_delivered', file_id: 'file_art_tt', content_type: 'image/png' },
            { id: 'e5', type: 'session.status_idle' }
          ],
          last_id: 'e5', has_more: false
        };
      }
      throw new Error('unexpected ' + path);
    },
    async download() { return { bytes: Buffer.from(base64, 'base64'), mime: 'image/png', ext: 'png' }; }
  };
  const repo = venueRepository(db, 'owner', () => now, { worldId: 'venue-images-v1' });
  const svc = createImageJobs({ repository: repo, storage, cloud, clock: () => now });
  await svc.setMaxConcurrent(10, 150);

  let job = await svc.create('tt-owner', input('tt-req-0001'));
  job = await svc.advance('tt-owner', job.jobId); // session_created
  job = await svc.advance('tt-owner', job.jobId); // running
  job = await svc.advance('tt-owner', job.jobId); // 收到传输超时 + "REJECTED_SUBJECT: none" -> 保位回队，非失败、非审核拦截
  assert.equal(job.status, 'queued');
  assert.equal(job.rejectedByModeration, false);
  assert.equal(job.queue.requeued, 1);

  // 下一轮自动出队续跑成功出图
  for (let i = 0; i < 6 && job.status !== 'ready'; i++) {
    now += 1000;
    job = await svc.advance('tt-owner', job.jobId);
  }
  assert.equal(job.status, 'ready');
});

test('管理端日志分页获取与单人生图次数上限（默认 -1 无限，设置上限后拦截超额）', async () => {
  const f = fixture();
  const loginRes = await f.request('/admin/login', null, { passcode: 'fixture-admin-audit-key-123456' });
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];

  // 1) 默认单人生图上限为 -1（无限）
  const initSt = await (await f.request('/ai-avatar/status', null)).json();
  assert.equal(initSt.maxImagesPerGuest, -1);

  // 2) 配置单人上限为 1 张：第 1 张成功，第 2 张返回 429 image_guest_quota，取消/失败不计入，改回 -1 后可继续生成
  const cfg1 = await (await f.request('/admin/ai-concurrency', null, { maxImagesPerGuest: 1 }, cookie)).json();
  assert.equal(cfg1.maxImagesPerGuest, 1);

  let j1 = await f.service().create('quota-user', input('quota-req-0001'));
  j1 = await finish(f, 'quota-user', j1);
  assert.equal(j1.status, 'ready');

  await assert.rejects(
    f.service().create('quota-user', input('quota-req-0002')),
    err => err.code === 'image_guest_quota' && err.status === 429
  );
  // 幂等重试已完成的那张依然放行
  assert.equal((await f.service().create('quota-user', input('quota-req-0001'))).status, 'ready');

  // 恢复为 -1（无限）后可正常生成第 2 张
  await f.request('/admin/ai-concurrency', null, { maxImagesPerGuest: -1 }, cookie);
  const j2 = await f.service().create('quota-user', input('quota-req-0002'));
  assert.equal(j2.status, 'running');

  // 3) 日志分页获取：注入 25 条日志，按 pageSize=10 分 3 页查询
  const ai = f.db.rows.get('venue-images-v1').state.ai;
  ai.errorLogs = Array.from({ length: 25 }, (_, i) => ({
    id: i + 1,
    at: f.now() + i * 1000,
    level: i % 2 === 0 ? 'error' : 'throttle',
    jobId: `img_${String(i).padStart(32, '0')}`,
    owner: 'o',
    phase: 'running',
    code: i % 2 === 0 ? 'err_code' : 'rate_limited',
    detail: `log item ${i + 1}`
  }));
  const p1 = await (await f.request('/admin/ai-logs?page=1&pageSize=10', null, undefined, cookie)).json();
  const p3 = await (await f.request('/admin/ai-logs?page=3&pageSize=10', null, undefined, cookie)).json();
  assert.equal(p1.total, 25);
  assert.equal(p1.totalPages, 3);
  assert.equal(p1.page, 1);
  assert.equal(p1.items.length, 10);
  assert.equal(p1.items[0].id, 25);
  assert.equal(p3.page, 3);
  assert.equal(p3.items.length, 5);
  assert.equal(p3.items[4].id, 1);
});

test('P0: 历史任务达 3200 满额时单飞执行有界回收并恢复建单，保护在途、待清理与在场引用成片', async () => {
  const f = fixture();
  const baseNow = f.now();
  // 先通过一次正常建单初始化 venue-images-v1 行
  const seed = await f.service().create('seed-owner', input('seed-req-0001'));
  await finish(f, 'seed-owner', seed);

  const row = f.db.rows.get('venue-images-v1');
  const jobs = row.state.ai.jobs;
  // 1 条在途 running（活跃未过期，必须保留）
  jobs['img_keep_running_0000000000000001'] = {
    id: 'img_keep_running_0000000000000001', owner: 'keep-run', status: 'running', phase: 'running',
    createdAt: baseNow - 5000, startedAt: baseNow - 5000
  };
  // 1 条超过 30 分钟的遗弃僵尸 running（无 cleanupPending，应被回收）
  jobs['img_prune_zombie_run_000000000001'] = {
    id: 'img_prune_zombie_run_000000000001', owner: 'zombie-run', status: 'running', phase: 'uploaded',
    createdAt: baseNow - 45 * 60_000, startedAt: baseNow - 45 * 60_000
  };
  // 1 条待清理 failed（cleanupPending=true 不可删）
  jobs['img_keep_cleanup_failed_000000001'] = {
    id: 'img_keep_cleanup_failed_000000001', owner: 'keep-cln-f', status: 'failed', phase: 'failed',
    cleanupPending: true, createdAt: baseNow - 10_000_000, completedAt: baseNow - 9_000_000
  };
  // 1 条待清理 ready（cleanupPending=true 不可删）
  jobs['img_keep_cleanup_ready_0000000001'] = {
    id: 'img_keep_cleanup_ready_0000000001', owner: 'keep-cln-r', status: 'ready', phase: 'ready',
    cleanupPending: true, spriteUrl: '/functions/v1/app/venue/generated/img_keep_cleanup_ready_0000000001.png',
    createdAt: baseNow - 10_000_000, completedAt: baseNow - 9_000_000
  };
  // 1 条仍被会场引用的久远成片（不可删）
  const referencedSprite = '/functions/v1/app/venue/generated/img_keep_referenced_0000000000001.png';
  jobs['img_keep_referenced_0000000000001'] = {
    id: 'img_keep_referenced_0000000000001', owner: 'keep-ref', status: 'ready', phase: 'ready',
    spriteUrl: referencedSprite, createdAt: baseNow - 10_000_000, completedAt: baseNow - 9_000_000
  };
  // 1 条未过保留期的较新成片（< 1h 不可删）
  jobs['img_keep_fresh_ready_000000000001'] = {
    id: 'img_keep_fresh_ready_000000000001', owner: 'keep-fresh', status: 'ready', phase: 'ready',
    spriteUrl: '/functions/v1/app/venue/generated/img_keep_fresh_ready_000000000001.png',
    createdAt: baseNow - 100_000, completedAt: baseNow - 50_000
  };
  // 其余填满至精确 3200 条（含过期 failed、过期僵尸 queued、以及久远未引用 ready）
  let i = 0;
  while (Object.keys(jobs).length < 3200) {
    const id = `img_old_${String(i).padStart(28, '0')}`;
    if (i < 500) {
      jobs[id] = { id, owner: `old-f-${i}`, status: 'failed', phase: 'failed', createdAt: baseNow - 2_000_000, completedAt: baseNow - 1_500_000 };
    } else if (i < 700) {
      jobs[id] = { id, owner: `old-q-${i}`, status: 'queued', phase: 'queued', createdAt: baseNow - 3_000_000, queuedAt: baseNow - 3_000_000 };
    } else {
      jobs[id] = {
        id, owner: `old-r-${i}`, status: 'ready', phase: 'ready',
        spriteUrl: `/functions/v1/app/venue/generated/${id}.png`,
        createdAt: baseNow - 8_000_000, completedAt: baseNow - 7_200_000 + i
      };
    }
    i++;
  }
  assert.equal(Object.keys(jobs).length, 3200);

  let refCalls = 0;
  const svc = f.service({
    referencedUrls: async () => {
      refCalls++;
      await new Promise(resolve => setTimeout(resolve, 10));
      return new Set([referencedSprite]);
    }
  });
  // 并发发起 4 个建单请求：应单飞执行一次回收并全部建单成功，不误报 image_history_full
  const created = await Promise.all([
    svc.create('new-guest-1', input('recover-req-0001')),
    svc.create('new-guest-2', input('recover-req-0002')),
    svc.create('new-guest-3', input('recover-req-0003')),
    svc.create('new-guest-4', input('recover-req-0004'))
  ]);
  assert.equal(created.every(j => j.status === 'running' || j.status === 'queued'), true);
  assert.equal(refCalls, 1, '满额触发并发建单时 referencedUrls 应单飞只调用一次');

  const afterJobs = f.db.rows.get('venue-images-v1').state.ai.jobs;
  assert.ok(Object.keys(afterJobs).length < 1500, '有界回收应将历史表降至阈值以下');
  assert.ok(afterJobs['img_keep_running_0000000000000001'], '在途任务必须保留');
  assert.equal(afterJobs['img_prune_zombie_run_000000000001'], undefined, '超过 30 分钟的遗弃僵尸在途任务应被回收');
  assert.ok(afterJobs['img_keep_cleanup_failed_000000001'], '待清理失败任务必须保留');
  assert.ok(afterJobs['img_keep_cleanup_ready_0000000001'], '待清理成片任务必须保留');
  assert.ok(afterJobs['img_keep_referenced_0000000000001'], '仍在会场引用的成片必须保留');
  assert.ok(afterJobs['img_keep_fresh_ready_000000000001'], '未过保留期的较新成片必须保留');

  // 反向验证：若 3200 条全部受保护（均为较新 ready），回收后仍满额则明确返回 429 image_history_full
  f.advanceTime(2_000);
  const freshJobs = {};
  for (let k = 0; k < 3200; k++) {
    const id = `img_fr_${String(k).padStart(29, '0')}`;
    freshJobs[id] = {
      id, owner: `fr-${k}`, status: 'ready', phase: 'ready',
      spriteUrl: `/functions/v1/app/venue/generated/${id}.png`,
      createdAt: baseNow - 60_000, completedAt: baseNow - 30_000
    };
  }
  f.db.rows.get('venue-images-v1').state.ai.jobs = freshJobs;
  await assert.rejects(
    svc.create('blocked-guest', input('blocked-req-0001')),
    err => err.code === 'image_history_full' && err.status === 429
  );
});

test('P1: 250 在途 + 750 排队 + 800 已完成夹具下，第 750 位查排位仅做 1 次任务枚举且零写库并复用估时中位数', async () => {
  const f = fixture();
  const baseNow = f.now();
  const repo = f.repository();
  const svc = createImageJobs({ repository: repo, storage: { upload: async () => {}, download: async () => new Response() }, cloud: { configured: () => true }, clock: () => f.now() });

  await repo.transact((_store, state) => {
    state.ai = { jobs: {}, locks: {}, binding: null, maxConcurrent: 250, adaptiveLimit: 250 };
    // 250 个在途 running 任务
    for (let i = 0; i < 250; i++) {
      const id = `img_act_${String(i).padStart(28, '0')}`;
      state.ai.jobs[id] = {
        id, owner: `act-${i}`, status: 'running', phase: 'running',
        createdAt: baseNow - 20_000, startedAt: baseNow - 20_000
      };
    }
    // 750 个排队任务（最近刚续约，无需写库心跳）
    for (let i = 0; i < 750; i++) {
      const id = `img_que_${String(i).padStart(28, '0')}`;
      state.ai.jobs[id] = {
        id, owner: `que-${i}`, status: 'queued', phase: 'queued',
        photoStored: true, createdAt: baseNow - 10_000 + i, queuedAt: baseNow - 10_000 + i,
        lastSeenAt: baseNow - 1000, queueSeq: i + 1
      };
    }
    // 800 个已完成任务：最近 20 个耗时为 30s..49s，排序后中位数（index 10）为 40_000ms；更早的为 95_000ms
    for (let i = 0; i < 800; i++) {
      const id = `img_rdy_${String(i).padStart(28, '0')}`;
      const isRecent20 = i >= 780;
      const dur = isRecent20 ? (30_000 + (i - 780) * 1000) : 95_000;
      const completedAt = baseNow - 500_000 + i * 100;
      state.ai.jobs[id] = {
        id, owner: `rdy-${i}`, status: 'ready', phase: 'ready',
        createdAt: completedAt - dur, startedAt: completedAt - dur, completedAt
      };
    }
  });

  // 预热 readCached，并在同一快照对象上用 Proxy 精确计数全表枚举次数（Object.values -> ownKeys）
  const cachedRow = await repo.readCached('venue-images-v1');
  let enumCount = 0;
  const rawJobs = cachedRow.state.ai.jobs;
  cachedRow.state.ai.jobs = new Proxy(rawJobs, {
    ownKeys(target) {
      enumCount++;
      return Reflect.ownKeys(target);
    }
  });
  const writesBefore = repo.getCasMetrics().worldWrites;

  const target750 = `img_que_${String(749).padStart(28, '0')}`;
  const res750 = await svc.advance('que-749', target750);
  assert.equal(res750.status, 'queued');
  assert.equal(res750.queue.position, 750);
  assert.equal(res750.queue.ahead, 749);
  assert.equal(res750.queue.totalQueued, 750);
  assert.equal(res750.queue.activeCount, 250);
  assert.equal(res750.queue.estimatedWaitMs, 3 * 40_000);
  assert.equal(enumCount, 1, '一次排队查询只应触发 1 次完整任务枚举（旧版为 5 次）');
  assert.equal(repo.getCasMetrics().worldWrites, writesBefore, '快路径查排位不应写库');

  // 同一快照上第 749 位再查排位：命中快照级 renderMs 缓存，同样仅 1 次枚举且估时一致
  enumCount = 0;
  const target749 = `img_que_${String(748).padStart(28, '0')}`;
  const res749 = await svc.advance('que-748', target749);
  assert.equal(res749.queue.position, 749);
  assert.equal(res749.queue.estimatedWaitMs, 3 * 40_000);
  assert.equal(enumCount, 1);
});

test('P2: claimJob 合并缺行物化、epoch 校验与领取租约到单次行事务，覆盖已存在任务少读一次及三类边界场景', async () => {
  const f = fixture();
  const baseRepo = f.repository();
  const rowReadCounts = new Map();
  const trackedRepo = {
    ...baseRepo,
    async read(rowId) {
      rowReadCounts.set(rowId, (rowReadCounts.get(rowId) || 0) + 1);
      return baseRepo.read(rowId);
    }
  };
  // 注意 transactRow 内部直接调用闭包里的 read，故通过包装 db.from 统计底层行读取次数
  let dbJobRowReads = 0;
  const origFrom = f.db.from.bind(f.db);
  f.db.from = table => {
    const q = origFrom(table);
    const origSelect = q.select.bind(q);
    q.select = (...args) => {
      const sel = origSelect(...args);
      const origEq = sel.eq.bind(sel);
      sel.eq = (col, val) => {
        if (col === 'id' && String(val).startsWith('imgjob-')) dbJobRowReads++;
        return origEq(col, val);
      };
      return sel;
    };
    return q;
  };

  const st = imageState(trackedRepo, () => f.now());
  const id = 'img_claim_p2_00000000000000000001';
  const indexV1 = {
    id, owner: 'owner-p2', sharded: true, slotEpoch: 1, slotToken: 'slot_1_aaa',
    status: 'running', phase: 'uploaded', fileId: 'file_ref_1',
    createdAt: f.now(), startedAt: f.now(), workerUntil: 0
  };

  // 场景 1：首次出队 / 缺行初始化（imgjob-<id> 尚不存在）-> 单次 claimJob 同时建行并领取租约
  const firstClaim = await st.claimJob(id, 'owner-p2', indexV1);
  assert.ok(firstClaim && firstClaim.worker && firstClaim.workerUntil > f.now());
  assert.equal(firstClaim.slotEpoch, 1);
  assert.ok(f.db.rows.has('imgjob-' + id));

  // 释放租约模拟已物化、epoch 一致的常规任务
  await st.commitJob(id, 'owner-p2', firstClaim.worker, value => { value.workerUntil = 0; }, true);

  // 场景 2：已物化且 epoch 正确的任务 -> claimJob 底层只做 1 次读库（旧版 ensureJobRow + transactRow 为 2 次）
  dbJobRowReads = 0;
  const secondClaim = await st.claimJob(id, 'owner-p2', indexV1);
  assert.ok(secondClaim && secondClaim.worker && secondClaim.workerUntil > f.now());
  assert.equal(dbJobRowReads, 1, '已物化且 epoch 匹配的任务 claimJob 应只读库 1 次');

  // 场景 3：进程中断恢复（行里还是旧 epoch=1 queued，全局索引已升到 epoch=2 running/retry_throttled）
  await st.transactJob(id, 'owner-p2', value => {
    value.status = 'queued'; value.phase = 'queued'; value.workerUntil = 0; delete value.worker;
  }, true);
  const indexV2 = {
    ...indexV1, slotEpoch: 2, slotToken: 'slot_2_bbb',
    status: 'running', phase: 'retry_throttled', startedAt: f.now() + 5000, workerUntil: 0
  };
  dbJobRowReads = 0;
  const recovered = await st.claimJob(id, 'owner-p2', indexV2);
  assert.ok(recovered && recovered.worker);
  assert.equal(recovered.slotEpoch, 2);
  assert.equal(recovered.phase, 'retry_throttled');
  assert.equal(dbJobRowReads, 1, 'epoch 升级与领取租约应在同一次读-改-写事务内完成');

  // 场景 4：旧 worker 迟到（持有过期的 epoch=1 索引快照）-> 不可降级 epoch，也不能抢走新 epoch 租约
  const staleAttempt = await st.claimJob(id, 'owner-p2', indexV1);
  assert.equal(staleAttempt, null);
  const currentRow = f.db.rows.get('imgjob-' + id).state.job;
  assert.equal(currentRow.slotEpoch, 2);
  assert.equal(currentRow.worker, recovered.worker);
});

test('P1 回队策略: 单次传输超时仅单任务退避不缩全场，多任务持续超时温和收缩，明确429立即收缩且保留双信号日志', async () => {
  const db = memoryDatabase(), files = new Map();
  const storage = {
    async upload(p, bytes, { contentType }) { files.set(p, { bytes, contentType }); },
    async download(p) { const f = files.get(p); return new Response(f?.bytes, { status: f ? 200 : 404, headers: { 'content-type': f?.contentType || 'image/png' } }); },
    async remove(p) { files.delete(p); }
  };
  let now = 1_750_000_000_000;
  let seq = 0;
  const sessionText = new Map();
  const cloud = {
    configured: () => true,
    setup: async () => ({ agent: { type: 'agent', id: 'agent_rq', version: 1 }, environment_id: 'env_rq' }),
    async request(path, options = {}) {
      if (options.method === 'DELETE') return null;
      if (path === '/api/v1/cloud/files') return { id: 'file_rq_' + (++seq) };
      if (path === '/api/v1/cloud/sessions') {
        const sid = 'sess_rq_' + (++seq);
        sessionText.set(sid, sessionText.get('__next__') || 'transport timeout (Client.Timeout exceeded while awaiting headers)');
        return { id: sid };
      }
      if (options.method === 'POST' && path.endsWith('/events')) return { data: [] };
      if (path.includes('/events?')) {
        const sid = /sessions\/([^/]+)\/events/.exec(path)[1];
        const msg = sessionText.get(sid);
        if (msg === 'READY') {
          return {
            data: [
              { id: 'e_t_' + (++seq), type: 'agent.tool_use', name: 'ImageGen' },
              { id: 'e_a_' + (++seq), type: 'agent.artifact_delivered', file_id: 'file_out_' + seq, content_type: 'image/png' },
              { id: 'e_i_' + (++seq), type: 'session.status_idle' }
            ],
            last_id: 'e_i_' + seq, has_more: false
          };
        }
        return {
          data: [
            { id: 'e_m_' + (++seq), type: 'agent.message', content: [{ type: 'text', text: msg }] },
            { id: 'e_i_' + (++seq), type: 'session.status_idle' }
          ],
          last_id: 'e_i_' + seq, has_more: false
        };
      }
      throw new Error('unexpected ' + path);
    },
    async download() { return { bytes: Buffer.from(base64, 'base64'), mime: 'image/png', ext: 'png' }; }
  };

  const repo = venueRepository(db, 'owner', () => now, { worldId: 'venue-images-v1' });
  const svc = createImageJobs({ repository: repo, storage, cloud, clock: () => now });
  await svc.setMaxConcurrent(100, 150);

  async function runToIdle(owner, reqId, text) {
    sessionText.set('__next__', text);
    let j = await svc.create(owner, input(reqId));
    for (let step = 0; step < 6; step++) {
      if (j.status === 'queued' && (j.queue?.requeued || 0) >= 1) break;
      j = await svc.advance(owner, j.jobId);
    }
    return j;
  }

  // 1) 单次传输超时：只对该任务退避（3s 内不出队），不收缩全场 100 路并发
  const t1 = await runToIdle('u1', 'rq-tt-0001', 'ImageGen failed: transport timeout (context deadline exceeded)');
  assert.equal(t1.status, 'queued');
  assert.equal((await svc.queueStatus()).effectiveConcurrent, 100, '单次传输超时不应砍全场并发');
  assert.equal((await svc.queueStatus()).requeueStats.transportTimeout, 1);

  // 退避期内轮询仍保持 queued（不立刻占槽），满 3s 后立刻出队
  now += 1500;
  const duringBackoff = await svc.advance('u1', t1.jobId);
  assert.equal(duringBackoff.status, 'queued');
  now += 2000;
  // 让 u1 这次成功后释放
  for (const [k] of sessionText) if (k.startsWith('sess_rq_')) sessionText.set(k, 'READY');
  const afterBackoff = await svc.advance('u1', t1.jobId);
  assert.equal(afterBackoff.status, 'running');

  // 2) 短时间（30s 内）累计第 2、3 个不同任务超时仍维持 100 路；第 4 个不同任务超时触发温和收缩（100 -> 85）
  await runToIdle('u2', 'rq-tt-0002', 'Client.Timeout exceeded while awaiting headers');
  await runToIdle('u3', 'rq-tt-0003', 'transport error: request canceled');
  assert.equal((await svc.queueStatus()).effectiveConcurrent, 100, '未达跨任务持续阈值时不收缩');
  await runToIdle('u4', 'rq-tt-0004', 'context deadline exceeded');
  const stAfterBurst = await svc.queueStatus();
  assert.equal(stAfterBurst.effectiveConcurrent, 85, '4 个不同任务 30s 内持续超时应温和收缩至 85%');
  assert.equal(stAfterBurst.requeueStats.timeoutContractions, 1);

  // 3) 明确 429（且同时携带 timeout 文本）-> 立即按 ×0.7 收缩（85 -> 59）并同时保留双信号计数与日志
  now += 11_000;
  await runToIdle('u5', 'rq-rl-0005', 'HTTP 429 All backends failed after transport timeout');
  const stAfterBoth = await svc.queueStatus();
  assert.equal(stAfterBoth.effectiveConcurrent, Math.floor(85 * 0.7));
  assert.equal(stAfterBoth.requeueStats.rateLimit, 1);
  assert.equal(stAfterBoth.requeueStats.bothSignals, 1);

  const logs = await svc.listErrorLogs({ level: 'throttle', page: 1, pageSize: 10 });
  assert.equal(logs.items[0].code, 'rate_limited');
  assert.match(logs.items[0].detail, /限流\+超时/);
  assert.equal(logs.items[1].code, 'transport_timeout');
  assert.match(logs.items[1].detail, /多任务持续超时/);
});

test('超时自动重试与终态超时前若云端会话读取失败，仍正常触发重试与超时终结不永久转圈', async () => {
  const db = memoryDatabase(), files = new Map();
  const storage = {
    async upload(p, bytes, { contentType }) { files.set(p, { bytes, contentType }); },
    async download(p) { const f = files.get(p); return new Response(f?.bytes, { status: f ? 200 : 404, headers: { 'content-type': f?.contentType || 'image/png' } }); },
    async remove(p) { files.delete(p); }
  };
  let now = 1_760_000_000_000;
  let seq = 0;
  const cloud = {
    configured: () => true,
    setup: async () => ({ agent: { type: 'agent', id: 'agent_to', version: 1 }, environment_id: 'env_to' }),
    async request(path, options = {}) {
      if (options.method === 'DELETE') return null;
      if (path === '/api/v1/cloud/files') return { id: 'file_to_' + (++seq) };
      if (path === '/api/v1/cloud/sessions') return { id: 'sess_to_' + (++seq) };
      if (options.method === 'POST' && path.endsWith('/events')) return { data: [] };
      if (path.includes('/events?')) {
        throw Object.assign(new Error('session_gone'), { status: 404, outcome: 'rejected' });
      }
      throw new Error('unexpected ' + path);
    },
    async download() { return { bytes: Buffer.from(base64, 'base64'), mime: 'image/png', ext: 'png' }; }
  };
  const repo = venueRepository(db, 'owner', () => now, { worldId: 'venue-images-v1' });
  const svc = createImageJobs({ repository: repo, storage, cloud, clock: () => now });

  let j = await svc.create('to-user', input('to-err-0001'));
  j = await svc.advance('to-user', j.jobId); // session_created
  j = await svc.advance('to-user', j.jobId); // running

  // 超过 4 分钟（canAutoRetry）：即便 readEvents 抛 404，也必须成功重置整流程重试第 1 次
  now += 250_000;
  j = await svc.advance('to-user', j.jobId);
  assert.equal(j.status, 'running');
  assert.equal(j.autoRetries, 1);

  // 重试后的会话再次进入 running 并超过 8 分钟终态超时：即便 readEvents 抛 404，也必须收敛为 failed 终态
  j = await svc.advance('to-user', j.jobId); // session_created
  j = await svc.advance('to-user', j.jobId); // running
  now += 500_000;
  j = await svc.advance('to-user', j.jobId);
  assert.equal(j.status, 'failed');
});

test('发送闸门挡住 session_created 时 pollAfterMs 放缓至 1.5~4 秒，且客户端 429 优先遵循 Retry-After / RateLimit-Reset', async () => {
  const db = memoryDatabase(), files = new Map();
  const storage = {
    async upload(p, bytes, { contentType }) { files.set(p, { bytes, contentType }); },
    async download(p) { const f = files.get(p); return new Response(f?.bytes, { status: f ? 200 : 404, headers: { 'content-type': f?.contentType || 'image/png' } }); },
    async remove(p) { files.delete(p); }
  };
  let now = 1_760_000_000_000;
  let seq = 0;
  let postEventCalls = 0;
  const cloud = {
    configured: () => true,
    setup: async () => ({ agent: { type: 'agent', id: 'agent_gate', version: 1 }, environment_id: 'env_gate' }),
    async request(path, options = {}) {
      if (options.method === 'DELETE') return null;
      if (path === '/api/v1/cloud/files') return { id: 'file_g_' + (++seq) };
      if (path === '/api/v1/cloud/sessions') return { id: 'sess_g_' + (++seq) };
      if (options.method === 'POST' && path.endsWith('/events')) { postEventCalls++; return { data: [] }; }
      if (path.includes('/events?')) return { data: [] };
      throw new Error('unexpected ' + path);
    },
    async download() { return { bytes: Buffer.from(base64, 'base64'), mime: 'image/png', ext: 'png' }; }
  };
  const repo = venueRepository(db, 'owner', () => now, { worldId: 'venue-images-v1' });
  const svc = createImageJobs({ repository: repo, storage, cloud, clock: () => now });
  await svc.setMaxConcurrent(10, 150);

  // 创建 3 个并行任务：前 2 个发完把 nextSendAt 推到 now+150，第 3 个在 session_created 撞闸门
  let j1 = await svc.create('g1', input('gate-0001'));
  let j2 = await svc.create('g2', input('gate-0002'));
  let j3 = await svc.create('g3', input('gate-0003'));
  // uploaded 过渡阶段保持快查（900ms）
  assert.equal(j3.pollAfterMs, 900);

  j1 = await svc.advance('g1', j1.jobId); // session_created
  j2 = await svc.advance('g2', j2.jobId); // session_created
  j3 = await svc.advance('g3', j3.jobId); // session_created
  j1 = await svc.advance('g1', j1.jobId); // sending -> running，推进 nextSendAt = now + 150
  assert.equal(postEventCalls, 1);
  j2 = await svc.advance('g2', j2.jobId); // 被挡在发送闸门
  assert.equal(postEventCalls, 1, 'j2 应被发送闸门挡住，未向云端发消息');
  assert.equal(j2.status, 'running');
  assert.ok(j2.pollAfterMs >= 1500 && j2.pollAfterMs <= 4000, `发送闸门等待 pollAfterMs 应在 1500..4000ms，实际: ${j2.pollAfterMs}`);

  // 退避 helper：优先 Retry-After，其次 RateLimit-Reset，无头走有上限指数退避
  const mkRes = (status, hdrs = {}) => ({ status, headers: new Headers(hdrs) });
  assert.equal(
    computeGatewayRateLimitDelayMs(mkRes(429, { 'Retry-After': '12', 'RateLimit-Reset': '45' }), 0, { random: () => 0.5 }),
    12_750
  );
  assert.equal(
    computeGatewayRateLimitDelayMs(mkRes(429, { 'RateLimit-Reset': '40' }), 0, { random: () => 0 }),
    40_000
  );
  const fixedNow = 1_760_000_000_000;
  assert.equal(
    computeGatewayRateLimitDelayMs(mkRes(429, { 'Retry-After': new Date(fixedNow + 18_000).toUTCString() }), 0, { nowMs: fixedNow, random: () => 0 }),
    18_000
  );
  assert.equal(
    computeGatewayRateLimitDelayMs(mkRes(429, { 'RateLimit-Reset': String(Math.floor(fixedNow / 1000) + 25) }), 0, { nowMs: fixedNow, random: () => 0 }),
    25_000
  );
  assert.equal(computeGatewayRateLimitDelayMs(mkRes(429), 0, { random: () => 0 }), 4_000);
  assert.equal(computeGatewayRateLimitDelayMs(mkRes(429), 1, { random: () => 0 }), 8_000);
  assert.equal(computeGatewayRateLimitDelayMs(mkRes(429), 5, { random: () => 0 }), 30_000);

  // 区分网关 429 与业务 429
  assert.equal(isGatewayRateLimit429(mkRes(429), {}), true);
  assert.equal(isGatewayRateLimit429(mkRes(429), { code: 'image_guest_quota' }), false);
  assert.equal(isGatewayRateLimit429(mkRes(429), { code: 'image_queue_full' }), false);
  assert.equal(isGatewayRateLimit429(mkRes(429), { code: 'image_busy' }), false);
  assert.equal(isGatewayRateLimit429(mkRes(429), { code: 'image_history_full' }), false);
});

test('管理端报错日志关联昵称：支持建单昵称记录、会场历史映射与按昵称搜索', async () => {
  const db = memoryDatabase();
  const storage = { upload: async () => {}, download: async () => new Response(''), remove: async () => {} };
  let now = 1_760_000_000_000;
  const cloud = {
    configured: () => true,
    setup: async () => ({ agent: { type: 'agent', id: 'ag_nick', version: 1 }, environment_id: 'env_nick' }),
    async request(path) {
      if (path === '/api/v1/cloud/files') return { id: 'f_nick' };
      if (path === '/api/v1/cloud/sessions') throw Object.assign(new Error('bad_input'), { status: 400, outcome: 'not_committed', code: 'ai_request_rejected' });
      return null;
    }
  };
  const repo = venueRepository(db, 'owner', () => now, { worldId: 'venue-images-v1' });
  const svc = createImageJobs({ repository: repo, storage, cloud, clock: () => now });

  // 1) 未入场用户携带 nickname 建单后失败，日志仍保留其建单昵称
  const created = await svc.create('dev_unentered_guest_99887766', { ...input('nick-log-test-01'), nickname: '追光极客' });
  await svc.advance('dev_unentered_guest_99887766', created.jobId);

  // 2) 注入一条旧历史日志（owner 被旧版截断为 24 字符且无 nickname 字段）
  const fullLegacyOwner = 'dev_legacy_truncated_owner_1234567890';
  db.rows.get('venue-images-v1').state.ai.errorLogs.push({
    id: 999,
    at: now - 1000,
    level: 'throttle',
    jobId: 'img_legacy_0001',
    owner: fullLegacyOwner.slice(0, 24),
    phase: 'sending',
    code: 'rate_limit',
    detail: '旧日志上游限流'
  });

  const worldDomain = {
    guestNicknames: { [fullLegacyOwner]: '星海松鼠' },
    participants: [
      { guestId: fullLegacyOwner, nickname: '星海松鼠', status: 'active', isRehearsal: false }
    ]
  };

  const allLogs = await svc.listErrorLogs({ worldDomain });
  assert.equal(allLogs.ok, true);
  const newLog = allLogs.items.find(x => x.jobId === created.jobId);
  assert.equal(newLog?.nickname, '追光极客');
  const legacyLog = allLogs.items.find(x => x.jobId === 'img_legacy_0001');
  assert.equal(legacyLog?.nickname, '星海松鼠');

  // 3) 支持按昵称关键词搜索
  const searched = await svc.listErrorLogs({ q: '星海松鼠', worldDomain });
  assert.equal(searched.total, 1);
  assert.equal(searched.items[0].jobId, 'img_legacy_0001');
});

test('移动端照片内存固化：模拟 Android WebView 一次性 File 句柄，选图后再次点击生成不报格式无法识别', async () => {
  const { preparePhotoUploadBlob, sniffImageBytes } = await import('../referenceSite/public/js/photoNormalize.mjs');
  // 构造最小合法 JPEG 头（<160KB）
  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  assert.equal(sniffImageBytes(jpegBytes), 'image/jpeg');

  // 模拟 Android 钉钉 WebView 的 content:// File：仅允许读取一次，第二次读取直接抛出 NotReadableError
  let reads = 0;
  const androidOneShotFile = {
    name: 'IMG_20261201.jpg',
    type: 'image/jpeg',
    size: jpegBytes.byteLength,
    async arrayBuffer() {
      reads += 1;
      if (reads > 1) throw new Error('NotReadableError: content URI revoked');
      return jpegBytes.buffer.slice(0);
    },
    slice() {
      throw new Error('NotReadableError: slice after revoke');
    }
  };

  // 第 1 次（选图预览阶段）：一次性读入内存并固化为内存 Blob
  const normalized = await preparePhotoUploadBlob(androidOneShotFile);
  assert.equal(reads, 1);
  assert.equal(normalized.type, 'image/jpeg');
  assert.equal(normalized.size, jpegBytes.byteLength);
  assert.equal(normalized.__qcaNormalized, true);
  assert.notEqual(normalized, androidOneShotFile);

  // 第 2 次（点击生成按钮阶段）：直接复用已固化的内存 Blob，绝不再触碰原 File，且可反复读取字节上传
  const forUpload = await preparePhotoUploadBlob(normalized);
  assert.equal(forUpload, normalized);
  assert.equal(reads, 1);
  const uploadedBytes = new Uint8Array(await forUpload.arrayBuffer());
  assert.deepEqual(uploadedBytes, jpegBytes);
});

test('createImageCloud.setup 同实例并发单飞：20 路冷切换只初始化一次且零 image_setup_busy', async () => {
  const { createImageCloud, IMAGE_SCOPE } = await import('../function/venue/imageCloud.mjs');
  const { imageState } = await import('../function/venue/imageState.mjs');
  let now = 1_796_000_000_000;
  const db = memoryDatabase();
  const repo = venueRepository(db, 'owner', () => now, { worldId: 'venue-images-v1' });
  const state = imageState(repo, () => now);
  // 模拟旧版本 scope 残留
  await state.transaction(ai => { ai.binding = { scope: 'old-scope-v5', agent: { type: 'agent', id: 'agent_old', version: 1 }, environment_id: 'env_old' }; });
  let modelCalls = 0, envListCalls = 0, agentListCalls = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/api/v1/cloud/models') {
      modelCalls++;
      await new Promise(r => setTimeout(r, 20));
      return jsonRes({ data: [{ id: 'fast', is_enabled: true }] });
    }
    if (u.pathname === '/api/v1/cloud/environments' && (!init.method || init.method === 'GET')) {
      envListCalls++;
      return jsonRes({ data: [], has_more: false });
    }
    if (u.pathname === '/api/v1/cloud/environments' && init.method === 'POST') {
      const body = JSON.parse(init.body);
      return jsonRes({ id: 'env_v6_1', metadata: body.metadata });
    }
    if (u.pathname === '/api/v1/cloud/agents' && (!init.method || init.method === 'GET')) {
      agentListCalls++;
      return jsonRes({ data: [], has_more: false });
    }
    if (u.pathname === '/api/v1/cloud/agents' && init.method === 'POST') {
      const body = JSON.parse(init.body);
      return jsonRes({ id: 'agent_v6_1', version: 1, metadata: body.metadata });
    }
    return jsonRes({ error: 'unexpected' }, 500);
  };
  const cloud = createImageCloud(state, { origin: 'https://api.example.test', getToken: () => 'tok_test', fetchImpl });
  const results = await Promise.all(Array.from({ length: 20 }, () => cloud.setup()));
  assert.equal(modelCalls, 1, '同实例 20 路并发仅请求一次 /models');
  assert.equal(envListCalls, 1, '同实例 20 路并发仅初始化一次 environment');
  assert.equal(agentListCalls, 1, '同实例 20 路并发仅初始化一次 agent');
  for (const r of results) {
    assert.equal(r.scope, IMAGE_SCOPE);
    assert.equal(r.environment_id, 'env_v6_1');
    assert.equal(r.agent.id, 'agent_v6_1');
  }
});

test('multipart 原始字节与 dataUrl 上传计算一致指纹（免 base64 编码），且 ready 图片元数据命中内存缓存', async () => {
  const { parsePhotoBytes } = await import('../function/venue/imageCloud.mjs');
  const rawPng = Uint8Array.from(atob(base64), ch => ch.charCodeAt(0));
  const parsed = parsePhotoBytes(rawPng, 'image/png');
  assert.equal(parsed.base64, undefined, 'parsePhotoBytes 不应预先生成冗余 base64 字符串');

  const db = memoryDatabase(), files = new Map();
  const storage = {
    async upload(p, bytes, { contentType }) { files.set(p, { bytes, contentType }); },
    async download(p) { const f = files.get(p); return new Response(f?.bytes, { status: f ? 200 : 404, headers: { 'content-type': f?.contentType || 'image/png' } }); },
    async remove(p) { files.delete(p); }
  };
  const now = 1_796_000_000_000;
  const repo = venueRepository(db, 'owner', () => now, { worldId: 'venue-images-v1' });
  const cloud = {
    configured: () => true,
    async setup() { return { scope: 's', agent: { type: 'agent', id: 'agent_1', version: 1 }, environment_id: 'env_1' }; },
    async request(path) {
      if (path === '/api/v1/cloud/files') return { id: 'file_fp_1' };
      return {};
    },
    async download() { return { bytes: rawPng, mime: 'image/png', ext: 'png' }; }
  };
  const svc = createImageJobs({ repository: repo, storage, cloud, isShared: async () => true, clock: () => now });
  const j1 = await svc.create('fp-owner', { requestId: 'fp-req-0001', consent: true, styleMode: 'human-pixel', photoBytes: rawPng, photoMime: 'image/png' });
  const j2 = await svc.create('fp-owner', { requestId: 'fp-req-0001', consent: true, styleMode: 'human-pixel', photoDataUrl });
  assert.equal(j2.jobId, j1.jobId, '同图以 multipart 与 dataUrl 重试应命中同一幂等指纹');
});

test('pruneUnreferenced 精准清理压测/过期未引用记录，严格保留在场成片、近期成片与活跃任务', async () => {
  const db = memoryDatabase(), files = new Map();
  const storage = { async upload() {}, async download() { return new Response(); }, async remove() {} };
  const now = 1_796_135_000_000;
  const repo = venueRepository(db, 'owner', () => now, { worldId: 'venue-images-v1' });
  const keptUrl = '/functions/v1/app/venue/generated/img_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png';
  const cloud = { configured: () => true, setup: async () => ({}), request: async () => ({}), download: async () => ({}) };
  const svc = createImageJobs({ repository: repo, storage, cloud, referencedUrls: async () => new Set([keptUrl]), clock: () => now });
  await repo.transact((_s, st) => {
    st.ai = {
      jobs: {
        img_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: { id: 'img_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', owner: 'real-1', status: 'ready', spriteUrl: keptUrl, completedAt: now - 3_600_000 },
        img_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb: { id: 'img_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', owner: 'stress-1', status: 'ready', spriteUrl: '/functions/v1/app/venue/generated/img_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png', completedAt: now - 600_000 },
        img_cccccccccccccccccccccccccccccccc: { id: 'img_cccccccccccccccccccccccccccccccc', owner: 'recent-1', status: 'ready', spriteUrl: '/functions/v1/app/venue/generated/img_cccccccccccccccccccccccccccccccc.png', completedAt: now - 30_000 },
        img_dddddddddddddddddddddddddddddddd: { id: 'img_dddddddddddddddddddddddddddddddd', owner: 'zombie-1', status: 'unknown', startedAt: now - 900_000 },
        img_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee: { id: 'img_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', owner: 'active-1', status: 'running', startedAt: now - 20_000 },
        img_ffffffffffffffffffffffffffffffff: { id: 'img_ffffffffffffffffffffffffffffffff', owner: 'fail-1', status: 'failed', completedAt: now - 60_000 }
      },
      locks: {},
      binding: null,
      errorLogs: [{ id: 1, at: now, level: 'error', detail: 'keep-log' }]
    };
  });
  const res = await svc.pruneUnreferenced({ minAgeMs: 120_000 });
  assert.equal(res.before, 6);
  assert.equal(res.removed, 3, '应清理旧未引用压测成片、僵尸 unknown 与已失败记录');
  assert.equal(res.remaining, 3);
  assert.equal(res.keptReferenced, 1);
  assert.equal(res.keptActive, 2);
  const jobs = db.rows.get('venue-images-v1').state.ai.jobs;
  assert.ok(jobs.img_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa, '在场引用成片必须保留');
  assert.ok(jobs.img_cccccccccccccccccccccccccccccccc, '2 分钟内刚完成的成片必须保留');
  assert.ok(jobs.img_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee, '活跃在途任务必须保留');
  assert.equal(db.rows.get('venue-images-v1').state.ai.errorLogs.length, 1, '清理不得误删报错日志');
});

test('optimizeGeneratedAvatarImage 将大图无依赖压缩为 440px PNG8，且 images.image 命中热图内存 LRU 零重复读存储', async () => {
  const { optimizeGeneratedAvatarImage } = await import('../function/venue/imageOptimize.mjs');
  // 构造一张 600x900 含噪点的真彩色 RGBA PNG（> 60KB）验证压缩与有效 PNG8 输出
  const w = 600, h = 900;
  const rawScan = new Uint8Array(h * (w * 4 + 1));
  for (let y = 0; y < h; y++) {
    const rowOff = y * (w * 4 + 1);
    rawScan[rowOff] = 0;
    for (let x = 0; x < w; x++) {
      const p = rowOff + 1 + x * 4;
      const inBody = x > 180 && x < 420 && y > 120 && y < 780;
      if (inBody) {
        rawScan[p] = ((x * 7 + y * 3) & 0x70) + 120;
        rawScan[p + 1] = ((x * 5 + y * 11) & 0x70) + 60;
        rawScan[p + 2] = ((x * 13 + y) & 0x30) + 40;
        rawScan[p + 3] = 255;
      } else {
        rawScan[p] = 255; rawScan[p + 1] = 255; rawScan[p + 2] = 255; rawScan[p + 3] = 255;
      }
    }
  }
  const deflate = async (buf) => {
    const cs = new CompressionStream('deflate');
    const wr = cs.writable.getWriter();
    const done = wr.write(buf).then(() => wr.close());
    const rd = cs.readable.getReader();
    const parts = []; let len = 0;
    for (;;) { const { done: d, value } = await rd.read(); if (d) break; parts.push(value); len += value.byteLength; }
    await done;
    const out = new Uint8Array(len); let pos = 0;
    for (const part of parts) { out.set(part, pos); pos += part.length; }
    return out;
  };
  const makeChunk = (type, data) => {
    const c = new Uint8Array(12 + data.length);
    const dv = new DataView(c.buffer);
    dv.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) c[4 + i] = type.charCodeAt(i);
    c.set(data, 8);
    // test 只需正确结构，CRC 留 0（解码器不强校验非关键 CRC）
    return c;
  };
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, w);
  new DataView(ihdr.buffer).setUint32(4, h);
  ihdr[8] = 8; ihdr[9] = 6;
  const idat = await deflate(rawScan);
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = makeChunk('IHDR', ihdr), c2 = makeChunk('IDAT', idat), c3 = makeChunk('IEND', new Uint8Array(0));
  const bigPng = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  bigPng.set(sig, 0); bigPng.set(c1, sig.length); bigPng.set(c2, sig.length + c1.length); bigPng.set(c3, sig.length + c1.length + c2.length);

  const shrunk = await optimizeGeneratedAvatarImage({ bytes: bigPng, mime: 'image/png', ext: 'png' }, { minBytesToOptimize: 1024 });
  assert.equal(shrunk.optimized, true);
  assert.ok(shrunk.bytes.length < bigPng.length / 4, `期望大幅压缩，原 ${bigPng.length}B -> ${shrunk.bytes.length}B`);
  assert.equal(shrunk.bytes[25], 3, '输出应为调色板 PNG8 (colorType=3)');
  const outH = new DataView(shrunk.bytes.buffer, shrunk.bytes.byteOffset).getUint32(20);
  assert.equal(outH, 440, '长边应缩至 440px');

  // 热图内存 LRU 单飞测试：10 路并发 + 后续再拉，storage.download 仅触发 1 次
  const db = memoryDatabase();
  const id = 'img_1234567890abcdef1234567890abcdef';
  const url = `/functions/v1/app/venue/generated/${id}.png`;
  let downloadCalls = 0;
  const storage = {
    async upload() {},
    async download() {
      downloadCalls++;
      return new Response(shrunk.bytes, { status: 200, headers: { 'content-type': 'image/png' } });
    }
  };
  const now = 1_796_200_000_000;
  const repo = venueRepository(db, 'owner', () => now, { worldId: 'venue-images-v1' });
  const cloud = { configured: () => true, setup: async () => ({}), request: async () => ({}), download: async () => ({}) };
  const svc = createImageJobs({ repository: repo, storage, cloud, isShared: async () => true, clock: () => now });
  await repo.transact((_s, st) => {
    st.ai = { jobs: { [id]: { id, owner: 'u1', status: 'ready', phase: 'ready', path: `venue-ai/${id}.png`, mime: 'image/png', spriteUrl: url, completedAt: now } }, locks: {}, binding: null };
  });
  const resList = await Promise.all(Array.from({ length: 10 }, () => svc.image('viewer', `${id}.png`)));
  const resAfter = await svc.image('viewer', `${id}.png`);
  assert.equal(downloadCalls, 1, '10 路并发 + 后续读取应单飞并命中热图内存 LRU，只回源存储 1 次');
  assert.equal((await resList[0].arrayBuffer()).byteLength, shrunk.bytes.length);
  assert.equal((await resAfter.arrayBuffer()).byteLength, shrunk.bytes.length);
});

test('管理端监测接口 /admin/ai-metrics 与 /admin/ai-metrics/reset：精准统计成功率、限流、排队与表水位且受鉴权保护', async () => {
  const f = fixture();
  assert.equal((await f.request('/admin/ai-metrics', null)).status, 401, '未鉴权不可读取监测指标');
  assert.equal((await f.request('/admin/ai-metrics/reset', null, {})).status, 401, '未鉴权不可重置监测指标');
  const loginRes = await f.request('/admin/login', null, { passcode: 'fixture-admin-audit-key-123456' });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];

  // 1) 调低并发为 1，验证进行中人数、排队人数与完成后累计成功率统计
  await f.request('/admin/ai-concurrency', null, { maxConcurrent: 1 }, cookie);
  const g1 = await f.guestSession();
  const g2 = await f.guestSession();
  let j1 = (await (await f.request('/ai-avatar/jobs', null, { requestId: 'met-ok-01', consent: true, photoDataUrl }, g1.cookie)).json()).job;
  const j2 = (await (await f.request('/ai-avatar/jobs', null, { requestId: 'met-q-02', consent: true, photoDataUrl }, g2.cookie)).json()).job;
  assert.equal(j2.status, 'queued');

  const mRunning = await (await f.request('/admin/ai-metrics', null, undefined, cookie)).json();
  assert.equal(mRunning.ok, true);
  assert.equal(mRunning.realtime.activeCount, 1);
  assert.equal(mRunning.realtime.queuedCount, 1);
  assert.equal(mRunning.realtime.maxConcurrent, 1);

  // 取消排队的 j2，完成 j1
  await f.request(`/ai-avatar/jobs/${j2.jobId}/cancel`, null, {}, g2.cookie);
  for (let i = 0; i < 6 && j1.status !== 'ready'; i++) {
    j1 = (await (await f.request(`/ai-avatar/jobs/${j1.jobId}/advance`, null, {}, g1.cookie)).json()).job;
  }
  assert.equal(j1.status, 'ready');

  const m1 = await (await f.request('/admin/ai-metrics', null, undefined, cookie)).json();
  assert.equal(m1.ok, true);
  assert.equal(m1.health, 'healthy');
  assert.equal(m1.cumulative.ready, 1);
  assert.equal(m1.cumulative.cancelled, 1);
  assert.equal(m1.cumulative.failedTechnical, 0);
  assert.equal(m1.cumulative.channelSuccessRate, 100);
  assert.equal(m1.realtime.activeCount, 0);
  assert.equal(m1.realtime.queuedCount, 0);
  assert.ok(m1.storage.jobsInTable >= 1);

  // 2) 清理未引用记录后，累计成功率仍保留
  await f.request('/admin/ai-prune', null, { minAgeMs: 0 }, cookie);
  const mAfterPrune = await (await f.request('/admin/ai-metrics', null, undefined, cookie)).json();
  assert.equal(mAfterPrune.cumulative.ready, 1, '清理历史任务后累计成功计数应保留');
  assert.equal(mAfterPrune.storage.jobsInTable, 0);

  // 3) 重置监测累计归零
  const resetRes = await (await f.request('/admin/ai-metrics/reset', null, {}, cookie)).json();
  assert.equal(resetRes.ok, true);
  const mAfterReset = await (await f.request('/admin/ai-metrics', null, undefined, cookie)).json();
  assert.equal(mAfterReset.cumulative.ready, 0);
  assert.equal(mAfterReset.cumulative.cancelled, 0);
  assert.equal(mAfterReset.cumulative.channelSuccessRate, null);
});
