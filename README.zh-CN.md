[English](./README.md) | [简体中文](./README.zh-CN.md)

# Conference Avatar Kit · 千人大会 AI 像素分身大屏互动套件

一套经过千人真实大会开幕式压测验证的「手机扫码生成 AI 像素分身 → 实时跃入三联主大屏 → 3D 镭射分享卡 → 四分区导播审核与实时配置台」开源解决方案模板（[MIT License](./LICENSE)）。

## 效果展示

### 1. 三联主舞台大屏（`/screen`）
> 左右副屏迎宾起跳 + 中间主屏 48 人同屏漫游互动 + 2 分钟内外场平滑轮播 + 键盘彩蛋流星雨，支持通屏 / 4K / 2K / 1080P 自适应。

![三联主舞台大屏效果](./docs/images/screen-live.png)

### 2. 3D 镭射分享卡 & 暖场扫码屏（`/join` & `/qr`）
> 支持人物、宠物或合照生成专属像素角色与 3D 镭射分享卡；扫码页纯前端 0ms 生成矢量二维码并实时同步在场人数。

| 3D 镭射分享卡动效 | 暖场独立扫码投屏页 |
| :---: | :---: |
| <img src="./docs/images/holo-card.gif" alt="3D 镭射分享卡" width="320" /> | <img src="./docs/images/qr-portal.png" alt="暖场扫码投屏页" width="460" /> |

### 3. 四分区导播与实时换皮控制台（`/admin`）
> 免改代码、免重新构建：在后台修改大会名称、主标语、主题双色、彩蛋口令、照片主体限制，保存即实时广播同步到全端。

![导播台活动配置界面](./docs/images/admin-config.png)

---

## 核心特性

- **配置驱动换皮**：通过 [`event.config.json`](./event.config.json) 或 `/admin` 后台实时修改品牌文案、配色、场景名与 AI 生图主体策略（支持不限主体或严格单人真人）。
- **双部署形态一套源码**：
  - **Qoder Site 模式**：静态站点 + Edge Function + 托管 PostgreSQL + 对象存储 + Qoder Cloud Agents（QCA），零运维一键上线。
  - **Docker / ECS 模式**（`ecs/` + `compose.yaml`）：Node + PostgreSQL + 本地盘存储，支撑千人以上高并发开幕式。
- **内置 9 天真实大会避坑底线**（详见 `docs/ADR/`）：
  - **ADR-001**：分享卡二维码强制指向大会官网，禁止指向 `/join`（防止场外裂变扫码打爆现场算力）
  - **ADR-002**：角色状态按槽位分片 + 同实例并发写合并 + 公共读单飞缓存（告别全局锁与 503）
  - **ADR-003**：兼容微信/支付宝/钉钉及旧版鸿蒙/安卓 WebView（内置 `timeoutSignal` 与文件头魔数识别）
  - **ADR-004**：服务端无依赖 440px PNG8 压缩 + 热图内存 LRU 缓存 + 导播先审后上屏

---

## 使用 `qodercli` 端到端上手流程（推荐）

只需要 3 步，即可在任意新项目目录里完成「安装 Skill → 生成定制活动 → 一键部署上线到 Qoder Site」：

### 第 1 步：给 `qodercli` 安装 `conference-avatar-game` Skill

支持以下两种原生方式直接安装到 `.qoder/skills/`（无需手动建软链）：

```bash
# 方式 A：使用 qodercli 原生命令安装到当前工作区（去掉 -s workspace 可安装到全局 ~/.qoder/skills/）
qodercli skills install https://code.alibaba-inc.com/huzhening.hzn/conference-avatar-kit.git \
  --path skills/conference-avatar-game -s workspace --consent

# 方式 B：使用 npx skills 指定 -a qoder 直接安装到 ./.qoder/skills/
npx skills add https://code.alibaba-inc.com/huzhening.hzn/conference-avatar-kit.git \
  --skill conference-avatar-game -a qoder -y
```

随后打开 `qodercli`，执行 `/skills reload`（或直接新开会话）即可在技能列表中看到 `conference-avatar-game`。

### 第 2 步：在 `qodercli` 中使用 Skill 生成与预览活动

在 `qodercli` 中输入：

```text
/conference-avatar-game
```

（或直接用自然语言说明需求，例如「帮我搭一个 2027 年会像素分身大屏互动网页」）。`qodercli` 会向你确认 4 项核心信息：
1. **活动名称、主标语与地点**（可直接回复「默认就行」）
2. **分享卡官网链接**（`websiteUrl`，注意不能填 `/join`）
3. **AI 生图照片主体限制**（默认 `any` 不限人物/宠物/合照，正式大会可设为 `single_person`）
4. **目标生成目录**（如 `./avatar-gala`）

确认后，`qodercli` 会自动调用脚手架生成完整项目、运行 `npm run build && npm run preflight`，并启动本地预览（端口 `43921`，若被占用自动顺延至 `43922`）：
- 手机扫码入场页：`http://127.0.0.1:43921/join`
- 现场三联主大屏：`http://127.0.0.1:43921/screen`
- 暖场独立扫码页：`http://127.0.0.1:43921/qr`
- 导播审核与配置台：`http://127.0.0.1:43921/admin`（本地默认密码 `dev-local-admin-key-change-me-before-prod`）

### 第 3 步：在 `qodercli` 中使用 Qoder Site Skill 部署到新站点

本地预览验收无误后，直接在 `qodercli` 中触发 Qoder Site 部署技能：

```text
/sites:sites-build-agent-app 帮我将刚生成的项目部署到一个全新的 Qoder Site
```

`qodercli` 会自动完成全套托管发布闭环：
1. 生成强随机 `ADMIN_KEY` 重建产物并跑通 `npm test`（98 项单测）与 `preflight`；
2. 新建独立 Qoder Site 并申请开通 `database`、`functions`、`storage`、`qoder` 四项后端能力（平台自动签发 `QODER_PAT` 注入服务端供 AI 生图调用）；
3. 先执行 `schema.sql` 建表（`app.event_world`），再打包上传 `function/`（Edge Function，保持默认 `CLOUD_AGENTS_ORIGIN=https://api.qoder.com`）；
4. 发布上线并返回独立域名（如 `https://<your-site>.qoder.website`），自动下载封面与校验接口可达性。

> 提示：新建站点默认访问权限为 `private`（仅登录账号可访问）；若需对外扫码体验，可在站点权限允许范围内调整访问范围，或改用下方 Docker Compose 自托管方式部署。

---

## 手动命令与自托管部署（Docker / ECS）

### 本地开发与换皮

仓库内置两套示例主题：
- `themes/default-tech-summit/event.config.json`（默认：`2027 开发者技术大会 · BUILD NEXT`）
- `themes/ai-innovation-summit/event.config.json`（示例：`2027 全球 AI 创新峰会 · AGENT ERA`）

```bash
# 切换主题构建并启动本地预览
EVENT_THEME=ai-innovation-summit npm run build
npm run preflight
npm run dev
```

### Docker Compose 高并发部署（推荐 500+ 人大会）

```bash
cp .env.example .env
# 编辑 .env 填入强随机 ADMIN_KEY 与 QODER_PAT
docker compose up -d --build
```

### 常用命令

| 命令 | 说明 |
| --- | --- |
| `npm run build` | 按当前 `event.config.json`（或 `EVENT_THEME`）生成 `dist/` 与 `function/` |
| `npm run dev` | 启动本地内存态预览服务（含完整路由与模拟后端） |
| `npm run preflight` | 上线前一键自检（配置合法性、ADR 红线、WebView 兼容、图片体积、密钥状态） |
| `npm test` | 运行全套 98 项核心契约单元测试 |
| `npm run check` | 运行打包静态安全与规范检查 |
| `npm run pack:skill` | 同步工程模板到 `skills/conference-avatar-game/assets/template/` |
| `npm run install:skill` | 同步并安装 Skill 到 `~/.agents/skills/conference-avatar-game` |
| `npm run loadtest` | 运行高并发压测脚本 |

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
