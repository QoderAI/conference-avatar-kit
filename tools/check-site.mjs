// 检查当前实际发布的目录与构建产物完整性。
import { readdir, readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
let adminSecret = String(process.env.ADMIN_KEY || '').trim();
if (!adminSecret && process.env.ADMIN_KEY_FILE && existsSync(process.env.ADMIN_KEY_FILE)) {
  adminSecret = (await readFile(process.env.ADMIN_KEY_FILE, 'utf8')).trim();
}

let scripts = 0;
let files = 0;
async function inspect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) throw Error(`发布包含符号链接：${file}`);
    if (entry.isDirectory()) { await inspect(file); continue; }
    files++;
    if (/\.(?:mjs|js)$/.test(file)) {
      const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
      if (result.status !== 0) throw Error(result.stderr);
      scripts++;
    }
    if (/\.(?:mjs|js|ts|html|css)$/.test(file)) {
      const text = await readFile(file, 'utf8');
      if (/\[Showing lines \d+-\d+ of|BEGIN (?:RSA |OPENSSH )?PRIVATE KEY/.test(text)) {
        throw Error(`发布文件内容异常：${file}`);
      }
      if (adminSecret && adminSecret !== 'dev-local-admin-key-change-me-before-prod' && text.includes(adminSecret)) {
        throw Error(`检测到明文管理密钥泄露风险：${file}`);
      }
    }
  }
}

for (const directory of ['dist', 'function']) await inspect(path.join(root, directory));
for (const file of ['dist/index.html', 'dist/join.html', 'dist/screen.html', 'dist/qr.html', 'dist/admin.html', 'dist/js/siteBoot.mjs', 'function/index.ts', 'function/venue/adminVerifier.mjs']) {
  if (!(await stat(path.join(root, file))).isFile()) throw Error(`缺少入口：${file}`);
}
console.log(`PASS：当前发布包 ${files} 个文件，${scripts} 个 JavaScript 模块语法与必需入口完整。`);
