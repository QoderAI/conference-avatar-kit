// 基于官方 40 款透明像素图集 + 大头贴合版 Qoduck + QCA ImageGen 的分层合成与帧动画编译器

import { ATLAS_COORDS, HAIR_ANCHORS, ACC_ANCHORS, ensurePartAtlas, onPartAtlasReady } from './atlasMeta.mjs';
import { normalizeAvatarConfig } from './catalog.mjs';
import { createAvatarCache } from './avatarCache.mjs';

const FRAME_W = 124;
const FRAME_H = 188;
export const SPRITE_W = 32;
export const SPRITE_H = 48;

export const POSES = [
  'idle',
  'walk1',
  'idleBob',
  'walk2',
  'jump',
  'wave1',
  'wave2',
  'dance1',
  'dance2',
  'coding'
];

const MAX_CACHE_ENTRIES = 256;
const spriteSheetCache = new Map();
const aiSpriteReadyListeners = new Set();
const aiSpriteCache = createAvatarCache(url => new Promise((resolve, reject) => {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => { try { resolve(processAiAvatarImage(img)); } catch (error) { reject(error); } };
  img.onerror = reject;
  img.src = url;
}), {
  onReady(url) {
    for (const fn of aiSpriteReadyListeners) {
      try { fn(url); } catch {}
    }
  }
});
export function retainAiSprites(owner, avatars) { aiSpriteCache.retain(owner, avatars.filter(a => a?.useAiSprite).map(a => a.aiSpriteUrl)); }
export function releaseAiSprites(owner) { aiSpriteCache.release(owner); }
export function preloadAiSprites(urls) {
  for (const url of urls || []) {
    if (url) aiSpriteCache.get(url);
  }
}
export function onAiSpriteReady(listener) {
  if (typeof listener !== 'function') return () => {};
  aiSpriteReadyListeners.add(listener);
  return () => aiSpriteReadyListeners.delete(listener);
}

// 被动监听图集就绪以清空缓存，不在模块加载时强制预拉 1MB atlas.webp（大屏与部件绘制按需触发 ensurePartAtlas）。
onPartAtlasReady(() => {
  spriteSheetCache.clear();
});

function makeAvatarCacheKey(avatar) {
  const accKey = (avatar.accessories || [avatar.accessory]).filter(Boolean).join(',');
  const photoSig =
    avatar.usePhotoFace && Array.isArray(avatar.photoPixels)
      ? `${avatar.photoPixels[0]}_${avatar.photoPixels[55]}`
      : '0';
  return `${avatar.face}|${avatar.hair}|${avatar.body}|${accKey}|${photoSig}`;
}

function drawAtlasPart(ctx, atlas, partId, dx, dy, dw, dh, cropTopRatio = 0) {
  const rect = ATLAS_COORDS[partId];
  if (!rect || !atlas) return;
  const cutSrcY = Math.round(rect.h * cropTopRatio);
  const cutDstY = Math.round(dh * cropTopRatio);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(
    atlas,
    rect.x,
    rect.y + cutSrcY,
    rect.w,
    rect.h - cutSrcY,
    Math.round(dx),
    Math.round(dy + cutDstY),
    Math.round(dw),
    Math.round(dh - cutDstY)
  );
}

// 渲染单件发型并做「正面眉眼净空区 + 戴帽颅顶收拢」精确修剪：
// 1. 保留丰盈的左右鬓角、耳侧垂发与高颅顶轮廓（使头发整体明显大于脸宽）；
// 2. 戴帽时将帽箍线以上的颅顶碎发与丸子自然收入大帽冠内，仅保留帽檐下方的刘海与两侧鬓发；
// 3. 将垂入正面眉眼区 (x=[fxLeft+9..fxLeft+41], y>=fyTop+15) 的刘海尖收齐并补 1px 深色描边，全组合零遮眼。
function drawHairWithEyeClearance(ctx, atlas, hairId, hSpec, fxCenter, fxLeft, fyTop, hasTrimmingHat) {
  const hr = ATLAS_COORDS[hairId] || ATLAS_COORDS['hair-01'];
  const hw = Math.round(hr.w * hSpec.scale);
  const hh = Math.round(hr.h * hSpec.scale);
  const hx = Math.round(fxCenter + hSpec.ox - hw / 2);
  const hy = Math.round(fyTop + hSpec.oy);

  const tmp = document.createElement('canvas');
  tmp.width = FRAME_W;
  tmp.height = FRAME_H;
  const tctx = tmp.getContext('2d');
  tctx.imageSmoothingEnabled = false;

  drawAtlasPart(tctx, atlas, hairId, hx, hy, hw, hh, 0);

  // 未戴帽时放大栗棕侧发 (hair-06) 右上角的珊瑚粉小花发饰，使其作为醒目发饰点缀在发间
  if (hSpec.flowerAccent && !hasTrimmingHat) {
    const fCanvas = document.createElement('canvas');
    fCanvas.width = 24;
    fCanvas.height = 24;
    const fctx = fCanvas.getContext('2d');
    fctx.imageSmoothingEnabled = false;
    fctx.drawImage(atlas, hr.x + 74, hr.y + 11, 24, 24, 0, 0, 24, 24);
    const fData = fctx.getImageData(0, 0, 24, 24);
    const fd = fData.data;
    const isPetal = new Uint8Array(24 * 24);
    for (let i = 0; i < 24 * 24; i++) {
      const o = i * 4;
      if (fd[o + 3] > 160 && (fd[o] > 175 || (fd[o] > 150 && fd[o + 1] > 140 && fd[o + 2] < 100))) {
        isPetal[i] = 1;
      }
    }
    for (let y = 0; y < 24; y++) {
      for (let x = 0; x < 24; x++) {
        const idx = y * 24 + x;
        if (isPetal[idx]) continue;
        let nearPetal = false;
        for (let dy = -1; dy <= 1 && !nearPetal; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx, ny = y + dy;
            if (nx >= 0 && nx < 24 && ny >= 0 && ny < 24 && isPetal[ny * 24 + nx]) {
              nearPetal = true;
              break;
            }
          }
        }
        const o = idx * 4;
        if (nearPetal && fd[o + 3] > 140) {
          fd[o] = 30; fd[o + 1] = 23; fd[o + 2] = 33; fd[o + 3] = 255;
        } else {
          fd[o + 3] = 0;
        }
      }
    }
    fctx.putImageData(fData, 0, 0);
    const flowerSize = 21;
    const flowerX = hx + Math.round(74 * hSpec.scale) - 3;
    const flowerY = hy + Math.round(11 * hSpec.scale) - 4;
    tctx.drawImage(fCanvas, 0, 0, 24, 24, flowerX, flowerY, flowerSize, flowerSize);
  }

  const imgData = tctx.getImageData(0, 0, FRAME_W, FRAME_H);
  const px = imgData.data;

  if (hasTrimmingHat) {
    // 沿帽冠锥形内轮廓收拢颅顶碎发与高丸子，确保全 28 款发型戴任意棒球帽/渔夫帽/针织帽均零碎发穿模，同时完整保留帽檐下方刘海、麻花辫与双马尾
    const crownTopY = Math.max(0, fyTop - 1);
    const brimLineY = Math.min(FRAME_H - 1, fyTop + 14);
    for (let yy = 0; yy < brimLineY; yy++) {
      const t = Math.max(0, (yy - crownTopY) / Math.max(1, brimLineY - crownTopY));
      const allowedHalfW = 17 + Math.round(t * 12);
      for (let xx = 0; xx < FRAME_W; xx++) {
        if (yy < crownTopY || Math.abs(xx - (fxCenter - 1)) > allowedHalfW) {
          px[(yy * FRAME_W + xx) * 4 + 3] = 0;
        }
      }
    }
  }

  // 全部 10 款表情的眼眉区位于 [fxLeft + 4 .. fxLeft + 34, fyTop + 13 .. fyTop + 29]，仅保护眼眉不被刘海遮挡，保留下半脸两侧自然鬓角
  const safeX0 = Math.max(0, fxLeft + 4);
  const safeX1 = Math.min(FRAME_W - 1, fxLeft + 34);
  const safeY0 = Math.max(1, fyTop + 13);
  const safeY1 = Math.min(FRAME_H - 1, fyTop + 29);

  for (let xx = safeX0; xx <= safeX1; xx++) {
    let trimmedInCol = false;
    for (let yy = safeY0; yy <= safeY1; yy++) {
      const o = (yy * FRAME_W + xx) * 4;
      if (px[o + 3] > 20) {
        px[o + 3] = 0;
        trimmedInCol = true;
      }
    }
    if (trimmedInCol) {
      const borderO = ((safeY0 - 1) * FRAME_W + xx) * 4;
      if (px[borderO + 3] > 120) {
        px[borderO] = 30;
        px[borderO + 1] = 23;
        px[borderO + 2] = 33;
        px[borderO + 3] = 255;
      }
    }
  }

  tctx.putImageData(imgData, 0, 0);
  ctx.drawImage(tmp, 0, 0);
}

// 贴合放大后发型与头围的大轮廓像素头戴耳机渲染：
// 1. 左右耳罩放大为 15×25px，外贴当前发型外沿（整体跨度大于头发宽度），彻底避开眼眉；
// 2. 加粗头梁按当前发型冠顶高度以像素阶梯闭合连接两侧耳罩。
function computeHeadphoneMetrics(ar, spec, { isDuck, hairId, fxCenter, fxLeft, fw, fyTop, skullRefTopY }) {
  const headLeft = isDuck ? fxLeft + 11 : fxLeft + 1;
  const headRight = fxLeft + fw - 1;
  const cupW = spec?.cupW || 15;
  const cupH = spec?.cupH || 24;
  const cupY = isDuck ? skullRefTopY + 9 : fyTop + 14;

  const hSpec = HAIR_ANCHORS[hairId] || HAIR_ANCHORS['hair-01'];
  const hr = ATLAS_COORDS[hairId] || ATLAS_COORDS['hair-01'];
  const hw = isDuck ? fw : Math.round(hr.w * hSpec.scale);
  const hairLeft = isDuck ? headLeft : Math.round(fxCenter + hSpec.ox - hw / 2);
  const hairRight = isDuck ? headRight : hairLeft + hw;

  // 紧贴脸颊与鬓角外沿，消除短发耳罩悬空缝隙
  const leftCupX = isDuck
    ? headLeft - Math.round(cupW * 0.56)
    : Math.max(hairLeft - 3, headLeft - Math.round(cupW * 0.48));
  const rightCupX = isDuck
    ? headRight - 6
    : Math.min(hairRight - cupW + 3, headRight - Math.round(cupW * 0.52));

  const bandTopY = isDuck
    ? skullRefTopY - 6
    : hSpec?.highBun
      ? fyTop - 21
      : fyTop + Math.max(-24, (hSpec?.oy ?? -22)) - 2;

  return { cupW, cupH, cupY, leftCupX, rightCupX, bandTopY, isHighBun: Boolean(!isDuck && hSpec?.highBun) };
}

function drawHeadphoneBand(ctx, spec, m) {
  const leftStemX = m.leftCupX + Math.round(m.cupW * 0.36);
  const rightStemX = m.rightCupX + Math.round(m.cupW * 0.36);
  const stemBottomY = m.cupY + 3;
  const sideTopY = m.bandTopY + 7;

  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.fillStyle = spec?.bandBorder || '#08080c';
  if (stemBottomY > sideTopY) {
    ctx.fillRect(leftStemX, sideTopY, 5, stemBottomY - sideTopY);
    ctx.fillRect(rightStemX, sideTopY, 5, stemBottomY - sideTopY);
  }
  ctx.fillRect(leftStemX + 2, m.bandTopY + 4, 5, 6);
  ctx.fillRect(rightStemX - 2, m.bandTopY + 4, 5, 6);
  ctx.fillRect(leftStemX + 5, m.bandTopY + 2, 7, 5);
  ctx.fillRect(rightStemX - 7, m.bandTopY + 2, 7, 5);
  ctx.fillRect(leftStemX + 10, m.bandTopY, Math.max(10, rightStemX - leftStemX - 15), 6);

  ctx.fillStyle = spec?.bandMain || '#303034';
  if (stemBottomY > sideTopY) {
    ctx.fillRect(leftStemX + 1, sideTopY, 3, stemBottomY - sideTopY);
    ctx.fillRect(rightStemX + 1, sideTopY, 3, stemBottomY - sideTopY);
  }
  ctx.fillRect(leftStemX + 3, m.bandTopY + 5, 4, 4);
  ctx.fillRect(rightStemX - 2, m.bandTopY + 5, 4, 4);
  ctx.fillRect(leftStemX + 6, m.bandTopY + 3, 6, 3);
  ctx.fillRect(rightStemX - 7, m.bandTopY + 3, 6, 3);
  const crownW = Math.max(10, rightStemX - leftStemX - 15);
  ctx.fillRect(leftStemX + 10, m.bandTopY + 2, crownW, 3);
  ctx.fillStyle = spec?.bandHi || '#4b4b55';
  ctx.fillRect(leftStemX + 11, m.bandTopY + 1, Math.max(8, crownW - 2), 1);
  ctx.restore();
}

function drawFittedHeadphones(ctx, atlas, ar, spec, headParams, onlyCups = false) {
  const m = computeHeadphoneMetrics(ar, spec, headParams);
  if (!onlyCups) {
    drawHeadphoneBand(ctx, spec, m);
  }
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  const [lx, ly, lw, lh] = spec?.leftCup || [0, 39, 35, ar.h - 39];
  const [rx, ry, rw, rh] = spec?.rightCup || [57, 39, ar.w - 57, ar.h - 39];
  ctx.drawImage(atlas, ar.x + lx, ar.y + ly, lw, lh, m.leftCupX, m.cupY, Math.round(m.cupW * 0.88), m.cupH);
  ctx.drawImage(atlas, ar.x + rx, ar.y + ry, rw, rh, m.rightCupX, m.cupY, m.cupW, m.cupH);
  ctx.restore();
}

// 精准锁定全 10 款 3/4 侧脸与 Qoduck 双眼及右耳解剖坐标的像素级眼镜渲染器：
// - 人脸左眼中心 (fxLeft+10.5, fyTop+23.5)，右眼中心 (fxLeft+29.5, fyTop+23.5)，鼻梁净空 (17..23)，嘴顶 (fyTop+29)，右耳顶 (fxLeft+49, fyTop+22)
// - Qoduck 左眼中心 (fxLeft+24.5, fyTop+39)，右眼中心 (fxLeft+40, fyTop+39)，鸭嘴顶 (fyTop+44)
function drawFittedEyewear(ctx, aid, { isDuck, fxLeft, fyTop }) {
  const lx = fxLeft + (isDuck ? 18 : 3);
  const lw = isDuck ? 13 : 14;
  const rx = fxLeft + (isDuck ? 34 : 23);
  const rw = isDuck ? 14 : 15;
  const gy = fyTop + (isDuck ? 34 : 17);
  const gh = isDuck ? 10 : 11;
  const bridgeX = lx + lw;
  const bridgeW = rx - bridgeX;
  const bridgeY = gy + (isDuck ? 3 : 4);
  const templeStartX = rx + rw;
  const templeEndX = fxLeft + (isDuck ? 63 : 49);
  const templeY = gy + (isDuck ? 3 : 4);

  ctx.save();
  ctx.imageSmoothingEnabled = false;

  if (aid === 'acc-24') {
    // 复古金丝圆镜：双圆金框精准套住左右眼，全透明镜片透出眼神，金色镜腿自然挂上右耳，底沿严格高于嘴巴
    const drawRoundGoldLens = (x, y, w, h) => {
      // 轻微柔光镜片高光，不遮挡眼珠
      ctx.fillStyle = 'rgba(254, 249, 195, 0.14)';
      ctx.fillRect(x + 2, y + 2, w - 4, h - 4);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.65)';
      ctx.fillRect(x + 3, y + 3, 2, 1);
      ctx.fillRect(x + 3, y + 4, 1, 1);

      // 深古铜像素暗部外衬 + 亮金丝圆框（切四角呈现圆润八角像素圆环）
      ctx.fillStyle = '#5c3409';
      ctx.fillRect(x + 2, y, w - 4, 1);
      ctx.fillRect(x + 2, y + h - 1, w - 4, 1);
      ctx.fillRect(x, y + 2, 1, h - 4);
      ctx.fillRect(x + w - 1, y + 2, 1, h - 4);
      ctx.fillRect(x + 1, y + 1, 1, 1);
      ctx.fillRect(x + w - 2, y + 1, 1, 1);
      ctx.fillRect(x + 1, y + h - 2, 1, 1);
      ctx.fillRect(x + w - 2, y + h - 2, 1, 1);

      ctx.fillStyle = '#fbbf24';
      ctx.fillRect(x + 2, y + 1, w - 4, 1);
      ctx.fillRect(x + 2, y + h - 2, w - 4, 1);
      ctx.fillRect(x + 1, y + 2, 1, h - 4);
      ctx.fillRect(x + w - 2, y + 2, 1, h - 4);
      ctx.fillStyle = '#fef08a';
      ctx.fillRect(x + 3, y + 1, Math.max(3, w - 7), 1);
    };

    // 拱形金丝鼻梁架与右侧挂耳金丝镜腿
    ctx.fillStyle = '#5c3409';
    ctx.fillRect(bridgeX, bridgeY - 1, bridgeW, 1);
    ctx.fillRect(templeStartX, templeY + 1, Math.max(2, templeEndX - templeStartX), 1);
    ctx.fillStyle = '#fbbf24';
    ctx.fillRect(bridgeX, bridgeY, bridgeW, 1);
    ctx.fillRect(lx - 1, templeY, 1, 2);
    ctx.fillRect(templeStartX, templeY, Math.max(2, templeEndX - templeStartX), 1);
    if (!isDuck) {
      ctx.fillRect(templeEndX - 1, templeY + 1, 2, 2);
    }

    drawRoundGoldLens(lx, gy, lw, gh);
    drawRoundGoldLens(rx, gy, rw, gh);
    ctx.restore();
    return;
  }

  if (aid === 'acc-29') {
    // 主持黑框方镜：清透平光方框精准套住双眼，保留完整眼神与眨眼表情，镜腿延伸挂至右耳
    const drawClearBlackRect = (x, y, w, h) => {
      ctx.fillStyle = 'rgba(186, 230, 253, 0.20)';
      ctx.fillRect(x + 2, y + 2, w - 4, h - 4);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.72)';
      ctx.fillRect(x + 3, y + 3, 2, 1);
      ctx.fillRect(x + 3, y + 4, 1, 1);

      ctx.fillStyle = '#0f172a';
      ctx.fillRect(x, y, w, 2);
      ctx.fillRect(x, y + h - 2, w, 2);
      ctx.fillRect(x, y + 2, 2, h - 4);
      ctx.fillRect(x + w - 2, y + 2, 2, h - 4);
      ctx.fillStyle = '#334155';
      ctx.fillRect(x + 1, y, w - 2, 1);
    };

    ctx.fillStyle = '#0f172a';
    ctx.fillRect(lx - 1, templeY - 1, 2, 2);
    ctx.fillRect(bridgeX, bridgeY - 1, bridgeW, 2);
    ctx.fillRect(templeStartX, templeY - 1, Math.max(2, templeEndX - templeStartX), 2);
    if (!isDuck) ctx.fillRect(templeEndX - 1, templeY + 1, 2, 2);

    drawClearBlackRect(lx, gy + 1, lw, gh - 1);
    drawClearBlackRect(rx, gy + 1, rw, gh - 1);
    ctx.restore();
    return;
  }

  // acc-18（冰蓝黑框墨镜）与 acc-01（黑框潮流墨镜）：精准覆盖左右眼眶并向后挂上右耳，底沿严格不压嘴
  const isBlue = aid === 'acc-18';
  const drawSunglassLens = (x, y, w, h) => {
    // 经典墨镜倒角框型（底角收 1px 更显利落）
    ctx.fillStyle = '#090d16';
    ctx.fillRect(x, y, w, h - 1);
    ctx.fillRect(x + 1, y + h - 1, w - 2, 1);

    // 镜片色彩填充
    ctx.fillStyle = isBlue ? '#1d4ed8' : '#1e293b';
    ctx.fillRect(x + 2, y + 2, w - 4, h - 4);
    if (isBlue) {
      ctx.fillStyle = '#38bdf8';
      ctx.fillRect(x + 2, y + 2, w - 4, Math.max(2, Math.floor((h - 4) * 0.55)));
    }

    // 像素斜向高光反光条
    ctx.fillStyle = isBlue ? '#e0f2fe' : '#cbd5e1';
    ctx.fillRect(x + 3, y + 3, 2, 1);
    ctx.fillRect(x + 2, y + 4, 2, 1);
    ctx.fillStyle = isBlue ? '#7dd3fc' : '#64748b';
    ctx.fillRect(x + 5, y + 5, 2, 1);

    // 上沿高光切边
    ctx.fillStyle = '#334155';
    ctx.fillRect(x + 1, y, w - 2, 1);
  };

  ctx.fillStyle = '#090d16';
  ctx.fillRect(lx - 1, gy + 1, 2, 2);
  ctx.fillRect(bridgeX, bridgeY - 2, bridgeW, 2);
  ctx.fillRect(templeStartX, templeY - 1, Math.max(2, templeEndX - templeStartX), 2);
  if (!isDuck) ctx.fillRect(templeEndX - 1, templeY + 1, 2, 2);

  drawSunglassLens(lx, gy, lw, gh);
  drawSunglassLens(rx, gy, rw, gh);
  ctx.restore();
}

function composeCharacterFrame(ctx, atlas, rawAvatar, pose) {
  const avatar = normalizeAvatarConfig(rawAvatar);
  const cx = Math.round(FRAME_W / 2);
  const footY = FRAME_H - 6;

  let bodyBobY = 0;
  let bodyShiftX = 0;
  let headBobY = 0;
  let headShiftX = 0;
  let leftLegLift = 0;
  let rightLegLift = 0;

  if (pose === 'walk1') {
    bodyBobY = -2;
    headBobY = -3;
    leftLegLift = 6;
  } else if (pose === 'walk2') {
    bodyBobY = -2;
    headBobY = -3;
    rightLegLift = 6;
  } else if (pose === 'idleBob') {
    headBobY = -2;
  } else if (pose === 'jump') {
    bodyBobY = -5;
    headBobY = -7;
    leftLegLift = 5;
    rightLegLift = 5;
  } else if (pose === 'dance1') {
    // 8-Bit 街舞踏步 A 帧：身体重心下压后弹起、头部反相律动、左腿高抬踏拍
    bodyBobY = -5;
    bodyShiftX = -2;
    headBobY = -7;
    headShiftX = -5;
    leftLegLift = 9;
  } else if (pose === 'dance2') {
    // 8-Bit 街舞踏步 B 帧：反向摆胯换步、右腿高抬踏拍
    bodyBobY = -4;
    bodyShiftX = 2;
    headBobY = -6;
    headShiftX = 5;
    rightLegLift = 9;
  } else if (pose === 'wave1') {
    bodyBobY = -2;
    headBobY = -3;
    headShiftX = -2;
  } else if (pose === 'wave2') {
    bodyBobY = -3;
    headBobY = -5;
    headShiftX = 3;
  } else if (pose === 'coding') {
    bodyBobY = 1;
    headBobY = 2;
  }

  if (!atlas) {
    ctx.fillStyle = '#38bdf8';
    ctx.fillRect(cx - 18, footY - 96, 36, 92);
    return;
  }

  const accList = avatar.accessories || [];
  const isDuck = avatar.face === 'face-qoduck';
  const hasTrimmingHat = accList.some((aid) => ACC_ANCHORS[aid]?.trimsBun);
  const faceId = isDuck ? 'face-qoduck' : avatar.face;

  const bRect = ATLAS_COORDS[avatar.body] || ATLAS_COORDS['body-01'];
  const fRect = ATLAS_COORDS[faceId] || ATLAS_COORDS['face-01'];
  // 还原源设计稿 Q 版二头身厚实比例：适度加宽肩身与裤鞋（0.66）并微收衣长（0.54）；
  // body-29 / body-30 在图集中原宽仅 98px（其余为 118px），横向按 0.79 补齐至 77px 标准肩宽，避免被头部压住肩膀
  const isNarrowHostBody = avatar.body === 'body-29' || avatar.body === 'body-30';
  const bw = Math.round(bRect.w * (isNarrowHostBody ? 0.79 : 0.66));
  const bh = Math.round(bRect.h * 0.54);

  // Qoduck 头型保持 0.68；人类脸型微收至 0.42（渲染宽 50px），让 76~82px 丰盈发型自然「发包脸」显脸小
  const fScale = isDuck ? 0.68 : 0.42;
  const fw = Math.round(fRect.w * fScale);
  const fh = Math.round(fRect.h * fScale);

  const bx = Math.round(cx - bw / 2 + bodyShiftX);
  const by = Math.round(footY - bh + bodyBobY);

  // 人类脸型与 Qoduck 脑壳中心锚点对齐：
  // face-qoduck 左侧 0..17px 为伸出的橙色鸭嘴，17..97px 为黄色鸭头主体（中心在 58% 处）
  const fxCenter = cx + headShiftX + (isDuck ? 0 : 1);
  const fxLeft = isDuck ? Math.round(fxCenter - fw * 0.58) : Math.round(fxCenter - fw / 2);

  // 按各款服装实际领口高度自适应微调人类头位（脸高 42px）：
  // body-29 / body-30 已在图集中补全完整斜肩与领口（body-30 连帽兜帽略高），头位按领口自然衔接
  const isDeepCollar = /^(body-0[2345789])$/.test(avatar.body || '');
  const isMidCollar = /^(body-01|body-06|body-1[0-6])$/.test(avatar.body || '');
  const headOffsetFromBodyTop = avatar.body === 'body-30' ? 42 : isNarrowHostBody ? 46 : isDeepCollar ? 44 : isMidCollar ? 46 : 46;
  const humanHeadTopY = Math.round(by - headOffsetFromBodyTop + (headBobY - bodyBobY));
  const collarRefY = Math.round(by - 36);
  const fyTop = isDuck
    ? Math.round(by - fh * (avatar.body === 'body-30' ? 0.88 : 0.92) + (headBobY - bodyBobY))
    : humanHeadTopY;
  const skullRefTopY = isDuck ? fyTop + Math.round(fh * 0.23) : fyTop;

  // 1. 后背双肩包配饰 (slot === 'bag' 且非斜挎前背包)
  for (const aid of accList) {
    const spec = ACC_ANCHORS[aid];
    if (spec?.slot === 'bag' && !spec.frontBag) {
      const ar = ATLAS_COORDS[aid];
      const aw = Math.round(ar.w * spec.sx);
      const ah = Math.round(ar.h * spec.sy);
      drawAtlasPart(ctx, atlas, aid, fxCenter + spec.ox - aw / 2, collarRefY + spec.oy, aw, ah);
    }
  }

  // 1.5 人类角色像素脖颈（绘制于身体与脸部后方，上承下巴、下插衣领内部至 by+13，杜绝断开悬空或被衣领全遮）
  const isClosedCollarBody = !isDeepCollar && !isMidCollar;

  // 1.5 旧款服装 (body-01..16，领口中线为透明凹槽) 梯形肩颈绘制于身体与脸部后方，向下外扩自然落入衣领内部
  if (!isDuck && !isClosedCollarBody) {
    const neckW = 14;
    const chinBottomY = humanHeadTopY + 42;
    const neckTopY = chinBottomY - 4;
    const neckBottomY = by + 13;
    const neckH = Math.max(16, neckBottomY - neckTopY);
    const neckX = Math.round(fxCenter - neckW / 2 - 1);
    const shoulderY = by - 1;
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    // 上段细颈 + 下段斜方肌外扩肩部（14 -> 18 -> 22px）
    ctx.fillStyle = '#221928';
    ctx.fillRect(neckX - 2, neckTopY, 2, Math.max(4, shoulderY - neckTopY));
    ctx.fillRect(neckX + neckW, neckTopY, 2, Math.max(4, shoulderY - neckTopY));
    ctx.fillRect(neckX - 4, shoulderY, 2, 2);
    ctx.fillRect(neckX + neckW + 2, shoulderY, 2, 2);
    ctx.fillRect(neckX - 6, shoulderY + 2, 2, Math.max(2, neckBottomY - shoulderY - 2));
    ctx.fillRect(neckX + neckW + 4, shoulderY + 2, 2, Math.max(2, neckBottomY - shoulderY - 2));

    ctx.fillStyle = '#fcc9af';
    ctx.fillRect(neckX, neckTopY, neckW, neckH);
    ctx.fillRect(neckX - 2, shoulderY, neckW + 4, Math.max(2, neckBottomY - shoulderY));
    ctx.fillRect(neckX - 4, shoulderY + 2, neckW + 8, Math.max(2, neckBottomY - shoulderY - 2));
    ctx.fillStyle = '#e09a7a';
    ctx.fillRect(neckX, neckTopY, neckW, 5);
    ctx.restore();
  }

  // 2. 身体与左右独立迈步鞋腿
  const legSplitRatio = 0.66;
  const upperSrcH = Math.round(bRect.h * legSplitRatio);
  const upperDstH = Math.round(bh * legSplitRatio);
  const lowerSrcH = bRect.h - upperSrcH;
  const lowerDstH = bh - upperDstH;
  const halfSrcW = Math.round(bRect.w / 2);
  const halfDstW = Math.round(bw / 2);

  ctx.drawImage(
    atlas,
    bRect.x,
    bRect.y + upperSrcH,
    halfSrcW,
    lowerSrcH,
    bx,
    by + upperDstH - leftLegLift,
    halfDstW,
    lowerDstH
  );
  ctx.drawImage(
    atlas,
    bRect.x + halfSrcW,
    bRect.y + upperSrcH,
    bRect.w - halfSrcW,
    lowerSrcH,
    bx + halfDstW,
    by + upperDstH - rightLegLift,
    bw - halfDstW,
    lowerDstH
  );
  ctx.drawImage(atlas, bRect.x, bRect.y, bRect.w, upperSrcH, bx, by, bw, upperDstH);

  // 2.2 新款服装 (body-17..30) 图集顶部自带后领口横线：绘制圆润收口的像素脖颈（上承下巴、中段贴领微扩、底部呈圆弧 U 形自然融入领口，彻底杜绝直角正方体观感）
  if (!isDuck && isClosedCollarBody) {
    const neckW = 12;
    const chinBottomY = humanHeadTopY + 42;
    const neckTopY = chinBottomY - 4;
    const collarY = avatar.body === 'body-30' ? by + 5 : by;
    const neckX = Math.round(fxCenter - neckW / 2 - 1);
    ctx.save();
    ctx.imageSmoothingEnabled = false;

    // 连续无断口的左右 2px 像素描边（仅绘制到衣领上沿 collarY，底部顺势融入衣领）
    ctx.fillStyle = '#221928';
    ctx.fillRect(neckX - 2, neckTopY, 2, Math.max(3, collarY - neckTopY));
    ctx.fillRect(neckX + neckW, neckTopY, 2, Math.max(3, collarY - neckTopY));
    ctx.fillRect(neckX - 3, collarY, 2, 1);
    ctx.fillRect(neckX + neckW + 1, collarY, 2, 1);

    // 颈部主肤色 + 按全 14 款新款服装 (body-17..30) 实测领口内腔深度自适应 U 形填满阴影区，直抵前领口描边
    const collarHollowDepth = {
      'body-17': 7, 'body-18': 7, 'body-19': 6, 'body-20': 5,
      'body-21': 6, 'body-22': 7, 'body-23': 5, 'body-24': 5,
      'body-25': 5, 'body-26': 4, 'body-27': 8, 'body-28': 6,
      'body-29': 4, 'body-30': 6
    }[avatar.body] ?? 5;

    ctx.fillStyle = '#fcc9af';
    ctx.fillRect(neckX, neckTopY, neckW, Math.max(3, collarY - neckTopY));
    ctx.fillRect(neckX - 1, collarY, neckW + 2, 1);

    if (collarHollowDepth <= 2) {
      // body-29 白色高领内搭：保留高领主体，仅底部圆弧自然收口
      ctx.fillRect(neckX + 1, collarY + 1, neckW - 2, 1);
      ctx.fillStyle = '#e6a88c';
      ctx.fillRect(neckX + 3, collarY + 2, neckW - 6, 1);
    } else {
      const maxExpand = avatar.body === 'body-27' ? 5 : 4;
      for (let dy = 1; dy <= collarHollowDepth; dy++) {
        const t = dy / collarHollowDepth;
        let expand;
        if (dy === 1) expand = Math.min(2, maxExpand);
        else if (t <= 0.62) expand = maxExpand;
        else if (t <= 0.82) expand = Math.max(1, maxExpand - 2);
        else expand = Math.max(0, maxExpand - 4);
        ctx.fillRect(neckX - expand, collarY + dy, neckW + expand * 2, 1);
      }
    }

    // 下巴下方 1px 轻投影
    ctx.fillStyle = '#e09a7a';
    ctx.fillRect(neckX, neckTopY, neckW, 5);
    ctx.restore();
  }

  // 2.5 斜挎邮差包/小方包（锚定于衣领/胸口 collarRefY，不随抬头漂移）
  for (const aid of accList) {
    const spec = ACC_ANCHORS[aid];
    if (spec?.slot === 'bag' && spec.frontBag) {
      const ar = ATLAS_COORDS[aid];
      const aw = Math.round(ar.w * spec.sx);
      const ah = Math.round(ar.h * spec.sy);
      drawAtlasPart(ctx, atlas, aid, fxCenter + spec.ox - aw / 2, collarRefY + spec.oy, aw, ah);
    }
  }

  // 3. 脖颈项链配饰（大金链 acc-03 / 银链 acc-04，锚定于领口 collarRefY）
  for (const aid of accList) {
    const spec = ACC_ANCHORS[aid];
    if (spec?.slot === 'neck') {
      const ar = ATLAS_COORDS[aid];
      const aw = Math.round(ar.w * spec.sx);
      const ah = Math.round(ar.h * spec.sy);
      drawAtlasPart(ctx, atlas, aid, fxCenter + spec.ox - aw / 2, collarRefY + spec.oy, aw, ah);
    }
  }

  // 4. 面部 / 大头版 Qoduck（Qoduck 戴帽子时自动将头顶三撮呆毛收入帽内，使帽檐紧贴鸭脑门）
  if (!isDuck) {
    const faceCanvas = document.createElement('canvas');
    faceCanvas.width = fw;
    faceCanvas.height = fh;
    const fctx = faceCanvas.getContext('2d');
    fctx.imageSmoothingEnabled = false;
    fctx.drawImage(atlas, fRect.x, fRect.y, fRect.w, fRect.h, 0, 0, fw, fh);

    const imgData = fctx.getImageData(0, 0, fw, fh);
    const px = imgData.data;
    const taperRows = Math.round(fh * 0.34);
    for (let yy = 0; yy < taperRows; yy++) {
      const cornerW = Math.round((taperRows - yy) * 0.85) + 3;
      for (let xx = 0; xx < fw; xx++) {
        if (xx < cornerW || xx >= fw - cornerW - 2) {
          px[(yy * fw + xx) * 4 + 3] = 0;
        }
      }
    }
    fctx.putImageData(imgData, 0, 0);
    ctx.drawImage(faceCanvas, fxLeft, fyTop);
  } else {
    const duckCropTop = hasTrimmingHat ? 0.26 : 0;
    drawAtlasPart(ctx, atlas, faceId, fxLeft, fyTop, fw, fh, duckCropTop);
  }

  if (!isDuck && avatar.usePhotoFace && Array.isArray(avatar.photoPixels)) {
    const cell = Math.max(2, Math.round(fw * 0.055));
    const startX = Math.round(fxCenter - cell * 5.2);
    const startY = Math.round(fyTop + fh * 0.24);
    for (let py = 0; py < 10; py++) {
      for (let pxIdx = 0; pxIdx < 10; pxIdx++) {
        ctx.fillStyle = avatar.photoPixels[py * 10 + pxIdx];
        ctx.fillRect(startX + pxIdx * cell, startY + py * cell, cell, cell);
      }
    }
  }

  // 4.8 高丸子/双丸子/高马尾发型佩戴头戴式耳机时，先在丸子后方绘制头梁，杜绝头梁横切发髻
  const headParams = { isDuck, hairId: avatar.hair, fxCenter, fxLeft, fw, fyTop, skullRefTopY };
  const hSpecCurrent = !isDuck ? (HAIR_ANCHORS[avatar.hair] || HAIR_ANCHORS['hair-01']) : null;
  if (hSpecCurrent?.highBun) {
    for (const aid of accList) {
      const spec = ACC_ANCHORS[aid];
      if (spec?.splitHeadphones) {
        const m = computeHeadphoneMetrics(ATLAS_COORDS[aid], spec, headParams);
        drawHeadphoneBand(ctx, spec, m);
      }
    }
  }

  // 5. 28 款潮流像素发型（丰盈包覆头脸 + 正面眉眼净空保护 + 戴帽颅顶收拢）
  if (!isDuck) {
    drawHairWithEyeClearance(ctx, atlas, avatar.hair, hSpecCurrent, fxCenter, fxLeft, fyTop, hasTrimmingHat);
  }

  // 6. 前置配饰：墨镜 (eyes)、大轮廓帽檐 (hat)、外扩耳机 (acc-06..27)、手持道具 (prop)
  for (const aid of accList) {
    const spec = ACC_ANCHORS[aid];
    if (!spec) continue;
    const ar = ATLAS_COORDS[aid];
    const sx = isDuck && spec.duckSx ? spec.duckSx : spec.sx;
    const sy = isDuck && spec.duckSy ? spec.duckSy : spec.sy;
    const ox = isDuck && spec.duckOx !== undefined ? spec.duckOx : spec.ox;
    const oy = isDuck && spec.duckOy !== undefined ? spec.duckOy : spec.oy;
    const refTopY = spec.slot === 'prop' ? humanHeadTopY : skullRefTopY;

    if (spec.splitHeadphones) {
      drawFittedHeadphones(ctx, atlas, ar, spec, headParams, Boolean(hSpecCurrent?.highBun));
    } else if (spec.slot === 'eyes') {
      drawFittedEyewear(ctx, aid, headParams);
    } else if (spec.slot === 'hat' || spec.slot === 'prop') {
      const aw = Math.round(ar.w * sx);
      const ah = Math.round(ar.h * sy);
      const propBounce = spec.slot === 'prop' && (pose === 'dance1' || pose === 'walk1') ? -4 : 0;
      drawAtlasPart(ctx, atlas, aid, fxCenter + ox - aw / 2, refTopY + oy + propBounce, aw, ah);
    }
  }

  // 7. 舞台特技手持道具与街舞霓虹节拍双棒
  if (pose === 'jump' || pose === 'wave1' || pose === 'wave2' || pose === 'dance1' || pose === 'dance2') {
    const isDance = pose === 'dance1' || pose === 'dance2';
    const stickY = pose === 'wave2' || pose === 'dance1' ? by - 6 : by + 2;
    ctx.fillStyle = '#1e1721';
    ctx.fillRect(bx - 10, stickY - 14, 8, 22);
    ctx.fillStyle = pose === 'jump' ? '#34d399' : pose === 'dance1' ? '#f472b6' : '#fbbf24';
    ctx.fillRect(bx - 8, stickY - 12, 4, 16);
    if (pose === 'jump' || isDance) {
      const rightStickY = pose === 'dance2' ? by - 6 : by + 2;
      ctx.fillStyle = '#1e1721';
      ctx.fillRect(bx + bw + 2, rightStickY - 14, 8, 22);
      ctx.fillStyle = pose === 'dance2' ? '#2ee68a' : '#38bdf8';
      ctx.fillRect(bx + bw + 4, rightStickY - 12, 4, 16);
    }
  } else if (pose === 'coding') {
    const lx = cx - 22;
    const ly = by + 16;
    ctx.fillStyle = 'rgba(56, 189, 248, 0.20)';
    ctx.fillRect(lx - 2, ly - 3, 48, 24);
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(lx, ly, 44, 26);
    ctx.fillStyle = '#cbd5e1';
    ctx.fillRect(lx + 3, ly + 3, 38, 19);
    ctx.fillStyle = '#38bdf8';
    ctx.fillRect(lx + 14, ly + 8, 16, 7);
    ctx.fillStyle = '#2ee68a';
    ctx.fillRect(lx + 16, ly + 10, 10, 2);
    ctx.fillStyle = '#475569';
    ctx.fillRect(lx - 4, ly + 24, 52, 5);
  }
}

export function getCharacterSpriteSheet(avatar) {
  const atlas = ensurePartAtlas();
  const key = `${atlas ? 'r' : 'p'}_${makeAvatarCacheKey(avatar)}`;
  if (spriteSheetCache.has(key)) {
    const val = spriteSheetCache.get(key);
    spriteSheetCache.delete(key);
    spriteSheetCache.set(key, val);
    return val;
  }

  const sheet = document.createElement('canvas');
  sheet.width = FRAME_W * POSES.length;
  sheet.height = FRAME_H;
  const ctx = sheet.getContext('2d');
  ctx.imageSmoothingEnabled = false;

  POSES.forEach((pose, idx) => {
    ctx.save();
    ctx.translate(idx * FRAME_W, 0);
    composeCharacterFrame(ctx, atlas, avatar, pose);
    ctx.restore();
  });

  if (atlas) {
    if (spriteSheetCache.size >= MAX_CACHE_ENTRIES) {
      spriteSheetCache.delete(spriteSheetCache.keys().next().value);
    }
    spriteSheetCache.set(key, sheet);
  }
  return sheet;
}

function processAiAvatarImage(img) {
  // 副屏放大展示高度约 400px，保留 420px 边长确保手机大图预览、分享卡与左右副屏像素边缘锐利清晰
  const maxSide = 420;
  const ratio = Math.min(1, maxSide / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
  const w = Math.max(16, Math.round((img.naturalWidth || 128) * ratio));
  const h = Math.max(16, Math.round((img.naturalHeight || 128) * ratio));

  const work = document.createElement('canvas');
  work.width = w;
  work.height = h;
  const wctx = work.getContext('2d');
  wctx.imageSmoothingEnabled = false;
  wctx.drawImage(img, 0, 0, w, h);

  const imgData = wctx.getImageData(0, 0, w, h);
  const px = imgData.data;
  const r0 = px[0];
  const g0 = px[1];
  const b0 = px[2];

  if (px[3] > 24) {
    const visited = new Uint8Array(w * h);
    const queue = new Int32Array(w * h);
    let head = 0;
    let tail = 0;
    const isNearWhite = (r, g, b) => r >= 216 && g >= 216 && b >= 216 && Math.max(r, g, b) - Math.min(r, g, b) <= 30;
    const matchBg = (idx) => {
      const o = idx * 4;
      if (px[o + 3] < 24) return true;
      const r = px[o];
      const g = px[o + 1];
      const b = px[o + 2];
      return (
        (Math.abs(r - r0) <= 38 && Math.abs(g - g0) <= 38 && Math.abs(b - b0) <= 38) ||
        isNearWhite(r, g, b)
      );
    };
    const push = (idx) => {
      if (!visited[idx] && matchBg(idx)) {
        visited[idx] = 1;
        queue[tail++] = idx;
      }
    };
    for (let x = 0; x < w; x++) {
      push(x);
      push((h - 1) * w + x);
    }
    for (let y = 1; y < h - 1; y++) {
      push(y * w);
      push(y * w + (w - 1));
    }
    while (head < tail) {
      const idx = queue[head++];
      px[idx * 4 + 3] = 0;
      const x = idx % w;
      const y = (idx - x) / w;
      if (x > 0) push(idx - 1);
      if (x < w - 1) push(idx + 1);
      if (y > 0) push(idx - w);
      if (y < h - 1) push(idx + w);
    }

    // 二次剥离 1px 抗锯齿浅白外轮廓白边
    const haloToClear = [];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = y * w + x;
        const o = idx * 4;
        if (px[o + 3] < 24) continue;
        const r = px[o];
        const g = px[o + 1];
        const b = px[o + 2];
        if (r < 194 || g < 194 || b < 194 || Math.max(r, g, b) - Math.min(r, g, b) > 36) continue;
        const hasTransparentNeighbor =
          (x > 0 && px[(idx - 1) * 4 + 3] < 24) ||
          (x < w - 1 && px[(idx + 1) * 4 + 3] < 24) ||
          (y > 0 && px[(idx - w) * 4 + 3] < 24) ||
          (y < h - 1 && px[(idx + w) * 4 + 3] < 24);
        if (hasTransparentNeighbor) haloToClear.push(o);
      }
    }
    for (const o of haloToClear) {
      px[o + 3] = 0;
    }
  }

  let minX = w;
  let minY = h;
  let maxX = 0;
  let maxY = 0;
  let count = 0;
  for (let i = 0; i < w * h; i++) {
    if (px[i * 4 + 3] >= 32) {
      const x = i % w;
      const y = (i - x) / w;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      count++;
    }
  }
  wctx.putImageData(imgData, 0, 0);
  if (count < 20) return work;

  const cw = maxX - minX + 1;
  const ch = maxY - minY + 1;
  const out = document.createElement('canvas');
  out.width = cw + 4;
  out.height = ch + 2;
  const octx = out.getContext('2d');
  octx.imageSmoothingEnabled = false;
  octx.drawImage(work, minX, minY, cw, ch, 2, 2, cw, ch);
  return out;
}

function getOrLoadAiSprite(url) {
  return url ? aiSpriteCache.get(url) : null;
}

export function drawSpriteReflection(ctx, avatar, poseIndex, dx, footY, scale = 2, flipX = 1, alphaScale = 1) {
  if (alphaScale <= 0.02) return;

  if (avatar?.useAiSprite && avatar?.aiSpriteUrl) {
    const aiCanvas = getOrLoadAiSprite(avatar.aiSpriteUrl);
    if (aiCanvas) {
      const targetH = 41 * scale;
      const aspect = aiCanvas.width / Math.max(1, aiCanvas.height);
      const targetW = targetH * Math.min(1.15, Math.max(0.55, aspect));
      const slices = [
        [0.72, 0.28, 0.24],
        [0.44, 0.28, 0.11],
        [0.18, 0.26, 0.04]
      ];
      ctx.save();
      const downscaling = targetH < aiCanvas.height * 0.92;
      ctx.imageSmoothingEnabled = downscaling;
      if (downscaling && 'imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
      for (const [syRatio, shRatio, baseAlpha] of slices) {
        const sy = Math.round(aiCanvas.height * syRatio);
        const sh = Math.max(1, Math.round(aiCanvas.height * shRatio));
        const distFromFoot = 1 - (syRatio + shRatio);
        const dstY = footY + distFromFoot * targetH * 0.56;
        const dstH = Math.max(1, targetH * shRatio * 0.56);
        ctx.globalAlpha = baseAlpha * alphaScale;
        ctx.save();
        ctx.translate(dx, dstY + dstH);
        ctx.scale(flipX, -1);
        ctx.drawImage(aiCanvas, 0, sy, aiCanvas.width, sh, -targetW / 2, 0, targetW, dstH);
        ctx.restore();
      }
      ctx.restore();
      return;
    }
    // AI/官方套装贴图仍在加载中时不闪回底层默认 DIY 拼装模型，仅加载失败时回退
    if (aiSpriteCache.status(avatar.aiSpriteUrl) !== 'failed') {
      return;
    }
  }

  const sheet = getCharacterSpriteSheet(avatar);
  const clampedIdx = Math.max(0, Math.min(POSES.length - 1, poseIndex));
  const dh = Math.round(SPRITE_H * scale);
  const dw = Math.round((dh * FRAME_W) / FRAME_H);
  const sx = clampedIdx * FRAME_W;

  // 四段渐隐镜面倒影（鞋底高反光 -> 裤腿清晰倒影 -> 上衣色彩倒影 -> 头部微光，零每帧离屏分配）
  const bands = [
    { srcY: 154, srcH: 28, alpha: 0.44 },
    { srcY: 122, srcH: 32, alpha: 0.28 },
    { srcY: 88, srcH: 34, alpha: 0.15 },
    { srcY: 52, srcH: 36, alpha: 0.06 }
  ];

  ctx.save();
  ctx.imageSmoothingEnabled = false;
  const reflSquash = 0.72;
  for (const b of bands) {
    const distFromSoleSrc = 182 - (b.srcY + b.srcH);
    const dstTop = Math.round(footY - 1 + ((distFromSoleSrc * dh) / FRAME_H) * reflSquash);
    const dstH = Math.max(1, Math.round(((b.srcH * dh) / FRAME_H) * reflSquash));
    ctx.globalAlpha = b.alpha * alphaScale;
    ctx.save();
    ctx.translate(dx, dstTop + dstH);
    ctx.scale(flipX, -1);
    ctx.drawImage(sheet, sx, b.srcY, FRAME_W, b.srcH, Math.round(-dw / 2), 0, dw, dstH);
    ctx.restore();
  }
  ctx.restore();
}

function drawCodingLaptopOverlay(ctx, targetW, targetH) {
  const lw = Math.max(14, targetH * 0.42);
  const lh = Math.max(9, targetH * 0.24);
  const lx = -lw / 2;
  const ly = targetH * 0.04;
  const b = Math.max(1, Math.round(targetH * 0.024));
  const basePad = Math.max(2, lw * 0.1);
  const baseH = Math.max(3, targetH * 0.055);

  ctx.save();
  ctx.imageSmoothingEnabled = false;

  // 屏幕反射柔和冷光，突出“现场 Coding”氛围且在深/浅色服饰上均清晰可见
  ctx.fillStyle = 'rgba(56, 189, 248, 0.28)';
  ctx.fillRect(lx - b * 2, ly - b * 2, lw + b * 4, lh + b * 3);

  // 笔记本上盖外框与银灰金属外壳
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(lx, ly, lw, lh);
  ctx.fillStyle = '#e2e8f0';
  ctx.fillRect(lx + b, ly + b, lw - b * 2, lh - b * 2);
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(lx + b, ly + b, lw - b * 2, Math.max(1, b));
  ctx.fillStyle = '#cbd5e1';
  ctx.fillRect(lx + b, ly + lh * 0.56, lw - b * 2, Math.max(1, lh * 0.44 - b));

  // 中央发光极客贴标（青绿双色高亮）
  const badgeW = Math.max(4, lw * 0.34);
  const badgeH = Math.max(3, lh * 0.3);
  const bx = -badgeW / 2;
  const by = ly + (lh - badgeH) / 2;
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(bx - b * 0.5, by - b * 0.5, badgeW + b, badgeH + b);
  ctx.fillStyle = '#38bdf8';
  ctx.fillRect(bx, by, badgeW, badgeH);
  ctx.fillStyle = '#2ee68a';
  ctx.fillRect(bx + badgeW * 0.18, by + badgeH * 0.28, badgeW * 0.64, Math.max(1, badgeH * 0.42));

  // 底座键盘托盘（带暗色像素描边，亮色广场背景也清晰）
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(lx - basePad, ly + lh - b * 0.5, lw + basePad * 2, baseH + b);
  ctx.fillStyle = '#64748b';
  ctx.fillRect(lx - basePad + b, ly + lh, lw + basePad * 2 - b * 2, Math.max(1, baseH * 0.45));
  ctx.fillStyle = '#334155';
  ctx.fillRect(lx - basePad + b, ly + lh + baseH * 0.45, lw + basePad * 2 - b * 2, Math.max(1, baseH * 0.55 - b * 0.5));

  ctx.restore();
}

export function drawSpriteFrame(ctx, avatar, poseIndex, dx, dy, scale = 2, transform = null) {
  if (avatar?.useAiSprite && avatar?.aiSpriteUrl) {
    const aiCanvas = getOrLoadAiSprite(avatar.aiSpriteUrl);
    if (aiCanvas) {
      const smooth = transform?.smoothWalk;
      // 舞台连续帧下使用亚像素连续尺寸 + 高质量降采样抗锯齿，彻底消除 420px AI 贴图缩绘时的像素爬行闪烁
      const targetH = smooth ? 41 * scale : Math.round(41 * scale);
      const aspect = aiCanvas.width / Math.max(1, aiCanvas.height);
      const targetW = smooth
        ? targetH * Math.min(1.15, Math.max(0.55, aspect))
        : Math.round(targetH * Math.min(1.15, Math.max(0.55, aspect)));
      const poseName = POSES[Math.max(0, Math.min(POSES.length - 1, poseIndex))];
      let stepBob = 0;
      let stepTilt = 0;
      let breathScaleX = 1;
      let breathScaleY = 1;
      if (smooth) {
        // 会场连续帧模式：常态行走仅保留 venueStage 的平缓余弦步态起伏，取消左右摇晃倾角与静止缩放拉伸，
        // 避免贴图边缘高频微抖；静止站立保持极轻柔垂直呼吸悬浮。
        const wb = smooth.walkBlend || 0;
        if (smooth.isIdle && wb < 0.99) {
          const idleWeight = 1 - wb;
          const breath = (Math.sin((smooth.walkCycle || 0) * Math.PI) + 1) * 0.5 * idleWeight;
          stepBob = -0.55 * Math.min(1.1, scale / 2) * breath;
        }
      } else {
        stepBob =
          poseName === 'walk1' || poseName === 'walk2'
            ? -2.4 * Math.min(1.3, scale / 2)
            : poseName === 'idleBob'
              ? -1.4 * Math.min(1.2, scale / 2)
              : 0;
        stepTilt =
          poseName === 'walk1' || poseName === 'dance1'
            ? -0.065
            : poseName === 'walk2' || poseName === 'dance2'
              ? 0.065
              : 0;
        breathScaleX = poseName === 'idleBob' ? 0.988 : 1;
        breathScaleY = poseName === 'idleBob' ? 1.022 : 1;
      }

      const flipX = transform?.flipX ?? 1;
      const scaleX = (transform?.scaleX ?? 1) * breathScaleX;
      const scaleY = (transform?.scaleY ?? 1) * breathScaleY;
      const rotation = (transform?.rotation ?? 0) + stepTilt;

      ctx.save();
      const downscaling = targetH < aiCanvas.height * 0.92;
      ctx.imageSmoothingEnabled = downscaling;
      if (downscaling && 'imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
      ctx.translate(dx, dy + stepBob - targetH * 0.5);
      if (rotation !== 0) ctx.rotate(rotation);
      ctx.scale(flipX * scaleX, scaleY);
      if (smooth) {
        ctx.drawImage(aiCanvas, -targetW / 2, -targetH / 2, targetW, targetH);
      } else {
        ctx.drawImage(aiCanvas, Math.round(-targetW / 2), Math.round(-targetH / 2), targetW, targetH);
      }
      if (poseName === 'coding') {
        drawCodingLaptopOverlay(ctx, targetW, targetH);
      }
      ctx.restore();
      return;
    }
    // AI/官方套装贴图仍在加载中时不闪回底层默认 DIY 拼装模型，仅加载失败时回退
    if (aiSpriteCache.status(avatar.aiSpriteUrl) !== 'failed') {
      return;
    }
  }

  const sheet = getCharacterSpriteSheet(avatar);
  const clampedIdx = Math.max(0, Math.min(POSES.length - 1, poseIndex));
  const dh = Math.round(SPRITE_H * scale);
  const dw = Math.round((dh * FRAME_W) / FRAME_H);
  ctx.imageSmoothingEnabled = false;

  if (!transform) {
    ctx.drawImage(
      sheet,
      clampedIdx * FRAME_W,
      0,
      FRAME_W,
      FRAME_H,
      Math.round(dx - dw / 2),
      Math.round(dy - dh),
      dw,
      dh
    );
    return;
  }

  const { flipX = 1, scaleX = 1, scaleY = 1, rotation = 0 } = transform;
  ctx.save();
  ctx.translate(dx, dy - dh * 0.5);
  if (rotation !== 0) ctx.rotate(rotation);
  ctx.scale(flipX * scaleX, scaleY);
  ctx.drawImage(
    sheet,
    clampedIdx * FRAME_W,
    0,
    FRAME_W,
    FRAME_H,
    Math.round(-dw / 2),
    Math.round(-dh / 2),
    dw,
    dh
  );
  ctx.restore();
}

export function renderPartThumbnail(canvas, category, id) {
  canvas.width = 72;
  canvas.height = 72;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, 72, 72);

  if (id === 'none') {
    ctx.strokeStyle = '#64748b';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(36, 36, 15, 0, Math.PI * 2);
    ctx.moveTo(25, 25);
    ctx.lineTo(47, 47);
    ctx.stroke();
    return;
  }

  const atlasKey = id;
  const drawFromAtlas = (atlas) => {
    const rect = ATLAS_COORDS[atlasKey];
    if (!rect || !atlas) return;
    ctx.clearRect(0, 0, 72, 72);
    const isHatThumb = ACC_ANCHORS[atlasKey]?.slot === 'hat';
    const pad = category === 'bodies' ? 6 : isHatThumb || atlasKey === 'face-qoduck' ? 4 : 7;
    const maxDim = 72 - pad * 2;
    const sc = Math.min(maxDim / rect.w, maxDim / rect.h);
    const dw = Math.round(rect.w * sc);
    const dh = Math.round(rect.h * sc);
    ctx.imageSmoothingEnabled = false;
    const dx = Math.round((72 - dw) / 2);
    const dy = Math.round((72 - dh) / 2);
    ctx.drawImage(
      atlas,
      rect.x,
      rect.y,
      rect.w,
      rect.h,
      dx,
      dy,
      dw,
      dh
    );
  };

  const ready = ensurePartAtlas(drawFromAtlas);
  if (ready) drawFromAtlas(ready);
}

export function quantizeImageToPixelFace(imgSource) {
  const c = document.createElement('canvas');
  c.width = 10;
  c.height = 10;
  const ctx = c.getContext('2d');
  const sw = imgSource.videoWidth || imgSource.naturalWidth || imgSource.width;
  const sh = imgSource.videoHeight || imgSource.naturalHeight || imgSource.height;
  const side = Math.min(sw, sh) * 0.72;
  ctx.drawImage(imgSource, (sw - side) / 2, (sh - side) * 0.38, side, side, 0, 0, 10, 10);
  const { data } = ctx.getImageData(0, 0, 10, 10);
  const pixels = [];
  for (let i = 0; i < 100; i++) {
    const r = Math.min(255, Math.round(data[i * 4] / 24) * 24);
    const g = Math.min(255, Math.round(data[i * 4 + 1] / 24) * 24);
    const b = Math.min(255, Math.round(data[i * 4 + 2] / 24) * 24);
    pixels.push(`#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`);
  }
  return pixels;
}
