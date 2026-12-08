# ADR-003：面向会场多端内置 WebView 的前端兼容性约束

## 背景
大会现场观众几乎不会打开桌面 Chrome，绝大多数人通过微信、支付宝、钉钉或企业微信内置 WebView 扫码进入，且设备涵盖旧版鸿蒙/安卓机型。真实压测与彩排中暴露出两类典型崩溃：
1. 旧版鸿蒙 WebView 缺少 `AbortSignal.timeout()`，直接调用会抛出 `TypeError`，导致生图轮询根本发不出去。
2. 部分 Android WebView 的 `<input type="file">` 是一次性句柄，选图后不立即固化到内存，点击“生成”时会报文件无法读取。

## 决策
- 客户端所有 `fetch` 超时控制必须统一使用 `referenceSite/public/js/netUtil.mjs` 导出的 `timeoutSignal(ms)`，严禁直接写 `AbortSignal.timeout()`（由 `npm run preflight` 强制扫描）。
- 照片选择后立即在前端读入内存并按文件头魔数校验真实格式（而非盲信文件扩展名）。

## 验证
由 `tests/image-flow.test.mjs` 与 `npm run preflight` 持续保护。
