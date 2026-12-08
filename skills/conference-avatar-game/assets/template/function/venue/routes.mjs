import { venueRepository, VenueError, digest, inputJson } from './repository.mjs';
import { VenueStore } from './portableStore.mjs';
import { isValidAvatarConfig, createRandomAvatar, allocateExclusiveNickname, isPoolBaseNickname, normalizeAvatarConfig } from './catalog.mjs';
import { renderQrSvg } from './qrcode.mjs';
import { cloudAgentsOrigin } from '../config.mjs';
import { createImageJobs } from './imageJobs.mjs';
import { verifyUploadedObject } from './storageValidation.mjs';
import { disabledModeration } from './moderation.mjs';
import { actorRuntime, venueReader } from './actorRuntime.mjs';
import { hasAdminAuthConfig, verifyAdminPasscode } from './adminAuth.mjs';

const COOKIE = 'qoder_venue_session';
const ADMIN_COOKIE = 'qoder_venue_admin';
const ADMIN_SESSION_TTL_MS = 8 * 3600_000;
const ADMIN_GUARD_ID = 'admin-login-guard-v1';
const PUBLIC_ORIGIN =
  (typeof process !== 'undefined' && process.env?.PUBLIC_ORIGIN) ||
  (typeof globalThis.Deno !== 'undefined' && globalThis.Deno.env?.get('PUBLIC_ORIGIN')) ||
  '';
const audioTypes = { 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a' };
const actions = new Set(['jump', 'backflip', 'dance', 'firework', 'coding', 'rally', 'locate', 'easter', 'wave', 'cheer']);
const fail = (code, status = 400) => { throw new VenueError(code, status); };
const json = (value, headers = {}) => Response.json(value, { headers: { 'cache-control': 'no-store', ...headers } });

function readCookieToken(request, name) {
  const token = request.headers.get('cookie')?.split(';').map(v => v.trim()).find(v => v.startsWith(name + '='))?.slice(name.length + 1);
  return token && /^[a-f0-9]{64}$/.test(token) ? token : null;
}

function isPrivateIpOrigin(originStr) {
  try {
    const host = new URL(originStr).hostname;
    return /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|22\.|100\.)/.test(host);
  } catch {
    return false;
  }
}

function resolveEffectiveOrigin(context, configuredOrigin, runtimePublicOrigin = '') {
  if (configuredOrigin) return configuredOrigin;
  if (runtimePublicOrigin) return runtimePublicOrigin;
  if (context?.publicOrigin) return context.publicOrigin;
  const reqOrigin = new URL(context.request.url).origin;
  const hdrOrigin = context.request.headers.get('origin') || '';
  if (isPrivateIpOrigin(reqOrigin) && /^https:\/\/[a-z0-9.-]+$/i.test(hdrOrigin) && !isPrivateIpOrigin(hdrOrigin)) {
    return hdrOrigin;
  }
  return reqOrigin;
}

function isSameOriginHost(reqOriginHeader, effectiveOrigin) {
  if (!reqOriginHeader || !effectiveOrigin) return false;
  if (reqOriginHeader === effectiveOrigin) return true;
  try {
    // 托管反代常在边缘终止 TLS 并以 http:// 转发内部，允许同 host 跨 http/https 匹配
    const a = new URL(reqOriginHeader);
    const b = new URL(effectiveOrigin);
    return a.host === b.host && (a.protocol === 'https:' || a.protocol === 'http:');
  } catch {
    return false;
  }
}

export function venueApplication({ db, storage, owner, getCurrentUser, imageCloud, imageCloudOptions, adminVerifier = null, adminKey = undefined, clock = Date.now, origin = PUBLIC_ORIGIN, moderation = disabledModeration }) {
  const repository = venueRepository(db, owner, clock);
  const runtime = actorRuntime(db, repository, owner, clock);
  const reader = venueReader(repository, runtime, owner, clock);
  const hydrate = async store => {
    const entries = store.state.participants.filter(entry => entry.status === 'active');
    const rows = await runtime.readMany(entries);
    for (const entry of entries) runtime.apply(entry, rows.get(entry.entryId));
  };
  // 新嘉宾入场无需扫描全部 80 个动作槽位；仅当本人已在场改造型或存在未分配槽位旧记录时按需读取，缩短世界行 CAS 窗口
  const hydrateForEnter = guestId => async store => {
    const targets = store.state.participants.filter(
      entry => entry.status === 'active' && (!Number.isInteger(entry.runtimeSlot) || entry.guestId === guestId)
    );
    if (!targets.length) return;
    const rows = await runtime.readMany(targets);
    for (const entry of targets) runtime.apply(entry, rows.get(entry.entryId));
  };
  const images = createImageJobs({
    repository: venueRepository(db, owner, clock, { worldId: 'venue-images-v1' }), storage, clock,
    cloud: imageCloud, cloudOptions: imageCloudOptions || { origin: cloudAgentsOrigin, getToken: () => '' },
    isShared: async url => {
      const world = await repository.readCached('venue-v2');
      return Boolean(
        world?.state.domain.participants.some(entry => entry.avatar?.aiSpriteUrl === url) ||
        world?.state.domain.pendingAiReviews?.some(r => r.avatar?.aiSpriteUrl === url)
      );
    },
    // 会场仍可能展示的成片地址（在场、排队、轮转候场、待审）：任务表回收时不得删除这些记录；走短 TTL 读缓存防高并发建单惊群读库。
    referencedUrls: async () => {
      const domain = (await repository.readCached('venue-v2'))?.state?.domain;
      const urls = new Set();
      for (const list of [domain?.participants, domain?.waitQueue, domain?.rotationPool, domain?.pendingAiReviews]) {
        for (const item of list || []) if (item?.avatar?.aiSpriteUrl) urls.add(item.avatar.aiSpriteUrl);
      }
      return urls;
    }
  });
  // 设备行创建后不再变化：按摘要缓存（有界），每个带 Cookie 的请求不再多付一次 DB 往返。
  const deviceCache = new Map();
  // /queue/poll 轮换推进防惊群：同实例单飞 + 2s 冷却，避免 60s 轮换边界上百台手机同时抢写世界行。
  let queuePollAdvanceInflight = null;
  let lastQueuePollAdvanceAt = 0;
  async function optionalDeviceId(context) {
    // 已登录时以平台核验身份为准；匿名访客使用独立的应用会话 Cookie。
    const user = await getCurrentUser(context);
    if (user?.id) return 'platform-' + await digest(owner + ':' + user.id);
    const token = readCookieToken(context.request, COOKIE);
    if (token) {
      const key = 'device-' + await digest(token);
      const cached = deviceCache.get(key);
      if (cached && cached.expiresAt > clock()) return cached.guestId;
      const row = await repository.read(key);
      if (row?.state.expiresAt > clock()) {
        if (deviceCache.size >= 20000) deviceCache.delete(deviceCache.keys().next().value);
        deviceCache.set(key, { guestId: row.state.guestId, expiresAt: row.state.expiresAt });
        return row.state.guestId;
      }
    }
    return null;
  }
  async function device(context, create = false, effectiveOrigin = origin) {
    const existingId = await optionalDeviceId(context);
    if (existingId) return { id: existingId, headers: {} };
    if (!create) fail('session_required', 401);
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const fresh = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
    const id = crypto.randomUUID();
    await repository.insert('device-' + await digest(fresh), { guestId: id, expiresAt: clock() + 30 * 86400000 });
    return { id, headers: { 'set-cookie': `${COOKIE}=${fresh}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000${effectiveOrigin.startsWith('https:') ? '; Secure' : ''}` } };
  }
  const adminGuardRepo = venueRepository(db, owner, clock, { worldId: ADMIN_GUARD_ID });
  const adminCookieHeader = (value, maxAge, effectiveOrigin = origin) =>
    `${ADMIN_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${effectiveOrigin.startsWith('https:') ? '; Secure' : ''}`;
  async function readAdminSession(request) {
    if (!hasAdminAuthConfig({ verifier: adminVerifier, plainKey: adminKey })) return { configured: false, authenticated: false, keyId: null };
    const token = readCookieToken(request, ADMIN_COOKIE);
    if (!token) return { configured: true, authenticated: false, keyId: null };
    const keyId = 'admin-session-' + await digest(token);
    const row = await repository.read(keyId);
    const valid = Boolean(row?.state?.owner === owner && row.state.authenticated === true && row.state.expiresAt > clock());
    return { configured: true, authenticated: valid, keyId };
  }
  async function requireAdminSession(request) {
    const status = await readAdminSession(request);
    if (!status.configured) fail('admin_not_configured', 503);
    if (!status.authenticated) fail('admin_auth_required', 401);
  }
  function rate(state, id, max) {
    const key = id + ':' + max;
    if (state.rate.filter(item => item.key === key).length >= max) fail('rate_limited', 429);
    state.rate.push({ key, at: clock() });
  }
  return async (context, options = {}) => {
    const request = context.request, url = new URL(request.url);
    const path = url.pathname.replace(/^\/(?:functions\/v1\/)?(?:app|app-d[0-9a-f]{32})\/venue/, '');
    const effectiveOrigin = resolveEffectiveOrigin(context, origin, options?.publicOrigin || '');
    try {
      if (!['GET', 'POST'].includes(request.method)) fail('method_not_allowed', 405);
      if (request.method === 'POST' && !isSameOriginHost(request.headers.get('origin'), effectiveOrigin)) {
        console.error('[venue] origin rejected', request.headers.get('origin'), 'expected:', effectiveOrigin);
        fail('invalid_origin', 403);
      }
      if (path === '/session' && request.method === 'GET') {
        const session = await device(context, true, effectiveOrigin);
        return json({ guestId: session.id, nickname: allocateExclusiveNickname(session.id) }, session.headers);
      }
      if (path === '/qrcode.svg' && request.method === 'GET') {
        return new Response(renderQrSvg(effectiveOrigin + '/join.html'), { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=300' } });
      }
      if (path === '/state' && request.method === 'GET') {
        const session = url.searchParams.has('guestId') ? await device(context, false, effectiveOrigin) : null;
        const lite = url.searchParams.get('lite') === '1';
        const snap = lite ? await reader.snapshotLite(session?.id) : await reader.snapshot(session?.id);
        return json({ ...snap,
          aiEnabled: images.configured(), joinUrls: { localhost: effectiveOrigin + '/join.html', lan: effectiveOrigin + '/join.html' } });
      }
      if (path === '/events' && request.method === 'GET') {
        return json(await reader.events(url.searchParams.get('after') || '0'));
      }
      if (path.startsWith('/audio/') && request.method === 'GET') {
        const id = path.slice(7);
        if (!/^[0-9a-f-]{36}\.(mp3|wav|ogg|m4a)$/.test(id)) fail('not_found', 404);
        const row = await repository.read('audio-' + id);
        if (!row?.state.ready) fail('not_found', 404);
        const file = await storage.download(row.state.path);
        return new Response(file.body, { headers: { 'content-type': row.state.mime, 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff' } });
      }
      if (path === '/admin/session' && request.method === 'GET') {
        const status = await readAdminSession(request);
        return json({ ok: true, authenticated: status.authenticated });
      }
      if (path === '/admin/logout' && request.method === 'POST') {
        const status = await readAdminSession(request);
        if (status.keyId) {
          await db.from('event_world').update({ state: { owner, authenticated: false, expiresAt: 0 } }).eq('id', status.keyId).select('id');
        }
        return json({ ok: true, authenticated: false }, { 'set-cookie': adminCookieHeader('', 0, effectiveOrigin) });
      }
      if (path === '/admin/login' && request.method === 'POST') {
        if (!hasAdminAuthConfig({ verifier: adminVerifier, plainKey: adminKey })) fail('admin_not_configured', 503);
        const body = await inputJson(request, 4096);
        await adminGuardRepo.transact((_, guardState) => {
          guardState.rate = (guardState.rate || []).filter(item => item.at > clock() - 60_000);
          if (guardState.rate.length >= 5) fail('admin_rate_limited', 429);
          return null;
        });
        const matched = await verifyAdminPasscode(body.passcode, { verifier: adminVerifier, plainKey: adminKey });
        if (!matched) {
          await adminGuardRepo.transact((_, guardState) => {
            guardState.rate = (guardState.rate || []).filter(item => item.at > clock() - 60_000);
            guardState.rate.push({ key: 'admin_login_fail', at: clock() });
            return null;
          });
          fail('invalid_admin_key', 401);
        }
        const bytes = crypto.getRandomValues(new Uint8Array(32));
        const fresh = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
        await repository.insert('admin-session-' + await digest(fresh), {
          owner,
          authenticated: true,
          createdAt: clock(),
          expiresAt: clock() + ADMIN_SESSION_TTL_MS
        });
        return json({ ok: true, authenticated: true }, { 'set-cookie': adminCookieHeader(fresh, Math.floor(ADMIN_SESSION_TTL_MS / 1000), effectiveOrigin) });
      }
      if (path.startsWith('/admin/')) {
        await requireAdminSession(request);
        if (path === '/admin/ai-metrics' && request.method === 'GET') {
          return json(await images.getMetrics());
        }
        if (path === '/admin/ai-logs' && request.method === 'GET') {
          const world = await repository.read('venue-v2');
          return json(await images.listErrorLogs({
            level: url.searchParams.get('level') || 'all',
            q: url.searchParams.get('q') || '',
            page: url.searchParams.get('page'),
            pageSize: url.searchParams.get('pageSize'),
            limit: url.searchParams.get('limit'),
            worldDomain: world?.state?.domain || null
          }));
        }
        if (path === '/admin/audit/images' && request.method === 'GET') {
          const world = await repository.read('venue-v2');
          return json(await images.listAudit({
            page: url.searchParams.get('page'),
            pageSize: url.searchParams.get('pageSize'),
            status: url.searchParams.get('status') || 'ready',
            q: url.searchParams.get('q') || '',
            worldDomain: world?.state?.domain || null
          }));
        }
        if (path.startsWith('/admin/audit/image/') && request.method === 'GET') {
          return await images.adminImage(path.slice('/admin/audit/image/'.length));
        }
        if (path === '/admin/queue' && request.method === 'GET') {
          const world = await repository.read('venue-v2');
          const view = new VenueStore({ now: clock });
          if (world?.state?.domain) view.state = world.state.domain;
          return json({ ok: true, ...view.getWaitQueueView({
            page: url.searchParams.get('page'),
            pageSize: url.searchParams.get('pageSize'),
            q: url.searchParams.get('q') || ''
          }) });
        }
        if (request.method !== 'POST') fail('method_not_allowed', 405);
        const body = await inputJson(request, path === '/admin/audio-upload' ? 12 * 1024 * 1024 : 8192);
        if (path === '/admin/audio-upload' && !body.clear) {
          if (!['spawn', 'bubble', 'bgm', 'easter'].includes(body.slot)) fail('invalid_audio_slot');
          const match = /^data:(audio\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(body.dataUrl || '');
          if (!match || !audioTypes[match[1]]) fail('invalid_audio');
          const binary = atob(match[2]);
          if (!binary.length || binary.length > 8 * 1024 * 1024) fail('audio_too_large', 413);
          const id = crypto.randomUUID() + '.' + audioTypes[match[1]], objectPath = 'venue-audio/' + id;
          await repository.insert('audio-' + id, { path: objectPath, mime: match[1], ready: false });
          await storage.upload(objectPath, Uint8Array.from(binary, value => value.charCodeAt(0)), { contentType: match[1], upsert: false });
          await verifyUploadedObject(await storage.download(objectPath), { maxBytes: 8 * 1024 * 1024, expectedBytes: binary.length, allowedContentTypes: [match[1]] });
          const updated = await db.from('event_world').update({ state: { path: objectPath, mime: match[1], ready: true } }).eq('id', 'audio-' + id).select('id');
          if (updated.error) fail('storage_unavailable', 503);
          const sound = await repository.transact(store => store.updateSoundConfig({ customFiles: { [body.slot]: `/functions/v1/app/venue/audio/${id}` }, ...(body.slot === 'bgm' ? { bgmEnabled: true } : {}) }));
          return json({ ok: true, sound });
        }
        if (path === '/admin/moderation-probe') return json({ ok: true, moderation: await moderation.probe() });
        if (path === '/admin/ai-logs/clear') {
          return json(await images.clearErrorLogs());
        }
        if (path === '/admin/ai-prune') {
          return json(await images.pruneUnreferenced({ minAgeMs: body.minAgeMs }));
        }
        if (path === '/admin/ai-metrics/reset') {
          return json(await images.resetMetrics());
        }
        if (path === '/admin/ai-concurrency') {
          return json(await images.setMaxConcurrent(body.maxConcurrent, body.sendSpacingMs, body.cutoutFallbackEnabled, body.maxImagesPerGuest));
        }
        return json(await repository.transact((store, state) => {
          if (path === '/admin/settings') return { ok: true, venue: store.updateVenueSettings(body), sound: store.state.soundConfig };
          if (path === '/admin/sound') return { ok: true, sound: store.updateSoundConfig(body) };
          if (path === '/admin/audio-upload') {
            if (!['spawn', 'bubble', 'bgm', 'easter'].includes(body.slot)) fail('invalid_audio_slot');
            return { ok: true, sound: store.updateSoundConfig({ customFiles: { [body.slot]: null } }) };
          }
          if (path === '/admin/rehearsal') {
            return {
              ok: true,
              venue: body.clear
                ? store.clearRehearsalCrowd()
                : store.seedRehearsalCrowd(
                    Math.min(80, Number(body.count) || (body.mode === 'ai' ? 40 : 80)),
                    { mode: body.mode === 'ai' ? 'ai' : 'preset' }
                  )
            };
          }
          if (path === '/admin/reset-stage') {
            if (body.confirm !== true) fail('invalid_input');
            store.state.participants = [];
            store.state.spotlightFeed = [];
            store.state.totalRealEntries = 0;
            store.state.uniqueRealGuests = [];
            store.state.guestNicknames = {};
            store.state.waitQueue = [];
            store.state.rotationPool = [];
            store.state.idempotencyMap = {};
            state.events = [];
            state.receipts = {};
            const snapshot = store.getSnapshot();
            state.events.push({ seq: ++state.cursor, at: clock(), type: 'rehearsal_synced', data: { participants: snapshot.participants, venue: snapshot.venue } });
            return { ok: true, venue: snapshot.venue };
          }
          if (path === '/admin/remove') return { ok: true, removed: store.removeParticipant(body.entryId) };
          if (path === '/admin/ai-review') {
            const entry = store.reviewAiParticipant({ entryId: body.entryId, reviewId: body.reviewId, decision: body.decision });
            return { ok: Boolean(entry), entry };
          }
          if (path === '/admin/party-wave' || path === '/admin/meteor-easter') {
            state.events.push({ seq: ++state.cursor, at: clock(), type: path.endsWith('party-wave') ? 'party_wave' : 'meteor_easter', data: { timestamp: clock() } });
            return { ok: true };
          }
          if (path === '/admin/simulate-burst') {
            const count = Math.max(1, Math.min(8, Number(body.count) || 4));
            const created = [];
            for (let i = 0; i < count; i++) {
              const guestId = 'simulation-' + crypto.randomUUID();
              const { entry } = store.enter({ guestId, avatar: createRandomAvatar(i), requestId: guestId, isSimulatedReal: true });
              entry.isRehearsal = true; store.state.totalRealEntries--; store.state.uniqueRealGuests = store.state.uniqueRealGuests.filter(id => id !== guestId); created.push(entry);
            }
            return { ok: true, created };
          }
          fail('not_found', 404);
        }, { prepare: hydrate }));
      }
      if (path.startsWith('/generated/') && request.method === 'GET') {
        const viewerId = await optionalDeviceId(context);
        return await images.image(viewerId, path.slice('/generated/'.length));
      }
      if (path.startsWith('/ai-avatar/')) {
        if (!images.configured()) fail('ai_not_configured', 503);
        if (path === '/ai-avatar/status' && request.method === 'GET') {
          return json(await images.queueStatus());
        }
        if (path === '/ai-avatar/active' && request.method === 'GET') {
          const viewerId = await optionalDeviceId(context);
          return json({ ok: true, job: viewerId ? await images.active(viewerId) : null });
        }
        const session = await device(context);
        if (path === '/ai-avatar/jobs' && request.method === 'POST') {
          const contentType = String(request.headers.get('content-type') || '').toLowerCase();
          let payload;
          if (contentType.includes('multipart/form-data')) {
            const form = await request.formData();
            const file = form.get('photo');
            if (!file || typeof file.arrayBuffer !== 'function') fail('invalid_photo', 400);
            if (file.size > 3 * 1024 * 1024) fail('photo_too_large', 413);
            payload = {
              requestId: String(form.get('requestId') || ''),
              consent: String(form.get('consent') || '') === 'true',
              styleMode: String(form.get('styleMode') || 'human-pixel'),
              nickname: String(form.get('nickname') || ''),
              photoBytes: new Uint8Array(await file.arrayBuffer()),
              photoMime: String(file.type || '')
            };
          } else {
            payload = await inputJson(request, 5 * 1024 * 1024);
          }
          return json({ ok: true, job: await images.create(session.id, payload) });
        }
        if (path === '/ai-avatar/cutout-fallback' && request.method === 'POST') {
          const contentType = String(request.headers.get('content-type') || '').toLowerCase();
          if (!contentType.includes('multipart/form-data')) fail('invalid_photo', 400);
          const form = await request.formData();
          const file = form.get('image');
          if (!file || typeof file.arrayBuffer !== 'function') fail('invalid_photo', 400);
          if (file.size > 3 * 1024 * 1024) fail('photo_too_large', 413);
          return json({
            ok: true,
            job: await images.createCutoutFallback(session.id, {
              requestId: String(form.get('requestId') || ''),
              consent: String(form.get('consent') || '') === 'true',
              nickname: String(form.get('nickname') || ''),
              imageBytes: new Uint8Array(await file.arrayBuffer()),
              imageMime: String(file.type || '')
            })
          });
        }
        const match = /^\/ai-avatar\/jobs\/(img_[a-f0-9]{32})(\/(?:advance|cancel|cutout-fallback))?$/.exec(path);
        if (match && request.method === 'GET' && !match[2]) return json({ ok: true, job: await images.read(session.id, match[1]) });
        if (match?.[2] === '/cutout-fallback' && request.method === 'POST') {
          const contentType = String(request.headers.get('content-type') || '').toLowerCase();
          if (!contentType.includes('multipart/form-data')) fail('invalid_photo', 400);
          const form = await request.formData();
          const file = form.get('image');
          if (!file || typeof file.arrayBuffer !== 'function') fail('invalid_photo', 400);
          if (file.size > 3 * 1024 * 1024) fail('photo_too_large', 413);
          return json({
            ok: true,
            job: await images.completeCutoutFallback(session.id, match[1], {
              imageBytes: new Uint8Array(await file.arrayBuffer()),
              imageMime: String(file.type || '')
            })
          });
        }
        if (match?.[2] && request.method === 'POST') return json({ ok: true, job: await (match[2] === '/cancel' ? images.cancel : images.advance)(session.id, match[1]) });
        fail('not_found', 404);
      }
      if (path === '/queue/advance' && request.method === 'POST') {
        const current = await reader.read();
        const checkStore = new VenueStore({ now: clock });
        checkStore.state = current.domain;
        if (!checkStore.needsQueueOrLeaseCommit()) {
          return json({ ok: true, advanced: false, venue: current.snapshot.venue });
        }
        return json(await repository.transact(store => {
          const advanced = store.advanceQueueAndLeases();
          return { ok: true, advanced, venue: store.getVenueMeta() };
        }, { prepare: hydrate }));
      }
      if (request.method !== 'POST') fail('not_found', 404);
      const session = await device(context), body = await inputJson(request);
      if (path === '/queue/poll') {
        // 公共轮询优先读短 TTL 缓存；若缓存里既不在场也不在队列，再直读一次权威数据，避免陈旧快照把“刚入场/刚入队”误判为“已不在队列”。
        let worldRow = await repository.readCached('venue-v2');
        let checkStore = new VenueStore({ now: clock });
        const load = () => {
          if (worldRow && (worldRow.state.owner !== owner || worldRow.state.schema !== 2)) fail('invalid_venue_owner', 503);
          checkStore = new VenueStore({ now: clock });
          if (worldRow) checkStore.state = worldRow.state.domain;
          return checkStore.getGuestStatus(session.id);
        };
        let guest = load();
        if (!guest?.activeEntry && !guest?.queue) {
          worldRow = await repository.read('venue-v2');
          guest = load();
        }
        if (queuePollAdvanceInflight) {
          await queuePollAdvanceInflight;
          worldRow = await repository.readCached('venue-v2');
          guest = load();
        }
        const nowTs = clock();
        const inCooldown = lastQueuePollAdvanceAt > 0 && nowTs >= lastQueuePollAdvanceAt && nowTs - lastQueuePollAdvanceAt < 2000;
        if (inCooldown && checkStore.needsQueueOrLeaseCommit()) {
          // 刚刚完成的推进事务已失效旧缓存，重新读取最新快照避免返回推进前的陈旧排队状态。
          worldRow = await repository.readCached('venue-v2');
          guest = load();
        }
        if (!checkStore.needsQueueOrLeaseCommit() || inCooldown) {
          if (guest?.activeEntry) {
            const rows = await runtime.readMany([guest.activeEntry]);
            runtime.apply(guest.activeEntry, rows.get(guest.activeEntry.entryId));
          }
          return json({
            ok: true,
            queued: Boolean(guest?.queue),
            entry: guest?.activeEntry || null,
            queue: guest?.queue || null,
            guest,
            venue: checkStore.getVenueMeta()
          });
        }
        // 同实例并发 /queue/poll 合并为一次推进写事务，避免满员轮换瞬间数百台手机同时抢写 venue-v2。
        if (!queuePollAdvanceInflight) {
          queuePollAdvanceInflight = repository.transact(store => {
            store.advanceQueueAndLeases();
            return true;
          }, { prepare: hydrate }).then(() => {
            lastQueuePollAdvanceAt = clock();
          }).finally(() => {
            queuePollAdvanceInflight = null;
          });
        }
        await queuePollAdvanceInflight;
        worldRow = await repository.readCached('venue-v2');
        guest = load();
        if (guest?.activeEntry) {
          const rows = await runtime.readMany([guest.activeEntry]);
          runtime.apply(guest.activeEntry, rows.get(guest.activeEntry.entryId));
        }
        return json({
          ok: true,
          queued: Boolean(guest?.queue),
          entry: guest?.activeEntry || null,
          queue: guest?.queue || null,
          guest,
          venue: checkStore.getVenueMeta()
        });
      }
      if (path === '/queue/cancel') {
        return json(await repository.transact(store => {
          const cancelled = store.cancelQueue(session.id);
          const guest = store.getGuestStatus(session.id);
          return { ok: true, cancelled, guest, venue: store.getVenueMeta() };
        }, { prepare: hydrateForEnter(session.id) }));
      }
      // guestId 由平台身份或安全 Cookie 对应记录决定，客户端传入的身份永不参与权限判断。
      // 仅透传白名单字段：isSimulatedReal 等内部标记只能由服务端管理路由置位，永不接受客户端输入。
      const command = { guestId: session.id, nickname: body.nickname, avatar: body.avatar, requestId: body.requestId, type: body.type, text: body.text, x: body.x, y: body.y };
      if (path === '/enter') {
        if (typeof body.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(body.requestId)) fail('invalid_request_id');
        if (!isValidAvatarConfig(body.avatar)) fail('invalid_avatar');
        const requestedStem = typeof body.nickname === 'string' ? body.nickname.trim().replace(/-\d+$/, '') : '';
        const candidateNickname = isPoolBaseNickname(requestedStem) ? requestedStem : allocateExclusiveNickname(session.id);
        if ((await moderation.check(candidateNickname)).decision === 'reject') fail('nickname_rejected', 403);
        await images.authorize(session.id, body.avatar);
        command.requestId = session.id + ':' + body.requestId;
        const fingerprint = await digest(JSON.stringify({ nickname: isPoolBaseNickname(requestedStem) ? requestedStem : '', avatar: normalizeAvatarConfig(body.avatar) }));
        return json(await repository.transact((store, state) => {
          rate(state, session.id, 4);
          if (state.receipts[command.requestId] && state.receipts[command.requestId] !== fingerprint) fail('idempotency_conflict', 409);
          const result = store.enter(command); state.receipts[command.requestId] = fingerprint;
          const keys = Object.keys(state.receipts); if (keys.length > 500) delete state.receipts[keys[0]];
          return { ok: true, ...result, guest: store.getGuestStatus(session.id), venue: store.getVenueMeta() };
        }, { maxAttempts: 128, timeBudgetMs: 14000, prepare: hydrateForEnter(session.id) }));
      }
      if (path === '/action' || path === '/move') {
        if (path === '/action' && (!actions.has(body.type) || (body.text != null && (typeof body.text !== 'string' || body.text.length > 100)))) fail('invalid_action');
        if (path === '/move' && (!Number.isFinite(body.x) || !Number.isFinite(body.y) || body.x < 0.06 || body.x > 0.94 || body.y < 0.36 || body.y > 0.91)) fail('invalid_move');
        let { entry, domain } = await reader.participant(session.id);
        if (!Number.isInteger(entry.runtimeSlot)) {
          await repository.transact(() => null, { prepare: hydrate });
          ({ entry, domain } = await reader.participant(session.id));
        }
        return json(await runtime.transact(entry, domain, (store, state) => {
          rate(state, session.id, path === '/action' ? 8 : 2);
          return path === '/action' ? { ok: true, action: store.triggerAction(command) } : { ok: true, move: store.moveParticipant(command) };
        }));
      }
      return json(await repository.transact((store, state) => {
        if (path === '/leave') return { ok: true, ...store.leave(command), guest: store.getGuestStatus(session.id) };
        fail('not_found', 404);
      }, { prepare: hydrateForEnter(session.id) }));
    } catch (error) {
      const safe = error instanceof VenueError || (typeof error?.code === 'string' && Number.isInteger(error.status) && error.status >= 400 && error.status < 500);
      const imageError = {
        image_setup_busy: 'AI 生图通道正在预热中，请稍候几秒再试，或先体验「套装搭配」。',
        image_queue_busy: '现场同时生图人数较多，请稍候几秒再试，或选用「套装搭配」立即登场。',
        image_queue_full: '现场排队生图的人太多啦，请稍等片刻再点「重新排队生成」，或先选「套装搭配」秒速登场。',
        image_busy: '你已有一个 Avatar 正在排队或生成中，请等待完成或先点击取消。',
        image_guest_quota: '你本次参会的 AI 生图次数已达上限，可直接选用已生成形象或「套装搭配」。',
        image_job_not_found: '未找到对应的生图记录，请重新生成或选用「套装搭配」。',
        invalid_ai_avatar: '当前 AI 形象状态已过期，请重新生成或选用「套装搭配」。',
        photo_consent_required: '请确认同意将照片用于生成本次大会 Avatar。',
        invalid_style: '所选生成风格暂不支持，请刷新页面后重试。',
        ai_review_rejected: '该 AI 形象未通过现场审核，请换一张真人照片或选用「套装搭配」。',
        queue_full: '当前舞台排队人数较多，请稍候片刻再试。',
        venue_capacity: '当前舞台人数爆满，请稍候片刻再试。',
        venue_paused: '当前大屏互动暂未开启，请留意现场主持人口播。',
        write_conflict: '现场同时登场人数较多，请稍候 1 秒再试。',
        idempotency_conflict: '请求正在处理中，请重新点击或刷新页面后再试。',
        not_on_stage: '你的本轮舞台时间已结束，随时可再次登台互动。',
        session_required: '入场会话已过期，正在为你刷新，请再点一次。',
        invalid_move: '请点击舞台地面有效区域移动角色。',
        rate_limited: '你点击得太快啦，请稍候 1～2 秒再试。',
        admin_auth_required: '请先输入管理密钥登录导播台。',
        invalid_admin_key: '管理密钥无效，请核对后重试。',
        admin_rate_limited: '验证尝试过于频繁，请 1 分钟后再试。',
        admin_not_configured: '管理密钥尚未配置。',
        nickname_rejected: '这个昵称暂不适合现场大屏，请点「🎲 换一个」后再试。',
        photo_too_large: '图片体积超过 3MB，请换一张较小的人物照片后重试。',
        ai_not_configured: '现场 AI 生图暂未开启，请直接使用「套装搭配」登场。',
        image_not_enabled: '现场 AI 生图暂未开启，请直接使用「套装搭配」登场。',
        login_required: '请先刷新页面获取参会身份后再试。',
        invalid_photo: '暂不支持该图片格式，请选择 JPG、PNG 或 WebP 人物照片。',
        image_history_full: '现场 AI 生图名额已满，请直接选用「套装搭配」秒速登场。'
      };
      if (!imageError[error?.code]) {
        console.error('[venue] unhandled/unmapped error:', error?.code || error?.name, error?.status || 503, error?.message || '');
      }
      return Response.json({ ok: false, code: safe ? error.code : 'service_unavailable', error: imageError[error.code] || '现场互动人数较多，请稍候片刻再试' }, { status: safe ? error.status : 503 });
    }
  };
}
