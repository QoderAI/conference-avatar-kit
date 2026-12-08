import { digest, VenueError } from './repository.mjs';
import { imageState } from './imageState.mjs';
import { createImageCloud, parsePhoto, parsePhotoBytes, IMAGE_SCOPE } from './imageCloud.mjs';
import { optimizeGeneratedAvatarImage } from './imageOptimize.mjs';
import { verifyUploadedObject } from './storageValidation.mjs';

const messages = {
  initializing: '正在准备生图能力…', uploading: '正在安全提交参考图片…', uploaded: '正在准备独立生图会话…',
  creating_session: '正在创建独立生图会话…', session_created: '正在校验人物照片…',
  sending: '正在校验人物照片并准备生成…', running: '正在为你绘制专属像素 Avatar…',
  retry_throttled: '现场生图人数较多，正在自动排队重连…',
  artifact_ready: '正在取回生成图片…', storing: '正在保存像素分身…', ready: '像素分身生成完成'
};
const MAX_ERROR_LOGS = 500;
function sanitizeLogDetail(text) {
  return String(text || '')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 220);
}
function sanitizeNickname(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 24);
}
function pushErrorLog(ai, entry) {
  if (!Array.isArray(ai.errorLogs)) ai.errorLogs = [];
  const jobId = entry.jobId || '';
  const jobRec = jobId && ai.jobs ? ai.jobs[jobId] : null;
  const rawOwner = entry.owner || jobRec?.owner || '';
  const nickname = sanitizeNickname(entry.nickname || jobRec?.nickname || '');
  ai.errorLogs.push({
    id: (ai.errorLogSeq = (ai.errorLogSeq || 0) + 1),
    at: entry.at || Date.now(),
    level: entry.level || 'error',
    jobId,
    owner: rawOwner ? String(rawOwner).slice(0, 48) : '',
    nickname,
    phase: entry.phase || '',
    code: entry.code || '',
    detail: sanitizeLogDetail(entry.detail)
  });
  if (ai.errorLogs.length > MAX_ERROR_LOGS) {
    ai.errorLogs.splice(0, ai.errorLogs.length - MAX_ERROR_LOGS);
  }
}
const MAX_IMAGE_JOBS = 3200;
const PRUNE_FAILED_THRESHOLD = 1600;
// 世界行单行上限 2MB：已结束任务压缩为最小字段，任务数过多时再回收久远且不再被会场引用的成片记录。
const PRUNE_READY_THRESHOLD = 1500;
const READY_RETENTION_MS = 3_600_000;
const TRANSIENT_JOB_FIELDS = ['queueSeq', 'photoPath', 'photoStored', 'lastSeenAt', 'requeued', 'backoffUntil', 'binding', 'fileId', 'sessionId', 'artifactId', 'eventCursor', 'worker', 'workerUntil', 'refFilename',
  'sawImageGen', 'idle', 'lastAgentText', 'rateRetries', 'retryAfter', 'cleanupPending', 'sendReconcileMisses', 'reconcileMisses', 'timeoutLogged', 'autoRetries', 'slotToken'];
const compactTerminal = value => { for (const key of TRANSIENT_JOB_FIELDS) delete value[key]; };
const FAILED_RETENTION_MS = 600_000;
const ABANDONED_ACTIVE_RETENTION_MS = 30 * 60_000; // 超过 30 分钟无响应的遗弃 running/unknown 僵尸记录可安全回收（远超 8 分钟终态超时）
const ACTIVE_WINDOW_MS = 360_000;
const RUNNING_AUTO_RETRY_MS = 240_000;
const SETUP_AUTO_RETRY_MS = 90_000;
const MAX_AUTO_RETRIES = 1;
const RUNNING_TIMEOUT_MS = 480_000;
const SETUP_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_CONCURRENT_JOBS = 50;
const MIN_MAX_CONCURRENT_JOBS = 1;
const MAX_MAX_CONCURRENT_JOBS = 1000;
const DEFAULT_SEND_SPACING_MS = 300;
const MIN_SEND_SPACING_LIMIT_MS = 0;
const MAX_SEND_SPACING_LIMIT_MS = 5000;
const DEFAULT_MAX_IMAGES_PER_GUEST = -1; // -1 表示不限制单人生成张数
const MAX_IMAGES_PER_GUEST_LIMIT = 100;
const effectiveMaxImagesPerGuest = ai => {
  const n = Math.trunc(Number(ai?.maxImagesPerGuest));
  if (!Number.isFinite(n)) return DEFAULT_MAX_IMAGES_PER_GUEST;
  if (n === -1) return -1;
  return n >= 0 && n <= MAX_IMAGES_PER_GUEST_LIMIT ? n : DEFAULT_MAX_IMAGES_PER_GUEST;
};
const guestGeneratedCount = (ai, owner) => {
  const recorded = Math.max(0, Math.trunc(Number(ai?.guestReadyCounts?.[owner]) || 0));
  let inTable = 0;
  for (const job of Object.values(ai?.jobs || {})) {
    if (job.owner === owner && job.status === 'ready') inTable++;
  }
  return Math.max(recorded, inTable);
};
const noteGuestReady = (ai, owner) => {
  if (!owner) return;
  ai.guestReadyCounts ??= {};
  ai.guestReadyCounts[owner] = guestGeneratedCount(ai, owner);
};
const MAX_METRIC_DURATION_SAMPLES = 60;
function ensureAiMetrics(ai, excludeJobId = '') {
  if (!ai.metrics || typeof ai.metrics !== 'object') {
    let ready = 0, cutoutFallback = 0, failedTechnical = 0, rejectedModeration = 0, cancelled = 0, queueExpired = 0;
    for (const item of Object.values(ai.jobs || {})) {
      if (!item || (excludeJobId && item.id === excludeJobId)) continue;
      if (item.status === 'ready') {
        ready++;
        if (item.cutoutFallback) cutoutFallback++;
      } else if (item.status === 'failed') {
        if (item.phase === 'cancelled') cancelled++;
        else if (item.rejectedByModeration) rejectedModeration++;
        else if (item.phase === 'queue_expired') queueExpired++;
        else failedTechnical++;
      }
    }
    ai.metrics = {
      ready,
      cutoutFallback,
      failedTechnical,
      rejectedModeration,
      cancelled,
      queueExpired,
      recentDurationsMs: [],
      resetAt: 0
    };
  }
  if (!Array.isArray(ai.metrics.recentDurationsMs)) ai.metrics.recentDurationsMs = [];
  return ai.metrics;
}
function recordTerminalMetric(ai, job, now) {
  if (!job || !['ready', 'failed'].includes(job.status)) return;
  const m = ensureAiMetrics(ai, job.id);
  if (job.status === 'ready') {
    m.ready = (m.ready || 0) + 1;
    if (job.cutoutFallback) m.cutoutFallback = (m.cutoutFallback || 0) + 1;
    const completedAt = job.completedAt || now;
    const started = startedAtOf(job) || job.createdAt || completedAt;
    const totalMs = Math.max(0, completedAt - (job.createdAt || started));
    const renderMs = Math.max(0, completedAt - started);
    if (renderMs > 0 && renderMs < 900_000) {
      m.recentDurationsMs.push({ at: completedAt, totalMs, renderMs });
      if (m.recentDurationsMs.length > MAX_METRIC_DURATION_SAMPLES) {
        m.recentDurationsMs.splice(0, m.recentDurationsMs.length - MAX_METRIC_DURATION_SAMPLES);
      }
    }
  } else if (job.status === 'failed') {
    if (job.phase === 'cancelled') m.cancelled = (m.cancelled || 0) + 1;
    else if (job.rejectedByModeration) m.rejectedModeration = (m.rejectedModeration || 0) + 1;
    else if (job.phase === 'queue_expired') m.queueExpired = (m.queueExpired || 0) + 1;
    else m.failedTechnical = (m.failedTechnical || 0) + 1;
  }
}
const effectiveSpacing = ai => {
  const n = Math.trunc(Number(ai?.sendSpacingMs));
  return Number.isFinite(n) && n >= MIN_SEND_SPACING_LIMIT_MS && n <= MAX_SEND_SPACING_LIMIT_MS ? n : DEFAULT_SEND_SPACING_MS;
};
const effectiveMaxConcurrent = ai => {
  const n = Math.trunc(Number(ai?.maxConcurrent));
  return Number.isFinite(n) && n >= MIN_MAX_CONCURRENT_JOBS && n <= MAX_MAX_CONCURRENT_JOBS ? n : DEFAULT_MAX_CONCURRENT_JOBS;
};
// 上游被限流（429 / Throttling.*）时任务回到本站队列按原排位等待，而不是判失败；超过该次数才结束并提示重新排队。
const MAX_REQUEUES = 20;
// 服务端生图排队：并发满时不再报错，任务按到达顺序排队，空出名额后由该用户的下一次轮询自动开工（1k 人同场高峰容错）。
const MAX_QUEUED = 1200;
const QUEUE_STALE_MS = 120_000;       // 超过 120 秒未轮询（切走页面或短暂断网）暂不占用队首，回来后按原入队时间恢复排位
const QUEUE_HEAD_HEARTBEAT_MS = 45_000; // 队首前 30 位心跳续约周期（+随机抖动）
const QUEUE_BACK_HEARTBEAT_MS = 75_000; // 后排心跳续约周期 75~90s，800 人排队心跳写入降至 ~10 次/秒
const QUEUE_HEARTBEAT_JITTER_MS = 15_000;
const QUEUE_EXPIRE_MS = 25 * 60_000;  // 排队超过 25 分钟仍未开工则结束，用户可一键重新排队
function heartbeatIntervalFor(id, rank) {
  let h = 0;
  const s = String(id || '');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  const jitter = h % QUEUE_HEARTBEAT_JITTER_MS;
  return (rank >= 0 && rank < 30 ? QUEUE_HEAD_HEARTBEAT_MS : QUEUE_BACK_HEARTBEAT_MS) + jitter;
}
function makeSlotToken(epoch) {
  return `slot_${epoch}_${crypto.randomUUID().slice(0, 8)}`;
}
const DEFAULT_RENDER_MS = 40_000;
// 自适应并发：结合线上 64 并发实测（20 路并行零 429）以 20 路乐观起步，按 AIMD 自动收放实际放行数，
// 上限不超过导播台设置的并发上限。被限流时乘性收缩（每 10 秒最多一次），恢复稳定后逐步放大并回到起步水位。
const ADAPTIVE_START = 20;
const ADAPTIVE_DECREASE_GAP_MS = 10_000;
const ADAPTIVE_THROTTLE_HOLD_MS = 60_000;
const THROTTLE_FALLBACK_WINDOW_MS = 120_000;
// 单次传输超时仅对该任务短退避，不误伤全场并发；仅当 30 秒内 >=4 个不同任务持续超时时才温和收缩（×0.85）。
const TRANSPORT_TIMEOUT_WINDOW_MS = 30_000;
const TRANSPORT_TIMEOUT_CONTRACT_JOBS = 4;
const TRANSPORT_TIMEOUT_BACKOFF_BASE_MS = 3_000;
const TRANSPORT_TIMEOUT_BACKOFF_MAX_MS = 10_000;
const isCutoutFallbackEnabled = ai => Boolean(ai?.cutoutFallbackEnabled);
const isRecentlyThrottled = (ai, now) => Boolean(ai?.lastThrottleAt && now - ai.lastThrottleAt <= THROTTLE_FALLBACK_WINDOW_MS);
const shouldSuggestCutoutFallback = (ai, job, now) => {
  if (!isCutoutFallbackEnabled(ai)) return false;
  if (!job || ['ready', 'failed'].includes(job.status)) return false;
  return (job.requeued || 0) > 0 || (job.autoRetries || 0) > 0 || (job.status === 'queued' && isRecentlyThrottled(ai, now));
};
const adaptiveLimit = (ai, now = Date.now()) => {
  const max = effectiveMaxConcurrent(ai);
  const start = Math.min(max, ADAPTIVE_START);
  const n = Number(ai?.adaptiveLimit);
  if (!Number.isFinite(n) || n <= 0) return start;
  const clamped = Math.max(1, Math.min(max, Math.floor(n)));
  if (clamped < start && (!ai?.lastThrottleAt || now - ai.lastThrottleAt > ADAPTIVE_THROTTLE_HOLD_MS)) {
    return start;
  }
  return clamped;
};
function noteThrottle(ai, now, factor = 0.7) {
  if (now - (ai.lastThrottleAt || 0) < ADAPTIVE_DECREASE_GAP_MS) return false;
  const cur = adaptiveLimit(ai, now);
  ai.lastThrottleAt = now;
  ai.adaptiveLimit = Math.max(1, Math.floor(cur * factor));
  ai.throttleCount = (ai.throttleCount || 0) + 1;
  return true;
}
function noteTransportTimeout(ai, jobId, now) {
  const recent = Array.isArray(ai.recentTimeouts)
    ? ai.recentTimeouts.filter(item => item && now - item.at <= TRANSPORT_TIMEOUT_WINDOW_MS)
    : [];
  recent.push({ jobId, at: now });
  if (recent.length > 64) recent.splice(0, recent.length - 64);
  ai.recentTimeouts = recent;
  const distinctJobs = new Set(recent.map(item => item.jobId));
  if (distinctJobs.size >= TRANSPORT_TIMEOUT_CONTRACT_JOBS) {
    const contracted = noteThrottle(ai, now, 0.85);
    if (contracted) ai.recentTimeouts = [];
    return contracted;
  }
  return false;
}
function noteSuccess(ai, now) {
  // 最近 30 秒内被限流过则不放大；按在途与排队真实需求顺滑上探，且不因某张刚完成导致在途数瞬降而倒退放行上限。
  if (now - (ai.lastThrottleAt || 0) < 30_000) return;
  const cur = adaptiveLimit(ai, now);
  const max = effectiveMaxConcurrent(ai);
  let demand = 0;
  for (const job of Object.values(ai.jobs)) {
    if (isActiveJob(job, now)) demand++;
    else if (job.status === 'queued' && (job.photoStored || job.fileId || job.sessionId) && now - (job.lastSeenAt || job.queuedAt) <= QUEUE_STALE_MS) demand++;
  }
  const ceiling = Math.max(cur, ADAPTIVE_START, demand + 2);
  ai.adaptiveLimit = Math.min(max, ceiling, cur + 1);
}
const isRateLimitError = error => error?.status === 429 || error?.code === 'ai_rate_limited';
const startedAtOf = job => job.startedAt || job.createdAt;
const isActiveJob = (job, now) => ['running', 'unknown'].includes(job.status) && now - startedAtOf(job) <= ACTIVE_WINDOW_MS;
const activeCountOf = (ai, now) => Object.values(ai.jobs).filter(job => isActiveJob(job, now)).length;
const liveQueue = (ai, now, includeId = null) => Object.values(ai.jobs)
  .filter(job => job.status === 'queued' && (job.photoStored || job.fileId || job.sessionId) && (job.id === includeId || now - (job.lastSeenAt || job.queuedAt) <= QUEUE_STALE_MS))
  .sort((a, b) => a.queuedAt - b.queuedAt || (a.queueSeq || 0) - (b.queueSeq || 0) || (a.id < b.id ? -1 : 1));
// 按快照对象缓存最近 20 个成片的耗时中位数；若同一对象被原地修改，通过 readyCount + latestReadyAt 自动校验失效。
const renderMsCache = new WeakMap();
const TOP_RENDER_SAMPLES = 20;
function medianRenderMsFromSamples(samples) {
  if (!samples.length) return DEFAULT_RENDER_MS;
  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(samples.length / 2)];
  return Math.min(120_000, Math.max(15_000, median));
}
function pushTopRenderSample(top, completedAt, seq, duration) {
  if (top.length < TOP_RENDER_SAMPLES) {
    top.push({ completedAt, seq, duration });
    return;
  }
  let worstIdx = 0;
  for (let i = 1; i < top.length; i++) {
    if (top[i].completedAt < top[worstIdx].completedAt
      || (top[i].completedAt === top[worstIdx].completedAt && top[i].seq > top[worstIdx].seq)) {
      worstIdx = i;
    }
  }
  if (completedAt > top[worstIdx].completedAt) {
    top[worstIdx] = { completedAt, seq, duration };
  }
}
function recentRenderMs(ai, precomputed = null) {
  if (precomputed && Number.isFinite(precomputed.renderMs)) return precomputed.renderMs;
  const cached = ai && typeof ai === 'object' ? renderMsCache.get(ai) : null;
  if (cached && precomputed && cached.readyCount === precomputed.readyCount && cached.latestReadyAt === precomputed.latestReadyAt) {
    return cached.ms;
  }
  const top = [];
  let readyCount = 0;
  let latestReadyAt = 0;
  let seq = 0;
  for (const job of Object.values(ai.jobs)) {
    seq++;
    if (job.status === 'ready' && job.completedAt) {
      const started = startedAtOf(job);
      if (!started) continue;
      readyCount++;
      if (job.completedAt > latestReadyAt) latestReadyAt = job.completedAt;
      pushTopRenderSample(top, job.completedAt, seq, job.completedAt - started);
    }
  }
  const ms = medianRenderMsFromSamples(top.map(item => item.duration).filter(v => v > 0));
  if (ai && typeof ai === 'object') renderMsCache.set(ai, { readyCount, latestReadyAt, ms });
  return ms;
}
// 单次枚举计算在途数、有效排队队列、目标排位与最近 20 个成片耗时中位数，消除排队轮询与晋级判断中的重复全表扫描。
function computeQueueSnapshot(ai, now, includeId = null, { withRenderMs = true } = {}) {
  const cachedRender = withRenderMs && ai && typeof ai === 'object' ? renderMsCache.get(ai) : null;
  let activeCount = 0;
  const live = [];
  let readyCount = 0;
  let latestReadyAt = 0;
  const top = withRenderMs && !cachedRender ? [] : null;
  let seq = 0;
  for (const job of Object.values(ai.jobs)) {
    seq++;
    if (isActiveJob(job, now)) {
      activeCount++;
    } else if (job.status === 'queued' && (job.photoStored || job.fileId || job.sessionId)
      && (job.id === includeId || (now - (job.lastSeenAt || job.queuedAt) <= QUEUE_STALE_MS && !(job.backoffUntil > now)))) {
      live.push(job);
    } else if (withRenderMs && job.status === 'ready' && job.completedAt) {
      const started = startedAtOf(job);
      if (started) {
        readyCount++;
        if (job.completedAt > latestReadyAt) latestReadyAt = job.completedAt;
        if (top) pushTopRenderSample(top, job.completedAt, seq, job.completedAt - started);
      }
    }
  }
  live.sort((a, b) => a.queuedAt - b.queuedAt || (a.queueSeq || 0) - (b.queueSeq || 0) || (a.id < b.id ? -1 : 1));
  const maxConcurrent = adaptiveLimit(ai, now);
  const free = Math.max(0, maxConcurrent - activeCount);
  const rank = includeId ? live.findIndex(item => item.id === includeId) : -1;
  let renderMs = null;
  if (withRenderMs) {
    if (cachedRender && cachedRender.readyCount === readyCount && cachedRender.latestReadyAt === latestReadyAt) {
      renderMs = cachedRender.ms;
    } else if (top) {
      renderMs = medianRenderMsFromSamples(top.map(item => item.duration).filter(v => v > 0));
      if (ai && typeof ai === 'object') renderMsCache.set(ai, { readyCount, latestReadyAt, ms: renderMs });
    } else {
      renderMs = recentRenderMs(ai);
    }
  }
  return { activeCount, live, rank, maxConcurrent, free, readyCount, latestReadyAt, renderMs };
}
function queueInfo(ai, job, now, snapshot = null) {
  const snap = snapshot || computeQueueSnapshot(ai, now, job?.id || null);
  const position = job
    ? (snap.rank >= 0 ? snap.rank + 1 : snap.live.findIndex(item => item.id === job.id) + 1)
    : snap.live.length + 1;
  const waves = position <= snap.free ? 0 : Math.ceil((position - snap.free) / snap.maxConcurrent);
  return { position: Math.max(1, position), ahead: Math.max(0, position - 1), totalQueued: snap.live.length,
    activeCount: snap.activeCount, maxConcurrent: snap.maxConcurrent, requeued: job?.requeued || 0,
    cutoutFallbackAvailable: shouldSuggestCutoutFallback(ai, job, now),
    estimatedWaitMs: waves === 0 ? 3000 : waves * recentRenderMs(ai, snap) };
}
// 仅精确匹配明确的审核驳回枚举，避免 Agent 回复 "REJECTED_SUBJECT: none — image generation failed..." 被误判为违规照片
function parseModerationRejection(text) {
  if (typeof text !== 'string' || !text) return null;
  const match = /REJECTED_SUBJECT\s*:\s*(non_person|multiple_people|unsafe_content)\b/i.exec(text);
  if (match) {
    const code = match[1].toLowerCase();
    if (code === 'unsafe_content') return '照片未通过安全合规校验，请更换健康得体的真实人物照片，或直接选用「套装搭配」。';
    if (code === 'multiple_people') return '检测到照片中有多位人物（合影/多人照暂不支持），请上传单人照片或裁剪只保留自己后再生成，也可先选「套装搭配」。';
    return '未检测到清晰的真实人物主体（暂不支持宠物、卡通、静物或截图），请换一张真人照片或选用「套装搭配」。';
  }
  if (/DataInspection|inappropriate|unsafe|content[ _-]?(?:filter|policy|safety)|sensitive/i.test(text)) {
    return '照片未通过内容安全审核，请换一张清晰的正面真人照片，或直接选用「套装搭配」。';
  }
  return null;
}
const EXPLICIT_RATE_LIMIT_RE = /\b429\b|\b423\b|instance is draining|rate[-_ ]?(?:limit|quota)|throttl|all (?:backends|models) failed/i;
const TRANSPORT_TIMEOUT_RE = /transport(?:.*timeout|\s*error)|context deadline exceeded|client\.timeout|awaiting headers|request canceled/i;
// 区分明确限流与单次传输超时，若同一条消息同时含两类信号则均予保留。
function classifyTransientFailure(text) {
  if (typeof text !== 'string' || !text || parseModerationRejection(text)) return null;
  const hasRateLimit = EXPLICIT_RATE_LIMIT_RE.test(text);
  const hasTimeout = TRANSPORT_TIMEOUT_RE.test(text);
  if (!hasRateLimit && !hasTimeout) return null;
  return {
    kind: hasRateLimit ? 'rate_limit' : 'transport_timeout',
    hasRateLimit,
    hasTimeout
  };
}
const isTransientRateLimit = text => Boolean(classifyTransientFailure(text));
const unknownMessages = {
  uploading: '照片上传确认中，正在自动重试同步…',
  creating_session: 'AI 画师通道较繁忙，正在重新分配绘制席位…',
  sending: 'AI 画师排队人数较多，正在确认生图进度…',
  storing: '像素分身已画好，正在保存高清大图…',
  cancelling: '正在取消本次生图任务…'
};
const FAST_POLL_PHASES = new Set(['initializing', 'uploading', 'uploaded', 'session_created', 'artifact_ready', 'storing']);
const spriteUrl = (id, ext) => `/functions/v1/app/venue/generated/${id}.${ext}`;
function publicJob(job, now, queue = null) {
  const rejectedByModeration = Boolean(job.rejectedByModeration);
  return { jobId: job.id, status: job.status, styleMode: job.style,
    rejectedByModeration,
    autoRetries: job.autoRetries || 0,
    cutoutFallback: Boolean(job.cutoutFallback),
    cutoutFallbackAvailable: Boolean(queue?.cutoutFallbackAvailable),
    queue: job.status === 'queued' ? queue : null,
    phaseText: job.status === 'queued' ? (job.requeued ? 'AI 画师现场太火爆，已为你自动保留排位重新排队…' : '排队等待 AI 画师中…') : job.status === 'unknown'
      ? (unknownMessages[job.phase] || 'AI 画师通道较繁忙，正在同步生图进度…')
      : (messages[job.phase] || '生图未完成'),
    spriteUrl: job.status === 'ready' ? job.spriteUrl : null,
    error: job.status === 'failed'
      ? (job.phase === 'cancelled'
          ? '已取消本次生成，你可以重新选择照片或改用「套装搭配」。'
          : job.phase === 'queue_expired'
            ? '排队时间较长已自动结束，点击下方「重新排队生成」即可继续，照片无需重选。'
            : (job.rejectReason || '当前生图通道较繁忙，请稍后重试，或直接选用「套装搭配」秒速登场。'))
      : null,
    // 轮询节奏提示：队首与过渡阶段快查，running 放缓至 5.5s，queued 按排位动态 3.5~14s，压低千人现场对 Functions/Kong 的 QPS。
    pollAfterMs: ['ready', 'failed'].includes(job.status) ? 0
      : job.status === 'queued'
        ? (queue?.position <= 5 ? 3500 : Math.min(14000, 5500 + Math.floor((queue?.position || 10) / 15) * 1500))
        : job.status === 'unknown' ? 4000
          : FAST_POLL_PHASES.has(job.phase) ? 900
            : job.phase === 'retry_throttled' ? 4000 : 5500,
    stageTimings: job.stageTimings || null,
    createdAt: job.createdAt, elapsedMs: (job.completedAt || now) - job.createdAt };
}
export function authorizeAiAvatar(job, owner, avatar) {
  if (!avatar.useAiSprite) return;
  if (!job || job.owner !== owner || job.status !== 'ready' || job.spriteUrl !== avatar.aiSpriteUrl) throw new VenueError('invalid_ai_avatar', 403);
}

export function createImageJobs({ repository, storage, cloud: injectedCloud, cloudOptions, isShared = async () => false, referencedUrls = async () => null, clock = Date.now }) {
  const state = imageState(repository, clock);
  // 已 ready 成片元数据不可变：有界内存缓存（最多 256 条 / 5 分钟）避免多端大屏同时拉图时反复读 DB 行。
  const READY_META_CACHE_MAX = 256;
  const READY_META_CACHE_TTL_MS = 300_000;
  const readyImageMetaCache = new Map();
  // 热图字节 LRU 缓存（上限 4 MB / 单张 <= 256 KB / 10 分钟）：成片缩至 ~18 KB 后，48 位在场真人全部常驻内存不足 1 MB，
  // 手机小舞台与多块大屏同时拉全部 48 张真图实现 0 次查库、0 次回源对象存储，与大屏 100% 视觉一致。
  const HOT_IMAGE_CACHE_MAX_BYTES = 4 * 1024 * 1024;
  const HOT_IMAGE_CACHE_MAX_ITEM_BYTES = 256 * 1024;
  const HOT_IMAGE_CACHE_TTL_MS = 600_000;
  const hotImageByteCache = new Map();
  const hotImageInflight = new Map();
  let hotImageCacheBytes = 0;
  const deleteHotImage = (id) => {
    const prev = hotImageByteCache.get(id);
    if (!prev) return;
    hotImageCacheBytes -= prev.bytes.byteLength;
    hotImageByteCache.delete(id);
  };
  const putHotImage = (id, bytes, mime, now = clock()) => {
    if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > HOT_IMAGE_CACHE_MAX_ITEM_BYTES) return;
    deleteHotImage(id);
    while (hotImageByteCache.size > 0 && hotImageCacheBytes + bytes.byteLength > HOT_IMAGE_CACHE_MAX_BYTES) {
      deleteHotImage(hotImageByteCache.keys().next().value);
    }
    if (hotImageCacheBytes + bytes.byteLength > HOT_IMAGE_CACHE_MAX_BYTES) return;
    hotImageByteCache.set(id, { bytes, mime, expiresAt: now + HOT_IMAGE_CACHE_TTL_MS });
    hotImageCacheBytes += bytes.byteLength;
  };
  const getHotImage = (id, now = clock()) => {
    const entry = hotImageByteCache.get(id);
    if (!entry) return null;
    if (entry.expiresAt <= now) { deleteHotImage(id); return null; }
    // 命中时移到 LRU 尾部
    hotImageByteCache.delete(id);
    hotImageByteCache.set(id, entry);
    return entry;
  };
  async function readJobFast(id, owner) {
    try { return await state.readJobCached(id, owner); }
    catch (error) { if (error?.code !== 'image_job_not_found') throw error; return state.readJob(id, owner); }
  }
  const cloud = injectedCloud || createImageCloud(state, cloudOptions);
  const view = (job, queue = null) => publicJob(job, clock(), queue);
  const queuedPhotoPath = (id, ext) => `venue-ai-queue/${id}.${ext || 'jpg'}`;
  const removeQueuedPhoto = async path => { if (path) { try { await storage.remove?.(path); } catch { /* 尽力清理 */ } } };
  // 有界回收过期失败/僵尸排队/遗弃在途及不再被会场引用的久远成片：保护活跃在途、待清理与仍在会场引用的记录，并同步保留单人生图历史计数。
  function pruneExpiredJobs(ai, now, referenced, { force = false } = {}) {
    const totalBefore = Object.keys(ai.jobs).length;
    let removed = 0;
    if (force || totalBefore >= 600) {
      for (const [jobId, item] of Object.entries(ai.jobs)) {
        if (item.status === 'failed' && !item.cleanupPending && item.completedAt && now - item.completedAt > FAILED_RETENTION_MS) {
          delete ai.jobs[jobId];
          removed++;
        } else if (item.status === 'queued' && item.queuedAt && now - item.queuedAt > QUEUE_EXPIRE_MS + 60_000) {
          delete ai.jobs[jobId];
          removed++;
        } else if (['running', 'unknown'].includes(item.status) && !item.cleanupPending && startedAtOf(item) && now - startedAtOf(item) > ABANDONED_ACTIVE_RETENTION_MS) {
          delete ai.jobs[jobId];
          removed++;
        }
      }
    }
    let currentCount = Object.keys(ai.jobs).length;
    if (referenced && currentCount >= PRUNE_READY_THRESHOLD) {
      const stale = Object.entries(ai.jobs)
        .filter(([, item]) => item.status === 'ready' && !item.cleanupPending && item.completedAt && now - item.completedAt > READY_RETENTION_MS && !referenced.has(item.spriteUrl))
        .sort((a, b) => a[1].completedAt - b[1].completedAt);
      const targetRemaining = PRUNE_READY_THRESHOLD - 300;
      if (stale.length && currentCount >= targetRemaining) {
        const affectedOwners = new Set();
        for (const [, item] of stale) if (item.owner) affectedOwners.add(item.owner);
        const readyByOwner = new Map();
        for (const item of Object.values(ai.jobs)) {
          if (item.status === 'ready' && item.owner && affectedOwners.has(item.owner)) {
            readyByOwner.set(item.owner, (readyByOwner.get(item.owner) || 0) + 1);
          }
        }
        ai.guestReadyCounts ??= {};
        for (const [o, cnt] of readyByOwner) {
          const prev = Math.max(0, Math.trunc(Number(ai.guestReadyCounts[o]) || 0));
          if (cnt > prev) ai.guestReadyCounts[o] = cnt;
        }
        for (const [jobId] of stale) {
          if (currentCount < targetRemaining) break;
          delete ai.jobs[jobId];
          currentCount--;
          removed++;
        }
      }
    }
    return { removed, remaining: currentCount };
  }
  // 历史达到上限时单飞执行一次有界回收，同实例并发建单请求复用本次结果；若刚回收过且无可回收记录则短冷却 3s 防惊群打满 DB。
  let historyPruneInflight = null;
  let lastEmptyPruneAt = 0;
  async function pruneHistorySingleFlight() {
    const now = clock();
    if (!historyPruneInflight && lastEmptyPruneAt && now >= lastEmptyPruneAt && now - lastEmptyPruneAt < 3_000) {
      return { removed: 0, remaining: MAX_IMAGE_JOBS, referenced: null, skipped: true };
    }
    if (!historyPruneInflight) {
      historyPruneInflight = (async () => {
        const ref = await referencedUrls().catch(() => null);
        const result = await state.transaction(ai => {
          // 其他实例若已先一步把表回收至安全水位以下，直接跳过无意义写库
          const count = Object.keys(ai.jobs).length;
          if (count < MAX_IMAGE_JOBS - 200) return { removed: 0, remaining: count };
          return pruneExpiredJobs(ai, clock(), ref, { force: true });
        });
        if (result.removed === 0 && result.remaining >= MAX_IMAGE_JOBS) lastEmptyPruneAt = clock();
        else lastEmptyPruneAt = 0;
        return { ...result, referenced: ref };
      })().finally(() => { historyPruneInflight = null; });
    }
    return historyPruneInflight;
  }
  // 幂等释放全局协调行名额并同步终态（ready/failed）：同一任务重复完成或旧 epoch 迟到写回均安全幂等。
  async function syncTerminalToGlobal(jobRow, { logEntry = null, noteOk = false } = {}) {
    if (!jobRow?.sharded) return structuredClone(jobRow);
    return state.transaction(ai => {
      const value = ai.jobs[jobRow.id];
      if (!value || value.owner !== jobRow.owner) return structuredClone(jobRow);
      // 终态已提交（重复完成幂等）：不重复释放名额、不重复记 noteSuccess
      if (['ready', 'failed'].includes(value.status)) {
        if (jobRow.cleanupPending) value.cleanupPending = true;
        else if (value.cleanupPending && jobRow.cleanupPending === false) {
          delete value.cleanupPending;
          compactTerminal(value);
        }
        return structuredClone({ ...jobRow, ...value });
      }
      // 旧名额凭据不可覆盖更新一轮已出队的任务
      if (jobRow.slotEpoch && value.slotEpoch && jobRow.slotEpoch < value.slotEpoch) {
        return structuredClone(value);
      }
      const now = jobRow.completedAt || clock();
      value.status = jobRow.status;
      value.phase = jobRow.phase || jobRow.status;
      value.completedAt = now;
      value.workerUntil = 0;
      delete value.worker;
      delete value.slotToken;
      if (jobRow.spriteUrl) value.spriteUrl = jobRow.spriteUrl;
      if (jobRow.path) value.path = jobRow.path;
      if (jobRow.mime) value.mime = jobRow.mime;
      if (jobRow.bytes) value.bytes = jobRow.bytes;
      if (jobRow.rejectedByModeration) value.rejectedByModeration = true;
      if (jobRow.rejectReason) value.rejectReason = jobRow.rejectReason;
      if (jobRow.cutoutFallback) value.cutoutFallback = true;
      if (jobRow.errorCode) value.errorCode = jobRow.errorCode;
      if (jobRow.cleanupPending) value.cleanupPending = true;
      else delete value.cleanupPending;
      if (noteOk && value.status === 'ready') {
        noteSuccess(ai, now);
        noteGuestReady(ai, value.owner);
      }
      recordTerminalMetric(ai, value, now);
      if (logEntry) pushErrorLog(ai, logEntry);
      if (!value.cleanupPending) compactTerminal(value);
      return structuredClone({ ...jobRow, ...value, stageTimings: jobRow.stageTimings || null });
    });
  }
  async function failJob(job, error) {
    const definite = error.outcome === 'rejected' || error.outcome === 'not_sent';
    const now = clock();
    const errorCode = typeof error.code === 'string' ? error.code : 'image_outcome_unknown';
    const logEntry = {
      at: now,
      level: 'error',
      jobId: job.id,
      owner: job.owner,
      phase: job.phase || '',
      code: errorCode,
      detail: `${definite ? '任务失败' : '结果未知'}${error.status ? ` (HTTP ${error.status})` : ''}: ${error.message || errorCode}`
    };
    if (job.sharded) {
      const updated = await state.transactJob(job.id, job.owner, value => {
        if (job.worker && value.worker !== job.worker) return structuredClone(value);
        value.status = definite ? 'failed' : 'unknown';
        value.errorCode = errorCode;
        value.workerUntil = 0;
        if (definite) value.completedAt = now;
        return structuredClone(value);
      }, true);
      if (updated && definite && updated.status === 'failed') {
        return syncTerminalToGlobal(updated, { logEntry });
      }
      await state.transaction(ai => { pushErrorLog(ai, logEntry); }).catch(() => {});
      return updated || structuredClone(job);
    }
    return state.transaction(ai => {
      const value = ai.jobs[job.id];
      if (!value || value.owner !== job.owner) throw new VenueError('image_job_not_found', 404);
      if (job.worker && value.worker !== job.worker) return structuredClone(value);
      const wasTerminal = ['ready', 'failed'].includes(value.status);
      value.status = definite ? 'failed' : 'unknown';
      value.errorCode = errorCode;
      value.workerUntil = 0;
      if (definite) {
        value.completedAt = now;
        if (!wasTerminal) recordTerminalMetric(ai, value, now);
      }
      pushErrorLog(ai, { ...logEntry, phase: value.phase || '' });
      return structuredClone(value);
    });
  }
  async function cleanup(job) {
    let pending = false;
    for (const path of [job.sessionId && '/api/v1/cloud/sessions/' + job.sessionId, job.fileId && '/api/v1/cloud/files/' + job.fileId, job.artifactId && '/api/v1/cloud/files/' + job.artifactId].filter(Boolean)) {
      try { await cloud.request(path, { method: 'DELETE' }); }
      catch (error) { if (error.status !== 404) pending = true; }
    }
    if (job.sharded) {
      await state.updateJobRow(job.id, job.owner, value => {
        if (pending) value.cleanupPending = true;
        else if (['ready', 'failed'].includes(value.status)) compactTerminal(value);
        else delete value.cleanupPending;
      }, true).catch(() => {});
      // 若全局行仍标记 cleanupPending 或刚完成清理，同步全局压缩状态（否则已完成且无待清理则零写全局行）
      if (pending || job.cleanupPending) {
        await state.updateJob(job.id, job.owner, value => {
          if (pending) value.cleanupPending = true;
          else if (['ready', 'failed'].includes(value.status)) compactTerminal(value);
          else delete value.cleanupPending;
        }).catch(() => {});
      }
      return pending;
    }
    await state.updateJob(job.id, job.owner, value => {
      if (pending) value.cleanupPending = true;
      else if (['ready', 'failed'].includes(value.status)) compactTerminal(value);
      else delete value.cleanupPending;
    }).catch(() => {});
    return pending;
  }
  async function create(owner, body) {
    if (!cloud.configured()) throw new VenueError('image_not_enabled', 503);
    if (!/^[a-zA-Z0-9_-]{8,128}$/.test(body.requestId || '')) throw new VenueError('invalid_request_id', 400);
    if (body.consent !== true) throw new VenueError('photo_consent_required', 400);
    const style = body.styleMode || 'human-pixel';
    if (!['human-pixel', 'qoduck-cosplay'].includes(style)) throw new VenueError('invalid_style', 400);
    const photo = body.photoBytes instanceof Uint8Array
      ? parsePhotoBytes(body.photoBytes, body.photoMime || '')
      : parsePhoto(body.photoDataUrl);
    const id = 'img_' + (await digest(owner + ':' + body.requestId)).slice(0, 32);
    const fpPrefix = new TextEncoder().encode(`${style}:${photo.mime}:`);
    const fpBytes = new Uint8Array(fpPrefix.length + photo.bytes.length);
    fpBytes.set(fpPrefix, 0);
    fpBytes.set(photo.bytes, fpPrefix.length);
    const fingerprint = await digest(fpBytes);
    // 先走只读快照预检幂等与并发额度，避免满队列 429 时反复争抢单行写锁
    let jobCount = 0;
    const check = ai => {
      jobCount = Object.keys(ai.jobs).length;
      if (ai.jobs[id]) return { existing: structuredClone(ai.jobs[id]) };
      const now = clock();
      const jobs = Object.values(ai.jobs);
      if (jobs.length >= MAX_IMAGE_JOBS) return { error: ['image_history_full', 429] };
      if (jobs.some(job => job.owner === owner && ['running', 'unknown', 'queued'].includes(job.status))) return { error: ['image_busy', 429] };
      const maxPerGuest = effectiveMaxImagesPerGuest(ai);
      if (maxPerGuest >= 0 && guestGeneratedCount(ai, owner) >= maxPerGuest) return { error: ['image_guest_quota', 429] };
      const snap = computeQueueSnapshot(ai, now, null, { withRenderMs: false });
      if (snap.live.length >= MAX_QUEUED) return { error: ['image_queue_full', 429] };
      return { likelyQueued: snap.live.length > 0 || snap.activeCount >= snap.maxConcurrent };
    };
    // 预检走单飞短 TTL 缓存分担读取；单用户拒绝项（busy/quota）做权威复核，全局满额/满队列禁止绕过缓存并发直打大行防惊群。
    let precheck = await state.inspectCached(check);
    if (precheck?.error && !['image_history_full', 'image_queue_full'].includes(precheck.error[0])) {
      precheck = await state.inspect(check);
    }
    // 达到历史记录上限（3,200）时先单飞执行有界回收，其余并发请求复用同一回收结果，再经单飞缓存复核容量（回收事务已自动失效缓存）。
    let prunedReferenced = null;
    if (precheck?.error?.[0] === 'image_history_full') {
      const pruned = await pruneHistorySingleFlight();
      prunedReferenced = pruned?.referenced || null;
      precheck = await state.inspectCached(check);
    }
    async function returnExistingOrRecover(existingJob, storedPath = null) {
      if (existingJob.fingerprint !== fingerprint) {
        if (storedPath) await removeQueuedPhoto(storedPath);
        throw new VenueError('idempotency_conflict', 409);
      }
      // 建单重试时若首请求停在 initializing/uploading 且尚未拿到 fileId：
      // - initializing 且原 worker 已失效时直接接手上传；
      // - 其余情况（含 uploading 正在对账或首请求超时）把照片暂存到 photoPath，确保后续 reconcileCreated 确认云端无文件时可自动退回重传，不再卡死 5 分钟。
      // 排队建单重试时若首请求停在 photoStored=false：直接补传照片并置位 photoStored=true，杜绝任务隐身卡死在 queued。
      if (existingJob.status === 'queued' && !existingJob.photoStored && !existingJob.fileId && !existingJob.sessionId) {
        const targetPath = existingJob.photoPath || queuedPhotoPath(id, photo.ext);
        let readyPath = storedPath === targetPath ? storedPath : null;
        if (!readyPath) {
          try {
            await storage.upload(targetPath, photo.bytes, { contentType: photo.mime, upsert: true });
            readyPath = targetPath;
          } catch {}
        }
        if (readyPath) {
          const patched = await state.transaction(ai => {
            const value = ai.jobs[id];
            if (!value || value.owner !== owner) return null;
            if (value.status === 'queued' && !value.photoStored) {
              value.photoPath = readyPath;
              value.photoStored = true;
              value.lastSeenAt = clock();
            }
            return { job: structuredClone(value), queue: value.status === 'queued' ? queueInfo(ai, value, clock()) : null };
          });
          if (patched) return view(patched.job, patched.queue);
        }
      } else if (['initializing', 'uploading'].includes(existingJob.phase) && !existingJob.fileId && ['running', 'unknown'].includes(existingJob.status)) {
        const mergedExisting = existingJob.sharded ? await state.ensureJobRow(existingJob) : existingJob;
        if (mergedExisting.phase === 'initializing' && !mergedExisting.fileId) {
          const reclaimed = await state.transactJob(id, owner, value => {
            if (!value || value.owner !== owner || value.phase !== 'initializing' || value.fileId) return null;
            const now = clock();
            if (value.status !== 'unknown' && value.workerUntil > now) return null;
            value.status = 'running'; value.worker = crypto.randomUUID(); value.workerUntil = now + 25000;
            return structuredClone(value);
          }, Boolean(existingJob.sharded));
          if (reclaimed) {
            if (storedPath) await removeQueuedPhoto(storedPath);
            return beginUpload(reclaimed, photo);
          }
        }
        if (!mergedExisting.photoPath) {
          let backupPath = storedPath;
          if (!backupPath) {
            const p = queuedPhotoPath(id, photo.ext);
            try { await storage.upload(p, photo.bytes, { contentType: photo.mime, upsert: true }); backupPath = p; } catch {}
          }
          if (backupPath) {
            await state.transactJob(id, owner, value => {
              if (value && value.owner === owner && ['initializing', 'uploading'].includes(value.phase) && !value.fileId && !value.photoPath) {
                value.photoPath = backupPath;
                value.photoStored = true;
              }
            }, Boolean(existingJob.sharded)).catch(() => {});
          }
        }
      } else if (storedPath) {
        await removeQueuedPhoto(storedPath);
      }
      return existingJob.status === 'queued' ? read(owner, id) : view(existingJob);
    }
    if (precheck?.existing) {
      return returnExistingOrRecover(precheck.existing, null);
    }
    if (precheck?.error) throw new VenueError(precheck.error[0], precheck.error[1]);
    // 任务表接近单行上限时，先取得会场仍在引用的成片地址，供事务内安全回收久远记录。
    const referenced = prunedReferenced ?? (jobCount >= PRUNE_READY_THRESHOLD ? await referencedUrls().catch(() => null) : null);
    // 预计进入排队时：先在事务外把照片暂存到对象存储，再单次写库原子入队（把高并发建单的数据库 CAS 写锁次数砍半）。
    // 预计直接开工时：先在锁外预热 binding（热态 0ms），把 uploading 元数据一次写入建单事务，省掉一次额外 CAS 写库。
    const prePath = queuedPhotoPath(id, photo.ext);
    const refFilename = `reference.${photo.ext || 'png'}`;
    let preStored = false;
    let preBinding = null;
    if (precheck?.likelyQueued) {
      try {
        await storage.upload(prePath, photo.bytes, { contentType: photo.mime, upsert: true });
        preStored = true;
      } catch {
        preStored = false;
      }
    } else {
      try { preBinding = await cloud.setup(); } catch { preBinding = null; }
    }
    const reserved = await state.transaction(ai => {
      if (ai.jobs[id]) return { created: false, job: structuredClone(ai.jobs[id]) };
      const now = clock();
      pruneExpiredJobs(ai, now, referenced);
      const jobs = Object.values(ai.jobs);
      if (jobs.length >= MAX_IMAGE_JOBS) throw new VenueError('image_history_full', 429);
      if (jobs.some(job => job.owner === owner && ['running', 'unknown', 'queued'].includes(job.status))) throw new VenueError('image_busy', 429);
      const maxPerGuest = effectiveMaxImagesPerGuest(ai);
      if (maxPerGuest >= 0 && guestGeneratedCount(ai, owner) >= maxPerGuest) throw new VenueError('image_guest_quota', 429);
      const snap = computeQueueSnapshot(ai, now, null, { withRenderMs: false });
      if (snap.live.length >= MAX_QUEUED) throw new VenueError('image_queue_full', 429);
      // 有空闲名额且无人排在前面时立即开工；否则进入排队（先到先得，不插队）。
      const startNow = snap.live.length === 0 && snap.activeCount < snap.maxConcurrent;
      const sharded = state.canShard;
      const workerId = startNow ? crypto.randomUUID() : null;
      const nickname = sanitizeNickname(body.nickname);
      const nickField = nickname ? { nickname } : {};
      const job = startNow
        ? (sharded
            ? { id, owner, ...nickField, fingerprint, style, sharded: true, slotEpoch: 1, slotToken: makeSlotToken(1),
                status: 'running', phase: preBinding ? 'uploading' : 'initializing', refFilename, createdAt: now, startedAt: now,
                worker: workerId, workerUntil: now + 25000 }
            : (preBinding
                ? { id, owner, ...nickField, fingerprint, style, status: 'running', phase: 'uploading', binding: preBinding, refFilename, createdAt: now, startedAt: now,
                    worker: workerId, workerUntil: now + 25000 }
                : { id, owner, ...nickField, fingerprint, style, status: 'running', phase: 'initializing', createdAt: now, startedAt: now,
                    worker: workerId, workerUntil: now + 25000 }))
        : { id, owner, ...nickField, fingerprint, style, ...(sharded ? { sharded: true, slotEpoch: 0 } : {}),
            status: 'queued', phase: 'queued', createdAt: now, queuedAt: now, lastSeenAt: now,
            queueSeq: (ai.queueSeq = (ai.queueSeq || 0) + 1), photoPath: prePath, photoStored: preStored };
      ai.jobs[id] = job;
      return { created: true, job: structuredClone(job), queue: startNow ? null : queueInfo(ai, job, now) };
    });
    let job = reserved.job;
    if (!reserved.created) {
      return returnExistingOrRecover(job, preStored ? prePath : null);
    }
    if (job.status === 'queued') {
      if (job.photoStored) return view(job, reserved.queue);
      // 并发刚满员导致预检未提前上传时，兜底补传并确认入队。
      try {
        await storage.upload(job.photoPath, photo.bytes, { contentType: photo.mime, upsert: true });
      } catch {
        return view(await state.transaction(ai => {
          const value = ai.jobs[id];
          if (!value || value.owner !== owner) throw new VenueError('image_job_not_found', 404);
          if (value.status !== 'queued') return structuredClone(value);
          const now = clock();
          value.status = 'failed'; value.phase = 'queue_store_failed'; value.completedAt = now;
          value.rejectReason = '照片暂存失败，请点击「重新排队生成」再试一次。';
          recordTerminalMetric(ai, value, now);
          pushErrorLog(ai, { at: now, level: 'error', jobId: id, owner, phase: 'queue_store_failed', code: 'queue_store_failed', detail: '排队暂存照片上传对象存储失败' });
          return structuredClone(value);
        }));
      }
      const stored = await state.transaction(ai => {
        const value = ai.jobs[id];
        if (!value || value.owner !== owner) throw new VenueError('image_job_not_found', 404);
        if (value.status === 'queued') value.photoStored = true;
        return { job: structuredClone(value), queue: queueInfo(ai, value, clock()) };
      });
      return view(stored.job, stored.queue);
    }
    if (preStored) await removeQueuedPhoto(prePath);
    if (job.sharded) {
      job = await state.ensureJobRow(job, preBinding ? { binding: preBinding } : {});
    }
    return beginUpload(job, photo);
  }
  async function beginUpload(job, photo) {
    const { id, owner } = job;
    try {
      const refFilename = job.refFilename || `reference.${photo.ext || 'png'}`;
      if (job.phase !== 'uploading' || !job.binding) {
        const binding = await cloud.setup();
        await state.commitJob(id, owner, job.worker, value => { value.binding = binding; value.refFilename = refFilename; value.phase = 'uploading'; }, Boolean(job.sharded));
      }
      // 直接以原始图片二进制文件上传至 Managed Files，避免 base64 膨胀与额外 Bash 解码轮次。
      const form = new FormData();
      form.set('file', new Blob([photo.bytes], { type: photo.mime }), refFilename);
      form.set('name', refFilename);
      form.set('metadata', JSON.stringify({ app: IMAGE_SCOPE, image_job: id }));
      const file = await cloud.request('/api/v1/cloud/files', { method: 'POST', body: form });
      if (!/^file_[a-zA-Z0-9_-]+$/.test(file?.id || '')) throw new Error('invalid_file_response');
      return view(await state.commitJob(id, owner, job.worker, value => {
        value.fileId = file.id;
        value.phase = 'uploaded';
        value.workerUntil = 0;
        value.stageTimings = { ...(value.stageTimings || {}), uploadedAt: clock() };
      }, Boolean(job.sharded)));
    } catch (error) {
      if (isRateLimitError(error)) { await requeue(job, { photo, reason: `上传阶段 HTTP ${error.status || 429} (${error.code || 'rate_limited'})` }); return read(owner, id); }
      return view(await failJob(job, error));
    }
  }
  async function startFromStoredPhoto(job) {
    let photo;
    try {
      const file = await storage.download(job.photoPath);
      if (!file?.ok && file?.status) throw new Error('queued_photo_missing');
      photo = parsePhotoBytes(new Uint8Array(await file.arrayBuffer()));
    } catch {
      return view(await failJob(job, Object.assign(new Error('queued_photo_missing'), { code: 'queued_photo_missing', outcome: 'not_sent' })));
    }
    const result = await beginUpload(job, photo);
    if (result.status !== 'failed') await removeQueuedPhoto(job.photoPath);
    return result;
  }
  async function advanceQueued(owner, id) {
    // 排队轮询快路径：先走 1 秒内存共享缓存；单次枚举复用在途数、队列与排位及快照级估时中位数，压低千人排队 CPU 与写库开销。
    const peek = await state.inspectCached(ai => {
      const value = ai.jobs[id];
      if (!value || value.owner !== owner) return { missing: true };
      const now = clock();
      if (value.status !== 'queued') return { changed: true };
      const expired = now - value.queuedAt > QUEUE_EXPIRE_MS || (value.requeued || 0) > MAX_REQUEUES
        || (!value.photoStored && !value.fileId && !value.sessionId && now - value.queuedAt > 30_000);
      if (expired) return { writeNeeded: true };
      const snap = computeQueueSnapshot(ai, now, id);
      const photoReady = Boolean(value.photoStored || value.fileId || value.sessionId);
      const backoffActive = Boolean(value.backoffUntil && value.backoffUntil > now);
      const canPromote = photoReady && !backoffActive && snap.free > 0 && snap.rank >= 0 && snap.rank < snap.free;
      const hbInterval = heartbeatIntervalFor(id, snap.rank);
      const needsHeartbeat = now - (value.lastSeenAt || value.queuedAt || 0) >= hbInterval;
      if (canPromote || needsHeartbeat) return { writeNeeded: true };
      return { fast: true, job: structuredClone(value), queue: queueInfo(ai, value, now, snap) };
    });
    if (peek?.fast) {
      const out = view(peek.job, peek.queue);
      if (peek.job.backoffUntil > clock()) {
        out.pollAfterMs = Math.max(1000, Math.min(4000, peek.job.backoffUntil - clock() + 200));
      }
      return out;
    }

    const outcome = await state.transaction(ai => {
      const value = ai.jobs[id];
      if (!value || value.owner !== owner) throw new VenueError('image_job_not_found', 404);
      const now = clock();
      if (value.status !== 'queued') return { job: structuredClone(value) };
      const unstoredExpired = !value.photoStored && !value.fileId && !value.sessionId && now - value.queuedAt > 30_000;
      if (now - value.queuedAt > QUEUE_EXPIRE_MS || (value.requeued || 0) > MAX_REQUEUES || unstoredExpired) {
        value.status = 'failed'; value.phase = unstoredExpired ? 'queue_store_failed' : 'queue_expired'; value.completedAt = now;
        if (unstoredExpired) value.rejectReason = '照片暂存超时，请点击「重新排队生成」再试一次。';
        recordTerminalMetric(ai, value, now);
        pushErrorLog(ai, {
          at: now,
          level: 'error',
          jobId: value.id,
          owner: value.owner,
          phase: unstoredExpired ? 'queue_store_failed' : 'queue_expired',
          code: unstoredExpired ? 'queue_store_failed' : 'queue_expired',
          detail: unstoredExpired
            ? '排队照片暂存超过 30 秒未完成自动结束'
            : (value.requeued || 0) > MAX_REQUEUES
              ? `上游连续限流重排已达上限（${value.requeued} 次）`
              : `排队超过 ${Math.round(QUEUE_EXPIRE_MS / 60_000)} 分钟自动结束`
        });
        return { job: structuredClone(value), expired: true };
      }
      if (!value.photoStored && !value.fileId && !value.sessionId) {
        if (now - (value.lastSeenAt || value.queuedAt || 0) >= 15_000) value.lastSeenAt = now;
        return { job: structuredClone(value), queue: queueInfo(ai, value, now) };
      }
      const snap = computeQueueSnapshot(ai, now, id);
      const index = snap.rank;
      const backoffActive = Boolean(value.backoffUntil && value.backoffUntil > now);
      if (!backoffActive && index >= 0 && index < snap.free) {
        value.lastSeenAt = now;
        delete value.backoffUntil;
        value.status = 'running'; value.startedAt = now;
        if (value.sharded) {
          value.slotEpoch = (value.slotEpoch || 0) + 1;
          value.slotToken = makeSlotToken(value.slotEpoch);
        }
        if (value.sessionId) {
          // 被上游限流后回队的任务：沿用原会话与照片，直接重新下发出图指令，不重传照片。
          value.phase = 'retry_throttled'; value.retryAfter = 0; value.idle = false; value.sawImageGen = false; value.workerUntil = 0;
          return { job: structuredClone(value), resumed: true };
        }
        if (value.fileId) {
          value.phase = 'uploaded'; value.workerUntil = 0;
          return { job: structuredClone(value), resumed: true };
        }
        value.phase = 'initializing'; value.worker = crypto.randomUUID(); value.workerUntil = now + 60000;
        return { job: structuredClone(value), promoted: true };
      }
      // 事务内二次检查 lastSeenAt：若旧缓存触发重复续约但实际尚未到期，不改动状态（repository 判定 unchanged 跳过 DB 写入）。
      const hbInterval = heartbeatIntervalFor(id, index);
      if (now - (value.lastSeenAt || value.queuedAt || 0) >= hbInterval) {
        value.lastSeenAt = now;
      }
      return { job: structuredClone(value), queue: queueInfo(ai, value, now, snap) };
    });
    if (outcome.expired) {
      await removeQueuedPhoto(outcome.job.photoPath);
      if (outcome.job.sessionId || outcome.job.fileId) await cleanup(outcome.job);
    }
    if (outcome.promoted) {
      const readyJob = outcome.job.sharded ? await state.ensureJobRow(outcome.job) : outcome.job;
      return startFromStoredPhoto(readyJob);
    }
    if (outcome.resumed) {
      if (outcome.job.sharded) await state.ensureJobRow(outcome.job);
      return advance(owner, id);
    }
    const out = view(outcome.job, outcome.queue || null);
    if (outcome.job.status === 'queued' && outcome.job.backoffUntil > clock()) {
      out.pollAfterMs = Math.max(1000, Math.min(4000, outcome.job.backoffUntil - clock() + 200));
    }
    return out;
  }
  async function read(owner, id) {
    let job = await readJobFast(id, owner);
    if (job.status !== 'queued') return view(job);
    return state.inspect(ai => {
      const value = ai.jobs[id];
      if (!value || value.owner !== owner) throw new VenueError('image_job_not_found', 404);
      const now = clock();
      const out = view(structuredClone(value), value.status === 'queued' ? queueInfo(ai, value, now) : null);
      if (value.status === 'queued' && value.backoffUntil > now) {
        out.pollAfterMs = Math.max(1000, Math.min(4000, value.backoffUntil - now + 200));
      }
      return out;
    });
  }
  // 把任务放回本站队列：保留原入队时间（排位不变）与已创建的云端资源；
  // 按原因区分并发控制：明确 429 立即收缩全局并发，单次传输超时仅做该任务短退避，跨多任务持续超时再温和收缩。
  async function requeue(job, { photo = null, reason = '', signal = null } = {}) {
    let photoPath = job.photoPath || null;
    if (photo && !job.fileId && !job.sessionId) {
      photoPath = queuedPhotoPath(job.id, photo.ext);
      try { await storage.upload(photoPath, photo.bytes, { contentType: photo.mime, upsert: true }); }
      catch { return failJob(job, Object.assign(new Error('queue_store_failed'), { code: 'queue_store_failed', outcome: 'not_sent' })); }
    }
    if (job.sharded) {
      await state.transactJob(job.id, job.owner, value => {
        if (job.worker && value.worker && value.worker !== job.worker) return structuredClone(value);
        value.status = 'queued'; value.phase = 'queued';
        value.idle = false; value.sawImageGen = false; value.workerUntil = 0; delete value.worker; delete value.throttled;
        if (photoPath) { value.photoPath = photoPath; value.photoStored = true; }
        return structuredClone(value);
      }, true).catch(() => {});
    }
    return state.transaction(ai => {
      const value = ai.jobs[job.id];
      if (!value || value.owner !== job.owner) throw new VenueError('image_job_not_found', 404);
      if (job.sharded) {
        // 按带版本的名额凭据幂等归还名额：已终态或凭据不匹配的旧 worker 不可回队覆盖
        if (['ready', 'failed'].includes(value.status)) return structuredClone(value);
        if (job.slotToken && value.slotToken && value.slotToken !== job.slotToken) return structuredClone(value);
      } else if (job.worker && value.worker && value.worker !== job.worker) {
        return structuredClone(value);
      }
      const now = clock();
      const prevPhase = job.phase || value.phase || 'running';
      const detailText = reason || job.lastAgentText || value.lastAgentText || 'HTTP 429';
      const detected = signal || classifyTransientFailure(detailText) || { kind: 'rate_limit', hasRateLimit: true, hasTimeout: false };
      const hasRateLimit = Boolean(detected.hasRateLimit);
      const hasTimeout = Boolean(detected.hasTimeout);

      value.status = 'queued'; value.phase = 'queued';
      value.queuedAt = value.queuedAt || value.createdAt;
      value.queueSeq = value.queueSeq || (ai.queueSeq = (ai.queueSeq || 0) + 1);
      value.lastSeenAt = now; value.requeued = (value.requeued || 0) + 1;
      value.idle = false; value.sawImageGen = false; value.workerUntil = 0; delete value.worker; delete value.throttled; delete value.slotToken;
      if (job.fileId && !value.fileId) value.fileId = job.fileId;
      if (job.sessionId && !value.sessionId) value.sessionId = job.sessionId;
      if (photoPath) { value.photoPath = photoPath; value.photoStored = true; }

      ai.requeueStats ??= { rateLimit: 0, transportTimeout: 0, bothSignals: 0, timeoutContractions: 0 };
      let tag = '';
      let logCode = 'rate_limited';
      if (hasRateLimit) {
        ai.requeueStats.rateLimit = (ai.requeueStats.rateLimit || 0) + 1;
        if (hasTimeout) ai.requeueStats.bothSignals = (ai.requeueStats.bothSignals || 0) + 1;
        delete value.backoffUntil;
        noteThrottle(ai, now, 0.7);
        const eff = adaptiveLimit(ai, now);
        tag = hasTimeout ? `限流+超时，放行并发→${eff}` : `限流，放行并发→${eff}`;
      } else {
        logCode = 'transport_timeout';
        ai.requeueStats.transportTimeout = (ai.requeueStats.transportTimeout || 0) + 1;
        const backoffMs = Math.min(TRANSPORT_TIMEOUT_BACKOFF_MAX_MS, TRANSPORT_TIMEOUT_BACKOFF_BASE_MS + Math.max(0, value.requeued - 1) * 2_000);
        value.backoffUntil = now + backoffMs;
        const contracted = noteTransportTimeout(ai, value.id, now);
        const eff = adaptiveLimit(ai, now);
        if (contracted) {
          ai.requeueStats.timeoutContractions = (ai.requeueStats.timeoutContractions || 0) + 1;
          tag = `多任务持续超时，单任务退避 ${Math.round(backoffMs / 1000)}s，放行并发→${eff}`;
        } else {
          tag = `传输超时，单任务退避 ${Math.round(backoffMs / 1000)}s，放行并发维持 ${eff}`;
        }
      }
      pushErrorLog(ai, {
        at: now,
        level: 'throttle',
        jobId: value.id,
        owner: value.owner,
        phase: prevPhase,
        code: logCode,
        detail: `第 ${value.requeued} 次保位回队 [${tag}]：${detailText}`
      });
      return structuredClone(value);
    });
  }
  async function readEvents(job) {
    const query = new URLSearchParams({ order: 'asc', limit: '100', types: 'user.message,agent.message,agent.tool_use,agent.artifact_delivered,session.status_idle' });
    if (job.eventCursor) query.set('after_id', job.eventCursor);
    const result = await cloud.request(`/api/v1/cloud/sessions/${job.sessionId}/events?${query}`);
    if (!Array.isArray(result.data)) throw new VenueError('image_response_invalid', 503);
    let lastAgentText = '';
    for (const event of result.data) {
      if (event.type === 'agent.message' && Array.isArray(event.content)) {
        const txt = event.content.filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join(' ').trim();
        if (txt) lastAgentText = txt.slice(0, 300);
      }
    }
    const updated = await state.commitJob(job.id, job.owner, job.worker, value => {
      if (job.status === 'unknown' && job.phase === 'sending' && !result.data.some(event => ['user.message', 'agent.tool_use', 'agent.artifact_delivered'].includes(event.type))) {
        value.sendReconcileMisses = (value.sendReconcileMisses || 0) + 1;
        if (!result.has_more && result.data.length === 0 && value.sendReconcileMisses >= 2) {
          // 连续两次确认云端会话无任何消息事件，说明此前发送未落地，安全退回 session_created 重发
          value.status = 'running';
          value.phase = 'session_created';
          delete value.sendReconcileMisses;
        }
        value.workerUntil = 0; return;
      }
      delete value.sendReconcileMisses;
      for (const event of result.data) {
        if (event.type === 'agent.tool_use' && event.name === 'ImageGen') value.sawImageGen = true;
        if (event.type === 'agent.artifact_delivered' && /^file_[a-zA-Z0-9_-]+$/.test(event.file_id || '')) {
          const ct = String(event.content_type || '').toLowerCase().split(';')[0].trim();
          if (!ct || ct === 'application/octet-stream' || /^image\/(png|jpeg|jpg|webp)$/.test(ct)) {
            value.artifactId = event.file_id;
          }
        }
        if (event.type === 'session.status_idle') value.idle = true;
      }
      if (lastAgentText) {
        value.lastAgentText = lastAgentText;
        const rejectReason = parseModerationRejection(lastAgentText);
        if (rejectReason) {
          value.rejectedByModeration = true;
          value.rejectReason = rejectReason;
        }
      }
      if (result.last_id) value.eventCursor = result.last_id;
      if (value.sawImageGen && value.artifactId) {
        value.phase = 'artifact_ready';
        value.stageTimings = { ...(value.stageTimings || {}), artifactReadyAt: clock() };
      } else if (value.idle && !result.has_more) {
        if (isTransientRateLimit(value.lastAgentText) && !value.rejectedByModeration) {
          value.throttled = true;
        } else {
          value.status = 'failed';
          value.completedAt = clock();
        }
      } else {
        value.status = 'running';
        value.phase = 'running';
      }
      value.workerUntil = 0;
    }, Boolean(job.sharded));
    if (updated.throttled) return requeue(updated, { reason: updated.lastAgentText || 'ImageGen 429' });
    if (updated.status === 'failed' && updated.idle && !updated.artifactId) {
      const logEntry = {
        at: clock(),
        level: updated.rejectedByModeration ? 'moderation' : 'error',
        jobId: updated.id,
        owner: updated.owner,
        phase: 'running',
        code: updated.rejectedByModeration ? 'moderation_rejected' : 'idle_without_artifact',
        detail: updated.lastAgentText || updated.rejectReason || `Agent 空结束（sawImageGen=${Boolean(updated.sawImageGen)}）`
      };
      if (updated.sharded) {
        await syncTerminalToGlobal(updated, { logEntry }).catch(() => {});
      } else {
        await state.transaction(ai => { pushErrorLog(ai, logEntry); }).catch(() => {});
      }
      console.error(JSON.stringify({
        event: 'image_job_idle_without_artifact',
        jobId: updated.id,
        sessionId: updated.sessionId,
        sawImageGen: Boolean(updated.sawImageGen),
        refFilename: updated.refFilename || null,
        lastAgentText: updated.lastAgentText || ''
      }));
    }
    return updated;
  }
  // running 阶段无锁只读轮询快路径：支持 has_more 有限翻页（每次最多 2 页，避免首百条无变化死循环），
  // 云端单页空轮询维持 0 写库；有状态变更或跨页推进时校验起始游标单次原子落库，禁止旧响应覆盖新进度。
  async function pollRunningLockFree(job) {
    const startCursor = job.eventCursor || null;
    let cursor = startCursor;
    let hasMore = false;
    let pagesRead = 0;
    let sawImageGen = Boolean(job.sawImageGen);
    let artifactId = job.artifactId || '';
    let idle = Boolean(job.idle);
    let lastAgentText = '';
    let progressedAcrossPages = false;
    for (let page = 0; page < 2; page++) {
      const query = new URLSearchParams({ order: 'asc', limit: '100', types: 'user.message,agent.message,agent.tool_use,agent.artifact_delivered,session.status_idle' });
      if (cursor) query.set('after_id', cursor);
      const result = await cloud.request(`/api/v1/cloud/sessions/${job.sessionId}/events?${query}`);
      if (!Array.isArray(result.data)) throw new VenueError('image_response_invalid', 503);
      pagesRead += 1;
      for (const event of result.data) {
        if (event.type === 'agent.tool_use' && event.name === 'ImageGen') sawImageGen = true;
        if (event.type === 'agent.artifact_delivered' && /^file_[a-zA-Z0-9_-]+$/.test(event.file_id || '')) {
          const ct = String(event.content_type || '').toLowerCase().split(';')[0].trim();
          if (!ct || ct === 'application/octet-stream' || /^image\/(png|jpeg|jpg|webp)$/.test(ct)) {
            artifactId = event.file_id;
          }
        }
        if (event.type === 'session.status_idle') idle = true;
        if (event.type === 'agent.message' && Array.isArray(event.content)) {
          const txt = event.content.filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join(' ').trim();
          if (txt) lastAgentText = txt.slice(0, 300);
        }
      }
      hasMore = Boolean(result.has_more);
      const nextId = result.last_id || null;
      if (nextId && nextId !== cursor) {
        cursor = nextId;
        if (hasMore || page > 0) progressedAcrossPages = true;
      } else {
        // 游标缺失或重复响应直接退出，避免翻页死循环
        hasMore = false;
        break;
      }
      if ((sawImageGen && artifactId) || !hasMore) break;
    }
    const readyNow = Boolean(sawImageGen && artifactId);
    const terminalIdle = Boolean(!readyNow && idle && !hasMore);
    const changed = readyNow || terminalIdle || (sawImageGen && !job.sawImageGen)
      || Boolean(lastAgentText && lastAgentText !== job.lastAgentText)
      || (progressedAcrossPages && cursor && cursor !== startCursor);
    if (!changed) {
      return view(job);
    }
    const updated = await state.transactJob(job.id, job.owner, value => {
      if (!value || value.owner !== job.owner) throw new VenueError('image_job_not_found', 404);
      if (value.status !== 'running' || value.phase !== 'running') return structuredClone(value);
      // 校验起始游标：禁止旧并发响应覆盖已推进的新游标进度
      if ((value.eventCursor || null) !== startCursor) return structuredClone(value);
      if (sawImageGen) value.sawImageGen = true;
      if (artifactId) value.artifactId = artifactId;
      if (idle) value.idle = true;
      if (lastAgentText) {
        value.lastAgentText = lastAgentText;
        const rejectReason = parseModerationRejection(lastAgentText);
        if (rejectReason) {
          value.rejectedByModeration = true;
          value.rejectReason = rejectReason;
        }
      }
      if (cursor) value.eventCursor = cursor;
      if (value.sawImageGen && value.artifactId) {
        value.phase = 'artifact_ready';
        value.stageTimings = { ...(value.stageTimings || {}), artifactReadyAt: clock() };
      } else if (value.idle && !hasMore) {
        if (isTransientRateLimit(value.lastAgentText) && !value.rejectedByModeration) {
          value.throttled = true;
        } else {
          value.status = 'failed';
          value.completedAt = clock();
        }
      }
      value.workerUntil = 0;
      return structuredClone(value);
    }, Boolean(job.sharded));
    if (updated.throttled) {
      const rq = await requeue(updated, { reason: updated.lastAgentText || 'ImageGen 429' });
      return rq.status === 'queued' ? read(job.owner, job.id) : view(rq);
    }
    if (updated.status === 'failed' && updated.idle && !updated.artifactId) {
      const logEntry = {
        at: clock(),
        level: updated.rejectedByModeration ? 'moderation' : 'error',
        jobId: updated.id,
        owner: updated.owner,
        phase: 'running',
        code: updated.rejectedByModeration ? 'moderation_rejected' : 'idle_without_artifact',
        detail: updated.lastAgentText || updated.rejectReason || `Agent 空结束（sawImageGen=${Boolean(updated.sawImageGen)}）`
      };
      if (updated.sharded) {
        await syncTerminalToGlobal(updated, { logEntry }).catch(() => {});
      } else {
        await state.transaction(ai => { pushErrorLog(ai, logEntry); }).catch(() => {});
      }
      console.error(JSON.stringify({
        event: 'image_job_idle_without_artifact',
        jobId: updated.id,
        sessionId: updated.sessionId,
        sawImageGen: Boolean(updated.sawImageGen),
        refFilename: updated.refFilename || null,
        lastAgentText: updated.lastAgentText || ''
      }));
      await cleanup(updated);
    }
    const out = view(updated);
    if (hasMore && pagesRead >= 2 && updated.phase === 'running' && updated.status === 'running') {
      out.pollAfterMs = 900;
    }
    return out;
  }
  // session_created 发送闸门：先用缓存零写判断错峰等待；分片任务仅在多人活跃时原子推进全局 nextSendAt，
  // 并在各自独立行 imgjob-<id> 上 CAS 抢占 sending 租约，保证云端指令最多下发一次且不争用大行。
  async function dispatchSessionPromptFast(job) {
    const id = job.id, owner = job.owner;
    const isSharded = Boolean(job.sharded);
    const countBusyPeers = (ai, now) => Object.values(ai.jobs).filter(
      item => item.id !== id && (item.sharded
        ? isActiveJob(item, now)
        : (item.status === 'running' && ['sending', 'running', 'retry_throttled'].includes(item.phase)))
    ).length;
    const sendGatePollMs = (waitMs) =>
      Math.min(4000, Math.max(1500, Math.ceil(waitMs || 0)) + Math.floor(Math.random() * 500));
    const peek = await state.inspectCached(ai => {
      const spacing = effectiveSpacing(ai);
      if (spacing <= 0) return { spacing: 0, waitMs: 0 };
      const now = clock();
      const busyPeers = countBusyPeers(ai, now);
      if (busyPeers >= 2 && now < (ai.nextSendAt || 0)) return { spacing, waitMs: (ai.nextSendAt || 0) - now };
      return { spacing, waitMs: 0 };
    });
    if (peek.waitMs > 0) {
      const out = view(job);
      out.pollAfterMs = sendGatePollMs(peek.waitMs);
      return out;
    }
    let active;
    if (isSharded) {
      // sendSpacingMs = 0 时跳过全局发令枪事务，彻底零全局行争用；> 0 时在全局行预约错峰令牌
      if (peek.spacing > 0) {
        const gate = await state.transaction(ai => {
          const spacing = effectiveSpacing(ai);
          if (spacing <= 0) return { allowed: true };
          const now = clock();
          const busyPeers = countBusyPeers(ai, now);
          if (busyPeers >= 2 && now < (ai.nextSendAt || 0)) {
            return { blockedWaitMs: (ai.nextSendAt || 0) - now };
          }
          if (busyPeers >= 1) ai.nextSendAt = Math.max(now, ai.nextSendAt || 0) + spacing;
          return { allowed: true };
        });
        if (gate.blockedWaitMs > 0) {
          const out = view(job);
          out.pollAfterMs = sendGatePollMs(gate.blockedWaitMs);
          return out;
        }
      }
      // 在本任务独立行 imgjob-<id> 上 CAS 原子写入 sending 意图，确保同一会话云端指令严格只发一次
      const claimed = await state.transactJob(id, owner, value => {
        const now = clock();
        if (value.status !== 'running' || value.phase !== 'session_created') return { skip: true, job: structuredClone(value) };
        if (value.workerUntil > now) return { skip: true, job: structuredClone(value) };
        value.worker = crypto.randomUUID();
        value.workerUntil = now + 60000;
        value.phase = 'sending';
        return { claimed: true, job: structuredClone(value) };
      }, true);
      if (!claimed?.claimed) return view(claimed?.job || job);
      active = claimed.job;
    } else {
      const claimed = await state.transaction(ai => {
        const value = ai.jobs[id];
        if (!value || value.owner !== owner) throw new VenueError('image_job_not_found', 404);
        const now = clock();
        if (value.status !== 'running' || value.phase !== 'session_created') return { skip: true, job: structuredClone(value) };
        if (value.workerUntil > now) return { skip: true, job: structuredClone(value) };
        const busyPeers = countBusyPeers(ai, now);
        if (busyPeers >= 2 && now < (ai.nextSendAt || 0)) {
          return { blockedWaitMs: (ai.nextSendAt || 0) - now, job: structuredClone(value) };
        }
        if (busyPeers >= 1) ai.nextSendAt = Math.max(now, ai.nextSendAt || 0) + effectiveSpacing(ai);
        value.worker = crypto.randomUUID();
        value.workerUntil = now + 60000;
        value.phase = 'sending';
        return { claimed: true, job: structuredClone(value) };
      });
      if (claimed.blockedWaitMs > 0) {
        const out = view(claimed.job);
        out.pollAfterMs = sendGatePollMs(claimed.blockedWaitMs);
        return out;
      }
      if (!claimed.claimed) return view(claimed.job);
      active = claimed.job;
    }
    try {
      const mountPath = `/data/${active.refFilename || 'reference.png'}`;
      const text = `First inspect "${mountPath}" with Read to verify its main foreground subject is ONE single healthy, wholesome, and compliant real person/human (reject animals, cartoons/anime, inanimate objects, landscapes, or text screenshots with "REJECTED_SUBJECT: non_person"; reject group photos or 2+ prominent foreground people with "REJECTED_SUBJECT: multiple_people", while ignoring small blurred distant background passersby if there is clearly one main foreground person; reject any NSFW, nudity, sexually suggestive, violent, offensive, or non-compliant content with "REJECTED_SUBJECT: unsafe_content"; and do NOT call ImageGen when rejected). If valid, use ImageGen with images:["${mountPath}"] to generate ` +
        (active.style === 'qoduck-cosplay' ? 'EXACTLY ONE single chunky 2-head-tall chibi golden yellow duck mascot dressed like the reference.' : 'EXACTLY ONE single chunky 2-head-tall chibi full-body pixel character with healthy, wholesome, fully clothed conference-appropriate attire inspired by that single foreground person.') +
        ' Strictly ONE centered front-facing character only (no second person, no duplicate, no multiple poses/views), on a pure white background with full head and shoes in frame. Deliver the generated image with DeliverArtifacts.';
      await cloud.request(`/api/v1/cloud/sessions/${active.sessionId}/events`, { method: 'POST', body: { events: [{ type: 'user.message', content: [{ type: 'text', text }] }] } });
      const done = await state.commitJob(id, owner, active.worker, value => {
        value.phase = 'running';
        value.workerUntil = 0;
        value.stageTimings = { ...(value.stageTimings || {}), sentAt: clock() };
      }, isSharded);
      return view(done);
    } catch (error) {
      if (isRateLimitError(error)) {
        await requeue(active, { reason: `sending HTTP ${error.status || 429} (${error.code || 'rate_limited'})` });
        return read(owner, id);
      }
      const failed = await failJob(active, error);
      if (failed.status === 'failed') await cleanup(failed);
      return view(failed);
    }
  }
  async function reconcileCreated(job, kind, field, phase, rollbackPhase = null) {
    const matches = [];
    let page = null;
    let exhausted = false;
    for (let index = 0; index < 5; index++) {
      const query = new URLSearchParams({ limit: '100' });
      if (page) query.set('page', page);
      const result = await cloud.request(`/api/v1/cloud/${kind}?${query}`);
      if (!Array.isArray(result.data)) break;
      matches.push(...result.data.filter(item => item.metadata?.app === IMAGE_SCOPE && item.metadata?.image_job === job.id));
      // 命中目标对象立即恢复，不因历史对象 >500 持续 has_more=true 而空转到超时
      if (matches.length >= 1) {
        return state.commitJob(job.id, job.owner, job.worker, value => {
          value[field] = matches[0].id;
          value.phase = phase;
          value.status = 'running';
          delete value.reconcileMisses;
          value.workerUntil = 0;
        }, Boolean(job.sharded));
      }
      if (!result.has_more) {
        exhausted = true;
        break;
      }
      const nextCursor = result.next_page || result.last_id || null;
      if (!nextCursor || nextCursor === page) {
        exhausted = true;
        break;
      }
      page = nextCursor;
    }
    return state.commitJob(job.id, job.owner, job.worker, value => {
      if (rollbackPhase) {
        value.reconcileMisses = (value.reconcileMisses || 0) + 1;
        // 明确翻完或连续两次未命中最新 500 条对象，说明此前创建未落地，安全退回原阶段重试
        if (exhausted || value.reconcileMisses >= 2) {
          value.phase = rollbackPhase;
          value.status = 'running';
          delete value.reconcileMisses;
        }
      }
      value.workerUntil = 0;
    }, Boolean(job.sharded));
  }
  async function advance(owner, id) {
    let job = await readJobFast(id, owner);
    if (job._needsGlobalSync) {
      const synced = await syncTerminalToGlobal(job, { noteOk: job.status === 'ready' });
      return view(synced);
    }
    if (job.status === 'ready' || job.status === 'failed') return view(job);
    if (job.status === 'queued') return advanceQueued(owner, id);
    if (job._needsRowMaterialize && job.sharded) {
      job = await state.ensureJobRow(job);
    }
    const fastRunLimit = (job.autoRetries || 0) < MAX_AUTO_RETRIES && (job.fileId || job.photoPath) ? RUNNING_AUTO_RETRY_MS : RUNNING_TIMEOUT_MS;
    if (job.status === 'running' && job.phase === 'running' && job.sessionId && clock() - startedAtOf(job) <= fastRunLimit) {
      return pollRunningLockFree(job);
    }
    const fastSetupLimit = (job.autoRetries || 0) < MAX_AUTO_RETRIES && (job.fileId || job.photoPath) ? SETUP_AUTO_RETRY_MS : SETUP_TIMEOUT_MS;
    if (job.status === 'running' && job.phase === 'session_created' && job.sessionId && clock() - startedAtOf(job) <= fastSetupLimit) {
      return dispatchSessionPromptFast(job);
    }
    if (job.phase === 'initializing' && job.photoPath && (job.status === 'unknown' || job.workerUntil <= clock())) {
      // 出队或建单重试后上传前中断：照片仍在暂存区，可安全重新开工（尚未产生任何云端资源）。
      const claimed = await state.transactJob(id, owner, value => {
        if (!value || value.owner !== owner || value.phase !== 'initializing' || !value.photoPath) return null;
        if (value.status !== 'unknown' && value.workerUntil > clock()) return null;
        value.status = 'running'; value.worker = crypto.randomUUID(); value.workerUntil = clock() + 25000;
        return structuredClone(value);
      }, Boolean(job.sharded));
      if (claimed) return startFromStoredPhoto(claimed);
    }
    const indexHint = job;
    job = await state.claimJob(id, owner, indexHint);
    if (!job) return view(await state.readJob(id, owner));
    const isSharded = Boolean(job.sharded);
    try {
      const timeoutBudget = job.phase === 'running' ? RUNNING_TIMEOUT_MS : SETUP_TIMEOUT_MS;
      const elapsed = clock() - startedAtOf(job);
      const timedOut = elapsed > timeoutBudget;
      const autoRetryThreshold = job.phase === 'running' ? RUNNING_AUTO_RETRY_MS : SETUP_AUTO_RETRY_MS;
      const canAutoRetry = !timedOut && elapsed > autoRetryThreshold && (job.autoRetries || 0) < MAX_AUTO_RETRIES
        && Boolean(job.fileId || job.photoPath)
        && !['artifact_ready', 'storing', 'ready', 'cancelling'].includes(job.phase);
      if (job.phase === 'artifact_ready' || (job.status === 'unknown' && job.phase === 'storing' && job.artifactId)) {
        // 成片已在云端交付：即便用户锁屏/切后台超过 5 分钟再回来，也直接取回并落盘，不误判超时。
        // 存盘前自动将 1MB 级原图缩至 440px 调色板 PNG8（~18KB），兼顾大屏/分享卡锐利度与千人拉图带宽。
        const downloaded = await cloud.download(job.artifactId);
        const image = await optimizeGeneratedAvatarImage(downloaded);
        const path = `venue-ai/${id}.${image.ext}`;
        await state.commitJob(id, owner, job.worker, value => { value.phase = 'storing'; value.path = path; value.mime = image.mime; value.bytes = image.bytes.length; }, isSharded);
        await storage.upload(path, image.bytes, { contentType: image.mime, upsert: true });
        await verifyUploadedObject(await storage.download(path), { maxBytes: 8 * 1024 * 1024, expectedBytes: image.bytes.length, allowedContentTypes: [image.mime] });
        putHotImage(id, image.bytes, image.mime);
        if (isSharded) {
          job = await state.transactJob(id, owner, value => {
            if (!value || value.owner !== owner || value.worker !== job.worker) return structuredClone(job);
            const now = clock();
            value.status = 'ready'; value.phase = 'ready'; value.spriteUrl = spriteUrl(id, image.ext); value.completedAt = now; value.workerUntil = 0;
            value.stageTimings = { ...(value.stageTimings || {}), readyAt: now };
            return structuredClone(value);
          }, true);
          job = await syncTerminalToGlobal(job, { noteOk: true });
        } else {
          job = await state.transaction(ai => {
            const value = ai.jobs[id];
            if (!value || value.owner !== owner || value.worker !== job.worker) return structuredClone(job);
            const now = clock();
            value.status = 'ready'; value.phase = 'ready'; value.spriteUrl = spriteUrl(id, image.ext); value.completedAt = now; value.workerUntil = 0;
            value.stageTimings = { ...(value.stageTimings || {}), readyAt: now };
            noteSuccess(ai, now);
            noteGuestReady(ai, value.owner);
            recordTerminalMetric(ai, value, now);
            return structuredClone(value);
          });
        }
        await cleanup(job);
      } else if (canAutoRetry) {
        // 阶段耗时过久但未达终态超时：先尽力核对一次最终云端事件；若云端会话已异常/404 则忽略拉取失败，继续重置整流程重试 1 次。
        if ((job.phase === 'running' || (job.status === 'unknown' && job.phase === 'sending')) && job.sessionId) {
          try {
            job = await readEvents(job);
            if (job.status === 'failed') await cleanup(job);
            if (job.phase === 'artifact_ready' || job.status === 'ready' || job.status === 'failed' || job.status === 'queued') {
              return job.status === 'queued' ? read(owner, id) : view(job);
            }
          } catch {
            // 最终事件核对失败不阻塞自动重试
          }
        }
        if (job.sessionId) {
          try { await cloud.request('/api/v1/cloud/sessions/' + job.sessionId, { method: 'DELETE' }); } catch {}
        }
        let logEntry = null;
        job = await state.transactJob(id, owner, (value, ai) => {
          if (!value || value.owner !== owner) return structuredClone(job);
          if (value.phase === 'artifact_ready' || value.status === 'ready' || value.status === 'failed' || value.status === 'queued') {
            return structuredClone(value);
          }
          const now = clock();
          const prevPhase = value.phase || '';
          const elapsedSec = Math.round((now - startedAtOf(value)) / 1000);
          value.autoRetries = (value.autoRetries || 0) + 1;
          value.status = 'running';
          value.phase = value.fileId ? 'uploaded' : 'initializing';
          value.startedAt = now;
          value.workerUntil = 0;
          delete value.sessionId;
          delete value.artifactId;
          delete value.eventCursor;
          delete value.sawImageGen;
          delete value.idle;
          delete value.lastAgentText;
          delete value.sendReconcileMisses;
          delete value.reconcileMisses;
          logEntry = {
            at: now, level: 'throttle', jobId: id, owner, phase: prevPhase, code: 'auto_retry',
            detail: `阶段 ${prevPhase} 耗时 ${elapsedSec}s 无响应，已自动重置整流程重试第 ${value.autoRetries} 次（恢复至 ${value.phase}）`
          };
          if (ai) pushErrorLog(ai, logEntry);
          return structuredClone(value);
        }, isSharded);
        if (isSharded && logEntry) {
          await state.transaction(ai => {
            const idx = ai.jobs[id];
            if (idx && idx.status === 'running') idx.startedAt = job.startedAt;
            pushErrorLog(ai, logEntry);
          }).catch(() => {});
        }
      } else if (timedOut) {
        // 已下发到云端运行的任务在超时终止前先尽力做最后一次云端事件拉取；若云端会话已异常/404 则忽略失败并直接进入超时终态，防止永久转圈。
        if ((job.phase === 'running' || (job.status === 'unknown' && job.phase === 'sending')) && job.sessionId) {
          try {
            job = await readEvents(job);
            if (job.status === 'failed') await cleanup(job);
            if (job.phase === 'artifact_ready' || job.status === 'ready' || job.status === 'failed' || job.status === 'queued') {
              return job.status === 'queued' ? read(owner, id) : view(job);
            }
          } catch {
            // 最终事件核对失败不阻塞超时终结
          }
        }
        const pending = await cleanup(job);
        let timeoutLogEntry = null;
        job = await state.transactJob(id, owner, (value, ai) => {
          if (!value || value.owner !== owner || value.worker !== job.worker) return structuredClone(job);
          if (value.phase === 'artifact_ready' || value.status === 'ready' || value.status === 'failed' || value.status === 'queued') {
            return structuredClone(value);
          }
          const now = clock();
          const prevPhase = value.phase || '';
          const elapsedSec = Math.round((now - startedAtOf(value)) / 1000);
          // 已超时的任务必须给出明确 failed 终态，避免清理失败时让前端永久卡死在 unknown 转圈
          value.status = 'failed'; value.completedAt = now; value.workerUntil = 0;
          if (pending) value.cleanupPending = true;
          if (!value.timeoutLogged) {
            value.timeoutLogged = true;
            timeoutLogEntry = {
              at: now, level: 'error', jobId: id, owner, phase: prevPhase, code: 'job_timeout',
              detail: `单任务运行超过 ${Math.round(timeoutBudget / 60_000)} 分钟超时终止（phase=${prevPhase}，已耗时 ${elapsedSec}s${pending ? '，待清理' : ''}）`
            };
            if (ai) pushErrorLog(ai, timeoutLogEntry);
          }
          if (!pending) compactTerminal(value);
          return structuredClone(value);
        }, isSharded);
        if (isSharded && job.status === 'failed') {
          job = await syncTerminalToGlobal(job, { logEntry: timeoutLogEntry });
        }
      } else if (job.status === 'unknown' && job.phase === 'creating_session') {
        job = await reconcileCreated(job, 'sessions', 'sessionId', 'session_created', 'uploaded');
      } else if (job.status === 'unknown' && job.phase === 'uploading') {
        job = await reconcileCreated(job, 'files', 'fileId', 'uploaded', job.photoPath ? 'initializing' : null);
      } else if (job.phase === 'uploaded') {
        await state.commitJob(id, owner, job.worker, value => {
          value.phase = 'creating_session';
          value.stageTimings = { ...(value.stageTimings || {}), creatingSessionAt: clock() };
        }, isSharded);
        const { scope: _scope, ...sessionBinding } = job.binding || {};
        const mountPath = `/data/${job.refFilename || 'reference.png'}`;
        const session = await cloud.request('/api/v1/cloud/sessions', { method: 'POST', body: {
          ...sessionBinding, title: 'Pixel avatar ' + id, metadata: { app: IMAGE_SCOPE, image_job: id },
          resources: [{ type: 'file', file_id: job.fileId, mount_path: mountPath }]
        } });
        if (!/^sess_[a-zA-Z0-9_-]+$/.test(session?.id || '')) throw new Error('invalid_session_response');
        job = await state.commitJob(id, owner, job.worker, value => {
          value.sessionId = session.id;
          value.phase = 'session_created';
          value.workerUntil = 0;
          value.stageTimings = { ...(value.stageTimings || {}), sessionCreatedAt: clock() };
        }, isSharded);
      } else if (job.phase === 'session_created') {
        // 多人并发时按间隔错峰下发 ImageGen 指令，避免瞬时打满上游模型 QPS 令牌桶 (Throttling.RateQuota)
        const allowSend = await state.transaction(ai => {
          const now = clock();
          const busyPeers = Object.values(ai.jobs).filter(
            item => item.id !== id && (item.sharded
              ? isActiveJob(item, now)
              : (item.status === 'running' && ['sending', 'running', 'retry_throttled'].includes(item.phase)))
          ).length;
          if (busyPeers >= 2 && now < (ai.nextSendAt || 0)) return false;
          if (busyPeers >= 1) ai.nextSendAt = Math.max(now, ai.nextSendAt || 0) + effectiveSpacing(ai);
          return true;
        });
        if (!allowSend) {
          job = await state.commitJob(id, owner, job.worker, value => { value.workerUntil = 0; }, isSharded);
        } else {
          await state.commitJob(id, owner, job.worker, value => { value.phase = 'sending'; }, isSharded);
          const mountPath = `/data/${job.refFilename || 'reference.png'}`;
          const text = `First inspect "${mountPath}" with Read to verify its main foreground subject is ONE single healthy, wholesome, and compliant real person/human (reject animals, cartoons/anime, inanimate objects, landscapes, or text screenshots with "REJECTED_SUBJECT: non_person"; reject group photos or 2+ prominent foreground people with "REJECTED_SUBJECT: multiple_people", while ignoring small blurred distant background passersby if there is clearly one main foreground person; reject any NSFW, nudity, sexually suggestive, violent, offensive, or non-compliant content with "REJECTED_SUBJECT: unsafe_content"; and do NOT call ImageGen when rejected). If valid, use ImageGen with images:["${mountPath}"] to generate ` +
            (job.style === 'qoduck-cosplay' ? 'EXACTLY ONE single chunky 2-head-tall chibi golden yellow duck mascot dressed like the reference.' : 'EXACTLY ONE single chunky 2-head-tall chibi full-body pixel character with healthy, wholesome, fully clothed conference-appropriate attire inspired by that single foreground person.') +
            ' Strictly ONE centered front-facing character only (no second person, no duplicate, no multiple poses/views), on a pure white background with full head and shoes in frame. Deliver the generated image with DeliverArtifacts.';
          await cloud.request(`/api/v1/cloud/sessions/${job.sessionId}/events`, { method: 'POST', body: { events: [{ type: 'user.message', content: [{ type: 'text', text }] }] } });
          job = await state.commitJob(id, owner, job.worker, value => {
            value.phase = 'running';
            value.workerUntil = 0;
            value.stageTimings = { ...(value.stageTimings || {}), sentAt: clock() };
          }, isSharded);
        }
      } else if (job.phase === 'retry_throttled') {
        const allowRetry = clock() >= (job.retryAfter || 0) && await state.transaction(ai => {
          const now = clock();
          if (now < (ai.nextSendAt || 0)) return false;
          ai.nextSendAt = now + effectiveSpacing(ai);
          return true;
        });
        if (!allowRetry) {
          job = await state.commitJob(id, owner, job.worker, value => { value.workerUntil = 0; }, isSharded);
        } else {
          await state.commitJob(id, owner, job.worker, value => { value.phase = 'sending'; value.idle = false; value.sawImageGen = false; }, isSharded);
          const mountPath = `/data/${job.refFilename || 'reference.png'}`;
          const retryText = `Upstream rate-limit window has refreshed. Call ImageGen now with images:["${mountPath}"] to generate ` +
            (job.style === 'qoduck-cosplay' ? 'EXACTLY ONE single chunky 2-head-tall chibi golden yellow duck mascot dressed like the reference' : 'EXACTLY ONE single chunky 2-head-tall chibi full-body pixel character with healthy, wholesome, fully clothed conference-appropriate attire inspired by the single foreground person') +
            ' (strictly ONE centered front-facing character only, no second person or multiple views) on a pure white background with full head and shoes in frame, then immediately call DeliverArtifacts with the generated PNG.';
          await cloud.request(`/api/v1/cloud/sessions/${job.sessionId}/events`, { method: 'POST', body: { events: [{ type: 'user.message', content: [{ type: 'text', text: retryText }] }] } });
          job = await state.commitJob(id, owner, job.worker, value => {
            value.phase = 'running';
            value.workerUntil = 0;
            value.stageTimings = { ...(value.stageTimings || {}), sentAt: clock() };
          }, isSharded);
        }
      } else if (job.phase === 'running' || (job.status === 'unknown' && job.sessionId && job.phase === 'sending')) {
        job = await readEvents(job);
        if (job.status === 'failed') await cleanup(job);
      } else {
        job = await state.commitJob(id, owner, job.worker, value => { value.workerUntil = 0; }, isSharded);
      }
    } catch (error) {
      // 上游/接口限流：任务回队按原排位等待，用户侧持续看到排队进度而不是报错。
      if (isRateLimitError(error) && job.phase !== 'running') {
        await requeue(job, { reason: `${job.phase} HTTP ${error.status || 429} (${error.code || 'rate_limited'})` });
        return read(owner, id);
      }
      // 读取失败可稍后重查；任何写入的未知结果保留原意图，绝不自动重放。
      if (job.phase === 'running') {
        await state.commitJob(id, owner, job.worker, value => { value.workerUntil = 0; }, isSharded);
        throw error;
      }
      job = await failJob(job, error);
      if (job.status === 'failed') await cleanup(job);
    }
    return job.status === 'queued' ? read(owner, id) : view(job);
  }
  async function image(owner, filename) {
    const match = /^(img_[a-f0-9]{32})\.(png|jpg|webp)$/.exec(filename);
    if (!match) throw new VenueError('not_found', 404);
    const id = match[1];
    const expectedUrl = spriteUrl(id, match[2]);
    const now = clock();
    let job = null;
    const cached = readyImageMetaCache.get(id);
    if (cached && cached.expiresAt > now && cached.spriteUrl === expectedUrl) {
      job = cached;
    } else {
      if (cached) readyImageMetaCache.delete(id);
      const loaded = await readJobFast(id);
      if (loaded.status !== 'ready' || loaded.spriteUrl !== expectedUrl) throw new VenueError('not_found', 404);
      job = { id, owner: loaded.owner, path: loaded.path, mime: loaded.mime, spriteUrl: loaded.spriteUrl, expiresAt: now + READY_META_CACHE_TTL_MS };
      if (readyImageMetaCache.size >= READY_META_CACHE_MAX) readyImageMetaCache.delete(readyImageMetaCache.keys().next().value);
      readyImageMetaCache.set(id, job);
    }
    // 已上会场的成片对所有观众可见，允许公共缓存分担存储读取；尚未公开的仅本人可取且保持私有缓存。
    const shared = await isShared(job.spriteUrl);
    if (job.owner !== owner && !shared) throw new VenueError('not_found', 404);
    const cacheHeaders = { 'content-type': job.mime, 'cache-control': shared ? 'public, max-age=3600, immutable' : 'private, max-age=300', 'x-content-type-options': 'nosniff' };
    const hot = getHotImage(id, now);
    if (hot) {
      return new Response(hot.bytes, { headers: { ...cacheHeaders, 'content-type': hot.mime } });
    }
    let loader = hotImageInflight.get(id);
    if (!loader) {
      loader = (async () => {
        const file = await storage.download(job.path);
        const rawBytes = new Uint8Array(await file.arrayBuffer());
        // 兼容历史未压缩的 1MB 级 PNG：首次读取时惰性缩至 ~18KB PNG8 并进热图内存 LRU，后续全走内存秒出。
        const finalImg = job.mime === 'image/png' && rawBytes.byteLength > 64 * 1024
          ? await optimizeGeneratedAvatarImage({ bytes: rawBytes, mime: job.mime, ext: 'png' })
          : { bytes: rawBytes, mime: job.mime };
        putHotImage(id, finalImg.bytes, finalImg.mime, clock());
        return finalImg;
      })().finally(() => { hotImageInflight.delete(id); });
      hotImageInflight.set(id, loader);
    }
    const loaded = await loader;
    return new Response(loaded.bytes, { headers: { ...cacheHeaders, 'content-type': loaded.mime } });
  }
  async function adminImage(filename) {
    const match = /^(img_[a-f0-9]{32})\.(png|jpg|webp)$/.exec(filename);
    if (!match) throw new VenueError('not_found', 404);
    const job = await state.readJob(match[1]);
    if (job.status !== 'ready' || !job.path || job.spriteUrl !== spriteUrl(match[1], match[2])) throw new VenueError('not_found', 404);
    const file = await storage.download(job.path);
    return new Response(file.body, { headers: { 'content-type': job.mime || 'image/png', 'cache-control': 'private, max-age=300', 'x-content-type-options': 'nosniff' } });
  }
  async function listAudit({ page = 1, pageSize = 12, status = 'ready', q = '', worldDomain = null } = {}) {
    const safePage = Math.max(1, Math.trunc(Number(page) || 1));
    const safePageSize = Math.max(1, Math.min(48, Math.trunc(Number(pageSize) || 12)));
    const statusFilter = ['ready', 'all', 'failed', 'running'].includes(status) ? status : 'ready';
    const query = String(q || '').trim().toLowerCase();

    const nicknames = worldDomain?.guestNicknames || {};
    const reviewMap = worldDomain?.aiReviewMap || {};
    const activeByUrl = new Map();
    const activeByGuest = new Map();
    for (const p of worldDomain?.participants || []) {
      if (p.status === 'active' && !p.isRehearsal) {
        activeByGuest.set(p.guestId, p);
        if (p.avatar?.aiSpriteUrl) activeByUrl.set(p.avatar.aiSpriteUrl, p);
      }
    }

    return state.inspect(ai => {
      const allJobs = Object.values(ai.jobs || {});
      let readyTotal = 0;
      let failedTotal = 0;
      let runningTotal = 0;
      const mapped = [];
      for (const job of allJobs) {
        if (job.status === 'ready') readyTotal++;
        else if (job.status === 'failed') failedTotal++;
        else runningTotal++;

        if (statusFilter === 'ready' && job.status !== 'ready') continue;
        if (statusFilter === 'failed' && job.status !== 'failed') continue;
        if (statusFilter === 'running' && !['running', 'unknown', 'queued'].includes(job.status)) continue;

        const activeEntry = (job.spriteUrl && activeByUrl.get(job.spriteUrl)) || activeByGuest.get(job.owner) || null;
        const nickname = activeEntry?.nickname || nicknames[job.owner] || '';
        if (query) {
          const hay = `${nickname} ${job.id} ${job.owner} ${job.style || ''}`.toLowerCase();
          if (!hay.includes(query)) continue;
        }
        const filename = job.spriteUrl ? job.spriteUrl.split('/').pop() : null;
        mapped.push({
          jobId: job.id,
          owner: job.owner,
          nickname,
          status: job.status,
          phase: job.phase || '',
          styleMode: job.style || 'human-pixel',
          spriteUrl: job.status === 'ready' ? job.spriteUrl : null,
          adminImageUrl: job.status === 'ready' && filename ? `/functions/v1/app/venue/admin/audit/image/${filename}` : null,
          rejectedByModeration: Boolean(job.rejectedByModeration),
          rejectReason: job.rejectReason || null,
          reviewStatus: job.spriteUrl ? (reviewMap[job.spriteUrl] || activeEntry?.aiReviewStatus || null) : null,
          onStage: Boolean(job.spriteUrl && activeByUrl.has(job.spriteUrl)),
          entryId: (job.spriteUrl && activeByUrl.get(job.spriteUrl)?.entryId) || null,
          createdAt: job.createdAt || 0,
          completedAt: job.completedAt || null,
          bytes: job.bytes || null
        });
      }
      mapped.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      const total = mapped.length;
      const totalPages = Math.max(1, Math.ceil(total / safePageSize));
      const clampedPage = Math.min(safePage, totalPages);
      const start = (clampedPage - 1) * safePageSize;
      return {
        ok: true,
        total,
        allJobsTotal: allJobs.length,
        readyTotal,
        failedTotal,
        runningTotal,
        page: clampedPage,
        pageSize: safePageSize,
        totalPages,
        items: mapped.slice(start, start + safePageSize)
      };
    });
  }
  async function cancel(owner, id) {
    let job = await state.readJob(id, owner);
    if (['ready', 'failed'].includes(job.status)) return view(job);
    if (job.status === 'queued') {
      const cancelled = await state.transaction(ai => {
        const value = ai.jobs[id];
        if (!value || value.owner !== owner) throw new VenueError('image_job_not_found', 404);
        if (value.status !== 'queued') return structuredClone(value);
        const now = clock();
        value.status = 'failed'; value.phase = 'cancelled'; value.completedAt = now;
        recordTerminalMetric(ai, value, now);
        return structuredClone(value);
      });
      if (cancelled.status === 'failed') {
        await removeQueuedPhoto(job.photoPath);
        if (job.sessionId || job.fileId) await cleanup(job);
        compactTerminal(cancelled); return view(cancelled);
      }
      job = cancelled;
      if (['ready', 'failed'].includes(job.status)) return view(job);
    }
    const isSharded = Boolean(job.sharded);
    if (isSharded) await state.ensureJobRow(job);
    job = await state.updateJobRow(id, owner, value => {
      value.worker = crypto.randomUUID(); value.workerUntil = clock() + 60000;
      value.status = 'unknown'; value.phase = 'cancelling';
    }, isSharded);
    const pending = await cleanup(job);
    job = await state.commitJob(id, owner, job.worker, value => {
      value.status = pending ? 'unknown' : 'failed'; value.phase = 'cancelled';
      value.completedAt = clock(); value.workerUntil = 0;
      if (!pending) compactTerminal(value);
    }, isSharded);
    if (isSharded && job.status === 'failed') {
      job = await syncTerminalToGlobal(job);
    }
    return view(job);
  }
  // Plan C 方案 2A 兜底：仅当管理员显式开启开关且上游 ImageGen 实际触发限流时，接受前端本地合成的高清抠图贴纸小人并复用正常存储/审核/授权链路。
  async function completeCutoutFallback(owner, id, body) {
    if (!body || !(body.imageBytes instanceof Uint8Array)) throw new VenueError('invalid_photo', 400);
    const parsed = parsePhotoBytes(body.imageBytes, body.imageMime || '');
    const check = await state.inspect(ai => {
      if (!isCutoutFallbackEnabled(ai)) throw new VenueError('cutout_fallback_disabled', 403);
      const value = ai.jobs[id];
      if (!value || value.owner !== owner) throw new VenueError('image_job_not_found', 404);
      if (value.status === 'ready') return { alreadyReady: true, job: structuredClone(value) };
      if (!shouldSuggestCutoutFallback(ai, value, clock())) throw new VenueError('cutout_fallback_not_throttled', 409);
      return { alreadyReady: false, job: structuredClone(value) };
    });
    if (check.alreadyReady) return view(check.job);
    const prev = check.job.sharded ? await state.readJob(id, owner).catch(() => check.job) : check.job;
    const path = `venue-ai/${id}.${parsed.ext}`;
    await storage.upload(path, parsed.bytes, { contentType: parsed.mime, upsert: true });
    await verifyUploadedObject(await storage.download(path), { maxBytes: 4 * 1024 * 1024, expectedBytes: parsed.bytes.length, allowedContentTypes: [parsed.mime] });
    const saved = await state.transaction(ai => {
      if (!isCutoutFallbackEnabled(ai)) throw new VenueError('cutout_fallback_disabled', 403);
      const value = ai.jobs[id];
      if (!value || value.owner !== owner) throw new VenueError('image_job_not_found', 404);
      if (value.status === 'ready') return structuredClone(value);
      value.status = 'ready';
      value.phase = 'ready';
      value.path = path;
      value.mime = parsed.mime;
      value.bytes = parsed.bytes.length;
      value.spriteUrl = spriteUrl(id, parsed.ext);
      value.cutoutFallback = true;
      value.completedAt = clock();
      value.workerUntil = 0;
      delete value.slotToken;
      recordTerminalMetric(ai, value, value.completedAt);
      pushErrorLog(ai, {
        at: value.completedAt,
        level: 'fallback',
        jobId: value.id,
        owner: value.owner,
        phase: 'cutout_fallback',
        code: 'plan_c_2a',
        detail: `限流触发 Plan C 方案 2A 抠图兜底完成（原回队 ${value.requeued || 0} 次）`
      });
      if (!prev.sessionId && !prev.fileId && !prev.artifactId) compactTerminal(value);
      return structuredClone(value);
    });
    if (prev.sharded) {
      await state.updateJobRow(id, owner, value => {
        value.status = 'ready'; value.phase = 'ready'; value.spriteUrl = saved.spriteUrl;
        value.path = path; value.mime = parsed.mime; value.bytes = parsed.bytes.length;
        value.cutoutFallback = true; value.completedAt = saved.completedAt; value.workerUntil = 0;
      }, true).catch(() => {});
    }
    await removeQueuedPhoto(prev.photoPath);
    if (prev.sessionId || prev.fileId || prev.artifactId) await cleanup(prev);
    return view(saved);
  }
  async function createCutoutFallback(owner, body) {
    if (!body || typeof body !== 'object') throw new VenueError('invalid_input', 400);
    if (body.consent !== true) throw new VenueError('consent_required', 400);
    if (!(body.imageBytes instanceof Uint8Array)) throw new VenueError('invalid_photo', 400);
    const requestId = typeof body.requestId === 'string' && /^[A-Za-z0-9._:-]{8,120}$/.test(body.requestId) ? body.requestId : '';
    if (!requestId) throw new VenueError('invalid_request_id', 400);
    const parsed = parsePhotoBytes(body.imageBytes, body.imageMime || '');
    const id = 'img_' + (await digest(`${owner}:${requestId}:cutout`)).slice(0, 32);
    const existing = await state.inspect(ai => {
      if (!isCutoutFallbackEnabled(ai)) throw new VenueError('cutout_fallback_disabled', 403);
      const now = clock();
      if (ai.jobs[id]) return { exists: true, job: structuredClone(ai.jobs[id]) };
      if (!isRecentlyThrottled(ai, now) && liveQueue(ai, now).length < MAX_QUEUED) {
        throw new VenueError('cutout_fallback_not_throttled', 409);
      }
      return { exists: false };
    });
    if (existing.exists) return view(existing.job);
    const path = `venue-ai/${id}.${parsed.ext}`;
    await storage.upload(path, parsed.bytes, { contentType: parsed.mime, upsert: true });
    await verifyUploadedObject(await storage.download(path), { maxBytes: 4 * 1024 * 1024, expectedBytes: parsed.bytes.length, allowedContentTypes: [parsed.mime] });
    const saved = await state.transaction(ai => {
      if (!isCutoutFallbackEnabled(ai)) throw new VenueError('cutout_fallback_disabled', 403);
      if (ai.jobs[id]) return structuredClone(ai.jobs[id]);
      const now = clock();
      const nickname = sanitizeNickname(body.nickname);
      const job = {
        id, owner, ...(nickname ? { nickname } : {}), fingerprint: requestId, style: 'human-pixel',
        status: 'ready', phase: 'ready',
        path, mime: parsed.mime, bytes: parsed.bytes.length,
        spriteUrl: spriteUrl(id, parsed.ext), cutoutFallback: true,
        createdAt: now, completedAt: now
      };
      ai.jobs[id] = job;
      noteGuestReady(ai, owner);
      recordTerminalMetric(ai, job, now);
      pushErrorLog(ai, {
        at: now,
        level: 'fallback',
        jobId: id,
        owner,
        nickname,
        phase: 'cutout_fallback',
        code: 'plan_c_2a_direct',
        detail: '提交遇限流直接触发 Plan C 方案 2A 抠图兜底完成'
      });
      return structuredClone(job);
    });
    return view(saved);
  }
  async function listErrorLogs({ level = 'all', q = '', page = 1, pageSize = null, limit = null, worldDomain = null } = {}) {
    const requestedSize = pageSize !== undefined && pageSize !== null && pageSize !== ''
      ? Number(pageSize)
      : (limit !== undefined && limit !== null && limit !== '' ? Number(limit) : 20);
    const safePageSize = Math.max(1, Math.min(MAX_ERROR_LOGS, Math.trunc(requestedSize) || 20));
    const safePage = Math.max(1, Math.trunc(Number(page) || 1));
    const safeLevel = ['all', 'throttle', 'error', 'moderation', 'fallback'].includes(String(level || '')) ? String(level) : 'all';
    const query = String(q || '').trim().toLowerCase();

    // 关联会场真实昵称：优先在场嘉宾昵称，其次 guestNicknames 历史映射；兼容早期被截断为 24 字符的 owner 日志。
    const nicknameByOwner = new Map();
    const nicknameByPrefix24 = new Map();
    const recordNick = (gid, nick, override = false) => {
      if (!gid || !nick) return;
      const g = String(gid);
      const n = sanitizeNickname(nick);
      if (!n) return;
      if (override || !nicknameByOwner.has(g)) nicknameByOwner.set(g, n);
      const p24 = g.slice(0, 24);
      if (override || !nicknameByPrefix24.has(p24)) nicknameByPrefix24.set(p24, n);
    };
    for (const [gid, nick] of Object.entries(worldDomain?.guestNicknames || {})) {
      recordNick(gid, nick, false);
    }
    for (const p of worldDomain?.participants || []) {
      if (p?.guestId && p?.nickname && !p.isRehearsal) {
        recordNick(p.guestId, p.nickname, p.status === 'active');
      }
    }

    return state.inspect(ai => {
      const logs = Array.isArray(ai.errorLogs) ? ai.errorLogs : [];
      const counts = { all: logs.length, throttle: 0, error: 0, moderation: 0, fallback: 0 };
      for (const item of logs) {
        if (item.level in counts) counts[item.level] += 1;
      }
      const filtered = [];
      for (let i = logs.length - 1; i >= 0; i--) {
        const item = logs[i];
        if (safeLevel !== 'all' && item.level !== safeLevel) continue;
        const jobRec = item.jobId && ai.jobs ? ai.jobs[item.jobId] : null;
        const fullOwner = jobRec?.owner || item.owner || '';
        const nickname =
          (fullOwner && nicknameByOwner.get(fullOwner)) ||
          (item.owner && nicknameByPrefix24.get(String(item.owner).slice(0, 24))) ||
          sanitizeNickname(item.nickname || jobRec?.nickname || '') ||
          '';
        if (query) {
          const hay = `${nickname} ${item.jobId} ${fullOwner} ${item.owner} ${item.phase} ${item.code} ${item.detail}`.toLowerCase();
          if (!hay.includes(query)) continue;
        }
        filtered.push({ ...item, nickname });
      }
      const total = filtered.length;
      const totalPages = Math.max(1, Math.ceil(total / safePageSize));
      const clampedPage = Math.min(safePage, totalPages);
      const start = (clampedPage - 1) * safePageSize;
      return {
        ok: true,
        total,
        page: clampedPage,
        pageSize: safePageSize,
        totalPages,
        counts,
        items: filtered.slice(start, start + safePageSize)
      };
    });
  }
  async function clearErrorLogs() {
    return state.transaction(ai => {
      ai.errorLogs = [];
      return { ok: true, cleared: true };
    });
  }
  // 管理员手动清理未被引用的压测/过期生图历史：保留所有在场/排队/轮转/待审引用的真人成片、近期刚完成的成片与活跃在途任务，不清空日志与配置。
  async function pruneUnreferenced({ minAgeMs = 120_000 } = {}) {
    const safeMinAgeMs = Math.max(0, Math.min(86_400_000, Math.trunc(Number(minAgeMs) || 0)));
    const referenced = (await referencedUrls().catch(() => null)) || new Set();
    return state.transaction(ai => {
      const now = clock();
      const entries = Object.entries(ai.jobs || {});
      const before = entries.length;
      let removed = 0;
      let keptReferenced = 0;
      let keptActive = 0;
      const toDelete = [];
      const affectedOwners = new Set();
      for (const [jobId, item] of entries) {
        if (!item) { toDelete.push(jobId); continue; }
        if (item.spriteUrl && referenced.has(item.spriteUrl)) {
          keptReferenced++;
          continue;
        }
        if (isActiveJob(item, now)) {
          keptActive++;
          continue;
        }
        if (item.status === 'queued' && now - (item.lastSeenAt || item.queuedAt || 0) <= QUEUE_STALE_MS) {
          keptActive++;
          continue;
        }
        if (item.status === 'ready') {
          const ts = item.completedAt || item.createdAt || 0;
          if (now - ts < safeMinAgeMs) {
            keptActive++;
            continue;
          }
          if (item.owner) affectedOwners.add(item.owner);
          toDelete.push(jobId);
          continue;
        }
        // 已结束 failed、过期 queued 或已超出活跃窗口的僵尸 running/unknown 全部安全回收
        toDelete.push(jobId);
      }
      if (affectedOwners.size > 0) {
        ai.guestReadyCounts ??= {};
        const readyByOwner = new Map();
        for (const item of Object.values(ai.jobs || {})) {
          if (item?.status === 'ready' && item.owner && affectedOwners.has(item.owner)) {
            readyByOwner.set(item.owner, (readyByOwner.get(item.owner) || 0) + 1);
          }
        }
        for (const [ownerId, cnt] of readyByOwner) {
          const prev = Math.max(0, Math.trunc(Number(ai.guestReadyCounts[ownerId]) || 0));
          if (cnt > prev) ai.guestReadyCounts[ownerId] = cnt;
        }
      }
      for (const jobId of toDelete) {
        delete ai.jobs[jobId];
        readyImageMetaCache.delete(jobId);
        deleteHotImage(jobId);
        removed++;
      }
      return {
        ok: true,
        before,
        removed,
        remaining: Object.keys(ai.jobs || {}).length,
        keptReferenced,
        keptActive
      };
    });
  }
  async function getMetrics() {
    return state.inspectCached(ai => {
      const now = clock();
      const snap = computeQueueSnapshot(ai, now, null);
      const next = queueInfo(ai, null, now, snap);
      const maxConcurrent = effectiveMaxConcurrent(ai);
      const effectiveConcurrent = snap.maxConcurrent;
      let runningCount = 0, unknownCount = 0, queuedTotal = 0, readyInTable = 0, failedInTable = 0;
      const fallbackSamples = [];
      for (const item of Object.values(ai.jobs || {})) {
        if (!item) continue;
        if (isActiveJob(item, now)) {
          if (item.status === 'unknown') unknownCount++;
          else runningCount++;
        } else if (item.status === 'queued') {
          queuedTotal++;
        } else if (item.status === 'ready') {
          readyInTable++;
          if (item.completedAt) {
            const started = startedAtOf(item) || item.createdAt || item.completedAt;
            const renderMs = Math.max(0, item.completedAt - started);
            const totalMs = Math.max(0, item.completedAt - (item.createdAt || started));
            if (renderMs > 0 && renderMs < 900_000) fallbackSamples.push({ at: item.completedAt, totalMs, renderMs });
          }
        } else if (item.status === 'failed') {
          failedInTable++;
        }
      }

      const rawMetrics = ai.metrics && typeof ai.metrics === 'object' ? ai.metrics : null;
      let ready = rawMetrics ? (rawMetrics.ready || 0) : readyInTable;
      let cutoutFallback = rawMetrics ? (rawMetrics.cutoutFallback || 0) : 0;
      let failedTechnical = rawMetrics ? (rawMetrics.failedTechnical || 0) : 0;
      let rejectedModeration = rawMetrics ? (rawMetrics.rejectedModeration || 0) : 0;
      let cancelled = rawMetrics ? (rawMetrics.cancelled || 0) : 0;
      let queueExpired = rawMetrics ? (rawMetrics.queueExpired || 0) : 0;
      if (!rawMetrics) {
        for (const item of Object.values(ai.jobs || {})) {
          if (!item) continue;
          if (item.status === 'ready' && item.cutoutFallback) cutoutFallback++;
          else if (item.status === 'failed') {
            if (item.phase === 'cancelled') cancelled++;
            else if (item.rejectedByModeration) rejectedModeration++;
            else if (item.phase === 'queue_expired') queueExpired++;
            else failedTechnical++;
          }
        }
      }

      const channelDenom = ready + failedTechnical;
      const overallDenom = ready + failedTechnical + rejectedModeration + queueExpired;
      const channelSuccessRate = channelDenom > 0 ? +((ready / channelDenom) * 100).toFixed(1) : null;
      const overallSuccessRate = overallDenom > 0 ? +((ready / overallDenom) * 100).toFixed(1) : null;

      const samples = rawMetrics?.recentDurationsMs?.length
        ? rawMetrics.recentDurationsMs
        : fallbackSamples.sort((a, b) => a.at - b.at).slice(-MAX_METRIC_DURATION_SAMPLES);
      const sortedRender = samples.map(s => s.renderMs).filter(v => v > 0).sort((a, b) => a - b);
      const sortedTotal = samples.map(s => s.totalMs).filter(v => v > 0).sort((a, b) => a - b);
      const pickPct = (arr, p) => (arr.length ? +(arr[Math.min(arr.length - 1, Math.floor((arr.length - 1) * p))] / 1000).toFixed(1) : null);
      const last1mCompleted = samples.filter(s => now - s.at <= 60_000).length;
      const last5mCompleted = samples.filter(s => now - s.at <= 300_000).length;

      const recent15m = { error: 0, throttle: 0, moderation: 0, fallback: 0 };
      for (const entry of Array.isArray(ai.errorLogs) ? ai.errorLogs : []) {
        if (entry && now - (entry.at || 0) <= 15 * 60_000 && entry.level in recent15m) {
          recent15m[entry.level]++;
        }
      }

      const throttledRecently = isRecentlyThrottled(ai, now);
      let health = 'healthy';
      if ((channelSuccessRate !== null && channelSuccessRate < 90) || recent15m.error >= 15) health = 'degraded';
      else if (throttledRecently || effectiveConcurrent < maxConcurrent) health = 'throttled';
      else if (next.totalQueued > 0 || snap.activeCount >= Math.max(1, Math.floor(effectiveConcurrent * 0.8))) health = 'busy';

      return {
        ok: true,
        serverTime: now,
        health,
        realtime: {
          activeCount: snap.activeCount,
          runningCount,
          unknownCount,
          effectiveConcurrent,
          maxConcurrent,
          sendSpacingMs: effectiveSpacing(ai),
          queuedCount: next.totalQueued,
          staleQueuedCount: Math.max(0, queuedTotal - next.totalQueued),
          estimatedWaitMs: next.estimatedWaitMs
        },
        cumulative: {
          ready,
          cutoutFallback,
          failedTechnical,
          rejectedModeration,
          cancelled,
          queueExpired,
          channelSuccessRate,
          overallSuccessRate,
          resetAt: rawMetrics?.resetAt || 0
        },
        throttling: {
          throttledRecently,
          throttleCount: ai.throttleCount || 0,
          lastThrottleAt: ai.lastThrottleAt || 0,
          rateLimitRequeues: ai.requeueStats?.rateLimit || 0,
          transportTimeoutRequeues: ai.requeueStats?.transportTimeout || 0,
          bothSignals: ai.requeueStats?.bothSignals || 0,
          timeoutContractions: ai.requeueStats?.timeoutContractions || 0,
          recent15m
        },
        latency: {
          sampleCount: sortedRender.length,
          renderP50Sec: pickPct(sortedRender, 0.50),
          renderP95Sec: pickPct(sortedRender, 0.95),
          totalP50Sec: pickPct(sortedTotal, 0.50),
          totalP95Sec: pickPct(sortedTotal, 0.95),
          throughputLast1m: last1mCompleted,
          throughputLast5mPerMin: +(last5mCompleted / 5).toFixed(1)
        },
        storage: {
          jobsInTable: Object.keys(ai.jobs || {}).length,
          maxJobs: MAX_IMAGE_JOBS,
          readyInTable,
          failedInTable,
          hotCacheEntries: hotImageByteCache.size,
          hotCacheKB: Math.round(hotImageCacheBytes / 1024)
        }
      };
    });
  }
  async function resetMetrics() {
    return state.transaction(ai => {
      const now = clock();
      ai.metrics = {
        ready: 0,
        cutoutFallback: 0,
        failedTechnical: 0,
        rejectedModeration: 0,
        cancelled: 0,
        queueExpired: 0,
        recentDurationsMs: [],
        resetAt: now
      };
      ai.throttleCount = 0;
      ai.lastThrottleAt = 0;
      ai.requeueStats = { rateLimit: 0, transportTimeout: 0, bothSignals: 0, timeoutContractions: 0 };
      return { ok: true, resetAt: now };
    });
  }
  return { configured: cloud.configured, create, advance, image, adminImage, listAudit, listErrorLogs, clearErrorLogs, pruneUnreferenced, getMetrics, resetMetrics, cancel, completeCutoutFallback, createCutoutFallback,
    async authorize(owner, avatar) {
      if (!avatar.useAiSprite) return;
      if (/^\/assets\/crowd\/ai_(?:0[1-9]|[1-3][0-9]|40)\.webp$/.test(avatar.aiSpriteUrl || '')) return;
      const id = /^\/functions\/v1\/app\/venue\/generated\/(img_[a-f0-9]{32})\.(?:png|jpg|webp)$/.exec(avatar.aiSpriteUrl || '')?.[1];
      const job = id ? await state.readJob(id, owner) : null;
      authorizeAiAvatar(job, owner, avatar);
    },
    read,
    active: owner => state.inspectCached(ai => {
      const job = Object.values(ai.jobs).find(value => value.owner === owner && ['running', 'unknown', 'queued'].includes(value.status));
      return job ? view(structuredClone(job), job.status === 'queued' ? queueInfo(ai, job, clock()) : null) : null;
    }),
    queueStatus: () => state.inspectCached(ai => {
      const now = clock();
      const maxConcurrent = effectiveMaxConcurrent(ai);
      const snap = computeQueueSnapshot(ai, now, null);
      const next = queueInfo(ai, null, now, snap);
      return { ok: true, busy: snap.activeCount >= snap.maxConcurrent, activeCount: snap.activeCount, maxConcurrent, effectiveConcurrent: snap.maxConcurrent,
        throttleCount: ai.throttleCount || 0, throttledRecently: isRecentlyThrottled(ai, now),
        requeueStats: {
          rateLimit: ai.requeueStats?.rateLimit || 0,
          transportTimeout: ai.requeueStats?.transportTimeout || 0,
          bothSignals: ai.requeueStats?.bothSignals || 0,
          timeoutContractions: ai.requeueStats?.timeoutContractions || 0
        },
        cutoutFallbackEnabled: isCutoutFallbackEnabled(ai),
        maxImagesPerGuest: effectiveMaxImagesPerGuest(ai),
        queuedCount: next.totalQueued,
        estimatedWaitMs: next.estimatedWaitMs, sendSpacingMs: effectiveSpacing(ai),
        casMetrics: state.getCasMetrics() };
    }),
    // 管理端动态调整：全局并发上限、相邻指令下发间隔、Plan C 限流抠图兜底开关，以及单人生图上限（-1 无限）。
    setMaxConcurrent: async (value, sendSpacingMs, cutoutFallbackEnabled, maxImagesPerGuest) => {
      let cap = null;
      if (value !== undefined && value !== null) {
        cap = Math.trunc(Number(value));
        if (!Number.isFinite(cap) || cap < MIN_MAX_CONCURRENT_JOBS || cap > MAX_MAX_CONCURRENT_JOBS) {
          throw new VenueError('invalid_input', 400);
        }
      }
      let spacing = null;
      if (sendSpacingMs !== undefined && sendSpacingMs !== null) {
        spacing = Math.trunc(Number(sendSpacingMs));
        if (!Number.isFinite(spacing) || spacing < MIN_SEND_SPACING_LIMIT_MS || spacing > MAX_SEND_SPACING_LIMIT_MS) {
          throw new VenueError('invalid_input', 400);
        }
      }
      let fallbackToggle = null;
      if (cutoutFallbackEnabled !== undefined && cutoutFallbackEnabled !== null) {
        if (typeof cutoutFallbackEnabled !== 'boolean') throw new VenueError('invalid_input', 400);
        fallbackToggle = cutoutFallbackEnabled;
      }
      let guestLimit = null;
      if (maxImagesPerGuest !== undefined && maxImagesPerGuest !== null) {
        guestLimit = Math.trunc(Number(maxImagesPerGuest));
        if (!Number.isFinite(guestLimit) || (guestLimit !== -1 && (guestLimit < 0 || guestLimit > MAX_IMAGES_PER_GUEST_LIMIT))) {
          throw new VenueError('invalid_input', 400);
        }
      }
      if (cap === null && spacing === null && fallbackToggle === null && guestLimit === null) {
        throw new VenueError('invalid_input', 400);
      }
      return state.transaction(ai => {
        const now = clock();
        if (cap !== null) {
          ai.maxConcurrent = cap;
          // 导播台显式调整并发上限时立即按新上限生效，并清空超时滑动窗；若上游后续触发限流仍由 AIMD 自动收缩保位。
          ai.adaptiveLimit = cap;
          ai.recentTimeouts = [];
        }
        if (spacing !== null) ai.sendSpacingMs = spacing;
        if (fallbackToggle !== null) ai.cutoutFallbackEnabled = fallbackToggle;
        if (guestLimit !== null) ai.maxImagesPerGuest = guestLimit;
        const activeCount = activeCountOf(ai, now);
        const currentCap = effectiveMaxConcurrent(ai);
        const effectiveConcurrent = adaptiveLimit(ai, now);
        return { ok: true, busy: activeCount >= effectiveConcurrent, activeCount, maxConcurrent: currentCap, effectiveConcurrent,
          sendSpacingMs: effectiveSpacing(ai), cutoutFallbackEnabled: isCutoutFallbackEnabled(ai),
          maxImagesPerGuest: effectiveMaxImagesPerGuest(ai) };
      });
    } };
}
