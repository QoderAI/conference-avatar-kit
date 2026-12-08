// 网关 429 退避策略：优先遵循 Retry-After，其次遵循有效的 RateLimit-Reset，
// 无响应头时使用有上限的指数退避，并统一追加随机抖动防止整点惊群。

const BUSINESS_429_CODES = new Set([
  'image_busy',
  'image_queue_full',
  'image_history_full',
  'image_guest_quota'
]);

export function isGatewayRateLimit429(res, data = null) {
  if (res?.status !== 429) return false;
  const code = data?.code;
  if (!code) return true;
  return !BUSINESS_429_CODES.has(code);
}

export function computeGatewayRateLimitDelayMs(res, attempt = 0, {
  nowMs = Date.now(),
  random = Math.random,
  minDelayMs = 1500,
  maxHeaderDelayMs = 65000,
  baseBackoffMs = 4000,
  maxBackoffMs = 30000,
  jitterMaxMs = 1500
} = {}) {
  const r = Number(random());
  const clampedRand = Number.isFinite(r) ? Math.max(0, Math.min(0.999999, r)) : 0;
  const jitter = Math.floor(clampedRand * Math.max(0, jitterMaxMs));
  const headers = res?.headers;
  const getHeader = (name) => {
    if (!headers) return null;
    if (typeof headers.get === 'function') return headers.get(name);
    const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? headers[key] : null;
  };

  // 1) 优先 Retry-After（支持秒数或 HTTP 日期）
  const retryAfterRaw = getHeader('retry-after');
  if (retryAfterRaw != null && String(retryAfterRaw).trim() !== '') {
    const trimmed = String(retryAfterRaw).trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const sec = Number(trimmed);
      if (Number.isFinite(sec) && sec >= 0) {
        return Math.max(minDelayMs, Math.min(maxHeaderDelayMs, Math.ceil(sec * 1000))) + jitter;
      }
    } else {
      const targetMs = Date.parse(trimmed);
      if (Number.isFinite(targetMs)) {
        const delta = targetMs - nowMs;
        if (delta >= 0) {
          return Math.max(minDelayMs, Math.min(maxHeaderDelayMs, Math.ceil(delta))) + jitter;
        }
      }
    }
  }

  // 2) 其次 RateLimit-Reset / X-RateLimit-Reset（支持 Kong 剩余秒数 0..60 或 Unix 秒时间戳）
  const resetRaw = getHeader('ratelimit-reset') ?? getHeader('x-ratelimit-reset');
  if (resetRaw != null && String(resetRaw).trim() !== '') {
    const num = Number(String(resetRaw).trim());
    if (Number.isFinite(num) && num >= 0) {
      const deltaMs = num > 1_000_000_000 ? (num * 1000 - nowMs) : (num * 1000);
      if (deltaMs >= 0 && deltaMs <= maxHeaderDelayMs) {
        return Math.max(minDelayMs, Math.ceil(deltaMs)) + jitter;
      }
    }
  }

  // 3) 无有效限流头时采用有上限的指数退避 + 抖动
  const exp = Math.min(maxBackoffMs, baseBackoffMs * Math.pow(2, Math.max(0, Math.min(6, attempt))));
  return Math.max(minDelayMs, Math.round(exp)) + jitter;
}
