// 会场状态与入场生命周期 Store（含 2 分钟自动场景轮播、现场音效/气泡音/BGM 配置、幂等入场与 60s 到期可重入）

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  REHEARSAL_NICKNAMES,
  allocateExclusiveNickname,
  createRandomAvatar,
  deduplicateNickname,
  isPoolBaseNickname,
  isValidAssignedNickname,
  isValidAvatarConfig,
  normalizeAvatarConfig
} from '../public/js/catalog.mjs';

const MAX_GUEST_NICKNAMES = 5000;
const DEFAULT_STAGE_LEASE_MS = 60_000;
const MAX_WAIT_QUEUE = 1600;
const MAX_ROTATION_POOL = 500;
const QUEUE_ITEM_TTL_MS = 120 * 60_000;

const VALID_SPAWN_PRESETS = new Set(['arcade-up', 'teleport-chime', 'fanfare-coin']);

export class VenueStore {
  constructor({
    persistPath = null,
    defaultDurationMs = null, // 默认 null：常驻舞台不硬踢（后续压测并发时可按需开启限时）
    defaultSceneIntervalMs = 120_000, // 默认 2 分钟轮播一次内场主舞台 / 户外广场
    maxCrowd = 48, // 默认 48 人，与大屏同屏可见上限（8×6=48）严格对齐
    now = () => Date.now()
  } = {}) {
    this.persistPath = persistPath;
    this.now = now;
    const initTs = this.now();
    this.state = {
      isOpen: true,
      scene: 'indoor', // 默认先用会场内场主舞台
      autoRotateScene: true,
      sceneIntervalMs: defaultSceneIntervalMs,
      nextSceneSwitchAt: initTs + defaultSceneIntervalMs,
      durationMs: defaultDurationMs,
      durationExplicit: Boolean(defaultDurationMs),
      maxCrowd,
      stageLeaseMs: DEFAULT_STAGE_LEASE_MS,
      soundConfig: {
        enabled: true,
        spawnPreset: 'arcade-up',
        bubbleSound: true,
        bgmEnabled: false,
        volume: 0.72,
        customFiles: {}
      },
      eventBranding: null,
      nextSeq: 1,
      totalRealEntries: 0,
      uniqueRealGuests: [],
      guestNicknames: {},
      waitQueue: [],
      rotationPool: [],
      participants: [],
      spotlightFeed: [],
      idempotencyMap: {}
    };
    this.listeners = new Set();
    this.#loadFromDisk();
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  #emit(event, payload) {
    for (const fn of this.listeners) {
      try {
        fn(event, payload);
      } catch {
        // 忽略单个订阅者异常
      }
    }
  }

  #loadFromDisk() {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf8'));
      if (raw && typeof raw === 'object') {
        this.state.isOpen = raw.isOpen ?? true;
        // 每次重启默认优先展示会场内场主舞台（可按 2 分钟周期自动轮播到外围广场）
        this.state.scene = raw.scene === 'outdoor' ? 'outdoor' : 'indoor';
        this.state.autoRotateScene = raw.autoRotateScene ?? true;
        if (Number(raw.sceneIntervalMs) >= 15_000) {
          this.state.sceneIntervalMs = Number(raw.sceneIntervalMs);
        }
        this.state.nextSceneSwitchAt = this.now() + this.state.sceneIntervalMs;
        if (raw.durationExplicit === true && Number(raw.durationMs) > 5000) {
          this.state.durationMs = Number(raw.durationMs);
          this.state.durationExplicit = true;
        } else {
          this.state.durationMs = null;
          this.state.durationExplicit = false;
        }
        if (Number.isInteger(Number(raw.maxCrowd)) && Number(raw.maxCrowd) >= 1 && Number(raw.maxCrowd) <= 80) {
          this.state.maxCrowd = Math.trunc(Number(raw.maxCrowd));
        }
        if (Number(raw.stageLeaseMs) >= 10_000 && Number(raw.stageLeaseMs) <= 3_600_000) {
          this.state.stageLeaseMs = Math.trunc(Number(raw.stageLeaseMs));
        }
        if (raw.soundConfig && typeof raw.soundConfig === 'object') {
          this.state.soundConfig = {
            ...this.state.soundConfig,
            ...raw.soundConfig,
            customFiles: { ...(raw.soundConfig.customFiles || {}) }
          };
        }
        if (raw.eventBranding && typeof raw.eventBranding === 'object' && !Array.isArray(raw.eventBranding)) {
          this.state.eventBranding = { ...raw.eventBranding };
        }
        this.state.nextSeq = Number(raw.nextSeq) || 1;
        this.state.totalRealEntries = Number(raw.totalRealEntries) || 0;
        this.state.uniqueRealGuests = Array.isArray(raw.uniqueRealGuests) ? raw.uniqueRealGuests.slice(-500) : [];
        this.state.guestNicknames =
          raw.guestNicknames && typeof raw.guestNicknames === 'object' && !Array.isArray(raw.guestNicknames)
            ? { ...raw.guestNicknames }
            : {};
        this.state.waitQueue = Array.isArray(raw.waitQueue) ? raw.waitQueue.slice(0, MAX_WAIT_QUEUE) : [];
        this.state.rotationPool = Array.isArray(raw.rotationPool) ? raw.rotationPool.slice(-MAX_ROTATION_POOL) : [];
        this.state.participants = Array.isArray(raw.participants)
          ? raw.participants.map((p) =>
              !p.isRehearsal && !this.state.durationMs ? { ...p, expiresAt: null } : p
            )
          : [];
        this.state.spotlightFeed = Array.isArray(raw.spotlightFeed) ? raw.spotlightFeed.slice(-30) : [];
      }
    } catch {
      // 文件损坏时使用干净初始态
    }
  }

  #saveToDisk() {
    if (!this.persistPath) return;
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      const compact = {
        isOpen: this.state.isOpen,
        scene: this.state.scene,
        autoRotateScene: this.state.autoRotateScene,
        sceneIntervalMs: this.state.sceneIntervalMs,
        durationMs: this.state.durationMs,
        durationExplicit: this.state.durationExplicit,
        soundConfig: this.state.soundConfig,
        nextSeq: this.state.nextSeq,
        totalRealEntries: this.state.totalRealEntries,
        uniqueRealGuests: this.state.uniqueRealGuests.slice(-500),
        guestNicknames: this.state.guestNicknames || {},
        waitQueue: (this.state.waitQueue || []).slice(0, MAX_WAIT_QUEUE),
        participants: this.state.participants.filter((p) => p.status === 'active'),
        spotlightFeed: this.state.spotlightFeed.slice(-30)
      };
      fs.writeFileSync(this.persistPath, JSON.stringify(compact, null, 2));
    } catch {
      // 本地持久化失败不阻断内存态
    }
  }

  // 每 2 分钟自动在内场主舞台与户外广场之间平滑轮播
  #collectUsedNicknames(excludeGuestId = null) {
    const used = new Set();
    const map = this.state.guestNicknames || {};
    for (const [gid, nick] of Object.entries(map)) {
      if (gid !== excludeGuestId && typeof nick === 'string' && nick) used.add(nick);
    }
    for (const p of this.state.participants) {
      if (p.status === 'active' && p.guestId !== excludeGuestId && typeof p.nickname === 'string' && p.nickname) {
        used.add(p.nickname);
      }
    }
    for (const q of this.state.waitQueue || []) {
      if (q.guestId !== excludeGuestId && typeof q.nickname === 'string' && q.nickname) {
        used.add(q.nickname);
      }
    }
    return used;
  }

  #effectiveLeaseMs() {
    if (Number(this.state.stageLeaseMs) >= 10_000) return Number(this.state.stageLeaseMs);
    return Number(this.state.durationMs) >= 10_000 ? Number(this.state.durationMs) : DEFAULT_STAGE_LEASE_MS;
  }

  #entryLeaseDeadline(entry, leaseMs = this.#effectiveLeaseMs()) {
    if (typeof entry.leaseExpiresAt === 'number' && entry.leaseExpiresAt > 0) {
      return entry.leaseExpiresAt;
    }
    return (entry.enteredAt || this.now()) + leaseMs;
  }

  #removeFromRotationPool(guestId) {
    if (!guestId || !Array.isArray(this.state.rotationPool)) return;
    this.state.rotationPool = this.state.rotationPool.filter((item) => item.guestId !== guestId);
  }

  #enqueueRotationPool(entry, nowTs = this.now()) {
    if (!entry || entry.isRehearsal || entry.isSimulatedReal || !entry.guestId || !entry.avatar) return;
    if (entry.aiReviewStatus === 'rejected' || entry.aiReviewStatus === 'pending') return;
    this.state.rotationPool ??= [];
    this.state.rotationPool = this.state.rotationPool.filter((item) => item.guestId !== entry.guestId);
    this.state.rotationPool.push({
      guestId: entry.guestId,
      nickname: entry.nickname,
      avatar: entry.avatar,
      rotatedAt: nowTs
    });
    if (this.state.rotationPool.length > MAX_ROTATION_POOL) {
      this.state.rotationPool = this.state.rotationPool.slice(-MAX_ROTATION_POOL);
    }
  }

  needsQueueOrLeaseCommit() {
    const nowTs = this.now();
    const leaseMs = this.#effectiveLeaseMs();
    this.state.waitQueue ??= [];
    this.state.rotationPool ??= [];
    if (this.state.waitQueue.some((q) => nowTs - (q.queuedAt || nowTs) > QUEUE_ITEM_TTL_MS)) return true;
    const realActive = this.state.participants.filter((p) => p.status === 'active' && !p.isRehearsal);
    if (this.state.durationExplicit && realActive.some((p) => typeof p.expiresAt === 'number' && p.expiresAt > 0 && nowTs >= p.expiresAt)) {
      return true;
    }
    if ((this.state.waitQueue.length > 0 || this.state.rotationPool.length > 0) && realActive.length < this.state.maxCrowd) {
      return true;
    }
    if (realActive.length > this.state.maxCrowd) {
      return realActive.some((p) => this.#entryLeaseDeadline(p, leaseMs) <= nowTs);
    }
    if (realActive.length === this.state.maxCrowd && (this.state.waitQueue.length > 0 || this.state.rotationPool.length > 0)) {
      return realActive.some((p) => this.#entryLeaseDeadline(p, leaseMs) <= nowTs);
    }
    return false;
  }

  #admitToStage({ guestId, nickname, avatar, isSimulatedReal = false, requestId = null, isRotation = false }, nowTs = this.now()) {
    this.#removeFromRotationPool(guestId);
    const activeList = this.state.participants.filter((p) => p.status === 'active');
    if (activeList.length >= this.state.maxCrowd) {
      const rehearsalCandidate = activeList.find((p) => p.isRehearsal);
      if (rehearsalCandidate) {
        rehearsalCandidate.status = 'replaced';
        this.#emit('participant_removed', { entryId: rehearsalCandidate.entryId, silent: true });
      }
    }
    const leaseMs = this.#effectiveLeaseMs();
    const seq = this.state.nextSeq++;
    const entryId = `ent_${seq}_${crypto.randomBytes(4).toString('hex')}`;
    const requireAiReview = this.state.requireAiReview === true;
    const isOfficialPresetSprite = typeof avatar?.aiSpriteUrl === 'string' && avatar.aiSpriteUrl.startsWith('/assets/crowd/');
    const aiReviewStatus = avatar?.useAiSprite
      ? (isOfficialPresetSprite ? 'approved' : (this.state.aiReviewMap?.[avatar.aiSpriteUrl] || (requireAiReview ? 'pending' : 'approved')))
      : 'none';
    const entry = {
      entryId,
      seq,
      guestId,
      nickname,
      avatar,
      aiReviewStatus,
      isRehearsal: false,
      isSimulatedReal: Boolean(isSimulatedReal),
      status: 'active',
      enteredAt: nowTs,
      lastActiveAt: nowTs,
      leaseExpiresAt: nowTs + leaseMs,
      expiresAt: this.state.durationExplicit && this.state.durationMs ? nowTs + this.state.durationMs : null,
      lastAction: null,
      spawnSlot: {
        tx: Number((0.10 + (((seq * 0.6180339887) % 1) * 0.80)).toFixed(3)),
        ty: Number((0.38 + (((seq * 0.3819660113 + 0.19) % 1) * 0.50)).toFixed(3))
      }
    };
    this.state.participants.push(entry);
    // 自动轮转回归属于同场循环展示，不重复计入“累计入场人次”
    if (!isRotation) {
      this.state.totalRealEntries += 1;
    }
    if (!this.state.uniqueRealGuests.includes(guestId)) {
      this.state.uniqueRealGuests.push(guestId);
    }
    if (requestId) {
      const keys = Object.keys(this.state.idempotencyMap);
      if (keys.length > 400) delete this.state.idempotencyMap[keys[0]];
      this.state.idempotencyMap[requestId] = entryId;
    }
    const feedItem = {
      id: `feed_${seq}`,
      seq,
      entryId,
      nickname,
      avatar,
      type: 'enter',
      text: `${nickname} 进入会场`,
      timestamp: nowTs
    };
    this.state.spotlightFeed.push(feedItem);
    if (this.state.spotlightFeed.length > 30) {
      this.state.spotlightFeed.splice(0, this.state.spotlightFeed.length - 30);
    }
    this.#emit('participant_entered', { entry, feedItem });
    return entry;
  }

  advanceQueueAndLeases() {
    const nowTs = this.now();
    const leaseMs = this.#effectiveLeaseMs();
    this.state.waitQueue ??= [];
    let changed = false;

    const beforeQueueLen = this.state.waitQueue.length;
    this.state.waitQueue = this.state.waitQueue.filter((q) => nowTs - (q.queuedAt || nowTs) <= QUEUE_ITEM_TTL_MS);
    if (this.state.waitQueue.length !== beforeQueueLen) changed = true;

    for (const p of this.state.participants) {
      if (p.status === 'active' && !p.isRehearsal && this.state.durationExplicit && typeof p.expiresAt === 'number' && p.expiresAt > 0 && nowTs >= p.expiresAt) {
        p.status = 'expired';
        changed = true;
        this.#emit('participant_expired', { entryId: p.entryId, guestId: p.guestId });
      } else if (p.status === 'active' && p.isRehearsal && p.expiresAt && nowTs >= p.expiresAt) {
        p.expiresAt = nowTs + 3600_000;
      }
    }

    const promoteOneFromQueue = () => {
      while (this.state.waitQueue.length > 0) {
        const nextItem = this.state.waitQueue.shift();
        if (!nextItem?.guestId) continue;
        const alreadyActive = this.state.participants.some(
          (p) => p.guestId === nextItem.guestId && !p.isRehearsal && p.status === 'active'
        );
        if (alreadyActive) continue;
        this.#admitToStage(
          {
            guestId: nextItem.guestId,
            nickname: nextItem.nickname,
            avatar: nextItem.avatar,
            requestId: nextItem.requestId
          },
          nowTs
        );
        changed = true;
        return true;
      }
      return false;
    };

    const promoteOneFromRotation = (excludeSet = null) => {
      this.state.rotationPool ??= [];
      for (let i = 0; i < this.state.rotationPool.length; i++) {
        const nextItem = this.state.rotationPool[i];
        if (!nextItem?.guestId) {
          this.state.rotationPool.splice(i--, 1);
          continue;
        }
        if (excludeSet?.has(nextItem.guestId)) continue;
        const alreadyActive = this.state.participants.some(
          (p) => p.guestId === nextItem.guestId && !p.isRehearsal && p.status === 'active'
        );
        if (alreadyActive) {
          this.state.rotationPool.splice(i--, 1);
          continue;
        }
        this.state.rotationPool.splice(i, 1);
        this.#admitToStage(
          {
            guestId: nextItem.guestId,
            nickname: nextItem.nickname,
            avatar: nextItem.avatar,
            isRotation: true
          },
          nowTs
        );
        changed = true;
        return true;
      }
      return false;
    };

    // 1) 若场上真实人数 < maxCrowd，优先按 FIFO 补位新排队嘉宾，其次从轮转池请下一批历史真实嘉宾回归
    while (this.state.participants.filter((p) => p.status === 'active' && !p.isRehearsal).length < this.state.maxCrowd) {
      if (this.state.waitQueue.length > 0 && promoteOneFromQueue()) continue;
      if ((this.state.rotationPool || []).length > 0 && promoteOneFromRotation()) continue;
      break;
    }

    // 2) 当场上真实人数 >= maxCrowd 时，触发租约到期自动退场并进入轮转池队尾；
    //    优先补位新排队嘉宾；若队列为空且轮转池存在其他历史真人，立即轮转下一批上台，支持数百人分批持续轮播
    const rotatedOutThisTick = new Set();
    for (;;) {
      const realActive = this.state.participants
        .filter((p) => p.status === 'active' && !p.isRehearsal)
        .sort((a, b) => this.#entryLeaseDeadline(a, leaseMs) - this.#entryLeaseDeadline(b, leaseMs));
      if (realActive.length < this.state.maxCrowd) break;
      const oldest = realActive[0];
      if (!oldest || this.#entryLeaseDeadline(oldest, leaseMs) > nowTs) break;
      if (rotatedOutThisTick.has(oldest.guestId)) break;
      const hasRotationCandidate = (this.state.rotationPool || []).some(
        (item) =>
          item?.guestId &&
          !rotatedOutThisTick.has(item.guestId) &&
          !realActive.some((p) => p.guestId === item.guestId)
      );
      if (this.state.waitQueue.length === 0 && realActive.length <= this.state.maxCrowd && !hasRotationCandidate) {
        break;
      }
      oldest.status = 'expired';
      rotatedOutThisTick.add(oldest.guestId);
      changed = true;
      this.#emit('participant_expired', { entryId: oldest.entryId, guestId: oldest.guestId });
      this.#enqueueRotationPool(oldest, nowTs);
      if (this.state.waitQueue.length > 0) {
        promoteOneFromQueue();
      } else if (realActive.length - 1 >= this.state.maxCrowd) {
        continue;
      } else if (promoteOneFromRotation(rotatedOutThisTick)) {
        continue;
      } else {
        break;
      }
    }

    if (this.state.participants.length > 240) {
      const active = this.state.participants.filter((p) => p.status === 'active');
      const inactive = this.state.participants.filter((p) => p.status !== 'active').slice(-100);
      this.state.participants = [...inactive, ...active];
    }
    if (this.#normalizeRehearsalNicknames()) changed = true;
    if (changed) {
      this.#saveToDisk();
      this.#emit('venue_updated', this.#buildVenueMeta());
    }
    this.tickSceneRotation();
    return changed;
  }

  getQueueStatus(guestId) {
    const cleanGuestId = String(guestId || '').trim();
    if (!cleanGuestId) return null;
    const queue = this.state.waitQueue || [];
    const idx = queue.findIndex((q) => q.guestId === cleanGuestId);
    if (idx < 0) return null;
    const item = queue[idx];
    const nowTs = this.now();
    const leaseMs = this.#effectiveLeaseMs();
    const cap = Math.max(1, this.state.maxCrowd || 80);
    const sortedDeadlines = this.state.participants
      .filter((p) => p.status === 'active' && !p.isRehearsal)
      .map((p) => this.#entryLeaseDeadline(p, leaseMs))
      .sort((a, b) => a - b);

    let estimatedWaitMs = 0;
    if (sortedDeadlines.length >= cap) {
      const wave = Math.floor(idx / cap);
      const slotIdx = idx % cap;
      const slotReadyAt = Math.max(nowTs, sortedDeadlines[slotIdx] ?? nowTs);
      estimatedWaitMs = slotReadyAt - nowTs + wave * leaseMs;
    }
    return {
      queued: true,
      queueId: item.queueId,
      position: idx + 1,
      totalQueued: queue.length,
      estimatedWaitMs,
      estimatedWaitSec: Math.max(1, Math.ceil(estimatedWaitMs / 1000)),
      estimatedReadyAt: nowTs + estimatedWaitMs,
      queuedAt: item.queuedAt,
      leaseMs,
      nickname: item.nickname,
      avatar: item.avatar
    };
  }

  cancelQueue(guestId) {
    const cleanGuestId = String(guestId || '').trim();
    if (!cleanGuestId || !Array.isArray(this.state.waitQueue)) return false;
    const before = this.state.waitQueue.length;
    this.state.waitQueue = this.state.waitQueue.filter((q) => q.guestId !== cleanGuestId);
    if (this.state.waitQueue.length === before) return false;
    this.#saveToDisk();
    this.#emit('venue_updated', this.#buildVenueMeta());
    return true;
  }

  #normalizeRehearsalNicknames() {
    let mutated = false;
    const used = new Set();
    for (const nick of Object.values(this.state.guestNicknames || {})) {
      if (typeof nick === 'string' && nick) used.add(nick);
    }
    for (const p of this.state.participants) {
      if (p.status === 'active' && !p.isRehearsal && p.nickname) used.add(p.nickname);
    }
    for (const p of this.state.participants) {
      if (p.status !== 'active' || !p.isRehearsal) continue;
      if (isValidAssignedNickname(p.nickname) && !used.has(p.nickname)) {
        used.add(p.nickname);
        continue;
      }
      const assigned = allocateExclusiveNickname(p.guestId || p.entryId, used);
      p.nickname = assigned;
      used.add(assigned);
      mutated = true;
    }
    return mutated;
  }

  previewGuestNickname(guestId) {
    const cleanGuestId = String(guestId || '').trim();
    if (!cleanGuestId) return allocateExclusiveNickname('guest');
    const saved = this.state.guestNicknames?.[cleanGuestId];
    if (typeof saved === 'string' && saved) return saved;
    const used = this.#collectUsedNicknames(cleanGuestId);
    const activeOwn = this.state.participants.find(
      (p) => p.guestId === cleanGuestId && !p.isRehearsal && p.status === 'active'
    );
    if (activeOwn?.nickname && isValidAssignedNickname(activeOwn.nickname) && !used.has(activeOwn.nickname)) {
      return activeOwn.nickname;
    }
    return allocateExclusiveNickname(cleanGuestId, used);
  }

  ensureGuestNickname(guestId, requestedName = null) {
    const cleanGuestId = String(guestId || '').trim();
    this.state.guestNicknames ??= {};
    const used = this.#collectUsedNicknames(cleanGuestId);
    const existing = this.state.guestNicknames[cleanGuestId];
    const cleanRequested = typeof requestedName === 'string' ? requestedName.trim() : '';

    // 1) 若嘉宾保持当前已绑定的专属昵称（含已分配的 -N 后缀），原样保留
    if (existing && cleanRequested === existing && !used.has(existing)) {
      return existing;
    }

    // 2) 若嘉宾通过「🎲 换一个」提交了词库内的合法四字随机名，释放旧名并锁定新名（若已被他人占用则自动追加 -N）
    let assigned;
    const requestedStem = cleanRequested.replace(/-\d+$/, '');
    if (isPoolBaseNickname(requestedStem)) {
      assigned = deduplicateNickname(requestedStem, used);
    } else if (typeof existing === 'string' && existing) {
      assigned = used.has(existing) ? deduplicateNickname(existing, used) : existing;
    } else {
      assigned = allocateExclusiveNickname(cleanGuestId, used);
    }

    if (!(cleanGuestId in this.state.guestNicknames)) {
      const keys = Object.keys(this.state.guestNicknames);
      if (keys.length >= MAX_GUEST_NICKNAMES) {
        const activeGuests = new Set(
          this.state.participants.filter((p) => p.status === 'active' && !p.isRehearsal).map((p) => p.guestId)
        );
        const evictKey = keys.find((k) => !activeGuests.has(k));
        if (evictKey) delete this.state.guestNicknames[evictKey];
      }
    }
    this.state.guestNicknames[cleanGuestId] = assigned;
    return assigned;
  }

  tickSceneRotation() {
    if (!this.state.autoRotateScene) return false;
    const nowTs = this.now();
    if (nowTs < this.state.nextSceneSwitchAt) return false;
    this.state.scene = this.state.scene === 'indoor' ? 'outdoor' : 'indoor';
    this.state.nextSceneSwitchAt = nowTs + this.state.sceneIntervalMs;
    this.#saveToDisk();
    this.#emit('venue_updated', this.#buildVenueMeta());
    return true;
  }

  pruneExpired({ commitQueue = false } = {}) {
    if (commitQueue) {
      this.advanceQueueAndLeases();
      return;
    }
    const nowTs = this.now();
    let changed = false;
    for (const p of this.state.participants) {
      if (
        p.status === 'active' &&
        !p.isRehearsal &&
        this.state.durationExplicit &&
        typeof p.expiresAt === 'number' &&
        p.expiresAt > 0 &&
        nowTs >= p.expiresAt
      ) {
        p.status = 'expired';
        changed = true;
        this.#emit('participant_expired', { entryId: p.entryId, guestId: p.guestId });
      } else if (p.status === 'active' && p.isRehearsal && p.expiresAt && nowTs >= p.expiresAt) {
        p.expiresAt = nowTs + 3600_000;
      }
    }
    if (this.state.participants.length > 240) {
      const active = this.state.participants.filter((p) => p.status === 'active');
      const inactive = this.state.participants.filter((p) => p.status !== 'active').slice(-100);
      this.state.participants = [...inactive, ...active];
    }
    if (this.#normalizeRehearsalNicknames()) changed = true;
    if (changed) this.#saveToDisk();
    this.tickSceneRotation();
  }

  getActiveParticipants() {
    this.pruneExpired();
    return this.state.participants.filter((p) => p.status === 'active');
  }

  getGuestStatus(guestId) {
    if (!guestId) return null;
    this.pruneExpired();
    const guestEntries = this.state.participants.filter((p) => p.guestId === guestId && !p.isRehearsal);
    const activeEntry = guestEntries.find((p) => p.status === 'active') || null;
    const lastEntry = guestEntries.length > 0 ? guestEntries[guestEntries.length - 1] : null;
    const queue = this.getQueueStatus(guestId);
    const pendingAiReview = (this.state.pendingAiReviews || []).find((r) => r.guestId === guestId) || null;
    return {
      guestId,
      assignedNickname:
        queue?.nickname ||
        pendingAiReview?.nickname ||
        activeEntry?.nickname ||
        this.state.guestNicknames?.[guestId] ||
        this.previewGuestNickname(guestId),
      entryCount: guestEntries.length,
      activeEntry,
      queue,
      pendingAiReview,
      lastEntry: activeEntry ? null : lastEntry
    };
  }

  #buildVenueMeta(activeList = null) {
    const active = activeList || this.state.participants.filter((p) => p.status === 'active');
    const realEntries = active.filter((p) => !p.isRehearsal);
    const realActive = realEntries.length;
    const rehearsalActive = active.filter((p) => p.isRehearsal).length;
    const leaseMs = this.#effectiveLeaseMs();
    const queuedCount = (this.state.waitQueue || []).length;
    let nextQueueAdvanceAt = null;
    if (queuedCount > 0 && realActive < this.state.maxCrowd) {
      nextQueueAdvanceAt = this.now();
    } else if (realActive >= this.state.maxCrowd && realEntries.length > 0) {
      nextQueueAdvanceAt = Math.min(...realEntries.map((p) => this.#entryLeaseDeadline(p, leaseMs)));
    }
    return {
      serverTime: this.now(),
      isOpen: this.state.isOpen,
      requireAiReview: this.state.requireAiReview === true,
      scene: this.state.scene,
      autoRotateScene: this.state.autoRotateScene,
      sceneIntervalMs: this.state.sceneIntervalMs,
      nextSceneSwitchAt: this.state.nextSceneSwitchAt,
      durationMs: this.state.durationMs,
      leaseMs,
      maxCrowd: this.state.maxCrowd,
      realActiveCount: realActive,
      rehearsalActiveCount: rehearsalActive,
      totalActiveCount: active.length,
      queuedCount,
      rotationPoolCount: (this.state.rotationPool || []).length,
      nextQueueAdvanceAt,
      totalRealEntries: this.state.totalRealEntries,
      uniqueRealGuestCount: this.state.uniqueRealGuests.length,
      eventBranding: this.state.eventBranding || null
    };
  }

  getVenueMeta() {
    return this.#buildVenueMeta();
  }

  getSnapshot(guestId = null) {
    const active = this.getActiveParticipants();
    return {
      serverTime: this.now(),
      venue: this.#buildVenueMeta(active),
      sound: this.state.soundConfig,
      participants: active,
      pendingAiReviews: this.state.pendingAiReviews || [],
      spotlightFeed: this.state.spotlightFeed.slice(-16),
      guest: guestId ? this.getGuestStatus(guestId) : null
    };
  }

  // 管理端排队名单分页视图：公共快照不携带排队名单（隐私与体积），仅管理接口按页读取。
  getWaitQueueView({ page = 1, pageSize = 10, q = '' } = {}) {
    const queue = this.state.waitQueue || [];
    const nowTs = this.now();
    const size = Math.max(1, Math.min(50, Math.trunc(Number(pageSize)) || 10));
    const query = String(q || '').trim().toLowerCase().replace(/^#/, '');
    const indexed = queue.map((item, idx) => ({ item, position: idx + 1 }));
    const filtered = !query ? indexed : indexed.filter(({ item, position }) =>
      String(item.nickname || '').toLowerCase().includes(query) || String(position) === query);
    const totalPages = Math.max(1, Math.ceil(filtered.length / size));
    const current = Math.min(Math.max(1, Math.trunc(Number(page)) || 1), totalPages);
    const items = filtered.slice((current - 1) * size, current * size).map(({ item, position }) => ({
      position,
      guestId: item.guestId,
      nickname: item.nickname,
      queuedAt: item.queuedAt || nowTs,
      useAiSprite: Boolean(item.avatar?.useAiSprite),
      aiSpriteUrl: item.avatar?.useAiSprite ? (item.avatar.aiSpriteUrl || null) : null
    }));
    return { total: queue.length, matched: filtered.length, page: current, pageSize: size, totalPages, items };
  }

  enter({ guestId, nickname, avatar, requestId, isSimulatedReal = false }) {
    this.advanceQueueAndLeases();
    if (!this.state.isOpen) {
      const err = new Error('当前会场已暂停入场，请稍候再试');
      err.code = 'venue_paused';
      err.status = 403;
      throw err;
    }
    const cleanGuestId = String(guestId || '').trim();
    if (!cleanGuestId || cleanGuestId.length > 80) {
      const err = new Error('缺少有效的嘉宾标识');
      err.code = 'invalid_guest';
      err.status = 400;
      throw err;
    }
    if (!isValidAvatarConfig(avatar)) {
      const err = new Error('装扮参数不合法，请重新选择面部、发型、服饰与配饰');
      err.code = 'invalid_avatar';
      err.status = 400;
      throw err;
    }
    // 每人同时仅占用 1 个词库专属短昵称；支持词库内换一个，多人碰撞自动追加 -N，非词库手输一律忽略
    const cleanName = isSimulatedReal
      ? allocateExclusiveNickname(cleanGuestId, this.#collectUsedNicknames(cleanGuestId))
      : this.ensureGuestNickname(cleanGuestId, nickname);

    if (requestId && this.state.idempotencyMap[requestId]) {
      const existingId = this.state.idempotencyMap[requestId];
      const existing = this.state.participants.find((p) => p.entryId === existingId);
      if (existing) {
        return { entry: existing, queued: false, deduplicated: true };
      }
      const existingQueue = this.getQueueStatus(cleanGuestId);
      if (existingQueue && existingQueue.queueId === existingId) {
        return { entry: null, queued: true, queue: existingQueue, deduplicated: true };
      }
    }

    const normalizedAvatar = normalizeAvatarConfig(avatar);

    const requireAiReview = this.state.requireAiReview === true;
    const isOfficialPresetSprite = typeof normalizedAvatar.aiSpriteUrl === 'string' && normalizedAvatar.aiSpriteUrl.startsWith('/assets/crowd/');
    if (!isSimulatedReal && normalizedAvatar.useAiSprite && !isOfficialPresetSprite) {
      const reviewDecision = this.state.aiReviewMap?.[normalizedAvatar.aiSpriteUrl];
      if (reviewDecision === 'rejected') {
        const err = new Error('该 AI 生成形象未通过审核，请重新上传真实人物照片或改用套装搭配');
        err.code = 'ai_review_rejected';
        err.status = 403;
        throw err;
      }
      if (requireAiReview && reviewDecision !== 'approved') {
        this.state.pendingAiReviews ??= [];
        const nowTs = this.now();
        let pending = this.state.pendingAiReviews.find((r) => r.guestId === cleanGuestId);
        if (!pending) {
          pending = {
            reviewId: `rev_${this.state.nextSeq++}_${crypto.randomBytes(4).toString('hex')}`,
            guestId: cleanGuestId,
            nickname: cleanName,
            avatar: normalizedAvatar,
            requestId: requestId || null,
            status: 'pending',
            submittedAt: nowTs
          };
          this.state.pendingAiReviews.push(pending);
        } else {
          pending.nickname = cleanName;
          pending.avatar = normalizedAvatar;
          pending.requestId = requestId || pending.requestId || null;
          pending.status = 'pending';
          pending.submittedAt = nowTs;
        }
        this.#saveToDisk();
        return { entry: null, queued: false, pendingReview: true, reviewRequest: pending, deduplicated: false };
      }
    }

    const existingActive = this.state.participants.find(
      (p) => p.guestId === cleanGuestId && !p.isRehearsal && p.status === 'active'
    );
    if (existingActive) {
      if (requestId) {
        const keys = Object.keys(this.state.idempotencyMap);
        if (keys.length > 400) delete this.state.idempotencyMap[keys[0]];
        this.state.idempotencyMap[requestId] = existingActive.entryId;
      }
      if (
        existingActive.nickname === cleanName &&
        JSON.stringify(existingActive.avatar) === JSON.stringify(normalizedAvatar)
      ) {
        return { entry: existingActive, queued: false, deduplicated: true, alreadyOnStage: true };
      }
      const nowTs = this.now();
      existingActive.nickname = cleanName;
      existingActive.avatar = normalizedAvatar;
      existingActive.aiReviewStatus = normalizedAvatar.useAiSprite
        ? (isOfficialPresetSprite ? 'approved' : (this.state.aiReviewMap?.[normalizedAvatar.aiSpriteUrl] || (requireAiReview ? 'pending' : 'approved')))
        : 'none';
      existingActive.lastActiveAt = nowTs;
      const feedItem = {
        id: `feed_${this.state.nextSeq++}`,
        seq: existingActive.seq,
        entryId: existingActive.entryId,
        nickname: cleanName,
        avatar: normalizedAvatar,
        type: 'enter',
        text: `${cleanName} 更新了造型`,
        timestamp: nowTs
      };
      this.#saveToDisk();
      this.#emit('participant_entered', { entry: existingActive, feedItem, updated: true });
      return { entry: existingActive, queued: false, deduplicated: false, updated: true };
    }

    this.state.waitQueue ??= [];
    const existingQueuedItem = this.state.waitQueue.find((q) => q.guestId === cleanGuestId);
    if (existingQueuedItem) {
      existingQueuedItem.nickname = cleanName;
      existingQueuedItem.avatar = normalizedAvatar;
      if (requestId) {
        const keys = Object.keys(this.state.idempotencyMap);
        if (keys.length > 400) delete this.state.idempotencyMap[keys[0]];
        this.state.idempotencyMap[requestId] = existingQueuedItem.queueId;
      }
      this.#saveToDisk();
      return { entry: null, queued: true, queue: this.getQueueStatus(cleanGuestId), deduplicated: false, updatedInQueue: true };
    }

    const activeList = this.state.participants.filter((p) => p.status === 'active');
    const realActiveCount = activeList.filter((p) => !p.isRehearsal).length;

    // 真实在场人数 >= 80（或前方已有排队队列）时进入 FIFO 排队队列，不强踢未满 1 分钟租约的在场玩家
    if (!isSimulatedReal && (realActiveCount >= this.state.maxCrowd || this.state.waitQueue.length > 0)) {
      if (this.state.waitQueue.length >= MAX_WAIT_QUEUE) {
        const err = new Error('当前排队人数较多，请稍候片刻再试');
        err.code = 'queue_full';
        err.status = 429;
        throw err;
      }
      const nowTs = this.now();
      const seq = this.state.nextSeq++;
      const queueId = `que_${seq}_${crypto.randomBytes(4).toString('hex')}`;
      this.state.waitQueue.push({
        queueId,
        guestId: cleanGuestId,
        nickname: cleanName,
        avatar: normalizedAvatar,
        queuedAt: nowTs,
        requestId: requestId || null
      });
      if (requestId) {
        const keys = Object.keys(this.state.idempotencyMap);
        if (keys.length > 400) delete this.state.idempotencyMap[keys[0]];
        this.state.idempotencyMap[requestId] = queueId;
      }
      this.#saveToDisk();
      this.#emit('venue_updated', this.#buildVenueMeta(activeList));
      return { entry: null, queued: true, queue: this.getQueueStatus(cleanGuestId), deduplicated: false };
    }

    if (isSimulatedReal && activeList.length >= this.state.maxCrowd) {
      const rehearsalCandidate = activeList.find((p) => p.isRehearsal);
      if (rehearsalCandidate) {
        rehearsalCandidate.status = 'replaced';
      } else {
        const oldest = [...activeList].sort((a, b) => (a.enteredAt || 0) - (b.enteredAt || 0))[0];
        if (oldest) oldest.status = 'expired';
      }
    }

    const entry = this.#admitToStage({
      guestId: cleanGuestId,
      nickname: cleanName,
      avatar: normalizedAvatar,
      isSimulatedReal,
      requestId
    });
    this.#saveToDisk();
    return { entry, queued: false, deduplicated: false };
  }

  triggerAction({ guestId, type, text = '' }) {
    this.pruneExpired();
    const active = this.state.participants.find(
      (p) => p.guestId === guestId && !p.isRehearsal && p.status === 'active'
    );
    if (!active) {
      const err = new Error('当前展示已结束，点击「再次入场」即可重新回到大屏');
      err.code = 'not_on_stage';
      err.status = 409;
      throw err;
    }
    const allowed = new Set([
      'jump',
      'backflip',
      'dance',
      'firework',
      'coding',
      'rally',
      'locate',
      'easter',
      'wave',
      'cheer'
    ]);
    const actionType = allowed.has(type) ? type : 'jump';
    const cleanBubble = String(text || '').trim().slice(0, 24);
    const nowTs = this.now();
    const action = {
      actionId: `act_${nowTs}_${Math.random().toString(36).slice(2, 6)}`,
      entryId: active.entryId,
      guestId: active.guestId,
      nickname: active.nickname,
      type: actionType,
      text: cleanBubble,
      x: active.spawnSlot?.tx ?? 0.5,
      y: active.spawnSlot?.ty ?? 0.65,
      timestamp: nowTs
    };
    active.lastActiveAt = nowTs;
    active.lastAction = action;
    this.#emit('participant_action', action);
    return action;
  }

  moveParticipant({ guestId, x, y }) {
    this.pruneExpired();
    const active = this.state.participants.find(
      (p) => p.guestId === guestId && !p.isRehearsal && p.status === 'active'
    );
    if (!active) {
      const err = new Error('请先入场，再选择目的地');
      err.code = 'not_on_stage'; err.status = 409; throw err;
    }
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0.06 || x > 0.94 || y < 0.36 || y > 0.91) {
      const err = new Error('请选择会场内的位置');
      err.code = 'invalid_move'; err.status = 400; throw err;
    }
    const previousX = active.spawnSlot?.tx ?? 0.5;
    const nextX = Number(x.toFixed(4)), nextY = Number(y.toFixed(4));
    active.spawnSlot = { tx: nextX, ty: nextY };
    active.moveVersion = (active.moveVersion || 0) + 1;
    active.lastActiveAt = this.now();
    const payload = {
      entryId: active.entryId, guestId: active.guestId, nickname: active.nickname,
      x: nextX, y: nextY, dx: nextX - previousX, dy: 0,
      moving: false, destination: true, version: active.moveVersion
    };
    this.#saveToDisk();
    this.#emit('participant_moved', payload);
    return payload;
  }

  leave({ guestId }) {
    this.cancelQueue(guestId);
    this.#removeFromRotationPool(guestId);
    const active = this.state.participants.find(
      (p) => p.guestId === guestId && !p.isRehearsal && p.status === 'active'
    );
    if (!active) {
      this.advanceQueueAndLeases();
      return { left: false };
    }
    active.status = 'left';
    this.#emit('participant_removed', { entryId: active.entryId, guestId });
    this.advanceQueueAndLeases();
    this.#saveToDisk();
    return { left: true, entryId: active.entryId };
  }

  seedRehearsalCrowd(targetTotal = 80, options = {}) {
    this.pruneExpired();
    const isAiMode = options?.mode === 'ai';
    const capped = Math.max(0, Math.min(100, Number(targetTotal) || (isAiMode ? 40 : 80)));

    // AI 精致小人模式：先移除旧演练角色，按指定数量精准铺满全屏（保留所有真实嘉宾）
    if (isAiMode) {
      for (const p of this.state.participants) {
        if (p.status === 'active' && p.isRehearsal) {
          p.status = 'removed';
        }
      }
    }

    const active = this.getActiveParticipants();
    const currentCount = active.length;
    const nowTs = this.now();
    const toAdd = isAiMode ? capped : Math.max(0, capped - currentCount);

    if (toAdd > 0) {
      const usedRehearsal = this.#collectUsedNicknames();
      // 分层交错均匀网格：让所有小人从远景到前景、从左到右均匀铺满整个主屏地板
      const cols = Math.max(4, Math.ceil(Math.sqrt(toAdd * 1.55)));
      const rows = Math.max(2, Math.ceil(toAdd / cols));
      const xMin = 0.06;
      const xMax = 0.94;
      const yMin = 0.36;
      const yMax = 0.90;
      const cellW = (xMax - xMin) / cols;
      const cellH = (yMax - yMin) / rows;
      // 按行从前景到后景排序（同排内交错打乱），确保最亮眼精致的角色优先站在前排
      const frontPriorityAiIds = [
        1, 2, 6, 7, 11, 13, 14, 26, 28, 30, 32, 34, 38, 4, 10, 16,
        25, 29, 37, 33, 18, 20, 21, 39, 40, 3, 5, 8, 9, 12, 15, 17,
        19, 22, 23, 24, 27, 31, 35, 36
      ];
      const slotIndices = Array.from({ length: toAdd }, (_, k) => k);
      slotIndices.sort((a, b) => {
        const ra = Math.floor(a / cols);
        const rb = Math.floor(b / cols);
        if (ra !== rb) return rb - ra;
        return ((a * 7 + 3) % cols) - ((b * 7 + 3) % cols);
      });

      for (let i = 0; i < toAdd; i++) {
        const idx = (currentCount + i) % REHEARSAL_NICKNAMES.length;
        const seq = this.state.nextSeq++;
        const rehGuestId = `rehearsal_${seq}`;
        const rehNick = usedRehearsal.has(REHEARSAL_NICKNAMES[idx])
          ? allocateExclusiveNickname(rehGuestId, usedRehearsal)
          : REHEARSAL_NICKNAMES[idx];
        usedRehearsal.add(rehNick);

        const slotIdx = slotIndices[i];
        const row = Math.floor(slotIdx / cols);
        const col = slotIdx % cols;
        const stagger = row % 2 === 1 ? cellW * 0.24 : -cellW * 0.12;
        const jitterX = (((seq * 37 + i * 19) % 100) / 100 - 0.5) * cellW * 0.34;
        const jitterY = (((seq * 53 + i * 23) % 100) / 100 - 0.5) * cellH * 0.32;
        const tx = Math.max(xMin, Math.min(xMax, xMin + (col + 0.5) * cellW + stagger + jitterX));
        const ty = Math.max(yMin, Math.min(yMax, yMin + (row + 0.5) * cellH + jitterY));

        const baseAvatar = createRandomAvatar(seq + i * 3);
        const aiIndex = String(frontPriorityAiIds[i % frontPriorityAiIds.length]).padStart(2, '0');
        const avatar = isAiMode
          ? {
              ...baseAvatar,
              useAiSprite: true,
              aiSpriteUrl: `/assets/crowd/ai_${aiIndex}.webp`,
              usePhotoFace: false
            }
          : baseAvatar;

        const entry = {
          entryId: `reh_${seq}`,
          seq,
          guestId: rehGuestId,
          nickname: rehNick,
          avatar,
          aiReviewStatus: isAiMode ? 'approved' : 'none',
          isRehearsal: true,
          status: 'active',
          enteredAt: nowTs - 15_000,
          expiresAt: nowTs + 3600_000,
          lastAction: null,
          spawnSlot: {
            tx: Number(tx.toFixed(3)),
            ty: Number(ty.toFixed(3))
          }
        };
        this.state.participants.push(entry);
      }
    } else if (!isAiMode && currentCount > capped) {
      let needRemove = currentCount - capped;
      for (let i = this.state.participants.length - 1; i >= 0 && needRemove > 0; i--) {
        const p = this.state.participants[i];
        if (p.status === 'active' && p.isRehearsal) {
          p.status = 'removed';
          needRemove--;
        }
      }
    }

    this.#saveToDisk();
    const snapshot = this.getSnapshot();
    this.#emit('rehearsal_synced', {
      participants: snapshot.participants,
      venue: snapshot.venue
    });
    return snapshot.venue;
  }

  clearRehearsalCrowd() {
    for (const p of this.state.participants) {
      if (p.status === 'active' && p.isRehearsal) {
        p.status = 'removed';
      }
    }
    this.#saveToDisk();
    const snapshot = this.getSnapshot();
    this.#emit('rehearsal_synced', {
      participants: snapshot.participants,
      venue: snapshot.venue
    });
    return snapshot.venue;
  }

  updateVenueSettings({ isOpen, requireAiReview, scene, autoRotateScene, sceneIntervalMs, durationMs, maxCrowd, stageLeaseMs, sound, calibrateTotalRealEntries, eventBranding }) {
    let needQueueAdvance = false;
    if (eventBranding !== undefined) {
      if (eventBranding === null) {
        this.state.eventBranding = null;
      } else if (eventBranding && typeof eventBranding === 'object' && !Array.isArray(eventBranding)) {
        const cleanStr = (v, max = 80) => (typeof v === 'string' ? v.trim().slice(0, max) : undefined);
        const next = { ...(this.state.eventBranding || {}) };
        for (const [key, max] of [
          ['name', 48],
          ['shortName', 36],
          ['badge', 32],
          ['organizer', 36],
          ['venue', 48],
          ['dateLabel', 40],
          ['shareFooterText', 64],
          ['indoorLabel', 24],
          ['outdoorLabel', 24],
          ['easterKeyword', 16],
          ['easterLabel', 32]
        ]) {
          const val = cleanStr(eventBranding[key], max);
          if (val !== undefined) next[key] = val;
        }
        if (eventBranding.websiteUrl !== undefined) {
          const url = String(eventBranding.websiteUrl || '').trim().slice(0, 200);
          if (url && (!/^https?:\/\//.test(url) || /\/join(\b|\/|\?|#)/i.test(url))) {
            const err = new Error('违反 ADR-001：分享卡官网链接必须为 http/https 且严禁指向 /join 入场页');
            err.status = 400;
            throw err;
          }
          if (url) next.websiteUrl = url;
        }
        for (const colorKey of ['accentColor', 'secondaryColor']) {
          if (typeof eventBranding[colorKey] === 'string' && /^#[0-9a-fA-F]{6}$/.test(eventBranding[colorKey].trim())) {
            next[colorKey] = eventBranding[colorKey].trim();
          }
        }
        if (typeof eventBranding.useCustomKvImage === 'boolean') {
          next.useCustomKvImage = eventBranding.useCustomKvImage;
        }
        if (eventBranding.subjectPolicy === 'single_person' || eventBranding.subjectPolicy === 'any') {
          next.subjectPolicy = eventBranding.subjectPolicy;
        }
        this.state.eventBranding = next;
      }
    }
    if (calibrateTotalRealEntries === true) {
      this.state.totalRealEntries = Array.isArray(this.state.uniqueRealGuests)
        ? this.state.uniqueRealGuests.length
        : 0;
    }
    if (typeof isOpen === 'boolean') this.state.isOpen = isOpen;
    if (typeof requireAiReview === 'boolean') {
      this.state.requireAiReview = requireAiReview;
      if (!requireAiReview) {
        const pendingList = (this.state.pendingAiReviews || []).filter((r) => r.status !== 'rejected');
        for (const r of pendingList) {
          this.reviewAiParticipant({ reviewId: r.reviewId, decision: 'approved' });
        }
      }
    }
    if (maxCrowd !== undefined) {
      const cap = Math.trunc(Number(maxCrowd));
      if (Number.isFinite(cap) && cap >= 1 && cap <= 80) {
        this.state.maxCrowd = cap;
        needQueueAdvance = true;
      }
    }
    if (stageLeaseMs !== undefined) {
      const ms = Math.trunc(Number(stageLeaseMs));
      if (Number.isFinite(ms) && ms >= 10_000 && ms <= 3_600_000) {
        this.state.stageLeaseMs = ms;
        const nowTs = this.now();
        for (const p of this.state.participants) {
          if (p.status === 'active' && !p.isRehearsal) {
            p.leaseExpiresAt = (p.enteredAt || nowTs) + ms;
          }
        }
        needQueueAdvance = true;
      }
    }
    if (scene === 'indoor' || scene === 'outdoor') {
      this.state.scene = scene;
      this.state.nextSceneSwitchAt = this.now() + this.state.sceneIntervalMs;
    }
    if (typeof autoRotateScene === 'boolean') {
      this.state.autoRotateScene = autoRotateScene;
      if (autoRotateScene) {
        this.state.nextSceneSwitchAt = this.now() + this.state.sceneIntervalMs;
      }
    }
    if (sceneIntervalMs !== undefined) {
      const interval = Number(sceneIntervalMs);
      if (Number.isFinite(interval) && interval >= 15_000 && interval <= 1_800_000) {
        this.state.sceneIntervalMs = interval;
        this.state.nextSceneSwitchAt = this.now() + interval;
      }
    }
    if (durationMs !== undefined) {
      if (durationMs === null || Number(durationMs) === 0) {
        this.state.durationMs = null;
        this.state.durationExplicit = false;
        for (const p of this.state.participants) {
          if (p.status === 'active' && !p.isRehearsal) p.expiresAt = null;
        }
      } else {
        const ms = Number(durationMs);
        if (Number.isFinite(ms) && ms >= 10_000 && ms <= 3_600_000) {
          this.state.durationMs = ms;
          this.state.durationExplicit = true;
        }
      }
    }
    if (sound && typeof sound === 'object') {
      this.updateSoundConfig(sound, false);
    }
    if (needQueueAdvance) {
      this.advanceQueueAndLeases();
    }
    this.#saveToDisk();
    const snapshot = this.getSnapshot();
    this.#emit('venue_updated', snapshot.venue);
    return snapshot.venue;
  }

  updateSoundConfig(patch = {}, save = true) {
    const cur = this.state.soundConfig;
    if (typeof patch.enabled === 'boolean') cur.enabled = patch.enabled;
    if (VALID_SPAWN_PRESETS.has(patch.spawnPreset)) cur.spawnPreset = patch.spawnPreset;
    if (typeof patch.bubbleSound === 'boolean') cur.bubbleSound = patch.bubbleSound;
    if (typeof patch.bgmEnabled === 'boolean') cur.bgmEnabled = patch.bgmEnabled;
    if (patch.volume !== undefined) {
      const v = Number(patch.volume);
      if (Number.isFinite(v)) cur.volume = Math.max(0, Math.min(1, v));
    }
    if (patch.customFiles && typeof patch.customFiles === 'object') {
      for (const [k, val] of Object.entries(patch.customFiles)) {
        if (!['spawn', 'bubble', 'bgm', 'easter'].includes(k)) continue;
        if (!val) delete cur.customFiles[k];
        else if (typeof val === 'string' && val.startsWith('/api/audio/')) {
          cur.customFiles[k] = val;
        }
      }
    }
    if (save) this.#saveToDisk();
    this.#emit('sound_updated', cur);
    return cur;
  }

  reviewAiParticipant({ entryId, reviewId, decision }) {
    if (decision !== 'approved' && decision !== 'rejected') {
      const err = new Error('无效的审核操作');
      err.code = 'invalid_review_decision';
      err.status = 400;
      throw err;
    }
    this.state.pendingAiReviews ??= [];
    const pendingIdx = this.state.pendingAiReviews.findIndex(
      (r) => (reviewId && r.reviewId === reviewId) || (entryId && r.reviewId === entryId)
    );
    if (pendingIdx >= 0) {
      const pending = this.state.pendingAiReviews[pendingIdx];
      if (pending.avatar?.aiSpriteUrl) {
        this.state.aiReviewMap ??= {};
        const keys = Object.keys(this.state.aiReviewMap);
        if (keys.length > 400) delete this.state.aiReviewMap[keys[0]];
        this.state.aiReviewMap[pending.avatar.aiSpriteUrl] = decision;
      }
      if (decision === 'approved') {
        this.state.pendingAiReviews.splice(pendingIdx, 1);
        const admitted = this.enter({
          guestId: pending.guestId,
          nickname: pending.nickname,
          avatar: pending.avatar,
          requestId: pending.requestId
        });
        return admitted.entry || admitted.queue || pending;
      }
      pending.status = 'rejected';
      this.#saveToDisk();
      return pending;
    }

    const target = this.state.participants.find((p) => p.entryId === entryId && p.status === 'active');
    if (!target) return null;
    target.aiReviewStatus = decision;
    if (target.avatar?.aiSpriteUrl) {
      this.state.aiReviewMap ??= {};
      const keys = Object.keys(this.state.aiReviewMap);
      if (keys.length > 400) delete this.state.aiReviewMap[keys[0]];
      this.state.aiReviewMap[target.avatar.aiSpriteUrl] = decision;
    }
    this.#saveToDisk();
    this.#emit('participant_entered', { entry: target, updated: true });
    return target;
  }

  removeParticipant(entryId) {
    const target = this.state.participants.find((p) => p.entryId === entryId && p.status === 'active');
    if (!target) return false;
    target.status = 'removed_by_admin';
    this.#removeFromRotationPool(target.guestId);
    this.state.spotlightFeed = this.state.spotlightFeed.filter((item) => item.entryId !== entryId);
    this.#emit('participant_removed', { entryId, nickname: target.nickname, removedByAdmin: true });
    this.advanceQueueAndLeases();
    this.#saveToDisk();
    return true;
  }
}
