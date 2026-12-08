// 从配置与模板源生成可部署包（支持 Qoder Site 与 Docker/ECS 双目标）。
import { readFile, writeFile, mkdir, cp, rm, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { loadEventConfig, renderEventConfigModule } from './event-config.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = path.join(root, 'referenceSite');
const output = path.join(root, 'dist');
const fn = path.join(root, 'function/venue');

const { config: eventConfig, sourcePath: configSource } = await loadEventConfig(root);
const configModuleSource = renderEventConfigModule(eventConfig);

await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await mkdir(fn, { recursive: true });

// 管理密钥解析优先级：ADMIN_KEY 环境变量 -> ADMIN_KEY_FILE 文件 -> 本地开发默认密钥
let adminSecret = String(process.env.ADMIN_KEY || '').trim();
let adminSecretSource = 'env:ADMIN_KEY';
if (!adminSecret) {
  const keyPath = String(process.env.ADMIN_KEY_FILE || '').trim();
  if (keyPath && existsSync(keyPath)) {
    adminSecret = (await readFile(keyPath, 'utf8')).trim();
    adminSecretSource = `file:${keyPath}`;
  } else {
    adminSecret = 'dev-local-admin-key-change-me-before-prod';
    adminSecretSource = 'dev-fallback';
    console.warn('[build-site] 未检测到 ADMIN_KEY / ADMIN_KEY_FILE，当前使用本地开发默认密钥；正式发布前请务必设置 ADMIN_KEY (>=16 位)');
  }
}
if (adminSecret.length < 16) throw Error('管理密钥长度不足 16 位，请检查 ADMIN_KEY 或 ADMIN_KEY_FILE');

const verifierPath = path.join(fn, 'adminVerifier.mjs');
let saltHex = randomBytes(16).toString('hex');
try {
  const prev = await readFile(verifierPath, 'utf8');
  const match = /saltHex:\s*'([0-9a-f]{32})'/.exec(prev);
  if (match) saltHex = match[1];
} catch {}
const iterations = 100000;
const hashHex = pbkdf2Sync(adminSecret, Buffer.from(saltHex, 'hex'), iterations, 32, 'sha256').toString('hex');
await writeFile(
  verifierPath,
  `// 自动派生：仅保存单向 PBKDF2-SHA256 校验摘要，绝不包含明文管理密钥。\nexport const adminKeyVerifier = {\n  iterations: ${iterations},\n  saltHex: '${saltHex}',\n  hashHex: '${hashHex}'\n};\n`
);

// 写入当前主题配置模块到前端源文件、dist 以及后端云函数目录
await writeFile(path.join(source, 'public/js/eventConfig.mjs'), configModuleSource);
await writeFile(path.join(fn, 'eventConfig.mjs'), configModuleSource);

await cp(path.join(source, 'public'), output, { recursive: true });
await cp(path.join(root, 'siteAdapter/siteBoot.mjs'), path.join(output, 'js/siteBoot.mjs'));

let store = await readFile(path.join(source, 'server/store.mjs'), 'utf8');
store = store
  .replace("import fs from 'node:fs';", '')
  .replace("import path from 'node:path';", '')
  .replace(
    "import crypto from 'node:crypto';",
    "const crypto = { randomBytes(size) { const bytes = globalThis.crypto.getRandomValues(new Uint8Array(size)); return { toString() { return [...bytes].map(b => b.toString(16).padStart(2, '0')).join(''); } }; } };"
  )
  .replace("from '../public/js/catalog.mjs'", "from './catalog.mjs'");
const start = store.indexOf('  #loadFromDisk() {');
const end = store.indexOf('  // 每 2 分钟', start);
if (start < 0 || end < 0) throw Error('原版持久化边界已变化，请重新核对');
store = store.slice(0, start) + '  #loadFromDisk() {}\n  #saveToDisk() {}\n\n' + store.slice(end);
store = store.replace("val.startsWith('/api/audio/')", "val.startsWith('/functions/v1/app/venue/audio/')");
await writeFile(path.join(fn, 'portableStore.mjs'), '// 自动派生：文件持久化由外层云数据库 CAS 接管。\n' + store);
await cp(path.join(source, 'public/js/catalog.mjs'), path.join(fn, 'catalog.mjs'));

const qrCode = (await readFile(path.join(source, 'server/qrcode.mjs'), 'utf8')).replace(
  "Buffer.from(String(text), 'utf8')",
  'new TextEncoder().encode(String(text))'
);
await writeFile(path.join(fn, 'qrcode.mjs'), qrCode);

for (const name of ['joinApp.mjs', 'screenApp.mjs', 'qrApp.mjs']) {
  const file = path.join(output, 'js', name);
  const code = (await readFile(file, 'utf8')).replaceAll('/api/qrcode.svg', '/functions/v1/app/venue/qrcode.svg');
  await writeFile(file, "import './siteBoot.mjs';\n" + code);
}

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function stampHtmlBranding(name, html, cfg) {
  const brandName = escapeHtml(cfg.brand.name);
  const shortName = escapeHtml(cfg.brand.shortName);
  const badge = escapeHtml(cfg.brand.badge);
  const indoorLabel = escapeHtml(cfg.scenes.indoorLabel);
  const keyword = escapeHtml(cfg.easterEgg.keyword);
  const themeColor = escapeHtml(cfg.theme.themeColor || '#080d1e');
  const firstToken = escapeHtml(cfg.easterEgg.tokens?.[0] || `${cfg.brand.badge}!`);

  if (name === 'join') {
    const useStaticKv = cfg.brand.useCustomKvImage ? '1' : '0';
    const venueDate = escapeHtml(`${cfg.brand.venue} · ${cfg.brand.dateLabel}`);
    return html
      .replace(/<meta name="theme-color" content="[^"]*" id="themeColorMeta" \/>/, `<meta name="theme-color" content="${themeColor}" id="themeColorMeta" />`)
      .replace(/<title>[^<]*<\/title>/, `<title>${brandName}</title>`)
      .replace(/id="splashOverlay" class="splash-overlay"/, `id="splashOverlay" class="splash-overlay" data-use-static-kv="${useStaticKv}"`)
      .replace(/aria-label="[^"]*开屏欢迎页"/, `aria-label="${brandName} · ${badge} 开屏欢迎页"`)
      .replace(/alt="AI Coding 嘉年华 · 码上 2027"/, `alt="${brandName} · ${badge}"`)
      .replace(/(<div id="splashShortName"[^>]*>)[^<]*(<\/div>)/, `$1{ ${shortName} }$2`)
      .replace(/(<div id="splashBadgeMain"[^>]*>)[^<]*(<\/div>)/, `$1${badge}$2`)
      .replace(/(<div id="splashEventName"[^>]*>)[^<]*(<\/div>)/, `$1${brandName}$2`)
      .replace(/(<div id="splashVenueDate"[^>]*>)[^<]*(<\/div>)/, `$1${venueDate}$2`)
      .replace(/<span class="badge-tag">[^<]*<\/span>/, `<span class="badge-tag">${badge}</span>`)
      .replace(/<h1>[^<]*<\/h1>/, `<h1>${brandName}</h1>`)
      .replace(/<span class="random-cheer-value" id="currentCheerText">[^<]*<\/span>/, `<span class="random-cheer-value" id="currentCheerText">${firstToken}</span>`)
      .replace(/alt="我的码上 2027 像素形象分享图"/, `alt="我的 ${badge} 像素形象分享图"`);
  }
  if (name === 'screen') {
    return html
      .replace(/<title>[^<]*<\/title>/, `<title>${brandName} · 现场互动大屏</title>`)
      .replace(/title="双击或按键盘输入 [^"]* 触发大会符号流星雨彩蛋"/, `title="双击或按键盘输入 ${keyword} 触发大会符号流星雨彩蛋"`)
      .replace(/<h1 class="brand-title">[^<]*<\/h1>/, `<h1 class="brand-title">${shortName} · ${badge}</h1>`)
      .replace(/<span class="scene-pill" id="sceneRotationBadge">[^<]*<\/span>/, `<span class="scene-pill" id="sceneRotationBadge">${indoorLabel}</span>`);
  }
  if (name === 'qr') {
    const badgeParts = String(cfg.brand.badge || '').trim().split(/\s+/);
    const badgeLeft = escapeHtml(badgeParts[0] || cfg.brand.badge);
    const badgeRight = escapeHtml(badgeParts.slice(1).join(' ') || '');
    return html
      .replace(/<title>[^<]*<\/title>/, `<title>${brandName} · ${badge} · 扫码定制入场</title>`)
      .replace(/<div class="brand-sub">[\s\S]*?<\/div>/, `<div class="brand-sub">${shortName} <span class="brace">{</span>${brandName}<span class="brace">}</span></div>`)
      .replace(
        /<h1 class="brand-main">[\s\S]*?<\/h1>/,
        badgeRight
          ? `<h1 class="brand-main"><span class="pixel-cn">${badgeLeft}</span><span class="year-grad">${badgeRight}</span></h1>`
          : `<h1 class="brand-main"><span class="year-grad">${badgeLeft}</span></h1>`
      );
  }
  if (name === 'admin') {
    return html
      .replace(/<title>[^<]*<\/title>/, `<title>管理员导播控台 · ${brandName}</title>`)
      .replace(/<h1>[^<]*现场导播、场景轮播与音效控台<\/h1>/, `<h1>${brandName} · 现场导播、场景轮播与音效控台</h1>`);
  }
  return html;
}

for (const name of ['join', 'screen', 'admin', 'qr']) {
  const file = path.join(output, name + '.html');
  let html = (await readFile(file, 'utf8')).replaceAll('/api/qrcode.svg', '/functions/v1/app/venue/qrcode.svg');
  html = stampHtmlBranding(name, html, eventConfig);
  if (name === 'admin') {
    html = html.replace('<script type="module">', '<script type="module">\nimport "/js/siteBoot.mjs";');
  }
  await writeFile(file, html);
  await mkdir(path.join(output, name), { recursive: true });
  await writeFile(path.join(output, name, 'index.html'), html);
}

let index = await readFile(path.join(output, 'join.html'), 'utf8');
index = index.replace(
  '<head>',
  '<head><script>const view=new URLSearchParams(location.search).get("view");if(view==="screen"||location.pathname==="/screen")location.replace("/screen.html");if(view==="qr"||location.pathname==="/qr")location.replace("/qr.html");if(view==="admin"||location.pathname==="/admin")location.replace("/admin.html");</script>'
);
await writeFile(path.join(output, 'index.html'), index);

const files = [];
async function scan(directory) {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, item.name);
    if (item.isSymbolicLink()) throw Error('禁止打包符号链接');
    if (item.isDirectory()) await scan(file);
    else {
      const bytes = await readFile(file);
      files.push({
        path: path.relative(root, file),
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
    }
  }
}
await scan(output);
await scan(path.join(root, 'function'));
await mkdir(path.join(root, 'evidence/site-migration'), { recursive: true });
await writeFile(
  path.join(root, 'evidence/site-migration/build.json'),
  JSON.stringify(
    {
      builtAt: new Date().toISOString(),
      theme: eventConfig.slug,
      configSource: configSource ? path.relative(root, configSource) : 'default',
      adminSecretSource,
      files,
    },
    null,
    2
  )
);
console.log(
  JSON.stringify({
    theme: eventConfig.slug,
    output,
    files: files.length,
    bytes: files.reduce((sum, file) => sum + file.bytes, 0),
  })
);
