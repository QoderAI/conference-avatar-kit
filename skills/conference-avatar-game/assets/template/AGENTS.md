# Conference Avatar Kit · AI Agent 协作规范

本仓库是经过千人真实大会开幕式压测验证的「AI 像素分身大屏互动」可复用解决方案模板。
任何 AI Agent（Qoder / Claude Code / Codex 等）在本仓库中帮用户定制新大会或修改功能时，必须遵守以下规则。

## 1. 先配置，后改代码（Config-First）

90% 的大会换皮需求不需要改动核心引擎代码，只需：
1. 编辑根目录 `event.config.json`（或在 `themes/<your-event>/event.config.json` 新建主题并通过 `EVENT_THEME=<your-event>` 切换）。
2. 替换视觉资产目录 `referenceSite/public/assets/kv/` 下的背景与主视觉图（推荐使用 WebP，单张控制在 500KB 以内）：
   - `mobile-splash-kv.webp`：手机端开屏欢迎页主视觉（竖屏，推荐 860×1744）
   - `aicoding-kv.webp`：大屏与扫码页主视觉横版 KV
   - `venue-indoor-bg.webp`：内场主舞台实景底图
   - `venue-outdoor-bg.webp`：外场/第二场景轮播底图
3. 运行 `npm run build && npm run preflight && npm test` 生成产物并完成红线自检。

如需引导式定制一场新大会，直接读取并执行 `.agents/skills/customize-event/SKILL.md`。

## 2. 不可违背的 4 条生产红线（ADRs）

修改任何配置或代码前，必须尊重 `docs/ADR/` 中沉淀的真实踩坑结论：
- **ADR-001**：`event.config.json` 中的 `brand.websiteUrl` 只能指向大会官网/品牌页，**严禁指向 `/join`**（防止分享卡裂变流量挤爆现场生图算力）。
- **ADR-002**：高频操作（移动、气泡、互动）只写角色分片，**禁止回写全局世界行**。
- **ADR-003**：客户端 JS **禁止直接调用 `AbortSignal.timeout()`**，必须使用 `referenceSite/public/js/netUtil.mjs` 的 `timeoutSignal()`，以兼容旧版鸿蒙/安卓内置 WebView。
- **ADR-004**：手机端迷你舞台与大屏必须 100% 保持真实 AI 形象一致，服务端保留 PNG8 压缩与热图内存缓存。

## 3. 目录结构速查

| 路径 | 职责 | 定制时是否需要改 |
| --- | --- | --- |
| `event.config.json` | 当前大会品牌、场景、彩蛋、容量与 AI 画风配置 | **必改** |
| `themes/<slug>/event.config.json` | 多场大会的主题配置档案 | 按需新增 |
| `referenceSite/public/assets/kv/` | 开屏 KV、主视觉、内/外场实景底图 | **按需替换** |
| `referenceSite/public/js/` | 前端大屏、手机端、分享卡、音效引擎 | 一般不改（已自动读 `EVENT_CONFIG`） |
| `function/venue/` | 云端接口、AI 生图编排、分片存储、导播监测 | 一般不改 |
| `ecs/` + `Dockerfile` + `compose.yaml` | 千人高并发自托管容器版（Node + Postgres + 本地盘） | 高并发大场次使用 |
| `tools/preflight.mjs` | 上线前一键自检（配置/红线/WebView/图片体积） | 每次发布前必跑 |

## 4. 交付与验证门禁

每次修改后，必须执行以下命令且全部通过：
```bash
npm run build
npm run preflight
npm test
npm run check
```
本地视觉验收使用 `npm run dev`（默认监听 `http://127.0.0.1:43921`，零云端依赖），依次确认 `/join`、`/screen`、`/qr`、`/admin` 四个页面渲染正常。
发布到 Qoder Site 时，**务必发布为全新站点**，切勿覆盖已有活动站点。
