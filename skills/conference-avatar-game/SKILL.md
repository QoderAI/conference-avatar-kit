---
name: conference-avatar-game
version: 1.0.0
description: 一键生成并启动千人大会/年会「AI 像素分身大屏互动」完整 Web 应用（手机扫码生成专属 AI 像素小人、三联主舞台大屏实时跃入、3D 镭射分享卡、四分区导播审核与实时配置台、支持 Qoder Site 与 Docker/ECS 双部署）。当用户说“帮我搭一个年会互动小游戏”“做个大会开幕式扫码上大屏”“生成像素分身互动网页”“做一个可以拍照生成卡通分身上大屏的活动页”，或想在任意目录快速复制一套经过千人压测的活动互动项目时务必使用本技能。
---

# 生成与定制大会 AI 像素分身大屏互动应用（Conference Avatar Game）

本技能内置经过千人真实峰会开幕式压测验证的完整前后端模板，可在任意目录**零外部依赖**一键生成可独立运行的互动应用，并支持通过配置文件或导播台实时换皮。

> **核心硬规则（防 UI 走样与踩坑复发）**：
> - 生成项目时**必须直接调用 `<skill_dir>/scripts/scaffold.sh`** 从本技能随附的 `assets/template/` 原样复制工程文件。
> - **禁止凭空重写前端大屏、手机端或后端分片存储引擎**，确保三联屏坐标投影、旧版 WebView 兼容、高并发分片与 PNG8 缓存契约原样保留。
> - 90% 的大会/年会换皮需求只需修改 `event.config.json`（或登录 `/admin` 实时配置）；确实需要代码级二次改造时，先读 `<skill_dir>/references/customize-map.md` 与 `<skill_dir>/references/production-adrs.md`。

## 内置核心能力

- **四端一体**：
  - `/join`：手机扫码开屏页 + 上传照片 AI 生图（默认不限主体：人物、宠物、合照均可，支持切换为严格单人真人模式）+ 97 款像素部件自由穿搭 + 遥控小人走位/发气泡 + 高清分享卡。
  - `/screen`：三联主大屏（左右副屏迎宾起跳 + 中间主屏 48 人同屏互动 + 2 分钟内外场平滑轮播 + 隐藏口令符号流星雨彩蛋 + 通屏/4K/1080P 自适应）。
  - `/qr`：暖场独立扫码投屏页（纯前端 0ms 矢量二维码 + 像素迎宾角色 + 实时人数同步）。
  - `/admin`：四分区导播控台（`现场导播` / `活动配置` / `嘉宾与审核` / `日志与审计`），支持**实时修改大会名称、标语、地点、主题色、彩蛋口令、照片主体限制**并秒级广播到全端。
- **双部署形态一套源码**：本地零依赖预览（`npm run dev`）→ Qoder Site 一键上线（中小场次）→ Docker Compose + PostgreSQL（`compose.yaml`，千人高并发场次）。

## 执行流程（SOP）

### 步骤 1：确认 4 项活动信息（若用户未提供则一次性简短询问）

1. **活动名称与主标语**：例如「2027 极客年度盛典」+ 主标语「SHINE 2027」（及主办方简称、举办地点）。
2. **分享卡官网链接**（`websiteUrl`）：明确告知用户该链接**不能指向 `/join` 入场页**（ADR-001，防止场外裂变扫码打爆现场算力），应填活动官网或品牌首页（默认 `https://qoder.com`）。
3. **照片主体限制**：默认 `any`（人物 / 宠物 / 合照均可）；若正式大会要求严格单人真人照片，设为 `single_person`。
4. **目标生成目录**：例如 `./my-annual-gala-game`（默认拒绝覆盖非空目录，除非显式传 `--force`）。

### 步骤 2：一键生成、写入配置并启动本地预览

所有脚本位于本 `SKILL.md` 所在目录（下称 `<skill_dir>`）：

```bash
# 仅生成独立项目并写入定制配置
bash <skill_dir>/scripts/scaffold.sh /path/to/my-event-game \
  --name "2027 极客年度盛典" \
  --short-name "ANNUAL GALA" \
  --badge "SHINE 2027" \
  --organizer "MY COMPANY" \
  --venue "杭州 · 国际博览中心" \
  --website "https://example.com" \
  --subject-policy any

# 生成 + 自动构建自检 + 后台启动本地预览（默认端口 43921）
bash <skill_dir>/scripts/scaffold.sh /path/to/my-event-game \
  --name "2027 极客年度盛典" \
  --badge "SHINE 2027" \
  --port 43921 \
  --start
```

启动后可直接向用户提供 4 个本地体验入口：
- 导播配置与监控台：`http://127.0.0.1:<port>/admin`（本地开发默认密码：`dev-local-admin-key-change-me-before-prod`）
- 现场三联主大屏：`http://127.0.0.1:<port>/screen`
- 手机扫码入场页：`http://127.0.0.1:<port>/join`
- 暖场独立扫码页：`http://127.0.0.1:<port>/qr`

### 步骤 3：二次微调与上线前验证

- **文案 / 配色 / 场景名 / 彩蛋口令**：用户可直接在 `/admin` 的「🎨 活动配置」页修改并点击保存（实时同步全端），或运行：
  ```bash
  node <skill_dir>/scripts/apply-config.mjs /path/to/my-event-game --name "..." --accent "#8b5cf6"
  cd /path/to/my-event-game && npm run build && npm run preflight && npm test
  ```
- **替换舞台实景底图**：替换目标项目 `referenceSite/public/assets/kv/venue-indoor-bg.webp`（建议 WebP 格式、<= 500KB），重新 `npm run build`。

### 步骤 4：发布上线指引

- **中小场次（≤500 人，Qoder Site 零运维上线）**：务必严格按以下顺序操作，且发布为一个**全新独立的 Qoder Site**：
  1. 开通后端能力：`ensure_backend` 同时申请 `database`、`functions`、`storage`、`qoder`（`qoder` 能力会自动签发 `QODER_PAT` 用于 AI 生图；不要手动传 `QODER_PAT` 到 `secretNames`）。
  2. 先建表再打包函数：使用项目根目录 `schema.sql` 执行 `create_database_migration` → `apply_database_migration`（注意 `apply_database_migration` 严格只传 `migrationId / requestId / planRef / confirm`，**不要传 `siteId`**）。
  3. 环境变量按区域设置：Global 区默认 `CLOUD_AGENTS_ORIGIN=https://api.qoder.com`（**不要改成 `api.qoder.sh`**，该域名会导致 Cloud Agents 资源 404），CN 区设为 `https://api.qoder.com.cn`；建议配置 `ADMIN_ACCESS_KEY`（或构建前设 `ADMIN_KEY`）与 `PUBLIC_ORIGIN`。
  4. 注意平台 SDK 传入的 `context` 是冻结对象（不可扩展），**禁止给 `context` 挂载自定义属性**。
  5. 调用 `get_database_schema` 拿到 `schemaRef` 后，再执行 `prepare_site`（`functionDirectory: "function"`, `databaseAccess: "read_write"`）→ `publish_site` → `get_publish_status`。
- **千人以上高并发场次**：复制 `.env.example` 为 `.env` 填入密钥后运行 `docker compose up -d --build`，并在活动前运行 `npm run loadtest` 完成容量压测。
