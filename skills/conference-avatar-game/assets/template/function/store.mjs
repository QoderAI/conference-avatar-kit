// One world row is the serialization boundary: never split admission/quota writes.
export class AppError extends Error {
  constructor(code, status = 503) { super(code); this.code = code; this.status = status; }
}
export function initialState(adminOwner = null) {
  return {
    event: { open: true, durationMs: 60000, capacity: 80 }, adminOwner,
    sequence: 0, arrivalSequence: 0, visitors: [], blockedUsers: [],
    active: [], queue: [], history: [], jobs: [], receipts: [],
    actionSequence:0, actions:[], actionReceipts:[], actionRateLog:[],
  };
}
function data(result) {
  if (result?.error) throw new AppError(result.error.code || 'DATABASE_UNAVAILABLE', result.error.status || 503);
  if (!Array.isArray(result?.data)) throw new AppError('DATABASE_UNAVAILABLE');
  return result.data;
}
export function cloudStore(db, trustedOwner = /** @type {string|null} */ (null)) {
  function world(row) {
    if (!row) return null;
    const state = row.state;
    if (row.id !== 'world' || !Number.isSafeInteger(row.version) || row.version < 1 ||
        !state || typeof state !== 'object' || Array.isArray(state) || state.adminOwner !== trustedOwner ||
        !state.event || typeof state.event.open !== 'boolean' || state.event.durationMs !== 60000 || state.event.capacity !== 80 ||
        !['sequence', 'arrivalSequence', 'actionSequence'].every(key => Number.isSafeInteger(state[key]) && state[key] >= 0) ||
        !['active', 'queue', 'history', 'jobs', 'receipts', 'visitors', 'blockedUsers', 'actions', 'actionReceipts', 'actionRateLog'].every(key => Array.isArray(state[key]))) {
      throw new AppError('INVALID_WORLD');
    }
    return row;
  }
  return {
    async read() {
      if (!db) throw new AppError('DATABASE_NOT_CONFIGURED');
      const rows = data(await db.from('event_world').select('id,version,state').eq('id', 'world').limit(1));
      return world(rows[0]);
    },
    async insertIfAbsent() {
      if (!db) throw new AppError('DATABASE_NOT_CONFIGURED');
      if (!trustedOwner) throw new AppError('OWNER_NOT_CONFIGURED');
      return world(data(await db.from('event_world').insertIfAbsent(
        { id: 'world', version: 1, state: initialState(trustedOwner) }, { onConflict: 'id' },
      ).select('id,version,state'))[0]);
    },
    async compareAndSwap(version, state) {
      if (!Number.isSafeInteger(version) || version < 1 || !Number.isSafeInteger(version + 1)) throw new AppError('VERSION_EXHAUSTED');
      world({ id: 'world', version: version + 1, state });
      return world(data(await db.from('event_world').update({ version: version + 1, state })
        .eq('id', 'world').eq('version', version).select('id,version,state'))[0]);
    },
  };
}
// GET reads an empty projection without initializing or writing the database.
export async function readWorld(store, trustedOwner = /** @type {string|null} */ (null)) {
  return (await store.read()) || { id: 'world', version: 0, state: initialState(trustedOwner) };
}
export async function transact(store, command, { trustedOwner = /** @type {string|null} */ (null), attempts = 128 } = {}) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    let row = await store.read();
    if (!row) { await store.insertIfAbsent(); row = await store.read(); }
    if (!row) throw new AppError('DATABASE_UNAVAILABLE');
    const state = structuredClone(row.state);
    const result = await command(state);
    if (JSON.stringify(state) === JSON.stringify(row.state)) return { result, version: row.version };
    // Retry only a confirmed zero-row CAS conflict. Transport failures escape:
    // a write with an unknown outcome MUST NOT be automatically replayed.
    const updated = await store.compareAndSwap(row.version, state);
    if (updated) return { result, version: updated.version };
  }
  throw new AppError('WRITE_CONFLICT', 409);
}
