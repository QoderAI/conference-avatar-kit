---
name: customize-event
description: 引导用户用 5 分钟将 Conference Avatar Kit 定制成一场全新的大会互动网页（品牌文案、主视觉底图、AI 形象画风、彩蛋口令、上线前自检与独立站点发布）。当用户说"帮我定制一场大会"、"换皮"、"做一个新的峰会互动页"或调用 /customize-event 时触发。
---

# 大会互动页快速定制向导（Customize Event）

严格按以下 4 个阶段推进，保持对话简洁、一次只问关键决策，不破坏任何生产红线（`docs/ADR/`）。

## 阶段 1：收集 5 项核心信息（向用户提问）

如果用户尚未提供，一次性向用户确认以下 5 项信息：
1. **大会名称与主标语**：例如「2027 全球 AI 开发者峰会」+ 主标语「BUILD NEXT」+ 主办方/联名简称。
2. **举办地点与日期**：例如「深圳 · 国际会展中心」「2027.05.20」。
3. **分享卡官网导流链接**（`brand.websiteUrl`）：明确提醒用户此链接**不能**是 `/join` 入场页（ADR-001），应为大会官网或报名/议程页。
4. **AI 形象画风**：默认 `chunky 2-head-tall 16-bit chibi pixel game character`（16-bit Q 版像素小人），也可以换成赛博朋克像素、粘土盲盒风、二次元 Q 版等。
5. **视觉资产**：用户是否有现成的「开屏图 / 横版 KV / 舞台实景底图」？若暂无，先沿用模板占位图跑通预览，后续再替换 `referenceSite/public/assets/kv/`。

## 阶段 2：写入主题配置

1. 在 `themes/<slug>/event.config.json` 创建新主题档案（`<slug>` 仅限小写字母、数字、连字符），并同步更新根目录 `event.config.json`。
2. 确保 `avatar.scope` 使用新的唯一标识（如 `<slug>-v1`），避免复用其他大会的云端 Agent 绑定。
3. 如果用户提供了新图片，将其压缩转为 WebP（单张 <= 500KB）并放入 `referenceSite/public/assets/kv/` 对应文件名。

## 阶段 3：构建、自检与本地预览

执行完整验证流水线：
```bash
npm run build
npm run preflight
npm test
npm run check
```
- 如果 `preflight` 报任何 ❌ 错误，先修复再继续。
- 启动本地零依赖预览 `npm run dev`，打开 `/join`、`/screen`、`/qr`、`/admin` 核对品牌文案、彩蛋口令与分享卡二维码是否正确。

## 阶段 4：发布提醒（防覆盖已有站点）

- **轻量/中小场次（≤500 人）**：在 Qoder 中打开本仓库，**新建一个独立的 Qoder Site** 并配置 `ADMIN_KEY` 与 AI 生图密钥后发布，切勿覆盖已有线上站点。
- **千人以上高并发场次**：使用根目录 `compose.yaml` 部署到自有 ECS/容器集群，并在活动前运行 `npm run loadtest` 做容量压测。
