// 将命令行传入的活动参数写入目标项目的 event.config.json，并执行 ADR-001 红线校验。
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const args = process.argv.slice(2);
const targetDir = args.shift();
if (!targetDir) {
  console.error('用法: node apply-config.mjs <项目目录> [--name ...] [--badge ...] [--website ...]');
  process.exit(1);
}

const configPath = path.join(targetDir, 'event.config.json');
const cfg = JSON.parse(await readFile(configPath, 'utf8'));

for (let i = 0; i < args.length; i += 2) {
  const flag = args[i];
  const val = args[i + 1];
  if (val === undefined) continue;
  switch (flag) {
    case '--name':
      cfg.brand.name = val;
      break;
    case '--short-name':
      cfg.brand.shortName = val;
      break;
    case '--badge':
      cfg.brand.badge = val;
      break;
    case '--organizer':
      cfg.brand.organizer = val;
      cfg.brand.coBrandLabel = val;
      break;
    case '--venue':
      cfg.brand.venue = val;
      break;
    case '--date-label':
      cfg.brand.dateLabel = val;
      break;
    case '--website':
      if (!/^https?:\/\//.test(val) || /\/join(\b|\/|\?|#)/i.test(val)) {
        throw new Error('违反 ADR-001：--website 必须为合法 http/https 官网链接且严禁指向 /join 入场页');
      }
      cfg.brand.websiteUrl = val;
      break;
    case '--accent':
      if (/^#[0-9a-fA-F]{6}$/.test(val)) cfg.theme.accentColor = val;
      break;
    case '--secondary':
      if (/^#[0-9a-fA-F]{6}$/.test(val)) cfg.theme.secondaryColor = val;
      break;
    case '--subject-policy':
      if (val === 'any' || val === 'single_person') cfg.avatar.subjectPolicy = val;
      break;
    case '--easter-keyword':
      cfg.easterEgg.keyword = val;
      break;
  }
}

cfg.brand.shareFooterText = `【${cfg.brand.badge} · ${cfg.brand.name}】`;
cfg.easterEgg.label = `${cfg.brand.badge} 彩蛋`;
const slugBase = String(cfg.brand.shortName || cfg.brand.badge || 'custom-event')
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-+|-+$/g, '') || 'custom-event';
cfg.slug = slugBase;
cfg.avatar.scope = `${slugBase}-avatar-v1`;

await writeFile(configPath, JSON.stringify(cfg, null, 2) + '\n');
console.log(JSON.stringify({ updated: configPath, slug: cfg.slug, name: cfg.brand.name, badge: cfg.brand.badge }));
