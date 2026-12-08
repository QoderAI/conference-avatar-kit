# 二次定制代码地图（Customize Map）

90% 的换皮需求无需改代码，直接编辑根目录 `event.config.json` 或在 `/admin` 的「🎨 活动配置」页实时修改即可。
确需代码级定制时，按以下地图精准定位：

| 定制需求 | 目标文件 | 说明 |
| --- | --- | --- |
| 修改默认品牌、配色、彩蛋口令、AI 画风与主体策略 | `event.config.json` | 改完运行 `npm run build && npm run preflight` |
| 替换内场舞台实景底图 | `referenceSite/public/assets/kv/venue-indoor-bg.webp` | 保持 WebP 格式且单张 <= 500KB |
| 调整三块舞台 LED 大屏的矢量视觉或户外广场绘制 | `referenceSite/public/js/sceneBackground.mjs` | `drawSharpKvScreenContent` / `drawOutdoorSummitPlaza` |
| 定制分享卡版式、标签文案或边框质感 | `referenceSite/public/js/shareCard.mjs` | 必须保留 `brand.websiteUrl`（遵守 ADR-001） |
| 调整 AI 生图画风或主体校验提示词 | `function/venue/imageCloud.mjs` | 支持 `avatar.stylePrompt` 与 `avatar.subjectPolicy` |
| 接入自有昵称内容审核服务 | `function/venue/moderation.mjs` | 配置 `MODERATION_WEBHOOK_URL` + `MODERATION_API_KEY` 即可，支持 `{ decision: 'pass' \| 'reject' }` |
| 修改大屏分辨率预设或三联屏物理比例 | `referenceSite/public/screen.html` & `css/screen.css` | 默认兼容自适应、1080P、2K、4K 与 21m×9.5m 三联通屏 |
| 千人高并发自托管部署 | `compose.yaml` + `Dockerfile` + `ecs/` | Node + PostgreSQL + 本地盘存储 |
