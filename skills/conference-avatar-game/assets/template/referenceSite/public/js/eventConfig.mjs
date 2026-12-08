// 自动生成自 event.config.json，支持导播台实时覆写（venue.eventBranding）。
const BASE_EVENT_CONFIG = {
  "slug": "default-tech-summit",
  "brand": {
    "name": "2027 开发者技术大会",
    "shortName": "TECH SUMMIT",
    "badge": "BUILD NEXT",
    "organizer": "TECH SUMMIT",
    "coBrandLabel": "TECH SUMMIT × Qoder",
    "venue": "上海 · 国际会议中心",
    "dateLabel": "BUILD NEXT · 2027",
    "websiteUrl": "https://qoder.com",
    "shareFooterText": "【BUILD NEXT · 2027 开发者技术大会】",
    "useCustomKvImage": false
  },
  "theme": {
    "accentColor": "#10b981",
    "secondaryColor": "#38bdf8",
    "themeColor": "#080d1e",
    "rarityEdition": "FOIL · 大会限定"
  },
  "scenes": {
    "indoorLabel": "🏛️ 内场主舞台",
    "outdoorLabel": "🌳 户外广场",
    "indoorWalkZone": [
      0.425,
      0.935
    ],
    "outdoorWalkZone": [
      0.565,
      0.955
    ],
    "rotateIntervalSec": 120
  },
  "easterEgg": {
    "keyword": "2027",
    "label": "BUILD NEXT 彩蛋",
    "tokens": [
      "{ 2027 }",
      "</> BUILD",
      "{ NEXT }",
      "✨ AI ON",
      "🚀 SHIP IT",
      "⚡ 1024"
    ]
  },
  "capacity": {
    "maxOnStage": 48,
    "defaultImageConcurrency": 100
  },
  "avatar": {
    "scope": "conference-avatar-kit-default-v1",
    "stylePrompt": "chunky 2-head-tall 16-bit chibi pixel game character",
    "agentName": "Conference Avatar Artist",
    "subjectPolicy": "any"
  }
};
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
  if (typeof override.websiteUrl === 'string' && /^https?:\/\//.test(override.websiteUrl.trim()) && !/\/join(\b|\/|\?|#)/i.test(override.websiteUrl)) {
    EVENT_CONFIG.brand.websiteUrl = override.websiteUrl.trim().slice(0, 200);
  }
  EVENT_CONFIG.brand.shareFooterText = str(override.shareFooterText, `【${EVENT_CONFIG.brand.badge} · ${EVENT_CONFIG.brand.name}】`, 64);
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
  EVENT_CONFIG.easterEgg.label = str(override.easterLabel, `${EVENT_CONFIG.brand.badge} 彩蛋`, 32);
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
