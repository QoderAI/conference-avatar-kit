import { createDatabaseClient, createSiteContext, requireUser, errorResponse } from './_qoder/backend.mjs';
import { trustedProjectOwnerId, cloudAgentsOrigin } from './config.mjs';
import { storage } from './_qoder/storage.mjs';
import { venueApplication } from './venue/routes.mjs';
import { adminKeyVerifier } from './venue/adminVerifier.mjs';
import { createModeration } from './venue/moderation.mjs';

// 仅缺少登录可匿名读取；格式错误或过期的网关身份继续拒绝。
function getCurrentUser(context: Parameters<typeof requireUser>[0]) {
  try { return requireUser(context); }
  catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'login_required') return null;
    throw error;
  }
}

const venue = venueApplication({
  db: createDatabaseClient(),
  storage,
  owner: trustedProjectOwnerId,
  getCurrentUser,
  adminVerifier: adminKeyVerifier,
  adminKey: Deno.env.get('ADMIN_ACCESS_KEY') || undefined,
  imageCloudOptions: { origin: cloudAgentsOrigin, getToken: () => Deno.env.get('QODER_PAT') || '' },
  moderation: createModeration({ env: name => Deno.env.get(name) })
});

function captureRawPublicOrigin(request: Request): string {
  const configured = Deno.env.get('PUBLIC_ORIGIN') || '';
  if (configured) return configured;
  const xOrigin = request.headers.get('x-qsites-origin');
  if (xOrigin && /^https?:\/\/[^/]+$/i.test(xOrigin)) return xOrigin;
  const xHost = request.headers.get('x-forwarded-host');
  if (xHost) {
    const proto = request.headers.get('x-forwarded-proto') || 'https';
    return `${proto}://${xHost.split(',')[0].trim()}`;
  }
  return '';
}

Deno.serve(async request => {
  let context;
  try {
    const capturedOrigin = captureRawPublicOrigin(request);
    // 匿名入场依赖应用 Cookie；保留应用凭据，平台凭据仍由 SDK 过滤。
    context = createSiteContext(request, { forwardApplicationCredentials: true });
    if (/\/(?:app|app-d[0-9a-f]{32})\/venue(?:\/|$)/.test(new URL(request.url).pathname)) {
      return await venue(context, { publicOrigin: capturedOrigin });
    }
    return Response.json({ ok: false, code: 'not_found', error: '接口不存在' }, { status: 404, headers: { 'cache-control': 'no-store' } });
  }
  catch (error) { return errorResponse(error, context?.requestId); }
});
// 平台注入 _qoder/backend.mjs；本地测试入口不打包。
