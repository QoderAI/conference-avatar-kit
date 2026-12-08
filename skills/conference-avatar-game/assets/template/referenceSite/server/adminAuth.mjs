// 管理员身份鉴权模块（严格隔离用户侧与管理员侧；同时兼容本地口令 Cookie 与 Qoder Sites 云端 Owner 身份头）

import crypto from 'node:crypto';

const COOKIE_NAME = 'mvp_admin_session';
const SESSION_TTL_MS = 12 * 3600 * 1000;

export class AdminAuthManager {
  constructor({
    // 无默认口令：未配置时使用进程内随机口令，等同于禁用口令登录。
    passcode = process.env.ADMIN_PASSCODE || crypto.randomBytes(24).toString('hex'),
    expectedOwnerId = process.env.SITE_OWNER_USER_ID || '',
    trustGatewayHeader = process.env.TRUST_GATEWAY_HEADER === '1'
  } = {}) {
    this.passcode = String(passcode);
    this.trustGatewayHeader = Boolean(trustGatewayHeader);
    this.failures = [];
    this.expectedOwnerId = String(expectedOwnerId).trim();
    this.sessions = new Map(); // tokenHash -> expiresAt
  }

  #hashToken(token) {
    return crypto.createHash('sha256').update(String(token)).digest('hex');
  }

  #parseCookies(cookieHeader = '') {
    const out = {};
    for (const pair of String(cookieHeader).split(';')) {
      const idx = pair.indexOf('=');
      if (idx === -1) continue;
      const k = pair.slice(0, idx).trim();
      const v = pair.slice(idx + 1).trim();
      if (k) out[k] = decodeURIComponent(v);
    }
    return out;
  }

  // 检查是否具备管理员权限（支持云端 Gateway 注入的 x-qoder-user-context 或本地 HttpOnly Session Cookie）
  isAuthorized(req) {
    // 1. Qoder Sites 云端部署模式：校验网关注入的真实登录用户是否为 Site Owner
    const rawUserCtx = req.headers['x-qoder-user-context'];
    if (this.trustGatewayHeader && this.expectedOwnerId && typeof rawUserCtx === 'string') {
      try {
        const parsed = JSON.parse(Buffer.from(rawUserCtx, 'base64url').toString('utf8'));
        if (parsed?.user_id && parsed.user_id === this.expectedOwnerId) {
          return true;
        }
      } catch {
        // 忽略格式非法的上下文头
      }
    }

    // 2. Localhost MVP 口令会话 Cookie 校验
    const cookies = this.#parseCookies(req.headers.cookie);
    const token = cookies[COOKIE_NAME];
    if (!token) return false;
    const hash = this.#hashToken(token);
    const exp = this.sessions.get(hash);
    if (!exp || Date.now() > exp) {
      this.sessions.delete(hash);
      return false;
    }
    return true;
  }

  requireAdmin(req) {
    if (!this.isAuthorized(req)) {
      const err = new Error('需要管理员权限，请先在 /admin 完成管理员登录');
      err.code = 'admin_auth_required';
      err.status = 401;
      throw err;
    }
  }

  login(inputPasscode) {
    const nowTs = Date.now();
    this.failures = this.failures.filter((at) => at > nowTs - 60_000);
    if (this.failures.length >= 5) {
      const err = new Error('验证尝试过于频繁，请 1 分钟后再试');
      err.code = 'admin_rate_limited';
      err.status = 429;
      throw err;
    }
    const candidate = String(inputPasscode || '');
    const a = Buffer.from(candidate, 'utf8');
    const b = Buffer.from(this.passcode, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      this.failures.push(nowTs);
      const err = new Error('管理员口令不正确');
      err.code = 'invalid_admin_passcode';
      err.status = 401;
      throw err;
    }

    // 清理过期会话
    const now = Date.now();
    for (const [k, exp] of this.sessions.entries()) {
      if (now > exp) this.sessions.delete(k);
    }

    const rawToken = crypto.randomBytes(24).toString('base64url');
    this.sessions.set(this.#hashToken(rawToken), now + SESSION_TTL_MS);
    const maxAge = Math.floor(SESSION_TTL_MS / 1000);
    return `${COOKIE_NAME}=${encodeURIComponent(rawToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
  }

  logout(req) {
    const cookies = this.#parseCookies(req.headers.cookie);
    const token = cookies[COOKIE_NAME];
    if (token) {
      this.sessions.delete(this.#hashToken(token));
    }
    return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
  }
}
