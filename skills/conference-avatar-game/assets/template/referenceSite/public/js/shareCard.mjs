// 像素分身高清分享卡片渲染引擎（支持动态主题品牌、双场景切换与官网二维码导流）

import { ensurePartAtlas } from './atlasMeta.mjs';
import { drawSpriteFrame, drawSpriteReflection } from './pixelRenderer.mjs';
import { buildQrMatrix } from './qrMatrix.mjs';
import { EVENT_CONFIG } from './eventConfig.mjs';

const CARD_W = 1080;
const CARD_H = 1620;
const OFFICIAL_SUMMIT_URL = EVENT_CONFIG.brand.websiteUrl || 'https://qoder.com';
const FONT_SANS = '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';
const FONT_MONO = '"SF Mono", ui-monospace, Menlo, Consolas, monospace';

const GEEK_CARD_TRAITS = [
  { chips: '+2027 算力', mult: '×10 交付', tag: 'Vibe Coding' },
  { chips: '+1024 灵感', mult: '×8 提效', tag: '一次编过' },
  { chips: '+4096 脑洞', mult: '×12 暴击', tag: '全栈狂飙' },
  { chips: '+2048 语境', mult: '×9 丝滑', tag: '零 Bug 圣体' },
  { chips: '+3072 创意', mult: '×11 加速', tag: 'Agent 架构' },
  { chips: '+2027 代码', mult: '×10 上线', tag: '极速上线' },
  { chips: '+1600 气场', mult: '×7 闪耀', tag: 'C位极客' },
  { chips: '+8192 并发', mult: '×16 拉满', tag: '高能研发' }
];

function hashSeed(text) {
  let h = 2166136261;
  const str = String(text || 'qoderx');
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function computeCollectorMeta(nickname, avatar) {
  const seed = hashSeed(`${nickname || ''}|${avatar?.aiSpriteUrl || ''}|${avatar?.face || ''}|${avatar?.body || ''}`);
  const serial = String(1 + (seed % 2027)).padStart(4, '0');
  const trait = GEEK_CARD_TRAITS[seed % GEEK_CARD_TRAITS.length];
  const isCustomAi = Boolean(avatar?.useAiSprite && avatar?.aiSpriteUrl && !avatar.aiSpriteUrl.startsWith('/assets/crowd/'));
  const isQoduck = avatar?.face === 'face-qoduck' && !avatar?.useAiSprite;
  const rarity = isCustomAi
    ? { code: '✦✦✦ SAR', edition: 'HOLO · AI 专属', accent: '#fde047', border: 'rgba(253, 224, 71, 0.58)', bg: 'rgba(251, 191, 36, 0.16)' }
    : isQoduck
      ? { code: '★ UR', edition: 'GOLD · QODUCK', accent: '#fef08a', border: 'rgba(250, 204, 21, 0.62)', bg: 'rgba(250, 204, 21, 0.18)' }
      : { code: '✦✦ SR', edition: EVENT_CONFIG.theme?.rarityEdition || 'FOIL · 大会限定', accent: '#6ee7b7', border: 'rgba(52, 211, 153, 0.55)', bg: 'rgba(16, 185, 129, 0.16)' };
  return { serial, trait, rarity };
}

function drawHoloSparkle(ctx, x, y, r, color) {
  ctx.save();
  ctx.translate(x, y);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(0, -r);
  ctx.quadraticCurveTo(r * 0.16, -r * 0.16, r, 0);
  ctx.quadraticCurveTo(r * 0.16, r * 0.16, 0, r);
  ctx.quadraticCurveTo(-r * 0.16, r * 0.16, -r, 0);
  ctx.quadraticCurveTo(-r * 0.16, -r * 0.16, 0, -r);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

const bgCache = new Map();

function loadImageCached(src) {
  if (bgCache.has(src)) return bgCache.get(src);
  const p = new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
  bgCache.set(src, p);
  return p;
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

// 绘制通用主办方品牌徽标（按 EVENT_CONFIG 主题色与主办方名称动态渲染，不绑定特定厂商）
function drawOrganizerBrand(ctx, x, y) {
  ctx.save();
  ctx.translate(x, y);
  const accent = EVENT_CONFIG.theme?.accentColor || '#10b981';
  const secondary = EVENT_CONFIG.theme?.secondaryColor || '#38bdf8';
  const g = ctx.createLinearGradient(0, 0, 44, 36);
  g.addColorStop(0, secondary);
  g.addColorStop(1, accent);
  ctx.strokeStyle = g;
  ctx.fillStyle = 'rgba(15, 23, 42, 0.72)';
  ctx.lineWidth = 3;
  drawRoundedRect(ctx, 0, 0, 40, 36, 10);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = g;
  ctx.font = `800 18px ${FONT_MONO}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('{}', 20, 18);

  ctx.fillStyle = '#ffffff';
  ctx.font = `700 30px ${FONT_SANS}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(EVENT_CONFIG.brand.organizer || EVENT_CONFIG.brand.shortName || 'SUMMIT', 54, 19);
  ctx.restore();
}

function drawPixelBrackets(ctx, x, y, w, h, len = 24, color = '#6ee7b7') {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 4;
  ctx.lineCap = 'square';
  const corners = [
    [[x, y + len], [x, y], [x + len, y]],
    [[x + w - len, y], [x + w, y], [x + w, y + len]],
    [[x, y + h - len], [x, y + h], [x + len, y + h]],
    [[x + w - len, y + h], [x + w, y + h], [x + w, y + h - len]]
  ];
  for (const pts of corners) {
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    ctx.lineTo(pts[1][0], pts[1][1]);
    ctx.lineTo(pts[2][0], pts[2][1]);
    ctx.stroke();
  }
  ctx.restore();
}

function drawQrOnCanvas(ctx, url, x, y, boxSize) {
  const { size, modules } = buildQrMatrix(url);
  const quiet = 3;
  const total = size + quiet * 2;
  const cell = Math.max(2, Math.floor(boxSize / total));
  const gridPx = cell * total;
  const startX = Math.round(x + (boxSize - gridPx) / 2);
  const startY = Math.round(y + (boxSize - gridPx) / 2);

  ctx.save();
  drawRoundedRect(ctx, x, y, boxSize, boxSize, 18);
  ctx.fillStyle = '#ffffff';
  ctx.fill();

  ctx.fillStyle = '#071026';
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      if (!modules[row][col]) continue;
      const rx = startX + (col + quiet) * cell;
      const ry = startY + (row + quiet) * cell;
      ctx.fillRect(rx, ry, cell, cell);
    }
  }
  ctx.restore();
}

function resolveStyleBadge(avatar) {
  if (avatar?.useAiSprite && avatar?.aiSpriteUrl) return '✨ AI 专属精灵';
  if (avatar?.face === 'face-qoduck') return '🦆 Qoduck 限定造型';
  const count = Array.isArray(avatar?.accessories) ? avatar.accessories.length : 0;
  if (count >= 3) return `⚡ 潮流叠戴 ×${count}`;
  if (count > 0) return `🎨 定制潮搭 ×${count}`;
  return '⚡ 官方像素极客';
}

export async function renderAvatarShareCard({
  avatar,
  nickname = '大会嘉宾',
  pose = 'idle',
  theme = 'indoor',
  joinUrl = OFFICIAL_SUMMIT_URL
}) {
  const useCustomKv = Boolean(EVENT_CONFIG.brand.useCustomKvImage);
  const bgSrc = theme === 'outdoor'
    ? (useCustomKv ? '/assets/kv/venue-outdoor-bg.webp' : null)
    : '/assets/kv/venue-indoor-bg.webp';
  const [bgImg, kvTitleImg, coBrandImg] = await Promise.all([
    bgSrc ? loadImageCached(bgSrc) : Promise.resolve(null),
    useCustomKv ? loadImageCached('/assets/kv/custom-title.webp') : Promise.resolve(null),
    useCustomKv ? loadImageCached('/assets/kv/custom-logo.webp') : Promise.resolve(null),
    new Promise((resolve) => {
      const ready = ensurePartAtlas((img) => resolve(img));
      if (ready) resolve(img => img);
      setTimeout(() => resolve(null), 600);
    })
  ]);

  const canvas = document.createElement('canvas');
  canvas.width = CARD_W;
  canvas.height = CARD_H;
  const ctx = canvas.getContext('2d');

  // 1. 背景层：深邃赛博渐变 + 实景会场底图氛围融合
  const baseGrad = ctx.createLinearGradient(0, 0, CARD_W, CARD_H);
  if (theme === 'outdoor') {
    baseGrad.addColorStop(0, '#091834');
    baseGrad.addColorStop(0.5, '#0b1c3e');
    baseGrad.addColorStop(1, '#060c1c');
  } else {
    baseGrad.addColorStop(0, '#050a1a');
    baseGrad.addColorStop(0.5, '#091432');
    baseGrad.addColorStop(1, '#050916');
  }
  ctx.fillStyle = baseGrad;
  ctx.fillRect(0, 0, CARD_W, CARD_H);

  if (bgImg) {
    ctx.save();
    const scale = Math.max(CARD_W / bgImg.naturalWidth, (CARD_H * 0.72) / bgImg.naturalHeight);
    const dw = bgImg.naturalWidth * scale;
    const dh = bgImg.naturalHeight * scale;
    ctx.globalAlpha = theme === 'outdoor' ? 0.44 : 0.56;
    ctx.drawImage(bgImg, (CARD_W - dw) / 2, -20, dw, dh);
    ctx.restore();

    // 顶部与底部暗角融色，确保文字高对比度
    const vignette = ctx.createLinearGradient(0, 0, 0, CARD_H);
    vignette.addColorStop(0, 'rgba(5, 10, 26, 0.82)');
    vignette.addColorStop(0.24, 'rgba(7, 15, 36, 0.42)');
    vignette.addColorStop(0.58, 'rgba(6, 13, 32, 0.78)');
    vignette.addColorStop(1, 'rgba(4, 8, 20, 0.98)');
    ctx.fillStyle = vignette;
    ctx.fillRect(0, 0, CARD_W, CARD_H);
  }

  // 精细像素点阵底纹 + 实体收藏卡外金属镶边（Pokémon TCG 闪卡边框感）
  ctx.save();
  ctx.fillStyle = 'rgba(148, 163, 184, 0.08)';
  for (let gx = 32; gx < CARD_W; gx += 36) {
    for (let gy = 32; gy < CARD_H; gy += 36) {
      ctx.fillRect(gx, gy, 2, 2);
    }
  }
  const outerFoil = ctx.createLinearGradient(0, 0, CARD_W, CARD_H);
  outerFoil.addColorStop(0, 'rgba(56, 189, 248, 0.55)');
  outerFoil.addColorStop(0.28, 'rgba(46, 230, 138, 0.42)');
  outerFoil.addColorStop(0.55, 'rgba(253, 224, 71, 0.38)');
  outerFoil.addColorStop(0.82, 'rgba(167, 139, 250, 0.48)');
  outerFoil.addColorStop(1, 'rgba(56, 189, 248, 0.55)');
  drawRoundedRect(ctx, 14, 14, CARD_W - 28, CARD_H - 28, 34);
  ctx.lineWidth = 4;
  ctx.strokeStyle = outerFoil;
  ctx.stroke();
  ctx.restore();

  const collector = computeCollectorMeta(nickname, avatar);

  // 2. 顶部主办方品牌栏 + 右侧专属编号
  if (coBrandImg) {
    const logoW = 368;
    const logoH = Math.round((coBrandImg.naturalHeight / Math.max(1, coBrandImg.naturalWidth)) * logoW);
    ctx.save();
    ctx.drawImage(coBrandImg, 60, 52, logoW, logoH);
    ctx.restore();
  } else {
    drawOrganizerBrand(ctx, 60, 56);
  }

  ctx.save();
  const serialText = `NO.${collector.serial} / 2027`;
  ctx.font = `700 21px ${FONT_MONO}`;
  const serialW = Math.max(204, Math.round(ctx.measureText(serialText).width + 34));
  drawRoundedRect(ctx, CARD_W - 60 - serialW, 54, serialW, 38, 19);
  ctx.fillStyle = 'rgba(10, 20, 46, 0.72)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.32)';
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.fillStyle = '#cbd5e1';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(serialText, CARD_W - 60 - serialW / 2, 74);
  ctx.restore();

  // 3. 大会主视觉 KV 标准标题锁字（直接采用官方 KV 原版像素字型）
  if (kvTitleImg) {
    const targetW = 592;
    const targetH = Math.round((kvTitleImg.naturalHeight / Math.max(1, kvTitleImg.naturalWidth)) * targetW);
    const drawX = Math.round((CARD_W - targetW) / 2);
    const drawY = 112;
    ctx.save();
    ctx.drawImage(kvTitleImg, drawX, drawY, targetW, targetH);
    ctx.restore();
  } else {
    ctx.save();
    ctx.textAlign = 'center';
    ctx.fillStyle = '#e2e8f0';
    ctx.font = `800 54px ${FONT_SANS}`;
    ctx.fillText(EVENT_CONFIG.brand.name, CARD_W / 2, 184);

    const titleGrad = ctx.createLinearGradient(340, 224, 740, 224);
    titleGrad.addColorStop(0, EVENT_CONFIG.theme?.secondaryColor || '#38bdf8');
    titleGrad.addColorStop(0.5, '#2ee68a');
    titleGrad.addColorStop(1, '#6ee7b7');
    ctx.fillStyle = titleGrad;
    ctx.font = `900 76px ${FONT_SANS}`;
    ctx.fillText(EVENT_CONFIG.brand.badge, CARD_W / 2, 266);

    ctx.fillStyle = '#6ee7b7';
    ctx.font = `700 24px ${FONT_MONO}`;
    ctx.fillText('CODING ON >>>', CARD_W / 2, 314);
    ctx.restore();
  }

  // 4. 中央 Pokémon TCG 全图闪卡 × 小丑牌倍率展台卡片（含底部大会官网二维码导流坞）
  const cardX = 58;
  const cardY = 370;
  const cardW = CARD_W - 116;
  const cardH = 1192;

  // 双层金属镭射虹彩边框（Pokémon TCG Full-Art Holo 质感）
  ctx.save();
  const borderGrad = ctx.createLinearGradient(cardX, cardY, cardX + cardW, cardY + cardH);
  borderGrad.addColorStop(0, '#38bdf8');
  borderGrad.addColorStop(0.24, '#2ee68a');
  borderGrad.addColorStop(0.50, '#fde047');
  borderGrad.addColorStop(0.76, '#f472b6');
  borderGrad.addColorStop(1, '#818cf8');

  drawRoundedRect(ctx, cardX, cardY, cardW, cardH, 36);
  ctx.fillStyle = 'rgba(7, 15, 36, 0.80)';
  ctx.fill();
  ctx.lineWidth = 7;
  ctx.strokeStyle = borderGrad;
  ctx.stroke();

  // 内层金属高光倒角线
  drawRoundedRect(ctx, cardX + 9, cardY + 9, cardW - 18, cardH - 18, 28);
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
  ctx.stroke();

  // 内部舞台聚光灯 + 45° 全息彩虹棱镜扫光 + 细微全息星芒（位于角色后层，确保像素边缘绝对锐利）
  ctx.save();
  drawRoundedRect(ctx, cardX + 10, cardY + 10, cardW - 20, cardH - 20, 27);
  ctx.clip();

  const beam = ctx.createRadialGradient(CARD_W / 2, cardY + 90, 20, CARD_W / 2, cardY + 380, 470);
  beam.addColorStop(0, 'rgba(56, 189, 248, 0.26)');
  beam.addColorStop(0.45, 'rgba(46, 230, 138, 0.12)');
  beam.addColorStop(1, 'rgba(7, 15, 36, 0)');
  ctx.fillStyle = beam;
  ctx.fillRect(cardX, cardY, cardW, cardH);

  // 45° 斜向棱镜全息反光带（Polychrome / Holo Foil）
  const holoSheen = ctx.createLinearGradient(cardX, cardY, cardX + cardW, cardY + cardH * 0.82);
  holoSheen.addColorStop(0.08, 'rgba(56, 189, 248, 0)');
  holoSheen.addColorStop(0.26, 'rgba(56, 189, 248, 0.08)');
  holoSheen.addColorStop(0.40, 'rgba(46, 230, 138, 0.09)');
  holoSheen.addColorStop(0.52, 'rgba(253, 224, 71, 0.07)');
  holoSheen.addColorStop(0.64, 'rgba(244, 114, 182, 0.08)');
  holoSheen.addColorStop(0.76, 'rgba(129, 140, 248, 0.07)');
  holoSheen.addColorStop(0.92, 'rgba(56, 189, 248, 0)');
  ctx.fillStyle = holoSheen;
  ctx.fillRect(cardX, cardY, cardW, cardH);

  // 极细斜向金属全息拉丝纹理
  ctx.save();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.028)';
  ctx.lineWidth = 2;
  for (let d = -cardH; d < cardW + cardH; d += 26) {
    ctx.beginPath();
    ctx.moveTo(cardX + d, cardY);
    ctx.lineTo(cardX + d - cardH * 0.55, cardY + cardH);
    ctx.stroke();
  }
  ctx.restore();

  // 全息闪卡星芒点缀（避开居中人物区域）
  const sparkles = [
    [cardX + 132, cardY + 188, 13, 'rgba(110, 231, 183, 0.65)'],
    [cardX + cardW - 144, cardY + 216, 15, 'rgba(253, 224, 71, 0.62)'],
    [cardX + 168, cardY + 478, 9, 'rgba(56, 189, 248, 0.55)'],
    [cardX + cardW - 156, cardY + 520, 11, 'rgba(244, 114, 182, 0.55)'],
    [cardX + 218, cardY + 292, 7, 'rgba(255, 255, 255, 0.48)'],
    [cardX + cardW - 224, cardY + 340, 8, 'rgba(255, 255, 255, 0.45)']
  ];
  for (const [sx, sy, sr, sc] of sparkles) {
    drawHoloSparkle(ctx, sx, sy, sr, sc);
  }

  // 舞台地台光晕圆环
  const floorY = cardY + 754;
  ctx.save();
  ctx.translate(CARD_W / 2, floorY);
  ctx.scale(1, 0.28);
  const ringGrad = ctx.createRadialGradient(0, 0, 30, 0, 0, 252);
  ringGrad.addColorStop(0, 'rgba(46, 230, 138, 0.36)');
  ringGrad.addColorStop(0.55, 'rgba(56, 189, 248, 0.18)');
  ringGrad.addColorStop(1, 'rgba(56, 189, 248, 0)');
  ctx.fillStyle = ringGrad;
  ctx.beginPath();
  ctx.arc(0, 0, 252, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = 'rgba(110, 231, 183, 0.48)';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.arc(0, 0, 186, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
  ctx.restore();

  // 卡片四角像素装饰括弧
  drawPixelBrackets(ctx, cardX + 26, cardY + 26, cardW - 52, cardH - 52, 24, 'rgba(110, 231, 183, 0.62)');

  // 卡片顶栏：TCG 稀有度星标 + 极客词条（左） & 镀膜版本标签（右）
  ctx.save();
  const leftLabel = `${collector.rarity.code} · ${collector.trait.tag}`;
  ctx.font = `700 22px ${FONT_SANS}`;
  const leftW = Math.max(250, Math.round(ctx.measureText(leftLabel).width + 44));
  drawRoundedRect(ctx, cardX + 48, cardY + 42, leftW, 44, 22);
  ctx.fillStyle = collector.rarity.bg;
  ctx.fill();
  ctx.strokeStyle = collector.rarity.border;
  ctx.lineWidth = 1.8;
  ctx.stroke();
  ctx.fillStyle = collector.rarity.accent;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(leftLabel, cardX + 48 + leftW / 2, cardY + 65);

  const rightLabel = collector.rarity.edition;
  ctx.font = `700 21px ${FONT_MONO}`;
  const rightW = Math.max(226, Math.round(ctx.measureText(rightLabel).width + 42));
  drawRoundedRect(ctx, cardX + cardW - 48 - rightW, cardY + 42, rightW, 44, 22);
  ctx.fillStyle = 'rgba(15, 23, 42, 0.76)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.48)';
  ctx.lineWidth = 1.8;
  ctx.stroke();
  ctx.fillStyle = '#bae6fd';
  ctx.fillText(rightLabel, cardX + cardW - 48 - rightW / 2, cardY + 65);
  ctx.restore();

  // 5. 高清像素角色本体 + 地面软阴影 + 镜面倒影
  const poseMap = { idle: 0, walk: 1, jump: 4, dance: 7, coding: 9 };
  const poseIdx = poseMap[pose] ?? 0;
  const avatarScale = 15.0;

  // 镜面倒影
  drawSpriteReflection(ctx, avatar, poseIdx, CARD_W / 2, floorY, avatarScale, 1, 0.64);

  // 脚底柔和接触阴影
  ctx.save();
  ctx.translate(CARD_W / 2, floorY + 2);
  ctx.scale(1, 0.28);
  const sh = ctx.createRadialGradient(0, 0, 10, 0, 0, 136);
  sh.addColorStop(0, 'rgba(2, 6, 18, 0.48)');
  sh.addColorStop(0.55, 'rgba(2, 6, 18, 0.20)');
  sh.addColorStop(1, 'rgba(2, 6, 18, 0)');
  ctx.fillStyle = sh;
  ctx.beginPath();
  ctx.arc(0, 0, 136, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // 像素角色本体（锐利像素边缘）
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  drawSpriteFrame(ctx, avatar, poseIdx, CARD_W / 2, floorY, avatarScale);
  ctx.restore();

  // 6. 嘉宾专属昵称铭牌
  ctx.save();
  ctx.textAlign = 'center';
  ctx.fillStyle = '#ffffff';
  ctx.shadowColor = 'rgba(46, 230, 138, 0.45)';
  ctx.shadowBlur = 18;
  ctx.font = `800 62px ${FONT_SANS}`;
  ctx.fillText(String(nickname || '大会嘉宾').slice(0, 14), CARD_W / 2, cardY + 868);
  ctx.shadowBlur = 0;
  ctx.restore();

  // 7. 底部大会官网二维码导流坞（左下二维码 + 右侧引导文案）
  const qrDockX = cardX + 46;
  const qrDockY = cardY + 952;
  const qrDockW = cardW - 92;
  const qrDockH = 182;

  ctx.save();
  drawRoundedRect(ctx, qrDockX, qrDockY, qrDockW, qrDockH, 24);
  ctx.fillStyle = 'rgba(8, 17, 40, 0.80)';
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.30)';
  ctx.stroke();

  const qrSize = 142;
  const qrX = qrDockX + 20;
  const qrY = qrDockY + Math.round((qrDockH - qrSize) / 2);
  drawQrOnCanvas(ctx, joinUrl || OFFICIAL_SUMMIT_URL, qrX, qrY, qrSize);

  const copyX = qrX + qrSize + 28;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';

  ctx.fillStyle = '#cbd5e1';
  ctx.font = `600 26px ${FONT_SANS}`;
  ctx.fillText('扫一扫，进入', copyX, qrDockY + 68);

  const copyGrad = ctx.createLinearGradient(copyX, qrDockY + 96, copyX + 540, qrDockY + 132);
  copyGrad.addColorStop(0, '#6ee7b7');
  copyGrad.addColorStop(0.55, '#e0f2fe');
  copyGrad.addColorStop(1, '#38bdf8');
  ctx.fillStyle = copyGrad;
  ctx.font = `700 30px ${FONT_SANS}`;
  ctx.fillText(EVENT_CONFIG.brand.shareFooterText || `【${EVENT_CONFIG.brand.name}】`, copyX, qrDockY + 116);
  ctx.restore();

  ctx.restore();

  const dataUrl = canvas.toDataURL('image/png');
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  return { canvas, dataUrl, blob, width: CARD_W, height: CARD_H };
}
