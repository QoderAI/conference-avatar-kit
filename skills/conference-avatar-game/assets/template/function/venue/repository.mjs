// 原版状态机的云端边界：仅已确认 CAS 冲突可以重试，传输失败不得重放写入。
import { VenueStore } from './portableStore.mjs';
export const WORLD_ID = 'venue-v2';
export class VenueError extends Error {
  constructor(code, status = 400) { super(code); this.code = code; this.status = status; }
}
export function resultRows(result) {
  if (result?.error) throw new VenueError('database_unavailable', 503);
  if (!Array.isArray(result?.data)) throw new VenueError('database_unavailable', 503);
  return result.data;
}
export const retryConflict = attempt => new Promise(resolve => {
  const delay = Math.random() * Math.min(480, 10 * 2 ** Math.min(attempt, 6));
  setTimeout(resolve, delay);
});

export function projectScene(domain, now) {
  if (!domain.autoRotateScene || now < domain.nextSceneSwitchAt) return;
  const steps = Math.floor((now - domain.nextSceneSwitchAt) / domain.sceneIntervalMs) + 1;
  if (steps % 2) domain.scene = domain.scene === 'indoor' ? 'outdoor' : 'indoor';
  domain.nextSceneSwitchAt += steps * domain.sceneIntervalMs;
}
export function assignRuntimeSlots(domain) {
  const active = domain.participants.filter(entry => entry.status === 'active');
  const occupied = new Set();
  for (const entry of active) {
    if (Number.isInteger(entry.runtimeSlot) && entry.runtimeSlot >= 0 && entry.runtimeSlot < 80 && !occupied.has(entry.runtimeSlot)) occupied.add(entry.runtimeSlot);
    else delete entry.runtimeSlot;
  }
  for (const entry of active) if (entry.runtimeSlot === undefined) {
    const slot = Array.from({ length: 80 }, (_, i) => i).find(value => !occupied.has(value));
    if (slot === undefined) throw new VenueError('venue_capacity', 429);
    entry.runtimeSlot = slot; occupied.add(slot);
  }
}
const MAX_BATCH = 64;
const READ_CACHE_MS = 1000;
const MAX_ROW_BYTES = 2 * 1024 * 1024;

// JSON 语义等价比较：按需短路，避免每次写入大行前再做一次整行 JSON.stringify(before) 导致双倍堆分配与 CPU 尖峰。
function deepEqualJson(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const aArr = Array.isArray(a);
  if (aArr !== Array.isArray(b)) return false;
  if (aArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  let countA = 0;
  for (const key in a) {
    if (!Object.prototype.hasOwnProperty.call(a, key)) continue;
    const va = a[key];
    if (va === undefined) continue;
    countA++;
    if (!Object.prototype.hasOwnProperty.call(b, key) || b[key] === undefined) return false;
    if (!deepEqualJson(va, b[key])) return false;
  }
  let countB = 0;
  for (const key in b) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) continue;
    if (b[key] !== undefined) countB++;
  }
  return countA === countB;
}

export function venueRepository(db, owner, clock = Date.now, { worldId = WORLD_ID } = {}) {
  async function read(id) {
    return resultRows(await db.from('event_world').select('id,version,state').eq('id', id).limit(1))[0] || null;
  }
  async function readMany(ids) {
    const rows = [];
    for (let offset = 0; offset < ids.length; offset += 8) {
      const batch = await Promise.all(ids.slice(offset, offset + 8).map(read));
      rows.push(...batch.filter(Boolean));
    }
    return rows;
  }
  async function readRange(lower, upper, limit) {
    return resultRows(await db.from('event_world').select('id,version,state').gte('id', lower).lte('id', upper).limit(limit));
  }
  // 公共只读路径的短 TTL 单飞缓存：同一实例内并发读合并为一次 DB 读取，任何本实例写入立即失效；
  // 事务（CAS）路径永远直读数据库，不使用缓存。TTL 小于客户端轮询间隔，跨实例陈旧度最多 1 秒。
  const readCache = new Map();
  const cacheGet = (key, loader) => {
    const hit = readCache.get(key);
    if (hit && performance.now() - hit.at < READ_CACHE_MS) return hit.promise;
    const promise = loader();
    const entry = { promise, at: performance.now() };
    readCache.set(key, entry);
    promise.catch(() => { if (readCache.get(key) === entry) readCache.delete(key); });
    if (readCache.size > 32) readCache.delete(readCache.keys().next().value);
    return promise;
  };
  const invalidate = (key = null) => {
    if (key) readCache.delete(key);
    else readCache.clear();
  };
  const readCached = id => cacheGet('row:' + id, () => read(id));
  const readRangeCached = (lower, upper, limit) => cacheGet(`range:${lower}:${upper}:${limit}`, () => readRange(lower, upper, limit));
  const casMetrics = {
    worldWrites: 0,
    worldCasAttempts: 0,
    worldCasMisses: 0,
    rowWrites: 0,
    rowCasAttempts: 0,
    rowCasMisses: 0
  };
  const getCasMetrics = () => ({ ...casMetrics });
  async function insert(id, state) {
    return resultRows(await db.from('event_world').insertIfAbsent({ id, version: 1, state }, { onConflict: 'id' }).select('id,version,state'))[0] || null;
  }
  // 独立行乐观 CAS 事务（供 imgjob-<id> 等按实体分片的行使用）：仅校验并失效该行缓存，不争用全局世界行。
  async function transactRow(rowId, command, { createInitial = null, maxAttempts = 24 } = {}) {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let row = await read(rowId);
      if (!row && createInitial) {
        const initState = createInitial();
        if (initState) {
          await insert(rowId, { owner, schema: 1, ...initState });
          row = await read(rowId);
        }
      }
      if (!row) return null;
      const before = row.state;
      if (before?.owner !== owner || before?.schema !== 1) throw new VenueError('invalid_venue_owner', 503);
      const next = structuredClone(before);
      const value = await command(next);
      const serialized = JSON.stringify(next);
      if (serialized.length > MAX_ROW_BYTES) throw new VenueError('venue_capacity', 429);
      const unchanged = deepEqualJson(before, next);
      if (unchanged) return value;
      casMetrics.rowCasAttempts++;
      const updated = resultRows(await db.from('event_world').update({ version: row.version + 1, state: next })
        .eq('id', rowId).eq('version', row.version).select('id'));
      if (updated.length > 0) {
        casMetrics.rowWrites++;
        invalidate('row:' + rowId);
        return value;
      }
      casMetrics.rowCasMisses++;
      await retryConflict(attempt);
    }
    throw new VenueError('write_conflict', 409);
  }
  function initial() {
    const store = new VenueStore({ now: clock });
    return { owner, schema: 2, domain: store.state, cursor: 0, events: [], rate: [], receipts: {} };
  }

  // 同一实例内并发事务合并为一次读-改-写（group commit）：同一世界行只有一个写者在飞，
  // 队列中的命令依次作用于同一份工作状态后一次 CAS 提交，避免 N 个并发写者互相冲突重试（O(N²)）。
  // 每条命令独立成败：失败命令回滚到执行前检查点，不影响同批其他命令；单条批次与原语义完全一致。
  const pending = [];
  let flushing = false;
  function transact(command, { initialize = true, prepare, maxAttempts = 24, timeBudgetMs = Infinity } = {}) {
    return new Promise((resolve, reject) => {
      pending.push({ command, initialize, prepare, maxAttempts, timeBudgetMs, began: performance.now(), attempts: 0, solo: false, resolve, reject });
      void flush();
    });
  }
  async function flush() {
    if (flushing) return;
    flushing = true;
    try {
      while (pending.length) {
        const soloIndex = pending.findIndex(item => item.solo);
        const batch = soloIndex === 0 ? [pending.shift()] : pending.splice(0, Math.min(MAX_BATCH, soloIndex === -1 ? MAX_BATCH : soloIndex));
        try { await commitBatch(batch); }
        catch (error) { for (const item of batch) if (!item.settled) item.reject(error); }
      }
    } finally {
      flushing = false;
      if (pending.length) void flush();
    }
  }
  const settle = (item, ok, payload) => { if (item.settled) return; item.settled = true; ok ? item.resolve(payload) : item.reject(payload); };
  async function commitBatch(batch) {
    let live = batch.slice();
    while (live.length) {
      const nowMs = performance.now();
      for (const item of live) {
        if (item.attempts >= item.maxAttempts || nowMs - item.began >= item.timeBudgetMs) settle(item, false, new VenueError('write_conflict', 409));
      }
      live = live.filter(item => !item.settled);
      if (!live.length) return;
      const attempt = Math.max(...live.map(item => item.attempts));
      for (const item of live) item.attempts++;

      let row = await read(worldId);
      if (!row && live.some(item => item.initialize)) { await insert(worldId, initial()); row = await read(worldId); }
      const before = row?.state || initial();
      if (before.owner !== owner || before.schema !== 2) throw new VenueError('invalid_venue_owner', 503);
      const makeWorking = () => {
        const nextState = structuredClone(before);
        if (worldId === WORLD_ID) projectScene(nextState.domain, clock());
        const nextStore = new VenueStore({ now: clock }); nextStore.state = nextState.domain;
        const now = clock();
        nextState.events = nextState.events.filter(event => event.at > now - 20000);
        nextState.rate = nextState.rate.filter(item => item.at > now - 1000);
        nextStore.subscribe((type, data) => nextState.events.push({ seq: ++nextState.cursor, at: clock(), type, data }));
        return { state: nextState, store: nextStore };
      };
      let { state, store } = makeWorking();

      // 乐观批量执行：99.5% 正常路径不做逐条 JSON.stringify 全行快照（省去 64×500KB 同步阻塞 CPU）；
      // 仅当某条命令真正抛错时，从 before 干净克隆并重放此前已成功的命令以保证失败命令零副作用。
      const outcomes = [];
      const succeeded = [];
      for (const item of live) {
        try {
          await item.prepare?.(store, state);
          const value = await item.command(store, state);
          if (worldId === WORLD_ID) assignRuntimeSlots(store.state);
          outcomes.push({ item, ok: true, value });
          succeeded.push(item);
        } catch (error) {
          outcomes.push({ item, ok: false, error });
          if (live.length === 1) { settle(item, false, error); return; }
          ({ state, store } = makeWorking());
          for (const prev of succeeded) {
            await prev.prepare?.(store, state);
            const replayed = await prev.command(store, state);
            if (worldId === WORLD_ID) assignRuntimeSlots(store.state);
            const slot = outcomes.find(o => o.item === prev);
            if (slot) slot.value = replayed;
          }
        }
      }
      if (!outcomes.some(outcome => outcome.ok)) {
        // 整批命令都失败：状态已全部回滚，无需写库也无需重试。
        for (const outcome of outcomes) settle(outcome.item, false, outcome.error);
        return;
      }

      state.events = state.events.slice(worldId === WORLD_ID ? -256 : -1600);
      if (worldId === WORLD_ID) state.events = state.events.map(event => event.type === 'participant_entered' && event.data.entry
        ? { ...event, data: { entryId: event.data.entry.entryId, ...(event.data.updated ? { updated: true } : {}) } } : event);
      state.domain = store.state;
      const serialized = JSON.stringify(state);
      if (serialized.length > MAX_ROW_BYTES) {
        // 合并后超出单行上限：逐条独占重试，让超限只落在真正导致增长的那条命令上。
        if (live.length > 1) { for (const item of live) item.solo = true; pending.unshift(...live); return; }
        throw new VenueError('venue_capacity', 429);
      }
      const fastChanged = Boolean(row && state.cursor !== before.cursor);
      const unchanged = !row || (!fastChanged && deepEqualJson(before, state));
      let committed = unchanged;
      if (!unchanged) {
        // 只需确认版本号 CAS 命中（返回 id 即可），避免 Postgres 把几百 KB 整行 JSONB 再传回一次。
        casMetrics.worldCasAttempts++;
        const updated = resultRows(await db.from('event_world').update({ version: row.version + 1, state })
          .eq('id', worldId).eq('version', row.version).select('id'));
        committed = updated.length > 0;
        if (committed) casMetrics.worldWrites++;
        else casMetrics.worldCasMisses++;
      }
      if (committed) {
        if (!unchanged) invalidate();
        for (const outcome of outcomes) settle(outcome.item, outcome.ok, outcome.ok ? outcome.value : outcome.error);
        return;
      }
      await retryConflict(attempt);
    }
  }
  return { read, readMany, readRange, readCached, readRangeCached, invalidate, insert, transact, transactRow, getCasMetrics };
}
export async function digest(value) {
  const bytes = value instanceof Uint8Array ? value : new TextEncoder().encode(value);
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
export async function inputJson(request, limit = 32768) {
  if (!request.headers.get('content-type')?.startsWith('application/json')) throw new VenueError('invalid_content_type', 415);
  const reader = request.body?.getReader(); if (!reader) throw new VenueError('invalid_input');
  let size = 0; const chunks = [];
  const timeout = setTimeout(() => { void reader.cancel(); }, 15000);
  try {
    for (;;) { const { value, done } = await reader.read(); if (done) break; size += value.length; if (size > limit) throw new VenueError('payload_too_large', 413); chunks.push(value); }
  } finally { clearTimeout(timeout); await reader.cancel().catch(() => {}); reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  let body; try { body = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new VenueError('invalid_json'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new VenueError('invalid_input');
  return body;
}
