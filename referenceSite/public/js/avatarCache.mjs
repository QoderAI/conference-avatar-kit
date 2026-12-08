// 页面级图片缓存：当前可见图片不可被彼此淘汰；并发、条数和字节量均有上限（单图压缩至 ~18KB 后支持 8 路并发秒开）。
export function createAvatarCache(load, { maxEntries = 128, maxBytes = 80 * 1024 * 1024, concurrency = 8, clock = Date.now, onReady = null } = {}) {
  const entries = new Map(), owners = new Map();
  let bytes = 0, active = 0, tick = 0;
  const pinned = key => [...owners.values()].some(keys => keys.has(key));
  function remove(key) { const entry = entries.get(key); if (entry?.value) bytes -= entry.bytes; entries.delete(key); }
  function evict() {
    const candidates = [...entries].filter(([key, entry]) => !pinned(key) && entry.status !== 'loading').sort((a, b) => a[1].used - b[1].used);
    if (!candidates.length) return false;
    remove(candidates[0][0]); return true;
  }
  function drain() {
    for (const [key, entry] of entries) {
      if (active >= concurrency) break;
      if (entry.status !== 'queued') continue;
      entry.status = 'loading'; active++;
      Promise.resolve().then(() => load(key)).then(value => {
        const size = value.width * value.height * 4;
        while (bytes + size > maxBytes && evict()) {}
        if (size > maxBytes || bytes + size > maxBytes) throw Error('avatar_cache_budget');
        entry.value = value; entry.bytes = size; entry.status = 'ready'; bytes += size;
        if (onReady) { try { onReady(key, value); } catch {} }
      }).catch(() => { entry.status = 'failed'; entry.retryAt = clock() + 30000; }).finally(() => { active--; drain(); });
    }
  }
  return {
    retain(owner, urls) { owners.set(owner, new Set(urls.filter(Boolean).slice(0, maxEntries))); },
    release(owner) { owners.delete(owner); },
    status(key) { return entries.get(key)?.status || 'idle'; },
    get(key) {
      let entry = entries.get(key);
      if (entry?.status === 'failed' && clock() >= entry.retryAt) { remove(key); entry = null; }
      if (!entry) {
        while (entries.size >= maxEntries && evict()) {}
        if (entries.size >= maxEntries) return null;
        entry = { status: 'queued', used: ++tick, bytes: 0 }; entries.set(key, entry); drain();
      }
      entry.used = ++tick;
      return entry.status === 'ready' ? entry.value : null;
    }
  };
}
