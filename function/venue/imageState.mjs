import { VenueError } from './repository.mjs';

export const JOB_ROW_PREFIX = 'imgjob-';
export const jobRowId = id => JOB_ROW_PREFIX + id;

// 复用站点原有 CAS 事务；全局协调行保存排位/名额/节流，单个在途任务的阶段热状态拆到独立行 imgjob-<id>；
// 旧版未分片任务（!sharded）继续按原路径在全局行收尾，实现零迁移平滑切换。
export function imageState(repository, clock = Date.now, { worldId = 'venue-images-v1' } = {}) {
  const canShard = typeof repository.transactRow === 'function';
  const transaction = command => repository.transact((_store, state) => {
    state.ai ??= { jobs: {}, locks: {}, binding: null };
    return command(state.ai);
  });
  const inspect = async reader => {
    const row = await repository.read(worldId);
    const ai = row?.state?.ai || { jobs: {}, locks: {}, binding: null };
    return reader(ai);
  };
  // 公共读取路径（状态、排队负载、任务轮询）走短 TTL 单飞缓存；写事务与幂等预检失败复核仍直读数据库。
  const inspectCached = async reader => {
    const row = repository.readCached ? await repository.readCached(worldId) : await repository.read(worldId);
    const ai = row?.state?.ai || { jobs: {}, locks: {}, binding: null };
    return reader(ai);
  };
  const job = (ai, id, owner) => {
    const value = ai.jobs[id];
    if (!value || (owner && value.owner !== owner)) throw new VenueError('image_job_not_found', 404);
    return value;
  };
  function mergeShardedJob(indexJob, rowJob) {
    if (!indexJob.sharded) return structuredClone(indexJob);
    if (!rowJob || (rowJob.slotEpoch || 0) < (indexJob.slotEpoch || 0)) {
      return { ...structuredClone(indexJob), _needsRowMaterialize: true };
    }
    if (['ready', 'failed'].includes(indexJob.status)) {
      return { ...structuredClone(rowJob), ...structuredClone(indexJob), sharded: true };
    }
    const merged = { ...structuredClone(indexJob), ...structuredClone(rowJob), sharded: true };
    if (['ready', 'failed'].includes(rowJob.status)) merged._needsGlobalSync = true;
    return merged;
  }
  async function readShardedRow(id, cached = false) {
    const row = cached && repository.readCached
      ? await repository.readCached(jobRowId(id))
      : await repository.read(jobRowId(id));
    return row?.state?.job || null;
  }
  async function readJobMerged(id, owner, cached = false) {
    const indexJob = cached
      ? await inspectCached(ai => structuredClone(job(ai, id, owner)))
      : await inspect(ai => structuredClone(job(ai, id, owner)));
    if (!indexJob.sharded) return indexJob;
    // 终态或排队中且从未开工的任务直接由全局索引返回，省一次额外读行
    if (['ready', 'failed'].includes(indexJob.status)) return indexJob;
    if (indexJob.status === 'queued' && !(indexJob.slotEpoch > 0)) return indexJob;
    const rowJob = await readShardedRow(id, cached);
    return mergeShardedJob(indexJob, rowJob);
  }
  function buildSeedRow(indexJob, extra = {}) {
    const clean = structuredClone(indexJob);
    delete clean._needsRowMaterialize;
    delete clean._needsGlobalSync;
    return {
      job: {
        ...clean,
        ...extra,
        sharded: true,
        stageTimings: {
          createdAt: indexJob.createdAt || clock(),
          startedAt: indexJob.startedAt || indexJob.createdAt || clock(),
          ...(extra.stageTimings || {})
        }
      }
    };
  }
  function syncRowWithIndex(value, indexJob, extra = {}) {
    const targetEpoch = indexJob.slotEpoch || 0;
    if ((value.slotEpoch || 0) < targetEpoch) {
      value.slotEpoch = targetEpoch;
      value.slotToken = indexJob.slotToken;
      value.status = indexJob.status;
      value.phase = indexJob.phase;
      value.startedAt = indexJob.startedAt || value.startedAt || clock();
      value.worker = indexJob.worker;
      value.workerUntil = indexJob.workerUntil || 0;
      value.requeued = indexJob.requeued || value.requeued || 0;
      if (indexJob.photoPath && !value.photoPath) value.photoPath = indexJob.photoPath;
      if (indexJob.photoStored) value.photoStored = true;
      if (indexJob.refFilename && !value.refFilename) value.refFilename = indexJob.refFilename;
      if (extra.binding && !value.binding) value.binding = extra.binding;
      value.idle = false;
      value.sawImageGen = false;
      delete value.throttled;
      value.stageTimings = { ...(value.stageTimings || {}), startedAt: value.startedAt };
    } else {
      if (extra.binding && !value.binding) value.binding = extra.binding;
      if (extra.photoPath && !value.photoPath) { value.photoPath = extra.photoPath; value.photoStored = true; }
    }
  }
  // 幂等物化或升级独立任务行：若建单/出队占到名额后进程退出，下次轮询自动按全局行槽位凭据补齐并续跑。
  async function ensureJobRow(indexJob, extra = {}) {
    if (!canShard || !indexJob?.sharded) return structuredClone(indexJob);
    return repository.transactRow(jobRowId(indexJob.id), rowState => {
      const value = rowState.job;
      syncRowWithIndex(value, indexJob, extra);
      return structuredClone(value);
    }, { createInitial: () => buildSeedRow(indexJob, extra) });
  }
  async function withLock(key, callback) {
    const token = crypto.randomUUID();
    const acquired = await transaction(ai => {
      const old = ai.locks[key];
      if (old?.until > clock()) return false;
      // 锁租约 30s：单次 setup 仅需 1~3s，若实例中途被强杀可在 30s 内自愈而非卡死 2 分钟。
      ai.locks[key] = { ...old, token, until: clock() + 30000 };
      return true;
    });
    if (!acquired) throw new VenueError('image_setup_busy', 409);
    const held = ai => {
      const lock = ai.locks[key];
      if (lock?.token !== token || lock.until <= clock()) throw new VenueError('image_setup_busy', 409);
      return lock;
    };
    try {
      return await callback({
        read: () => transaction(ai => structuredClone(held(ai).record ?? null)),
        write: record => transaction(ai => { held(ai).record = structuredClone(record); }),
        assertHeld: () => transaction(ai => { held(ai); })
      });
    } finally {
      await transaction(ai => { if (ai.locks[key]?.token === token) ai.locks[key].until = 0; });
    }
  }
  async function claim(id, owner) {
    return transaction(ai => {
      const value = job(ai, id, owner);
      if (value.workerUntil > clock() || ['ready', 'failed'].includes(value.status)) return null;
      if (value.status !== 'unknown' && ['uploading', 'initializing', 'creating_session', 'sending', 'storing'].includes(value.phase)) {
        value.status = 'unknown';
        return null;
      }
      value.worker = crypto.randomUUID(); value.workerUntil = clock() + 60000;
      return structuredClone(value);
    });
  }
  async function commit(id, owner, worker, update) {
    return transaction(ai => {
      const value = job(ai, id, owner);
      if (value.worker !== worker) throw new VenueError('image_job_changed', 409);
      update(value); return structuredClone(value);
    });
  }
  async function updateJob(id, owner, update) {
    return transaction(ai => { const value = job(ai, id, owner); update(value); return structuredClone(value); });
  }
  // 合并缺行初始化、slotEpoch 升级校验与租约领取到单次行事务，对已物化任务省掉一次多余的读库与克隆。
  async function claimJob(id, owner, indexJob) {
    if (!canShard || !indexJob?.sharded) return claim(id, owner);
    return repository.transactRow(jobRowId(id), rowState => {
      const value = rowState.job;
      if (!value || value.owner !== owner) throw new VenueError('image_job_not_found', 404);
      syncRowWithIndex(value, indexJob);
      if (value.workerUntil > clock() || ['ready', 'failed', 'queued'].includes(value.status)) return null;
      if (value.status !== 'unknown' && ['uploading', 'initializing', 'creating_session', 'sending', 'storing'].includes(value.phase)) {
        value.status = 'unknown';
        return null;
      }
      value.worker = crypto.randomUUID();
      value.workerUntil = clock() + 60000;
      return structuredClone(value);
    }, { createInitial: () => buildSeedRow(indexJob) });
  }
  async function commitJob(id, owner, worker, update, sharded = false) {
    if (!canShard || !sharded) return commit(id, owner, worker, update);
    return repository.transactRow(jobRowId(id), rowState => {
      const value = rowState.job;
      if (!value || value.owner !== owner) throw new VenueError('image_job_not_found', 404);
      if (value.worker !== worker) throw new VenueError('image_job_changed', 409);
      update(value);
      return structuredClone(value);
    });
  }
  async function transactJob(id, owner, update, sharded = false) {
    if (!canShard || !sharded) return transaction(ai => update(job(ai, id, owner), ai));
    return repository.transactRow(jobRowId(id), rowState => {
      const value = rowState.job;
      if (!value || value.owner !== owner) throw new VenueError('image_job_not_found', 404);
      return update(value, null);
    });
  }
  async function updateJobRow(id, owner, update, sharded = false) {
    if (!canShard || !sharded) return updateJob(id, owner, update);
    return repository.transactRow(jobRowId(id), rowState => {
      const value = rowState.job;
      if (!value || value.owner !== owner) throw new VenueError('image_job_not_found', 404);
      update(value);
      return structuredClone(value);
    });
  }
  return {
    canShard,
    transaction, inspect, inspectCached, withLock,
    readIndexJob: (id, owner) => inspect(ai => structuredClone(job(ai, id, owner))),
    readIndexJobCached: (id, owner) => inspectCached(ai => structuredClone(job(ai, id, owner))),
    readJob: (id, owner) => readJobMerged(id, owner, false),
    readJobCached: (id, owner) => readJobMerged(id, owner, true),
    ensureJobRow,
    updateJob, updateJobRow,
    claim, claimJob,
    commit, commitJob,
    transactJob,
    getCasMetrics: () => (repository.getCasMetrics ? repository.getCasMetrics() : null)
  };
}
