// 每个角色的可变状态与事件一起 CAS 提交；跨角色不争用世界行。
import { VenueStore } from './portableStore.mjs';
import { VenueError, resultRows, retryConflict, projectScene } from './repository.mjs';
const SLOT_PREFIX = 'actor-slot-v4-';
const LEGACY_PREFIX = 'actor-v3-';
const EXPIRES_MS = 20000;
const LIMIT_EVENTS = 256;
const LIMIT_BYTES = 256 * 1024;

export function actorRuntime(db, repository, owner, clock = Date.now) {
  const key = entry => SLOT_PREFIX + String(entry.runtimeSlot).padStart(2, '0');
  const initial = entry => ({ owner, schema: 4, entryId: entry.entryId, entrySeq: entry.seq, revision: 0,
    actor: { spawnSlot: entry.spawnSlot, moveVersion: entry.moveVersion || 0, lastActiveAt: entry.lastActiveAt, lastAction: entry.lastAction }, events: [], rate: [] });
  function validate(row) {
    if (row && (row.state.owner !== owner || ![3, 4].includes(row.state.schema))) throw new VenueError('invalid_venue_owner', 503);
    return row;
  }
  async function readMany(entries) {
    if (!entries.length) return new Map();
    const legacy = entries.filter(entry => !Number.isInteger(entry.runtimeSlot));
    const slotted = entries.filter(entry => Number.isInteger(entry.runtimeSlot));
    const rows = slotted.length === 1
      ? [await repository.readCached(key(slotted[0]))].filter(Boolean)
      : slotted.length > 1
        ? await repository.readRangeCached(SLOT_PREFIX + '00', SLOT_PREFIX + '79', 80)
        : [];
    if (legacy.length) rows.push(...await repository.readMany(legacy.map(entry => LEGACY_PREFIX + entry.entryId)));
    const wanted = new Set(entries.map(entry => entry.entryId));
    return new Map(rows.filter(row => wanted.has(validate(row).state.entryId)).map(row => [row.state.entryId, row]));
  }
  function apply(entry, row) {
    if (!row || row.state.entryId !== entry.entryId) return entry;
    const actor = row.state.actor;
    if ((actor.moveVersion || 0) >= (entry.moveVersion || 0)) {
      entry.spawnSlot = actor.spawnSlot;
      entry.moveVersion = actor.moveVersion;
    }
    if ((actor.lastActiveAt || 0) >= (entry.lastActiveAt || 0)) {
      entry.lastActiveAt = actor.lastActiveAt;
      if (actor.lastAction) entry.lastAction = actor.lastAction;
    }
    return entry;
  }
  async function transact(entry, domain, command) {
    if (!Number.isInteger(entry.runtimeSlot) || entry.runtimeSlot < 0 || entry.runtimeSlot >= 80) throw new VenueError('not_on_stage', 409);
    for (let attempt = 0; attempt < 24; attempt++) {
      let row = validate(await repository.read(key(entry)));
      if (!row) {
        await repository.insert(key(entry), initial(entry));
        row = validate(await repository.read(key(entry)));
        if (!row) throw new VenueError('database_unavailable', 503);
      }
      if (row.state.entrySeq > entry.seq) throw new VenueError('not_on_stage', 409);
      const state = row.state.entryId === entry.entryId ? structuredClone(row.state) : initial(entry);
      state.revision++;
      state.events = state.events.filter(event => event.at > clock() - EXPIRES_MS);
      state.rate = state.rate.filter(item => item.at > clock() - 1000);
      const participant = apply({ ...entry }, row);
      const store = new VenueStore({ now: clock });
      store.state = { ...domain, participants: [participant], autoRotateScene: false };
      store.subscribe((type, data) => {
        if (!['participant_moved', 'participant_action'].includes(type)) return;
        state.events.push({ seq: state.revision, at: Math.max(clock(), entry.enteredAt || 0, state.events.at(-1)?.at || 0), type, data });
      });
      const value = command(store, state);
      state.actor = { spawnSlot: participant.spawnSlot, moveVersion: participant.moveVersion || 0,
        lastActiveAt: participant.lastActiveAt, lastAction: participant.lastAction };
      state.events = state.events.slice(-LIMIT_EVENTS);
      if (new TextEncoder().encode(JSON.stringify(state)).length > LIMIT_BYTES) throw new VenueError('venue_capacity', 429);
      const updated = resultRows(await db.from('event_world').update({ version: row.version + 1, state })
        .eq('id', key(entry)).eq('version', row.version).select('id,version,state'));
      if (updated.length) {
        // 仅精准失效本角色槽位与槽位范围缓存，绝不清全局 venue-v2 缓存，避免高频互动/移动引发全站缓存雪崩。
        repository.invalidate?.('row:' + key(entry));
        repository.invalidate?.(`range:${SLOT_PREFIX}00:${SLOT_PREFIX}79:80`);
        return value;
      }
      await retryConflict(attempt);
    }
    throw new VenueError('write_conflict', 409);
  }
  return { readMany, apply, transact };
}

const revision = row => row.state.schema === 4 ? row.state.revision : row.version;

// 游标同时记录世界版本和至多80个在场角色版本；不承担身份或授权职责。
export function encodeCursor(world, rows) {
  const value = JSON.stringify({ w: world, r: [...rows].map(([id, row]) => [id, revision(row)]) });
  return 'v3.' + btoa(value).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
export function decodeCursor(value) {
  if (/^\d+$/.test(value) && Number.isSafeInteger(Number(value))) return { w: Number(value), r: new Map(), legacy: true };
  try {
    if (value.length > 16384 || !value.startsWith('v3.')) throw Error();
    const data = JSON.parse(atob(value.slice(3).replaceAll('-', '+').replaceAll('_', '/')));
    if (!Number.isSafeInteger(data.w) || data.w < 0 || !Array.isArray(data.r) || data.r.length > 100) throw Error();
    for (const item of data.r) if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string' || item[0].length > 100 || !Number.isSafeInteger(item[1]) || item[1] < 0) throw Error();
    return { w: data.w, r: new Map(data.r), legacy: false };
  } catch { throw new VenueError('invalid_cursor', 400); }
}

export function venueReader(repository, runtime, owner, clock = Date.now) {
  async function read(guestId = null) {
    const row = await repository.readCached('venue-v2');
    if (row && (row.state.owner !== owner || row.state.schema !== 2)) throw new VenueError('invalid_venue_owner', 503);
    const store = new VenueStore({ now: clock });
    if (row) store.state = row.state.domain;
    // 读取只计算当前场景和到期成员，不写数据库，也不分配新事件游标。
    projectScene(store.state, clock());
    const snapshot = store.getSnapshot(guestId);
    const entries = [...snapshot.participants];
    if (snapshot.guest?.lastEntry && !entries.some(entry => entry.entryId === snapshot.guest.lastEntry.entryId)) entries.push(snapshot.guest.lastEntry);
    const allRows = await runtime.readMany(entries);
    for (const entry of entries) runtime.apply(entry, allRows.get(entry.entryId));
    const activeRows = new Map(snapshot.participants.filter(entry => allRows.has(entry.entryId)).map(entry => [entry.entryId, allRows.get(entry.entryId)]));
    return { snapshot, world: row?.state || { cursor: 0, events: [] }, rows: activeRows, domain: store.state };
  }
  async function participant(guestId) {
    const findActive = row => {
      if (!row || row.state.owner !== owner || row.state.schema !== 2) return null;
      const entry = row.state.domain.participants.find(item => item.guestId === guestId && !item.isRehearsal && item.status === 'active' && (!item.expiresAt || item.expiresAt > clock()));
      return entry ? { entry, domain: row.state.domain } : null;
    };
    const cached = repository.readCached ? await repository.readCached('venue-v2') : null;
    const hit = findActive(cached);
    if (hit) return hit;
    const row = await repository.read('venue-v2');
    const fresh = findActive(row);
    if (!fresh) throw new VenueError('not_on_stage', 409);
    return fresh;
  }
  async function snapshot(guestId) {
    const data = await read(guestId);
    return { ...data.snapshot, cursor: encodeCursor(data.world.cursor, data.rows) };
  }
  // 轻量态快照（lite=1）：供手机编辑页初始化与 AI 审核等待轮询使用，跳过 80 路 actor-slot 扫描和完整人群列表，响应体积由 ~57KB 压至 ~1.5KB。
  async function snapshotLite(guestId) {
    const row = await repository.readCached('venue-v2');
    if (row && (row.state.owner !== owner || row.state.schema !== 2)) throw new VenueError('invalid_venue_owner', 503);
    const store = new VenueStore({ now: clock });
    if (row) store.state = row.state.domain;
    projectScene(store.state, clock());
    const active = store.getActiveParticipants();
    const guest = guestId ? store.getGuestStatus(guestId) : null;
    if (guest?.activeEntry) {
      const singleRows = await runtime.readMany([guest.activeEntry]);
      runtime.apply(guest.activeEntry, singleRows.get(guest.activeEntry.entryId));
    }
    const takenNicknames = [];
    for (const p of active) {
      if (p?.nickname && p.guestId !== guestId) takenNicknames.push(p.nickname);
    }
    return {
      lite: true,
      serverTime: clock(),
      venue: store.getVenueMeta(),
      sound: store.state.soundConfig,
      takenNicknames,
      guest
    };
  }
  async function events(value) {
    const after = decodeCursor(value), data = await read();
    const worldEvents = data.world.events.filter(event => event.at > clock() - EXPIRES_MS);
    let reset = after.w > data.world.cursor || (after.w < data.world.cursor && (!worldEvents.length || after.w < worldEvents[0].seq - 1));
    // 角色离场或局部事件已过期时发权威快照，旧位置不会复活。
    for (const id of after.r.keys()) if (!data.rows.has(id)) reset = true;
    const participants = new Map(data.snapshot.participants.map(entry => [entry.entryId, entry]));
    const events = worldEvents.filter(event => event.seq > after.w).flatMap(event => {
      if (event.type !== 'participant_entered') return [event];
      const entry = participants.get(event.data.entryId || event.data.entry?.entryId);
      return entry ? [{ ...event, data: { entry, ...(event.data.updated ? { updated: true } : {}), feedItem: { id: `feed_${entry.seq}`, entryId: entry.entryId, nickname: entry.nickname, avatar: entry.avatar } } }] : [];
    });
    for (const [id, row] of data.rows) {
      const since = after.r.get(id) || 0;
      const local = row.state.events.filter(event => event.at > clock() - EXPIRES_MS);
      const current = revision(row);
      const floor = row.state.schema === 4 ? since : Math.max(since, 1);
      if (since > current || (since < current && (!local.length || floor < local[0].seq - 1))) reset = true;
      events.push(...local.filter(event => event.seq > since));
    }
    const order = type => type === 'participant_entered' ? 0 : ['participant_removed', 'participant_expired'].includes(type) ? 2 : 1;
    events.sort((a, b) => a.at - b.at || order(a.type) - order(b.type) || a.seq - b.seq);
    if (events.length > 1600 || new TextEncoder().encode(JSON.stringify(events)).length > 2 * 1024 * 1024) reset = true;
    const cursor = encodeCursor(data.world.cursor, data.rows);
    return { cursor, venue: data.snapshot.venue, reset: reset ? { ...data.snapshot, cursor } : null, events: reset ? [] : events };
  }
  return { read, participant, snapshot, snapshotLite, events };
}
