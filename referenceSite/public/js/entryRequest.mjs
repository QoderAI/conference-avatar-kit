// 只有服务端明确返回零提交的 CAS 冲突或网关瞬时 429 限流时才携带原幂等 requestId 重试一次；网络未知结果保留给快照恢复。
export async function requestEntry(payload, { request = fetch, pause = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const body = JSON.stringify(payload);
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await request('/api/enter', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    const data = await response.json().catch(() => ({}));
    if (attempt === 0 && response.status === 409 && data.code === 'write_conflict') {
      await pause(250 + Math.random() * 250);
      continue;
    }
    if (attempt === 0 && response.status === 429) {
      await pause(1100 + Math.random() * 900);
      continue;
    }
    if (response.status === 429 && !data.error) {
      return { response, data: { ok: false, code: 'rate_limited', error: '现场同时登场人数较多，请稍候 2 秒再点一次。' } };
    }
    return { response, data };
  }
}
