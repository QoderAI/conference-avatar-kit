// 通用昵称内容安全 Webhook 适配层：仅从环境变量读取外部审核地址与密钥，未配置时默认放行，文本与凭据均不写日志。
const CACHE_MS = 10 * 60 * 1000;
const MAX_CACHE = 500;

export function createModeration({ env = () => '', request = fetch, clock = Date.now, timeoutMs = 900, scene = 'nickname_detection' } = {}) {
  const read = name => { try { return String(env(name) || '').trim(); } catch { return ''; } };
  const endpoint = () => read('MODERATION_WEBHOOK_URL');
  const apiKey = () => read('MODERATION_API_KEY');
  const cache = new Map();

  async function call(bodyObj, includeAuth = true) {
    const url = endpoint();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers = { 'content-type': 'application/json' };
    if (includeAuth && apiKey()) headers.authorization = `Bearer ${apiKey()}`;
    try {
      const response = await request(url, {
        method: 'POST',
        signal: controller.signal,
        headers,
        body: JSON.stringify(bodyObj)
      });
      return { status: response.status, payload: await response.json().catch(() => null) };
    } finally {
      clearTimeout(timer);
    }
  }

  // 通用响应约定：{ decision: 'pass' | 'reject', reason?: string } 或 { ok: true, allowed: boolean, reason?: string }
  function verdict(payload) {
    if (!payload || typeof payload !== 'object') return { decision: 'uncertain', reason: 'bad_response' };
    if (payload.decision === 'pass') return { decision: 'pass' };
    if (payload.decision === 'reject') return { decision: 'reject', reason: String(payload.reason || 'rejected') };
    if (payload.ok === true && typeof payload.allowed === 'boolean') {
      return payload.allowed ? { decision: 'pass' } : { decision: 'reject', reason: String(payload.reason || 'rejected') };
    }
    return { decision: 'uncertain', reason: String(payload.code || 'bad_response') };
  }

  async function check(text, { scene: checkScene = scene } = {}) {
    if (!endpoint()) return { decision: 'pass', skipped: 'unconfigured' };
    const displayText = String(text || '').trim();
    if (!displayText) return { decision: 'pass', skipped: 'empty' };
    const hit = cache.get(displayText);
    if (hit && hit.expiresAt > clock()) return hit.value;
    try {
      const result = verdict((await call({ text: displayText, scene: checkScene }, true)).payload);
      if (result.decision !== 'uncertain') {
        if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
        cache.set(displayText, { value: result, expiresAt: clock() + CACHE_MS });
      }
      return result;
    } catch (error) {
      return { decision: 'uncertain', reason: error?.name === 'AbortError' ? 'timeout' : 'transport' };
    }
  }

  // 仅在拥有者诊断时调用：不携带真实密钥，仅确认外部审核网关可达性。
  async function probe() {
    if (!endpoint()) return { configured: false, reachable: null, error: 'unconfigured' };
    const began = clock();
    try {
      const { status, payload } = await call({ text: 'probe', scene, probe: true }, false);
      return {
        configured: true,
        reachable: true,
        status,
        code: payload?.code ?? null,
        latencyMs: clock() - began
      };
    } catch (error) {
      return {
        configured: true,
        reachable: false,
        error: error?.name === 'AbortError' ? 'timeout' : 'transport',
        latencyMs: clock() - began
      };
    }
  }

  return { check, probe, configured: () => Boolean(endpoint()) };
}

export const disabledModeration = {
  check: async () => ({ decision: 'pass', skipped: 'unconfigured' }),
  probe: async () => ({ configured: false, reachable: null, error: 'unconfigured' }),
  configured: () => false
};
