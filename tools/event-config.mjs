import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_EVENT_CONFIG = {
  slug: 'default-tech-summit',
  brand: {
    name: '2027 开发者技术大会',
    shortName: 'TECH SUMMIT',
    badge: 'BUILD NEXT',
    organizer: 'TECH SUMMIT',
    coBrandLabel: 'TECH SUMMIT × Qoder',
    venue: '上海 · 国际会议中心',
    dateLabel: 'BUILD NEXT · 2027',
    websiteUrl: 'https://qoder.com',
    shareFooterText: '【BUILD NEXT · 2027 开发者技术大会】',
    useCustomKvImage: false,
  },
  theme: {
    accentColor: '#10b981',
    secondaryColor: '#38bdf8',
    themeColor: '#080d1e',
    rarityEdition: 'FOIL · 大会限定',
  },
  scenes: {
    indoorLabel: '🏛️ 内场主舞台',
    outdoorLabel: '🌳 户外广场',
    indoorWalkZone: [0.425, 0.935],
    outdoorWalkZone: [0.565, 0.955],
    rotateIntervalSec: 120,
  },
  easterEgg: {
    keyword: '2027',
    label: 'BUILD NEXT 彩蛋',
    tokens: ['{ 2027 }', '</> BUILD', '{ NEXT }', '✨ AI ON', '🚀 SHIP IT', '⚡ 1024'],
  },
  capacity: {
    maxOnStage: 48,
    defaultImageConcurrency: 100,
  },
  avatar: {
    scope: 'conference-avatar-kit-default-v1',
    stylePrompt: 'chunky 2-head-tall 16-bit chibi pixel game character',
    agentName: 'Conference Avatar Artist',
    subjectPolicy: 'any',
  },
};

function mergeConfig(base, override) {
  const out = structuredClone(base);
  if (!override || typeof override !== 'object') return out;
  for (const [k, v] of Object.entries(override)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object') {
      out[k] = { ...out[k], ...v };
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

export function validateEventConfig(cfg) {
  const errors = [];
  if (!cfg.slug || !/^[a-z0-9-]+$/.test(cfg.slug)) {
    errors.push('slug 必须为小写字母、数字或连字符（如 my-summit-2027）');
  }
  if (!cfg.brand?.name?.trim()) errors.push('brand.name 不能为空');
  if (!cfg.brand?.badge?.trim()) errors.push('brand.badge 不能为空');
  // ADR-001 强底线：分享卡导流链接严禁指向活动入场路径 /join
  const webUrl = String(cfg.brand?.websiteUrl || '');
  if (!/^https?:\/\//.test(webUrl)) {
    errors.push('brand.websiteUrl 必须为合法 http/https 链接');
  } else if (/\/join(\b|\/|\?|#)/i.test(webUrl)) {
    errors.push('违反 ADR-001：brand.websiteUrl 禁止指向 /join 入场页，防止场外扫码挤占会场算力');
  }
  const maxOnStage = Number(cfg.capacity?.maxOnStage);
  if (!Number.isInteger(maxOnStage) || maxOnStage < 8 || maxOnStage > 120) {
    errors.push('capacity.maxOnStage 必须为 8~120 的整数');
  }
  if (!cfg.avatar?.scope || !/^[a-zA-Z0-9_-]+$/.test(cfg.avatar.scope)) {
    errors.push('avatar.scope 必须为字母、数字、下划线或连字符');
  }
  if (!cfg.avatar?.stylePrompt?.trim()) {
    errors.push('avatar.stylePrompt 不能为空');
  }
  return errors;
}

export async function loadEventConfig(rootDir, themeName = process.env.EVENT_THEME || '') {
  const candidates = [];
  if (themeName) {
    candidates.push(path.join(rootDir, 'themes', themeName, 'event.config.json'));
  }
  candidates.push(path.join(rootDir, 'event.config.json'));
  candidates.push(path.join(rootDir, 'themes', 'default-tech-summit', 'event.config.json'));

  let chosenPath = null;
  let raw = {};
  for (const p of candidates) {
    if (existsSync(p)) {
      chosenPath = p;
      raw = JSON.parse(await readFile(p, 'utf8'));
      break;
    }
  }
  const config = mergeConfig(DEFAULT_EVENT_CONFIG, raw);
  const errors = validateEventConfig(config);
  if (errors.length) {
    throw new Error(`event.config.json 校验失败 (${chosenPath || 'default'}):\n- ${errors.join('\n- ')}`);
  }
  return { config, sourcePath: chosenPath };
}

export function renderEventConfigModule(config) {
  return `// 自动生成自 event.config.json，支持导播台实时覆写（venue.eventBranding）。
const BASE_EVENT_CONFIG = ${JSON.stringify(config, null, 2)};
export const EVENT_CONFIG = structuredClone(BASE_EVENT_CONFIG);
const listeners = new Set();

export function onEventConfigChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function applyRuntimeEventBranding(override) {
  if (!override || typeof override !== 'object') return false;
  const prev = JSON.stringify(EVENT_CONFIG);
  const str = (v, fallback, max = 80) => {
    if (typeof v !== 'string') return fallback;
    const trimmed = v.trim();
    return trimmed ? trimmed.slice(0, max) : fallback;
  };
  EVENT_CONFIG.brand.name = str(override.name, BASE_EVENT_CONFIG.brand.name, 48);
  EVENT_CONFIG.brand.shortName = str(override.shortName, BASE_EVENT_CONFIG.brand.shortName, 36);
  EVENT_CONFIG.brand.badge = str(override.badge, BASE_EVENT_CONFIG.brand.badge, 32);
  EVENT_CONFIG.brand.organizer = str(override.organizer, BASE_EVENT_CONFIG.brand.organizer, 36);
  EVENT_CONFIG.brand.venue = str(override.venue, BASE_EVENT_CONFIG.brand.venue, 48);
  EVENT_CONFIG.brand.dateLabel = str(override.dateLabel, BASE_EVENT_CONFIG.brand.dateLabel, 40);
  if (typeof override.websiteUrl === 'string' && /^https?:\\/\\//.test(override.websiteUrl.trim()) && !/\\/join(\\b|\\/|\\?|#)/i.test(override.websiteUrl)) {
    EVENT_CONFIG.brand.websiteUrl = override.websiteUrl.trim().slice(0, 200);
  }
  EVENT_CONFIG.brand.shareFooterText = str(override.shareFooterText, \`【\${EVENT_CONFIG.brand.badge} · \${EVENT_CONFIG.brand.name}】\`, 64);
  if (typeof override.useCustomKvImage === 'boolean') {
    EVENT_CONFIG.brand.useCustomKvImage = override.useCustomKvImage;
  }
  if (typeof override.accentColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(override.accentColor.trim())) {
    EVENT_CONFIG.theme.accentColor = override.accentColor.trim();
  }
  if (typeof override.secondaryColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(override.secondaryColor.trim())) {
    EVENT_CONFIG.theme.secondaryColor = override.secondaryColor.trim();
  }
  EVENT_CONFIG.scenes.indoorLabel = str(override.indoorLabel, BASE_EVENT_CONFIG.scenes.indoorLabel, 24);
  EVENT_CONFIG.scenes.outdoorLabel = str(override.outdoorLabel, BASE_EVENT_CONFIG.scenes.outdoorLabel, 24);
  EVENT_CONFIG.easterEgg.keyword = str(override.easterKeyword, BASE_EVENT_CONFIG.easterEgg.keyword, 16);
  EVENT_CONFIG.easterEgg.label = str(override.easterLabel, \`\${EVENT_CONFIG.brand.badge} 彩蛋\`, 32);
  if (override.subjectPolicy === 'single_person' || override.subjectPolicy === 'any') {
    EVENT_CONFIG.avatar.subjectPolicy = override.subjectPolicy;
  }
  const changed = JSON.stringify(EVENT_CONFIG) !== prev;
  if (changed) {
    for (const fn of listeners) {
      try { fn(EVENT_CONFIG); } catch {}
    }
  }
  return changed;
}
`;
}
