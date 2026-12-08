import { AppError, readWorld, transact } from './store.mjs';

export const ACTION_TTL_MS=5000;
export const MAX_ACTION_EVENTS=800;
export const MAX_ACTION_RECEIPTS=9600;
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
export const MAX_JSON_BYTES = Math.ceil(MAX_PHOTO_BYTES * 4 / 3) + 16384;
const fail = (code, status = 400) => { throw new AppError(code, status); };
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
function keys(value, required, optional = []) {
  if (!isRecord(value) || required.some(key => !(key in value)) ||
      Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) fail('INVALID_INPUT');
}
export async function jsonInput(request, maximum = MAX_JSON_BYTES) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') fail('INVALID_CONTENT_TYPE', 415);
  const reader = request.body?.getReader();
  if (!reader) fail('INVALID_INPUT');
  const chunks = []; let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      length += value.length;
      if (length > maximum) { await reader.cancel(); fail('PAYLOAD_TOO_LARGE', 413); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { fail('INVALID_JSON'); }
  if (!isRecord(value)) fail('INVALID_INPUT');
  return value;
}
export function validateDiy(avatar) {
  keys(avatar, ['kind', 'face', 'hair', 'outfit', 'accessories']);
  if (avatar.kind !== 'diy' || !['face', 'hair', 'outfit'].every(key => Number.isInteger(avatar[key]) && avatar[key] >= 0 && avatar[key] <= 5) ||
      !Array.isArray(avatar.accessories) || avatar.accessories.length > 6 || new Set(avatar.accessories).size !== avatar.accessories.length ||
      !avatar.accessories.every(value => Number.isInteger(value) && value >= 0 && value <= 5) ||
      (avatar.accessories.includes(0) && avatar.accessories.includes(2))) fail('INVALID_AVATAR');
  return structuredClone(avatar);
}
export function decodePhoto(value, maximum = MAX_PHOTO_BYTES) {
  if (typeof value !== 'string') fail('INVALID_PHOTO');
  const match = value.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match || match[2].length % 4 !== 0) fail('INVALID_PHOTO');
  const size = match[2].length / 4 * 3 - (match[2].endsWith('==') ? 2 : match[2].endsWith('=') ? 1 : 0);
  if (size > maximum) fail('PHOTO_TOO_LARGE', 413);
  let binary; try { binary = atob(match[2]); } catch { fail('INVALID_PHOTO'); }
  if (btoa(binary) !== match[2]) fail('INVALID_PHOTO');
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  const prefix = (...expected) => expected.every((value, index) => bytes[index] === value);
  const mimeType = match[1];
  const signature = mimeType === 'image/png' ? prefix(137, 80, 78, 71, 13, 10, 26, 10) :
    mimeType === 'image/jpeg' ? prefix(255, 216, 255) :
      prefix(82, 73, 70, 70) && bytes.length >= 12 && new TextDecoder().decode(bytes.slice(8, 12)) === 'WEBP';
  if (!signature) fail('INVALID_PHOTO');
  return { bytes, mimeType };
}
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (isRecord(value)) return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  return JSON.stringify(value);
}
async function fingerprint(body) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(body))));
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}
function current(state, ownerId) { return [...state.active, ...state.queue].find(entry => !entry.demo && entry.ownerId === ownerId); }
function finish(state, entry, at, reason) {
  entry.status = reason === 'removed' ? 'removed' : 'finished';
  entry.endedAt = at; entry.endReason = reason;
  state.history.push(entry);
}
function drain(state, at) {
  if (!state.event.open) return;
  while (state.active.length < state.event.capacity && state.queue.length) {
    const entry = state.queue.shift();
    entry.status = 'active'; entry.startedAt = at; entry.expiresAt = at + state.event.durationMs;
    state.active.push(entry);
  }
}
// GET uses this on a clone only. Lazy settlement uses historical expiry times,
// not the poll time, so queue deadlines are independent of client polling.
export function settle(state, now) {
  for (;;) {
    const at = Math.min(...state.active.map(entry => entry.expiresAt));
    if (at > now || !Number.isFinite(at)) break;
    const ended = state.active.filter(entry => entry.expiresAt <= at);
    state.active = state.active.filter(entry => entry.expiresAt > at);
    for (const entry of ended) finish(state, entry, at, 'expired');
    drain(state, at);
  }
  drain(state, now);
  // A crashed invocation never re-dispatches a provider call. Unknown jobs retain
  // their quota slot until a trusted provider reconciliation is implemented.
  for (const job of state.jobs) {
    if (job.status === 'running' && job.deadlineAt <= now) { job.status = 'unknown'; job.updatedAt = now; job.error = 'PROVIDER_OUTCOME_UNKNOWN'; }
  }
  state.actionSequence??=0; state.actions??=[]; state.actionReceipts??=[]; state.actionRateLog??=[];
  const activeIds=new Set(state.active.map(entry=>entry.id));
  state.actions=state.actions.filter(action=>action.expiresAt>now&&activeIds.has(action.entranceId));
  state.actionReceipts=state.actionReceipts.filter(receipt=>activeIds.has(receipt.entranceId));
  state.actionRateLog=state.actionRateLog.filter(item=>item.createdAt>now-1000);
  return state;
}
function entranceView(entry) {
  if (!entry) return null;
  const { ownerId, requestId, ...safe } = entry;
  return structuredClone(safe);
}
function jobView(job) {
  if (!job) return null;
  const { ownerId, fingerprint: hash, ...safe } = job;
  return structuredClone(safe);
}
function receipt(state, user, operation, requestId, hash) {
  const found = state.receipts.find(item => item.ownerId === user.id && item.operation === operation && item.requestId === requestId);
  if (found && found.fingerprint !== hash) fail('IDEMPOTENCY_CONFLICT', 409);
  return found;
}
export function apiPath(url) {
  const path = new URL(url).pathname;
  const match = path.match(/^\/(?:functions\/v1\/)?(?:app|app-d[0-9a-f]{32})(\/.*)?$/);
  return match ? match[1] || '/' : null;
}
const methods = new Map([
  ['/api/session', 'GET'], ['/api/me', 'GET'], ['/api/scene', 'GET'],
  ['/api/enter', 'POST'], ['/api/leave', 'POST'], ['/api/generate', 'POST'], ['/api/actions','POST'],
  ['/api/admin/event', 'POST'], ['/api/admin/remove', 'POST'], ['/api/admin/reset-demo', 'POST'],
]);
export function application({ store, getCurrentUser, requireUser, mode = 'cloud', trustedOwner = /** @type {string|null} */ (null),
  provider = null, clock = () => Date.now(), uuid = () => crypto.randomUUID() }) {
  if (!store || !getCurrentUser || !requireUser) throw new TypeError('Application dependencies are required');
  const mutate = command => transact(store, command, { trustedOwner });
  const admin = (state, user) => {
    if (!trustedOwner || user.id !== trustedOwner || state.adminOwner !== trustedOwner) fail('FORBIDDEN', 403);
  };
  const aiAvailable = () => Boolean(provider?.configured === true && typeof provider.generate === 'function');
  const blocked = (state, user) => { if (state.blockedUsers.includes(user.id)) fail('ENTRY_BLOCKED', 403); };
  async function handle(ctx) {
    const { request } = ctx; const path = apiPath(request.url);
    const jobMatch = path?.match(/^\/api\/jobs\/([A-Za-z0-9_-]{1,128})$/);
    const method = methods.get(path) || (jobMatch ? 'GET' : null);
    if (!method) fail('NOT_FOUND', 404);
    if (request.method !== method) fail('METHOD_NOT_ALLOWED', 405);
    const now = clock();
    if (path === '/api/session' || path === '/api/scene' || path === '/api/me' || jobMatch) {
      const user = path === '/api/session' || path === '/api/scene' ? await getCurrentUser(ctx) : await requireUser(ctx);
      const row = await readWorld(store, trustedOwner);
      const state = settle(structuredClone(row.state), now);
      if (path === '/api/session') return {
        mode, user: user ? { id: user.id, displayName: user.displayName ?? user.name ?? '', isOwner: Boolean(trustedOwner && state.adminOwner === trustedOwner && user.id === trustedOwner) } : null,
        capabilities: { ai: aiAvailable() }, event: state.event,
      };
      if (path === '/api/scene') {
        const real = entry => !entry.demo;
        const all = [...state.history, ...state.active, ...state.queue];
        const rawAfter=new URL(request.url).searchParams.get('after');
        const after=rawAfter===null?null:Number(rawAfter);
        if(after!==null&&(!Number.isSafeInteger(after)||after<0))fail('INVALID_INPUT');
        const rawActionAfter=new URL(request.url).searchParams.get('actionAfter');
        const actionAfter=rawActionAfter===null?0:Number(rawActionAfter);
        if(!Number.isSafeInteger(actionAfter)||actionAfter<0)fail('INVALID_INPUT');
        const arrivals=(after===null?state.active.filter(real):all.filter(entry=>real(entry)&&entry.sequence>after))
          .filter(entry=>entry.status!=='removed'&&!state.blockedUsers.includes(entry.ownerId)&&entry.shareConsent).sort((a,b)=>a.sequence-b.sequence).slice(0,80);
        return {
          active: state.active.map(entranceView), queued: state.queue.map(entranceView),
          recent: state.history.slice(-20).reverse().map(entranceView), event: state.event,
          counts: { active: state.active.filter(real).length, queued: state.queue.filter(real).length, unique: state.visitors.length, total: state.sequence },
          demoCounts: { active: state.active.filter(entry => entry.demo).length, queued: state.queue.filter(entry => entry.demo).length, total: all.filter(entry => entry.demo).length },
          serverNow: now, version: row.version, cursor:after===null?state.sequence:(arrivals.at(-1)?.sequence??state.sequence),
          actions:state.actions.filter(action=>action.sequence>actionAfter).map(action=>structuredClone(action)), actionCursor:state.actionSequence,
          arrivals:arrivals.map(entranceView), revoked:all.filter(entry=>entry.status==='removed'||entry.endReason==='demo-reset'||(!entry.demo&&state.blockedUsers.includes(entry.ownerId))).map(entry=>entry.id),
        };
      }
      if (path === '/api/me') {
        const ownedView = entry => entry ? {...entranceView(entry), requestId:entry.requestId} : null;
        return {
          entrance: ownedView(current(state, user.id) || state.history.findLast(entry => !entry.demo && entry.ownerId === user.id)),
          jobs: state.jobs.filter(job => job.ownerId === user.id).map(jobView),
          history: state.history.filter(entry => !entry.demo && entry.ownerId === user.id).reverse().map(ownedView),
          serverNow:now, event:state.event, blocked:state.blockedUsers.includes(user.id),
          user:{id:user.id,displayName:user.displayName??user.name??''},
        };
      }
      const job = state.jobs.find(item => item.id === jobMatch[1] && item.ownerId === user.id);
      if (!job) fail('NOT_FOUND', 404);
      return { job: jobView(job) };
    }
    const user = await requireUser(ctx);
    const expectedPrincipal=request.headers.get('x-entry-expected-user');
    if(expectedPrincipal&&expectedPrincipal!==user.id)fail('ACCOUNT_CHANGED',403);
    // Authorize admin before body parsing and before any database write.
    if (path.startsWith('/api/admin/')) {
      if (!trustedOwner || user.id !== trustedOwner) fail('FORBIDDEN', 403);
      const row = await readWorld(store, trustedOwner); admin(row.state, user);
    }
    const body = await jsonInput(request, path === '/api/generate' ? MAX_JSON_BYTES : 8192);
    if(path==='/api/actions'){
      keys(body,['requestId','entranceId','kind']);
      if(!identifier(body.requestId)||!identifier(body.entranceId)||!['jump','wave'].includes(body.kind))fail('INVALID_INPUT');
      const hash=await fingerprint(body),actionId=uuid();
      return (await mutate(state=>{
        const at=clock();settle(state,at);blocked(state,user);
        const entry=[...state.active,...state.queue,...state.history].find(item=>item.id===body.entranceId&&!item.demo&&item.ownerId===user.id);
        if(!entry)fail('NOT_FOUND',404);
        if(entry.status!=='active'||entry.expiresAt<=at||current(state,user.id)?.id!==entry.id)fail('ACTION_NOT_ACTIVE',409);
        const previous=state.actionReceipts.find(item=>item.ownerId===user.id&&item.entranceId===entry.id&&item.requestId===body.requestId);
        if(previous){if(previous.fingerprint!==hash)fail('IDEMPOTENCY_CONFLICT',409);return previous.result;}
        if(state.actionRateLog.filter(item=>item.ownerId===user.id).length>=2)fail('ACTION_RATE_LIMIT',429);
        if(state.actions.length>=MAX_ACTION_EVENTS||state.actionRateLog.length>=MAX_ACTION_EVENTS||state.actionReceipts.length>=MAX_ACTION_RECEIPTS)fail('ACTION_CAPACITY',429);
        const action={id:actionId,sequence:++state.actionSequence,entranceId:entry.id,kind:body.kind,createdAt:at,expiresAt:Math.min(at+ACTION_TTL_MS,entry.expiresAt)};
        const result={action};state.actions.push(action);
        state.actionRateLog.push({ownerId:user.id,createdAt:at});
        state.actionReceipts.push({ownerId:user.id,entranceId:entry.id,requestId:body.requestId,fingerprint:hash,result});
        return result;
      })).result;
    }
    if (path === '/api/enter') {
      keys(body, ['requestId', 'nickname', 'avatar', 'shareConsent']);
      if (!identifier(body.requestId) || typeof body.nickname !== 'string' || !body.nickname.trim() || Array.from(body.nickname).length > 40 || /[\u0000-\u001f\u007f]/.test(body.nickname)) fail('INVALID_INPUT');
      if (body.shareConsent !== true) fail('SHARE_CONSENT_REQUIRED');
      if (body.avatar?.kind === 'ai') { keys(body.avatar, ['kind', 'jobId']); if (!identifier(body.avatar.jobId)) fail('INVALID_AVATAR'); }
      else validateDiy(body.avatar);
      const hash = await fingerprint(body); const entranceId = uuid();
      const { result } = await mutate(state => {
        const previous = receipt(state, user, 'enter', body.requestId, hash);
        if (previous) return previous.result;
        settle(state, now); blocked(state, user);
        if (!state.event.open) fail('EVENT_CLOSED', 409);
        if (current(state, user.id)) fail('ALREADY_ENTERED', 409);
        let avatar = structuredClone(body.avatar);
        if (avatar.kind === 'ai') {
          const job = state.jobs.find(job => job.id === avatar.jobId && job.ownerId === user.id);
          if (!job) fail('NOT_FOUND', 404);
          if (job.status !== 'succeeded' || !job.avatar) fail('JOB_NOT_READY', 409);
          avatar = { ...structuredClone(job.avatar), jobId: job.id };
        }
        let visitor = state.visitors.find(item => item.ownerId === user.id);
        if (!visitor) { visitor = { ownerId: user.id }; state.visitors.push(visitor); }
        const active = state.active.length < state.event.capacity && state.queue.length === 0;
        const entry = {
          id: entranceId, sequence: ++state.sequence, welcomeSequence: ++state.arrivalSequence,
          ownerId: user.id, requestId: body.requestId, nickname: body.nickname, avatar,
          shareConsent: true, status: active ? 'active' : 'queued', enteredAt: now,
          startedAt: active ? now : null, expiresAt: active ? now + state.event.durationMs : null, demo: false,
        };
        (active ? state.active : state.queue).push(entry);
        const result = { entrance: entranceView(entry) };
        state.receipts.push({ ownerId: user.id, operation: 'enter', requestId: body.requestId, fingerprint: hash, result });
        return result;
      });
      return result;
    }
    if (path === '/api/leave' || path === '/api/admin/remove') {
      keys(body, path === '/api/leave' ? ['entranceId'] : ['entranceId', 'confirmation']);
      if (!identifier(body.entranceId)) fail('INVALID_INPUT');
      if (path.includes('/admin/') && body.confirmation !== true) fail('CONFIRMATION_REQUIRED');
      const { result } = await mutate(state => {
        if (path.includes('/admin/')) admin(state, user);
        settle(state, now);
        const entry = [...state.active, ...state.queue, ...state.history].find(item => item.id === body.entranceId);
        if (!entry || (path === '/api/leave' && (entry.demo || entry.ownerId !== user.id))) fail('NOT_FOUND', 404);
        if (entry.status === 'active' || entry.status === 'queued') {
          state.active = state.active.filter(item => item.id !== entry.id);
          state.queue = state.queue.filter(item => item.id !== entry.id);
          finish(state, entry, now, path === '/api/leave' ? 'left' : 'removed');
        }
        if (path.includes('/admin/') && !entry.demo) {
          if (!state.blockedUsers.includes(entry.ownerId)) state.blockedUsers.push(entry.ownerId);
          // A stale admin click must not let a person evade removal by expiring
          // and reentering concurrently. Preserve the old history and revoke the
          // same principal's successor admission in this very same world CAS.
          const successor = current(state, entry.ownerId);
          if (successor) {
            state.active = state.active.filter(item => item.id !== successor.id);
            state.queue = state.queue.filter(item => item.id !== successor.id);
            finish(state, successor, now, 'removed');
          }
        }
        drain(state, now);
        return { entrance: entranceView(entry) };
      });
      return result;
    }
    if (path === '/api/admin/event') {
      keys(body, ['open', 'confirmation']);
      if (typeof body.open !== 'boolean') fail('INVALID_INPUT');
      if (body.confirmation !== true) fail('CONFIRMATION_REQUIRED');
      return (await mutate(state => {
        admin(state, user); settle(state, now); state.event.open = body.open; drain(state, now);
        return { event: state.event };
      })).result;
    }
    if (path === '/api/admin/reset-demo') {
      keys(body, ['confirmation']); if (body.confirmation !== true) fail('CONFIRMATION_REQUIRED');
      return (await mutate(state => {
        admin(state, user); settle(state, now);
        // Retain even demo history; remove only currently admitted demo fixtures.
        const demos = [...state.active, ...state.queue].filter(entry => entry.demo);
        state.active = state.active.filter(entry => !entry.demo); state.queue = state.queue.filter(entry => !entry.demo);
        for (const entry of demos) finish(state, entry, now, 'demo-reset');
        drain(state, now); return { reset: true, removedDemo: demos.length };
      })).result;
    }
    if (path === '/api/generate') {
      keys(body, ['requestId', 'photoConsent', 'photoDataUrl', 'avatar']);
      if (!identifier(body.requestId)) fail('INVALID_INPUT');
      if (body.photoConsent !== true) fail('PHOTO_CONSENT_REQUIRED');
      const avatar = validateDiy(body.avatar); const photo = decodePhoto(body.photoDataUrl);
      // Missing AI is an explicit configuration failure even when cloud DB is
      // also absent. Never initialize a world or reserve a fake job for it.
      if (!aiAvailable()) fail('AI_NOT_CONFIGURED', 503);
      const hash = await fingerprint(body); const jobId = uuid();
      const reserved = (await mutate(state => {
        const previous = receipt(state, user, 'generate', body.requestId, hash);
        if (previous) return { jobId: previous.jobId, dispatch: false };
        settle(state, now); blocked(state, user);
        if (!aiAvailable()) fail('AI_NOT_CONFIGURED', 503);
        const busy = state.jobs.filter(job => job.status === 'running' || job.status === 'unknown');
        if (busy.some(job => job.ownerId === user.id)) fail('PERSON_JOB_LIMIT', 429);
        if (busy.length >= 4) fail('GLOBAL_JOB_LIMIT', 429);
        const job = { id: jobId, ownerId: user.id, requestId: body.requestId, status: 'running', photoConsent: true,
          createdAt: now, updatedAt: now, deadlineAt: now + 30000, avatar: null, error: null };
        state.jobs.push(job);
        state.receipts.push({ ownerId: user.id, operation: 'generate', requestId: body.requestId, fingerprint: hash, jobId });
        return { jobId, dispatch: true };
      })).result;
      if (reserved.dispatch) {
        let outcome;
        const controller = new AbortController(); let timer;
        try {
          const timeout = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new AppError('PROVIDER_OUTCOME_UNKNOWN')); }, 30000); });
          const output = await Promise.race([provider.generate({ jobId, ownerId: user.id, photo: photo.bytes, mimeType: photo.mimeType, avatar, signal: controller.signal }), timeout]);
          keys(output, ['kind', 'imageDataUrl']);
          if (output.kind !== 'ai') fail('INVALID_PROVIDER_OUTPUT', 503);
          decodePhoto(output.imageDataUrl);
          // Providers must return a generated image, never echo a source photo.
          if (output.imageDataUrl === body.photoDataUrl) fail('INVALID_PROVIDER_OUTPUT', 503);
          outcome = { status: 'succeeded', avatar: { kind: 'ai', imageDataUrl: output.imageDataUrl }, error: null };
        } catch (error) {
          // Only an explicit provider assertion of a known rejected outcome frees
          // quota. Network errors, malformed output and aborts stay unknown.
          outcome = error?.definitive === true ? { status: 'failed', avatar: null, error: 'GENERATION_FAILED' } :
            { status: 'unknown', avatar: null, error: 'PROVIDER_OUTCOME_UNKNOWN' };
        } finally { clearTimeout(timer); }
        await mutate(state => {
          const job = state.jobs.find(job => job.id === jobId && job.ownerId === user.id);
          if (!job || !['running', 'unknown'].includes(job.status)) fail('JOB_STATE_CONFLICT', 409);
          Object.assign(job, outcome, { updatedAt: clock() }); return null;
        });
      }
      const row = await readWorld(store, trustedOwner);
      const job = row.state.jobs.find(job => job.id === reserved.jobId && job.ownerId === user.id);
      if (!job) fail('NOT_FOUND', 404);
      return { job: jobView(job) };
    }
    fail('NOT_FOUND', 404);
  }
  return async ctx => {
    const requestId = ctx.requestId || uuid();
    try { return Response.json(await handle(ctx), { headers: { 'cache-control': 'no-store' } }); }
    catch (error) {
      const safe = error instanceof AppError || (['login_required', 'invalid_user_context'].includes(error?.code) && [401, 403].includes(error?.status));
      const code = safe ? error.code : 'SERVICE_UNAVAILABLE';
      return Response.json({ error: code, code, requestId }, { status: safe ? error.status : 503, headers: { 'cache-control': 'no-store' } });
    }
  };
}
