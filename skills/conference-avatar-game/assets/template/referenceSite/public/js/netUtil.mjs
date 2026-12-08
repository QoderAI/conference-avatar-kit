// 兼容旧版 WebView（钉钉内置浏览器、鸿蒙浏览器、旧 X5 内核等）的网络工具。
// AbortSignal.timeout 需要 Chrome 103 / Safari 16 以上；缺失时直接调用会抛 TypeError，请求根本发不出去。
export function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
  if (typeof AbortController === 'undefined') return undefined;
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}
