// Localhost MVP HTTP + SSE 服务入口（免登录扫码即玩、2 分钟场景轮播、现场音效/BGM 热插拔、QCA ImageGen 与管理端鉴权隔离）

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VenueStore } from './store.mjs';
import { renderQrSvg } from './qrcode.mjs';
import { AdminAuthManager } from './adminAuth.mjs';
import { QcaImageGenService } from './qcaImageGen.mjs';
import { createRandomAvatar } from '../public/js/catalog.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const DATA_DIR = path.resolve(__dirname, '../data');
const DATA_PATH = path.join(DATA_DIR, 'venue-state.json');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4'
};

const AUDIO_MIME_TO_EXT = {
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a'
};

function detectLanIp() {
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const iface of list || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return '127.0.0.1';
}

function readJsonBody(req, maxBytes = 18 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('请求体超出上限'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('JSON 格式错误'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

export function createMvpServer({
  persistPath = DATA_PATH,
  seedInitialCrowd = true,
  adminPasscode = process.env.ADMIN_PASSCODE || undefined,
  qcaOptions = {}
} = {}) {
  const dataDir = persistPath ? path.dirname(persistPath) : path.join(os.tmpdir(), 'mvp-qca-data');
  const audioDir = path.join(dataDir, 'audio');
  fs.mkdirSync(audioDir, { recursive: true });

  const store = new VenueStore({ persistPath });
  const adminAuth = new AdminAuthManager(adminPasscode ? { passcode: adminPasscode } : {});
  const qcaService = new QcaImageGenService({ dataDir, ...qcaOptions });

  if (seedInitialCrowd && store.getActiveParticipants().length === 0) {
    store.seedRehearsalCrowd(76);
  }

  const sseClients = new Set();
  const broadcast = (event, payload) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  store.subscribe((event, payload) => broadcast(event, payload));

  const sweepTimer = setInterval(() => store.pruneExpired({ commitQueue: true }), 1000);
  sweepTimer.unref();

  const lanIp = detectLanIp();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1:4188'}`);
      const pathname = url.pathname;

      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive'
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ serverTime: Date.now() })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        const guestId = url.searchParams.get('guestId');
        const port = server.address()?.port || 4188;
        const snapshot = store.getSnapshot(guestId);
        snapshot.aiEnabled = qcaService.isConfigured();
        snapshot.joinUrls = {
          localhost: `http://127.0.0.1:${port}/join`,
          lan: `http://${lanIp}:${port}/join`
        };
        return sendJson(res, 200, snapshot);
      }

      if (req.method === 'GET' && pathname === '/favicon.ico') {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'max-age=3600' });
        res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="4" fill="#fde047"/><rect x="4" y="5" width="8" height="2" fill="#111827"/><rect x="3" y="10" width="6" height="3" fill="#f97316"/></svg>');
        return;
      }

      if (req.method === 'GET' && pathname === '/api/qrcode.svg') {
        const port = server.address()?.port || 4188;
        const target = url.searchParams.get('text') || `http://${lanIp}:${port}/join`;
        const svg = renderQrSvg(target);
        res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(svg);
        return;
      }

      // 服务外部热插拔音频文件（入场音效 / 气泡音 / 大会 BGM）
      const audioMatch = pathname.match(/^\/api\/audio\/([a-zA-Z0-9_-]+\.(?:mp3|wav|ogg|m4a))$/);
      if (req.method === 'GET' && audioMatch) {
        const filePath = path.join(audioDir, audioMatch[1]);
        if (!fs.existsSync(filePath)) {
          res.writeHead(404);
          res.end('Audio not found');
          return;
        }
        const ext = path.extname(filePath);
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'audio/mpeg',
          'Cache-Control': 'public, max-age=600'
        });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      // ================= 用户侧免登录 API (/join 与 /screen) =================
      if (req.method === 'POST' && pathname === '/api/enter') {
        const body = await readJsonBody(req);
        const { isSimulatedReal: _ignored, ...safeBody } = body;
        const result = store.enter(safeBody);
        return sendJson(res, 200, {
          ok: true,
          ...result,
          guest: store.getGuestStatus(body.guestId),
          venue: store.getSnapshot().venue
        });
      }

      if (req.method === 'POST' && pathname === '/api/action') {
        const body = await readJsonBody(req);
        const action = store.triggerAction(body);
        return sendJson(res, 200, { ok: true, action });
      }

      if (req.method === 'POST' && pathname === '/api/move') {
        const body = await readJsonBody(req);
        const move = store.moveParticipant(body);
        return sendJson(res, 200, { ok: true, move });
      }

      if (req.method === 'POST' && pathname === '/api/leave') {
        const body = await readJsonBody(req);
        const out = store.leave(body);
        return sendJson(res, 200, { ok: true, ...out, guest: store.getGuestStatus(body.guestId) });
      }

      if (req.method === 'POST' && pathname === '/api/queue/advance') {
        const advanced = store.advanceQueueAndLeases();
        return sendJson(res, 200, { ok: true, advanced, venue: store.getSnapshot().venue });
      }

      if (req.method === 'POST' && pathname === '/api/queue/poll') {
        const body = await readJsonBody(req);
        store.advanceQueueAndLeases();
        const guest = store.getGuestStatus(body.guestId);
        return sendJson(res, 200, {
          ok: true,
          queued: Boolean(guest?.queue),
          entry: guest?.activeEntry || null,
          queue: guest?.queue || null,
          guest,
          venue: store.getSnapshot().venue
        });
      }

      if (req.method === 'POST' && pathname === '/api/queue/cancel') {
        const body = await readJsonBody(req);
        const cancelled = store.cancelQueue(body.guestId);
        return sendJson(res, 200, { ok: true, cancelled, guest: store.getGuestStatus(body.guestId), venue: store.getSnapshot().venue });
      }

      if (req.method === 'POST' && pathname === '/api/ai-avatar/jobs') {
        const body = await readJsonBody(req);
        const job = qcaService.createJob(body);
        return sendJson(res, 202, { ok: true, job });
      }

      const jobMatch = pathname.match(/^\/api\/ai-avatar\/jobs\/(img_[a-zA-Z0-9_]+)$/);
      if (req.method === 'GET' && jobMatch) {
        const guestId = url.searchParams.get('guestId');
        const job = qcaService.getPublicJob(jobMatch[1], guestId);
        if (!job) return sendJson(res, 404, { ok: false, error: '未找到对应的生图任务' });
        return sendJson(res, 200, { ok: true, job });
      }

      const genMatch = pathname.match(/^\/api\/generated\/(img_[a-zA-Z0-9_]+\.(?:png|webp|jpg))$/);
      if (req.method === 'GET' && genMatch) {
        const imgPath = path.join(qcaService.generatedDir, genMatch[1]);
        if (!fs.existsSync(imgPath)) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const ext = path.extname(imgPath);
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'image/png',
          'Cache-Control': 'public, max-age=3600'
        });
        fs.createReadStream(imgPath).pipe(res);
        return;
      }

      // ================= 管理员侧 API（全部强制鉴权隔离） =================
      if (req.method === 'GET' && pathname === '/api/admin/session') {
        return sendJson(res, 200, { ok: true, authenticated: adminAuth.isAuthorized(req) });
      }

      if (req.method === 'POST' && pathname === '/api/admin/login') {
        const body = await readJsonBody(req);
        const cookie = adminAuth.login(body.passcode);
        return sendJson(res, 200, { ok: true, authenticated: true }, { 'Set-Cookie': cookie });
      }

      if (req.method === 'POST' && pathname === '/api/admin/logout') {
        const cookie = adminAuth.logout(req);
        return sendJson(res, 200, { ok: true, authenticated: false }, { 'Set-Cookie': cookie });
      }

      if (pathname.startsWith('/api/admin/')) {
        adminAuth.requireAdmin(req);
      }

      if (req.method === 'POST' && pathname === '/api/admin/settings') {
        const body = await readJsonBody(req);
        const venue = store.updateVenueSettings(body);
        return sendJson(res, 200, { ok: true, venue, sound: store.getSnapshot().sound });
      }

      if (req.method === 'POST' && pathname === '/api/admin/sound') {
        const body = await readJsonBody(req);
        const sound = store.updateSoundConfig(body);
        return sendJson(res, 200, { ok: true, sound });
      }

      if (req.method === 'POST' && pathname === '/api/admin/audio-upload') {
        const body = await readJsonBody(req);
        const slot = String(body.slot || '');
        if (!['spawn', 'bubble', 'bgm', 'easter'].includes(slot)) {
          return sendJson(res, 400, { ok: false, error: '不支持的音频槽位' });
        }
        if (body.clear) {
          const sound = store.updateSoundConfig({ customFiles: { [slot]: null } });
          return sendJson(res, 200, { ok: true, sound });
        }
        const match = String(body.dataUrl || '').match(/^data:(audio\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/);
        if (!match) {
          return sendJson(res, 400, { ok: false, error: '请上传 MP3 / WAV / OGG / M4A 格式音频文件' });
        }
        const ext = AUDIO_MIME_TO_EXT[match[1].toLowerCase()] || '.mp3';
        const fileName = `${slot}_${Date.now()}${ext}`;
        fs.writeFileSync(path.join(audioDir, fileName), Buffer.from(match[2], 'base64'));
        const sound = store.updateSoundConfig({
          customFiles: { [slot]: `/api/audio/${fileName}` },
          ...(slot === 'bgm' ? { bgmEnabled: true } : {})
        });
        return sendJson(res, 200, { ok: true, sound });
      }

      if (req.method === 'POST' && pathname === '/api/admin/rehearsal') {
        const body = await readJsonBody(req);
        const venue = body.clear
          ? store.clearRehearsalCrowd()
          : store.seedRehearsalCrowd(body.count ?? (body.mode === 'ai' ? 40 : 80), {
              mode: body.mode === 'ai' ? 'ai' : 'preset'
            });
        return sendJson(res, 200, { ok: true, venue });
      }

      if (req.method === 'POST' && pathname === '/api/admin/party-wave') {
        broadcast('party_wave', { timestamp: Date.now() });
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/admin/meteor-easter') {
        broadcast('meteor_easter', { timestamp: Date.now() });
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/admin/simulate-burst') {
        const body = await readJsonBody(req);
        const count = Math.max(1, Math.min(8, Number(body.count) || 4));
        const demoNames = ['极客阿泽', '像素旅人', '云端架构师', 'AI魔术师', '开源探索者', '全栈小葵'];
        const created = [];
        for (let i = 0; i < count; i++) {
          const seed = Date.now() + i * 17;
          const nickname = demoNames[(seed + i) % demoNames.length] + String((seed % 90) + 10);
          const avatar = createRandomAvatar(seed);
          if (i === 0) {
            avatar.face = 'face-qoduck';
            avatar.accessories = ['acc-01', 'acc-08'];
          }
          const { entry } = store.enter({
            guestId: `sim_guest_${seed}_${i}`,
            nickname,
            avatar,
            requestId: `sim_req_${seed}_${i}`,
            isSimulatedReal: true
          });
          created.push(entry);
        }
        return sendJson(res, 200, { ok: true, created });
      }

      if (req.method === 'POST' && pathname === '/api/admin/remove') {
        const body = await readJsonBody(req);
        const removed = store.removeParticipant(body.entryId);
        return sendJson(res, 200, { ok: true, removed });
      }

      if (req.method === 'POST' && pathname === '/api/admin/ai-review') {
        const body = await readJsonBody(req);
        const entry = store.reviewAiParticipant({ entryId: body.entryId, reviewId: body.reviewId, decision: body.decision });
        return sendJson(res, 200, { ok: Boolean(entry), entry });
      }

      let relPath = pathname;
      if (pathname === '/' || pathname === '/screen') relPath = '/screen.html';
      else if (pathname === '/join') relPath = '/join.html';
      else if (pathname === '/admin') relPath = '/admin.html';

      const safePath = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
      const fullPath = path.join(PUBLIC_DIR, safePath);
      if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 Not Found');
        return;
      }

      const ext = path.extname(fullPath);
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store'
      });
      fs.createReadStream(fullPath).pipe(res);
    } catch (err) {
      const status = err.status || 500;
      sendJson(res, status, {
        ok: false,
        code: err.code || 'internal_error',
        error: err.message || '服务处理异常'
      });
    }
  });

  return { server, store, adminAuth, qcaService, close: () => clearInterval(sweepTimer) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 4188;
  const host = process.env.HOST || '127.0.0.1';
  if (!process.env.ADMIN_PASSCODE) console.warn('[安全] 未设置 ADMIN_PASSCODE，管理台口令登录已禁用');
  const { server, qcaService } = createMvpServer();
  server.listen(port, host, () => {
    const lan = detectLanIp();
    console.log(`[AI Coding 大会入场互动 MVP] 已启动 (QCA ImageGen: ${qcaService.isConfigured() ? '已就绪' : '未配置凭据'}):`);
    console.log(`  - [用户侧] 手机扫码与遥控: http://127.0.0.1:${port}/join  (局域网: http://${lan}:${port}/join)`);
    console.log(`  - [用户侧] 纯净现场大屏:   http://127.0.0.1:${port}/screen`);
    console.log(`  - [管理侧] 受控导播管理台: http://127.0.0.1:${port}/admin  (管理口令取自环境变量 ADMIN_PASSCODE)`);
  });
}
