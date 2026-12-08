// 保留原版 UI，仅适配 Site API、可信设备会话和可恢复事件传输。
const base = '/functions/v1/app/venue';
const nativeFetch = window.fetch.bind(window);
const NativeEventSource = window.EventSource;
let snapshotCursor = 0;
const sources = new Set();
function apiUrl(value) {
  const url = new URL(typeof value === 'string' ? value : value.url, location.href);
  if (url.origin === location.origin && url.pathname.startsWith('/api/')) url.pathname = base + url.pathname.slice(4);
  return url;
}
window.fetch = async (input, init) => {
  const url = apiUrl(input);
  const response = await nativeFetch(input instanceof Request ? new Request(url, input) : url, init);
  if (url.pathname === base + '/state' && response.ok) {
    const snapshot = await response.clone().json();
    snapshotCursor = snapshot.cursor || 0;
  }
  return response;
};
class SiteEvents extends EventTarget {
  constructor(url) {
    super();
    if (!String(url).startsWith('/api/')) return new NativeEventSource(url);
    this.cursor = snapshotCursor;
    // 云端批次直接携带会场计数，消费者无需逐事件重拉完整状态。
    this.providesVenueUpdates = true;
    this.closed = false;
    this.busy = false;
    this.timer = null;
    sources.add(this);
    this.poll();
  }
  emit(type, data) { this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) })); }
  async poll() {
    if (this.closed || this.busy || document.hidden) return;
    this.busy = true;
    this.controller = new AbortController();
    const deadline = setTimeout(() => this.controller.abort(), 12000);
    let rateLimited = false;
    try {
      const response = await nativeFetch(`${base}/events?after=${this.cursor}`, { signal: this.controller.signal });
      if (response.status === 429) { rateLimited = true; throw Error('事件同步繁忙'); }
      if (!response.ok) throw Error('事件同步暂不可用');
      const batch = await response.json();
      if (this.closed || document.hidden) return;
      if (batch.reset) {
        this.emit('rehearsal_synced', { participants: batch.reset.participants, venue: batch.reset.venue, isCursorReset: true });
        this.emit('sound_updated', batch.reset.sound);
      }
      for (const event of batch.events) this.emit(event.type, event.data);
      if (batch.venue) this.emit('venue_updated', batch.venue);
      this.cursor = batch.cursor;
    } catch (error) {
      if (error.name !== 'AbortError') this.dispatchEvent(new Event('error'));
    } finally {
      clearTimeout(deadline);
      this.busy = false;
      // 大屏端（全场仅 1~3 块）使用 1.0~1.4s 快速轮询，保证观众手机点动作后 1 秒内大屏响应，同时不增加手机端 QPS
      const delay = rateLimited ? 2500 + Math.floor(Math.random() * 1000) : 1000 + Math.floor(Math.random() * 400);
      if (!this.closed && !document.hidden) this.timer = setTimeout(() => this.poll(), delay);
    }
  }
  close() { this.closed = true; clearTimeout(this.timer); this.controller?.abort(); sources.delete(this); }
}
window.EventSource = SiteEvents;
document.addEventListener('visibilitychange', () => {
  for (const source of sources) {
    clearTimeout(source.timer);
    if (document.hidden) source.controller?.abort();
    else source.poll();
  }
});
window.addEventListener('pagehide', () => { for (const source of [...sources]) source.close(); });
// 异步拉取可信会话并带 4 秒超时，绝不使用顶层 await 阻塞父模块（同时兼容旧版 iOS/安卓 WebView 语法解析）。
window.__qoderxSessionReady = (async () => {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const deadline = controller ? setTimeout(() => controller.abort(), 4000) : null;
  try {
    const response = await nativeFetch(base + '/session', controller ? { signal: controller.signal } : undefined);
    if (response.ok) {
      const session = await response.json();
      if (session && session.guestId) {
        window.__qoderxSessionGuestId = session.guestId;
        try { localStorage.setItem('ai_coding_mvp_guest_id_v1', session.guestId); } catch {}
        try { sessionStorage.setItem('ai_coding_mvp_guest_id_v1', session.guestId); } catch {}
        return session.guestId;
      }
    }
  } catch { /* 静态装扮仍可展示，提交错误由原版表单处理。 */ }
  finally {
    if (deadline !== null) clearTimeout(deadline);
  }
  return '';
})();
