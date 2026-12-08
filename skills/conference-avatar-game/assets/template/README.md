# Conference Avatar Kit · 千人大会 AI 像素分身互动解决方案

一套经过千人真实大会开幕式压测验证的「手机扫码生成 AI 像素分身 → 实时跃入三联主大屏 → 生成社交分享卡 → 导播台实时审核与监控」完整互动方案模板。

## 核心特性

- **配置驱动换皮**：只需修改 `event.config.json` 与 `referenceSite/public/assets/kv/` 图片，零改动核心代码即可适配任意峰会/嘉年华/年会。
- **双部署形态一套源码**：
  - **Qoder Site 模式**：零运维一键上线，适合中小场次与快速演示验证。
  - **Docker / ECS 模式**（`ecs/` + `compose.yaml`）：Node + PostgreSQL + 本地盘存储，轻松支撑千人以上高并发开幕式。
- **内置 9 天真实大会避坑底线**（详见 `docs/ADR/`）：
  - 分享卡二维码强制指向大会官网，禁止指向 `/join`（防止场外裂变打爆现场算力）
  - 角色状态按槽位分片 + 并发写合并 + 公共读单飞缓存（告别全局锁与 503）
  - 兼容微信/支付宝/钉钉及旧版鸿蒙/安卓 WebView（内置 `timeoutSignal` 与文件头魔数识别）
  - 服务端无依赖 PNG8 压缩 + 热图内存 LRU 缓存 + 导播台先审后上屏与实时监控大盘
- **AI-Native 定制体验**：内置 `AGENTS.md` 与 `.agents/skills/customize-event/SKILL.md`，在 Qoder 中打开本仓库直接对话即可 5 分钟完成定制。

## 3 步快速开始

### 1. 构建并启动本地零依赖预览（无需云端密钥）

```bash
npm run build
npm run preflight
npm run dev
```

启动后访问本地预览地址（默认 `http://127.0.0.1:43921`）：
- 手机扫码入场页：`http://127.0.0.1:43921/join`
- 现场三联主大屏：`http://127.0.0.1:43921/screen`
- 暖场扫码投屏页：`http://127.0.0.1:43921/qr`
- 导播审核与监控台：`http://127.0.0.1:43921/admin`

### 2. 切换主题或定制你的大会

仓库内置两套示例主题：
- `themes/default-tech-summit/event.config.json`（默认中性科技峰会主题：`2027 开发者技术大会 · BUILD NEXT`）
- `themes/ai-innovation-summit/event.config.json`（AI 峰会示例主题：`2027 全球 AI 创新峰会 · AGENT ERA`）

一行命令切换主题并重新构建：

```bash
EVENT_THEME=ai-innovation-summit npm run build
npm run preflight
```

要定制自己的大会：
1. 编辑根目录 [`event.config.json`](./event.config.json)（或在 `themes/<your-slug>/event.config.json` 新建）。
2. 按需替换 `referenceSite/public/assets/kv/` 下的开屏与舞台底图（建议 WebP，<= 500KB）。
3. 运行 `npm run build && npm run preflight && npm test`。

### 3. 发布上线（独立新站点，不覆盖原站点）

- **方式 A：发布为新的 Qoder Site**
  1. 复制 `.env.example` 为参考，在新建的 Qoder Site 环境中配置 `ADMIN_KEY`（>=16 位随机密钥）与 AI 生图服务密钥。
  2. 运行 `ADMIN_KEY=你的密钥 npm run build && npm run preflight`。
  3. 在 Qoder 中将本仓库发布为一个**全新站点**。
- **方式 B：Docker Compose 自托管（推荐 500+ 人大会）**
  ```bash
  cp .env.example .env
  # 编辑 .env 填入 ADMIN_KEY 与生图密钥
  docker compose up -d --build
  ```

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `npm run build` | 按当前 `event.config.json`（或 `EVENT_THEME`）生成 `dist/` 与 `function/` |
| `npm run dev` | 启动本地内存态预览服务（含完整路由与模拟后端） |
| `npm run preflight` | 上线前一键自检（配置合法性、ADR 红线、WebView 兼容、图片体积、密钥状态） |
| `npm test` | 运行全套 97 项核心契约单元测试 |
| `npm run check` | 运行打包静态安全与规范检查 |
| `npm run loadtest` | 运行高并发压测脚本 |
