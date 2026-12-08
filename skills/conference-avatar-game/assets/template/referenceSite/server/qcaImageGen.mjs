// Qoder Cloud Agent (QCA) ImageGen 图生像素小人服务
// 运行路径：浏览器上传参考照片 -> 本服务端读取平台/Keychain PAT（永不下发浏览器、永不打印日志）
// -> QCA Files 上传参考图 -> Cloud Environment + Agent(ImageGen, DeliverArtifacts) -> 轮询下载产物 -> 自动清理云端临时会话与原图

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const SYSTEM_PROMPT =
  'You are a 16-bit Q-version pixel-art character sprite artist for an AI Coding conference. ' +
  'Always call ImageGen using the mounted reference image path in images[0], then call DeliverArtifacts on the generated image file. ' +
  'Keep head and shoes completely inside frame with generous margin on a flat solid #FFFFFF white background. ' +
  'No text, watermarks, scenery, checkerboard patterns, or extra characters. Do not infer personal identity.';

let cachedKeychainToken = { value: '', fetchedAt: 0 };

function resolveServerPat() {
  if (process.env.QODER_PAT && process.env.QODER_PAT.trim()) {
    return process.env.QODER_PAT.trim();
  }
  if (process.platform === 'darwin') {
    const now = Date.now();
    if (cachedKeychainToken.value && now - cachedKeychainToken.fetchedAt < 300_000) {
      return cachedKeychainToken.value;
    }
    try {
      const out = execFileSync(
        'security',
        ['find-generic-password', '-s', 'qoder-cloud-prod-pat', '-w'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }
      ).trim();
      if (out) {
        cachedKeychainToken = { value: out, fetchedAt: now };
        return out;
      }
    } catch {
      // 本机 Keychain 未配置时静默返回空
    }
  }
  return '';
}

function parseDataUrl(dataUrl) {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || '').trim());
  if (!match) {
    const err = new Error('请上传 PNG / JPG / WebP 格式图片');
    err.code = 'invalid_photo_format';
    err.status = 400;
    throw err;
  }
  const mime = match[1];
  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length || bytes.length > 4.5 * 1024 * 1024) {
    const err = new Error('图片大小需在 4.5MB 以内');
    err.code = 'photo_too_large';
    err.status = 413;
    throw err;
  }
  return { mime, bytes };
}

export class QcaImageGenService {
  constructor({
    dataDir,
    apiOrigin = process.env.QCA_API_ORIGIN || 'https://api.qoder.com',
    bizInfo = process.env.QCA_BIZ_INFO || '',
    fetchImpl = globalThis.fetch,
    getToken = resolveServerPat
  }) {
    this.dataDir = dataDir;
    this.generatedDir = path.join(dataDir, 'generated');
    this.bindingFile = path.join(dataDir, 'qca-bindings.json');
    this.apiOrigin = apiOrigin;
    this.bizInfo = bizInfo;
    this.fetchImpl = fetchImpl;
    this.getToken = getToken;
    this.jobs = new Map(); // jobId -> JobRecord
    this.initPromise = null;
    fs.mkdirSync(this.generatedDir, { recursive: true });
  }

  isConfigured() {
    return Boolean(this.getToken());
  }

  async #qcaRequest(apiPath, { method = 'GET', body, idempotencyKey, timeoutMs = 20_000 } = {}) {
    const token = this.getToken();
    if (!token) {
      const err = new Error('未检测到 QODER_PAT 凭据，无法调用 Qoder Cloud Agent ImageGen');
      err.code = 'qca_not_configured';
      err.status = 503;
      throw err;
    }

    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json'
    };
    if (this.bizInfo) headers['x-biz-info'] = this.bizInfo;
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

    const isForm = body instanceof FormData;
    let payload = body;
    if (body !== undefined && !isForm) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchImpl(new URL(apiPath, this.apiOrigin), {
        method,
        headers,
        body: payload,
        signal: controller.signal
      });
      if (res.status === 204) return null;
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      if (!res.ok) {
        const err = new Error(
          res.status === 401 || res.status === 403
            ? 'QCA 认证被拒绝，请检查服务端 PAT 是否有效'
            : `QCA 服务响应异常 (${res.status})`
        );
        err.code = `qca_http_${res.status}`;
        err.status = 502;
        throw err;
      }
      return json;
    } finally {
      clearTimeout(timer);
    }
  }

  async #ensureCloudBindings() {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      try {
        if (fs.existsSync(this.bindingFile)) {
          const saved = JSON.parse(fs.readFileSync(this.bindingFile, 'utf8'));
          if (saved?.agentId && saved?.agentVersion && saved?.environmentId) {
            return saved;
          }
        }
      } catch {
        // 重新初始化云端 Agent 与 Environment
      }

      // 1. 选择可用模型（优先 fast / efficient 缩短等待时间，兜底 ultimate / auto）
      const modelsResp = await this.#qcaRequest('/api/v1/cloud/models');
      const modelList = Array.isArray(modelsResp) ? modelsResp : modelsResp?.data || [];
      const enabledIds = new Set(modelList.filter((m) => m.is_enabled !== false).map((m) => m.id));
      const preferred = ['fast', 'efficient', 'ultimate', 'qmodel_38max', 'auto'];
      const chosenModel = preferred.find((id) => enabledIds.has(id)) || modelList[0]?.id || 'auto';

      // 2. 创建 Cloud 类型环境（注意：self_hosted 不支持 ImageGen）
      const env = await this.#qcaRequest('/api/v1/cloud/environments', {
        method: 'POST',
        body: {
          name: 'ai-coding-entrance-imagegen-env',
          config: { type: 'cloud' },
          metadata: { app: 'ai-coding-entrance-mvp', purpose: 'imagegen' }
        }
      });

      // 3. 创建仅开启 ImageGen + DeliverArtifacts 的专用生图 Agent
      const agent = await this.#qcaRequest('/api/v1/cloud/agents', {
        method: 'POST',
        idempotencyKey: `ai-coding-mvp-agent-v1-${chosenModel}`,
        body: {
          name: 'AI Coding Pixel Avatar Artist',
          model: chosenModel,
          system: SYSTEM_PROMPT,
          tools: [
            {
              type: 'agent_toolset_20260401',
              enabled_tools: ['ImageGen', 'DeliverArtifacts'],
              configs: [
                { name: 'ImageGen', enabled: true, permission_policy: { type: 'always_allow' } },
                { name: 'DeliverArtifacts', enabled: true, permission_policy: { type: 'always_allow' } }
              ]
            }
          ],
          metadata: { app: 'ai-coding-entrance-mvp', purpose: 'pixel-avatar' }
        }
      });

      const bindings = {
        model: chosenModel,
        environmentId: env.id,
        agentId: agent.id,
        agentVersion: agent.version || 1
      };
      fs.writeFileSync(this.bindingFile, JSON.stringify(bindings, null, 2));
      return bindings;
    })();

    try {
      return await this.initPromise;
    } catch (e) {
      this.initPromise = null;
      throw e;
    }
  }

  getPublicJob(jobId, guestId) {
    const job = this.jobs.get(jobId);
    if (!job || job.guestId !== guestId) return null;
    return {
      jobId: job.jobId,
      status: job.status,
      phaseText: job.phaseText,
      styleMode: job.styleMode,
      spriteUrl: job.spriteUrl,
      error: job.error,
      createdAt: job.createdAt,
      elapsedMs: (job.completedAt || Date.now()) - job.createdAt
    };
  }

  createJob({ guestId, photoDataUrl, styleMode = 'human-pixel', outfitHint = '' }) {
    if (!this.isConfigured()) {
      const err = new Error('当前环境未配置 QODER_PAT，无法调用 QCA ImageGen（可使用右侧离线自拍像素化）');
      err.code = 'qca_not_configured';
      err.status = 503;
      throw err;
    }
    if (!guestId) {
      const err = new Error('缺少有效的嘉宾标识');
      err.code = 'invalid_guest';
      err.status = 400;
      throw err;
    }

    // 单嘉宾同一时刻仅允许 1 个运行中任务，全场并发上限 3
    let runningGlobal = 0;
    for (const j of this.jobs.values()) {
      if (j.status === 'running') {
        runningGlobal++;
        if (j.guestId === guestId) {
          return this.getPublicJob(j.jobId, guestId);
        }
      }
    }
    if (runningGlobal >= 3) {
      const err = new Error('当前生图通道繁忙，请稍候几秒再试');
      err.code = 'qca_busy';
      err.status = 429;
      throw err;
    }

    const photo = parseDataUrl(photoDataUrl);
    const jobId = `img_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const record = {
      jobId,
      guestId,
      styleMode: styleMode === 'qoduck-cosplay' ? 'qoduck-cosplay' : 'human-pixel',
      outfitHint: String(outfitHint || '').slice(0, 60),
      status: 'running',
      phaseText: '正在准备 Qoder Cloud Agent 云端沙箱...',
      spriteUrl: null,
      error: null,
      createdAt: Date.now(),
      completedAt: null
    };
    this.jobs.set(jobId, record);

    // 异步推进完整云端生图流水线
    void this.#runPipeline(record, photo);
    return this.getPublicJob(jobId, guestId);
  }

  async #runPipeline(record, photo) {
    let uploadedFileId = null;
    let sessionId = null;
    try {
      const bindings = await this.#ensureCloudBindings();

      record.phaseText = '正在上传参考照片至安全临时存储...';
      const ext = photo.mime === 'image/png' ? 'png' : photo.mime === 'image/webp' ? 'webp' : 'jpg';
      const filename = `ref.${ext}`;
      const mountPath = `/mnt/session/uploads/${filename}`;
      const form = new FormData();
      form.set('file', new Blob([photo.bytes], { type: photo.mime }), filename);
      form.set('name', filename);
      form.set('purpose', 'user_upload');

      const uploaded = await this.#qcaRequest('/api/v1/cloud/files', {
        method: 'POST',
        body: form,
        timeoutMs: 25_000
      });
      uploadedFileId = uploaded?.id;
      if (!uploadedFileId) throw new Error('参考图上传未返回有效 file_id');

      record.phaseText = '正在创建独立会话并调用 ImageGen 绘制像素小人（约 20-40 秒）...';
      const session = await this.#qcaRequest('/api/v1/cloud/sessions', {
        method: 'POST',
        body: {
          agent: { type: 'agent', id: bindings.agentId, version: bindings.agentVersion },
          environment_id: bindings.environmentId,
          resources: [{ type: 'file', file_id: uploadedFileId, mount_path: mountPath }],
          title: `MVP Pixel Avatar ${record.jobId}`
        }
      });
      sessionId = session?.id;
      if (!sessionId) throw new Error('云端会话创建失败');

      const rolePrompt =
        record.styleMode === 'qoduck-cosplay'
          ? 'Turn this reference into Qoduck — a cute chubby golden-yellow duck mascot with three fluffy yellow top feather tufts, one iconic thick curved black unibrow above two oval black eyes, and a plump bright-orange duck beak — wearing the exact outfit, jacket/hoodie colors, and glasses/hat accessories seen in the reference photo! Full-body chibi 16-bit pixel art standing front-facing.'
          : 'Create a cute chibi big-head 16-bit pixel-art full-body standing character inspired ONLY by the hairstyle, glasses/hat, and outfit colors in this reference photo. Front-facing game sprite with crisp dark pixel outlines.';

      const userPrompt =
        `${rolePrompt} ${record.outfitHint ? `Additional outfit note: ${record.outfitHint}.` : ''}\n` +
        `IMPORTANT:\n` +
        `1. Call ImageGen with images: ["${mountPath}"] and name: "pixel_avatar_${record.jobId}".\n` +
        `2. Keep the entire head, hair/hat, and both shoes completely inside the canvas with 12% clean empty margin on all sides.\n` +
        `3. Use a single flat pure white (#FFFFFF) background with NO shadows on the floor, NO text, NO checkerboard.\n` +
        `4. Call DeliverArtifacts with the generated image file path.`;

      await this.#qcaRequest(`/api/v1/cloud/sessions/${sessionId}/events`, {
        method: 'POST',
        body: {
          events: [{ type: 'user.message', content: [{ type: 'text', text: userPrompt }] }]
        }
      });

      // 轮询事件直至产物交付完成（最长 110 秒）
      const deadline = Date.now() + 110_000;
      let artifactId = null;
      let sawImageGenCall = false;
      let imageGenFailed = false;

      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 2200));
        const evResp = await this.#qcaRequest(
          `/api/v1/cloud/sessions/${sessionId}/events?order=asc&limit=100`
        );
        const events = evResp?.data || [];
        const imageCalls = new Set();

        for (const ev of events) {
          if (ev.type === 'agent.tool_use' && ev.name === 'ImageGen') {
            sawImageGenCall = true;
            imageCalls.add(ev.id);
            record.phaseText = 'ImageGen 正在渲染 16-bit 像素全身精灵图...';
          } else if (ev.type === 'agent.tool_result' && imageCalls.has(ev.tool_use_id)) {
            if (ev.is_error) imageGenFailed = true;
            else record.phaseText = '像素原画已生成，正在打包交付产物...';
          } else if (ev.type === 'agent.artifact_delivered' && typeof ev.file_id === 'string') {
            artifactId = ev.file_id;
          }
        }

        if (imageGenFailed) {
          throw new Error('云端 ImageGen 工具执行返回错误');
        }
        if (artifactId && sawImageGenCall) {
          break;
        }
        const isIdle = events.some((ev) => ev.type === 'session.status_idle');
        if (isIdle && !artifactId) {
          throw new Error('Agent 会话已结束但未交付有效 ImageGen 图片产物');
        }
      }

      if (!artifactId) {
        throw new Error('等待 QCA ImageGen 生成超时，请稍后重试');
      }

      record.phaseText = '正在取回像素精灵并保存本地...';
      const meta = await this.#qcaRequest(`/api/v1/cloud/files/${artifactId}`);
      const link = await this.#qcaRequest(`/api/v1/cloud/files/${artifactId}/content`);
      if (!link?.url) throw new Error('未获取到产物下载链接');

      const dlRes = await this.fetchImpl(link.url);
      if (!dlRes.ok) throw new Error('下载生成图片失败');
      const imgBuf = Buffer.from(await dlRes.arrayBuffer());
      const outExt =
        meta?.mime_type === 'image/webp'
          ? 'webp'
          : meta?.mime_type === 'image/jpeg'
            ? 'jpg'
            : 'png';
      const outName = `${record.jobId}.${outExt}`;
      fs.writeFileSync(path.join(this.generatedDir, outName), imgBuf);

      record.spriteUrl = `/api/generated/${outName}`;
      record.status = 'ready';
      record.phaseText = '像素分身生成完成！确认满意后即可点击入场';
      record.completedAt = Date.now();
    } catch (err) {
      record.status = 'failed';
      record.error = err.message || 'QCA ImageGen 生成失败';
      record.phaseText = '生成未完成';
      record.completedAt = Date.now();
    } finally {
      // 及时清理云端会话与用户参考原图，不留存个人照片
      if (sessionId) {
        await this.#qcaRequest(`/api/v1/cloud/sessions/${sessionId}`, { method: 'DELETE' }).catch(() => {});
      }
      if (uploadedFileId) {
        await this.#qcaRequest(`/api/v1/cloud/files/${uploadedFileId}`, { method: 'DELETE' }).catch(() => {});
      }
    }
  }
}
