// 活动上线前一键自检：校验配置、ADR 红线、旧版 WebView 语法兼容性与静态资源体积。
import { readFile, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadEventConfig } from './event-config.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const errors = [];
const warnings = [];
const checks = [];

function pass(label, detail = '') {
  checks.push({ ok: true, label, detail });
}
function fail(label, detail) {
  errors.push(`${label}: ${detail}`);
  checks.push({ ok: false, label, detail });
}
function warn(label, detail) {
  warnings.push(`${label}: ${detail}`);
  checks.push({ ok: true, warn: true, label, detail });
}

// 1. 校验 event.config.json 与 ADR-001
let config;
try {
  const loaded = await loadEventConfig(root);
  config = loaded.config;
  pass('配置与 ADR-001 校验', `slug=${config.slug}, websiteUrl=${config.brand.websiteUrl}`);
} catch (err) {
  fail('配置与 ADR-001 校验', err.message);
}

// 2. 校验 dist 与 function 产物存在
const requiredFiles = [
  'dist/index.html',
  'dist/join.html',
  'dist/screen.html',
  'dist/qr.html',
  'dist/admin.html',
  'dist/js/eventConfig.mjs',
  'function/venue/eventConfig.mjs',
  'function/venue/adminVerifier.mjs',
];
const missing = requiredFiles.filter((rel) => !existsSync(path.join(root, rel)));
if (missing.length) {
  fail('构建产物完整性', `缺少 ${missing.join(', ')}（请先运行 npm run build）`);
} else {
  pass('构建产物完整性', `${requiredFiles.length} 个核心产物齐全`);
}

// 3. ADR-003：扫描客户端 JS 禁止直接使用 AbortSignal.timeout（旧版鸿蒙/安卓 WebView 抛 TypeError）
const distJsDir = path.join(root, 'dist/js');
if (existsSync(distJsDir)) {
  const jsFiles = (await readdir(distJsDir)).filter((f) => f.endsWith('.mjs') || f.endsWith('.js'));
  const offenders = [];
  for (const file of jsFiles) {
    if (file === 'netUtil.mjs') continue; // netUtil.mjs 内部做了安全特性检测与回退
    const code = await readFile(path.join(distJsDir, file), 'utf8');
    if (/\bAbortSignal\.timeout\b/.test(code)) {
      offenders.push(file);
    }
  }
  if (offenders.length) {
    fail('ADR-003 旧版 WebView 兼容', `以下前端脚本直接使用了 AbortSignal.timeout，请改用 netUtil.mjs 的 timeoutSignal(): ${offenders.join(', ')}`);
  } else {
    pass('ADR-003 旧版 WebView 兼容', `已扫描 ${jsFiles.length} 个前端脚本，零 AbortSignal.timeout 裸调`);
  }
}

// 4. 扫描静态图片资源体积（>500KB 警告，>2MB 报错，防止弱网千人会场首屏白屏）
const assetsDir = path.join(root, 'dist/assets');
if (existsSync(assetsDir)) {
  let imageCount = 0;
  const largeWarn = [];
  const hugeErr = [];
  async function walkAssets(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walkAssets(full);
      else if (/\.(png|jpe?g|webp|gif|avif)$/i.test(entry.name)) {
        imageCount++;
        const { size } = await stat(full);
        const rel = path.relative(root, full);
        if (size > 2 * 1024 * 1024) hugeErr.push(`${rel} (${(size / 1024 / 1024).toFixed(2)}MB)`);
        else if (size > 500 * 1024) largeWarn.push(`${rel} (${Math.round(size / 1024)}KB)`);
      }
    }
  }
  await walkAssets(assetsDir);
  if (hugeErr.length) {
    fail('静态图片体积预算', `存在超过 2MB 的图片：${hugeErr.join(', ')}`);
  } else if (largeWarn.length) {
    warn('静态图片体积预算', `${imageCount} 张图片无超限，以下 >500KB 建议进一步压缩：${largeWarn.slice(0, 5).join(', ')}`);
  } else {
    pass('静态图片体积预算', `${imageCount} 张图片全部 <= 500KB`);
  }
}

// 5. 检查是否仍在使用本地开发默认管理密钥
const buildManifestPath = path.join(root, 'evidence/site-migration/build.json');
if (existsSync(buildManifestPath)) {
  const manifest = JSON.parse(await readFile(buildManifestPath, 'utf8'));
  if (manifest.adminSecretSource === 'dev-fallback') {
    warn('导播台管理密钥', '当前使用本地开发默认密钥；正式活动发布前请通过 ADMIN_KEY 环境变量或 ADMIN_KEY_FILE 设置 >=16 位随机密钥');
  } else {
    pass('导播台管理密钥', `已配置独立密钥 (${manifest.adminSecretSource})`);
  }
}

console.log('\n=== Conference Avatar Kit Preflight ===');
for (const c of checks) {
  const icon = !c.ok ? '❌' : c.warn ? '⚠️ ' : '✅';
  console.log(`${icon} ${c.label}: ${c.detail}`);
}
console.log(`\n总计: ${checks.length} 项检查, ${errors.length} 个阻塞错误, ${warnings.length} 条上线提醒\n`);

if (errors.length) {
  process.exitCode = 1;
}
