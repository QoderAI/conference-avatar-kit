// 将当前 conference-avatar-kit 精简模板同步到标准目录 skills/conference-avatar-game/assets/template，
// 以便支持 `npx skills add <repo-url> --skill conference-avatar-game` 开箱即用；传入 --install 同时安装到 ~/.agents/skills。
import { cp, mkdir, rm, readdir, stat, chmod } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const skillName = 'conference-avatar-game';
const outDir = path.join(root, 'skills', skillName);
const templateDir = path.join(outDir, 'assets', 'template');
const shouldInstall = process.argv.includes('--install');

const EXCLUDE_TOP = new Set(['.git', 'dist', 'dist-skill', 'evidence', 'node_modules', 'skill', 'skills', '.preview-server.log']);

await rm(templateDir, { recursive: true, force: true });
await mkdir(templateDir, { recursive: true });
await chmod(path.join(outDir, 'scripts', 'scaffold.sh'), 0o755);

// 复制精简后的完整可运行工程模板（排除 9.7MB 可选 mediapipe wasm，保持 Skill 轻量化）
for (const entry of await readdir(root, { withFileTypes: true })) {
  if (EXCLUDE_TOP.has(entry.name)) continue;
  const src = path.join(root, entry.name);
  const dst = path.join(templateDir, entry.name);
  await cp(src, dst, {
    recursive: true,
    filter: (item) => {
      const rel = path.relative(root, item);
      if (rel.startsWith(path.join('referenceSite', 'public', 'vendor', 'mediapipe'))) return false;
      if (rel.startsWith(path.join('docs', 'images'))) return false;
      return true;
    },
  });
}

let totalFiles = 0;
let totalBytes = 0;
async function measure(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await measure(full);
    else {
      totalFiles++;
      totalBytes += (await stat(full)).size;
    }
  }
}
await measure(outDir);

let installedPath = null;
if (shouldInstall) {
  const skillsRoot = path.join(os.homedir(), '.agents', 'skills');
  installedPath = path.join(skillsRoot, skillName);
  await rm(installedPath, { recursive: true, force: true });
  await mkdir(skillsRoot, { recursive: true });
  await cp(outDir, installedPath, { recursive: true });
  await chmod(path.join(installedPath, 'scripts', 'scaffold.sh'), 0o755);
}

console.log(
  JSON.stringify(
    {
      skillName,
      outDir,
      installedPath,
      files: totalFiles,
      sizeMB: Number((totalBytes / 1024 / 1024).toFixed(2)),
    },
    null,
    2
  )
);
