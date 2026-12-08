// 大会主视觉双场景背景引擎（从 EVENT_CONFIG 读取品牌、会场名称与日期信息，支持导播台实时刷新）
import { EVENT_CONFIG, onEventConfigChange } from './eventConfig.mjs';

let cachedBg = { key: '', canvas: null };
onEventConfigChange(() => {
  cachedBg = { key: '', canvas: null };
});
let kvImage = null;
let kvLoaded = false;
let kvLoading = false;
const kvWaiters = new Set();

const scenePlates = {
  indoor: { img: null, loaded: false, loading: false, src: '/assets/kv/venue-indoor-bg.webp' },
  outdoor: { img: null, loaded: false, loading: false, src: '/assets/kv/venue-outdoor-bg.webp' }
};

function ensureScenePlate(kind) {
  if (typeof Image === 'undefined') return null;
  const entry = scenePlates[kind];
  if (!entry) return null;
  if (entry.loaded && entry.img) return entry.img;
  if (!entry.loading) {
    entry.loading = true;
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      entry.img = img;
      entry.loaded = true;
      entry.loading = false;
      cachedBg = { key: '', canvas: null };
    };
    img.onerror = () => {
      entry.loading = false;
    };
    img.src = entry.src;
  }
  return entry.img;
}

export function ensureOfficialKvImage(onReady) {
  if (typeof Image === 'undefined') return null;
  if (kvLoaded && kvImage) {
    onReady?.(kvImage);
    return kvImage;
  }
  if (onReady) kvWaiters.add(onReady);
  if (!kvLoading) {
    kvLoading = true;
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      kvImage = img;
      kvLoaded = true;
      kvLoading = false;
      cachedBg = { key: '', canvas: null }; // 解码完成后立即刷新离屏主视觉缓存
      for (const fn of kvWaiters) {
        try {
          fn(img);
        } catch {
          // 忽略单个回调异常
        }
      }
      kvWaiters.clear();
    };
    img.onerror = () => {
      kvLoading = false;
    };
    img.src = '/assets/kv/aicoding-kv.webp';
  }
  return kvImage;
}

export function getVenueBackground(width, height, scene = 'indoor', renderScale = 1) {
  const plateKind = scene === 'outdoor' ? 'outdoor' : 'indoor';
  if (EVENT_CONFIG.brand.useCustomKvImage) {
    ensureOfficialKvImage();
    ensureScenePlate('outdoor');
  }
  ensureScenePlate('indoor');

  // 按物理视网膜像素（最高受控在 3840px 宽内）烘焙背景与三块主视觉大屏，杜绝 1x 离屏放大导致的「码上2027」文字模糊
  const maxBackingW = 3840;
  const effectiveScale = Math.min(maxBackingW / Math.max(1, width), Math.max(1, renderScale || 1));
  const bw = Math.max(320, Math.round(width * effectiveScale));
  const bh = Math.max(240, Math.round(height * effectiveScale));

  const plateReady = scenePlates[plateKind].loaded ? 'p1' : 'p0';
  const brandSig = `${EVENT_CONFIG.brand.name}|${EVENT_CONFIG.brand.shortName}|${EVENT_CONFIG.brand.badge}|${EVENT_CONFIG.brand.useCustomKvImage ? 1 : 0}|${EVENT_CONFIG.theme?.accentColor}|${EVENT_CONFIG.theme?.secondaryColor}`;
  const key = `${bw}x${bh}_${plateKind}_${plateReady}_${kvLoaded ? 'kv1' : 'kv0'}_${brandSig}`;
  if (cachedBg.key === key && cachedBg.canvas) return cachedBg.canvas;

  const canvas = document.createElement('canvas');
  canvas.width = bw;
  canvas.height = bh;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';

  if (plateKind === 'outdoor') {
    if (EVENT_CONFIG.brand.useCustomKvImage && scenePlates.outdoor.loaded && scenePlates.outdoor.img) {
      ctx.drawImage(scenePlates.outdoor.img, 0, 0, bw, bh);
    } else {
      drawOutdoorSummitPlaza(ctx, bw, bh);
    }
  } else if (scenePlates.indoor.loaded && scenePlates.indoor.img) {
    drawPhotorealIndoorStage(ctx, bw, bh, scenePlates.indoor.img);
  } else {
    drawIndoorStageVenue(ctx, bw, bh);
  }

  cachedBg = { key, canvas };
  return canvas;
}

// 将主视觉内容合成到 3D 实景舞台的三块发光大屏内：
// 若开启 useCustomKvImage 则贴合静态 KV 图，否则按 EVENT_CONFIG 实时绘制高清矢量霓虹舞台主视觉。
function drawSharpKvScreenContent(ctx, dstW, dstH, cropMode = 'full') {
  if (EVENT_CONFIG.brand.useCustomKvImage && kvLoaded && kvImage) {
    const srcX = cropMode === 'center' ? kvImage.naturalWidth * 0.10 : 0;
    const srcW = cropMode === 'center' ? kvImage.naturalWidth * 0.80 : kvImage.naturalWidth;
    ctx.imageSmoothingEnabled = true;
    if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(kvImage, srcX, 0, srcW, kvImage.naturalHeight, 0, 0, dstW, dstH);
    return;
  }
  const accent = EVENT_CONFIG.theme?.accentColor || '#10b981';
  const secondary = EVENT_CONFIG.theme?.secondaryColor || '#38bdf8';
  const bg = ctx.createLinearGradient(0, 0, dstW, dstH);
  bg.addColorStop(0, '#040a1c');
  bg.addColorStop(0.55, '#081838');
  bg.addColorStop(1, '#041226');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, dstW, dstH);

  // 霓虹光晕与细网格
  const glow = ctx.createRadialGradient(dstW * 0.5, dstH * 0.45, dstW * 0.05, dstW * 0.5, dstH * 0.45, dstW * 0.65);
  glow.addColorStop(0, secondary + '55');
  glow.addColorStop(0.6, accent + '22');
  glow.addColorStop(1, 'rgba(4, 10, 28, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, dstW, dstH);

  ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
  ctx.lineWidth = Math.max(1, dstW * 0.003);
  const step = Math.max(12, Math.round(dstW / 12));
  for (let gx = step; gx < dstW; gx += step) {
    ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, dstH); ctx.stroke();
  }
  for (let gy = step; gy < dstH; gy += step) {
    ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(dstW, gy); ctx.stroke();
  }

  // 居中矢量主标题 + 渐变主标语
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#e2e8f0';
  ctx.font = `700 ${Math.max(10, Math.round(dstW * 0.072))}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
  ctx.fillText(`{ ${EVENT_CONFIG.brand.shortName || EVENT_CONFIG.brand.name} }`, dstW * 0.5, dstH * 0.30);

  const badgeGrad = ctx.createLinearGradient(dstW * 0.15, 0, dstW * 0.85, 0);
  badgeGrad.addColorStop(0, '#ffffff');
  badgeGrad.addColorStop(0.45, secondary);
  badgeGrad.addColorStop(1, accent);
  ctx.fillStyle = badgeGrad;
  ctx.font = `900 ${Math.max(14, Math.round(dstW * 0.145))}px ui-monospace, -apple-system, sans-serif`;
  ctx.fillText(EVENT_CONFIG.brand.badge || 'BUILD NEXT', dstW * 0.5, dstH * 0.54);

  ctx.fillStyle = '#94a3b8';
  ctx.font = `600 ${Math.max(8, Math.round(dstW * 0.056))}px -apple-system, "PingFang SC", sans-serif`;
  ctx.fillText(EVENT_CONFIG.brand.name || '', dstW * 0.5, dstH * 0.77);
}

// 将高清主视觉贴合到 3D 实景舞台的三块发光大屏内部，保留原图立体霓虹灯框与镜面地砖反射
function drawPhotorealIndoorStage(ctx, w, h, plateImg) {
  ctx.drawImage(plateImg, 0, 0, w, h);
  if (EVENT_CONFIG.brand.useCustomKvImage && (!kvLoaded || !kvImage)) return;

  // 1. 中央主舞台大屏（圆角矩形裁剪，裁切两侧留白使主标题居中饱满）
  const cx = w * 0.4175;
  const cy = h * 0.1928;
  const cw = w * 0.1692;
  const ch = h * 0.1670;
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(cx, cy, cw, ch, Math.max(4, cw * 0.048));
  ctx.clip();
  ctx.globalAlpha = 0.98;
  ctx.translate(cx, cy);
  drawSharpKvScreenContent(ctx, cw, ch, 'center');
  ctx.restore();

  // 2. 左侧工业立柱吊装副屏（贴合 3D 透视梯形内框）
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(w * 0.0500, h * 0.0550);
  ctx.lineTo(w * 0.2650, h * 0.0688);
  ctx.lineTo(w * 0.2608, h * 0.1983);
  ctx.lineTo(w * 0.0433, h * 0.1900);
  ctx.closePath();
  ctx.clip();
  ctx.globalAlpha = 0.97;
  ctx.transform(1, (h * 0.0138) / (w * 0.215), -(w * 0.0067) / (h * 0.135), 1, w * 0.048, h * 0.054);
  drawSharpKvScreenContent(ctx, w * 0.220, h * 0.136, 'full');
  ctx.restore();

  // 3. 右侧工业立柱吊装副屏（对称贴合 3D 透视梯形内框）
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(w * 0.7442, h * 0.0688);
  ctx.lineTo(w * 0.9583, h * 0.0550);
  ctx.lineTo(w * 0.9650, h * 0.1900);
  ctx.lineTo(w * 0.7483, h * 0.1983);
  ctx.closePath();
  ctx.clip();
  ctx.globalAlpha = 0.97;
  ctx.transform(1, -(h * 0.0138) / (w * 0.215), (w * 0.0067) / (h * 0.135), 1, w * 0.743, h * 0.068);
  drawSharpKvScreenContent(ctx, w * 0.220, h * 0.136, 'full');
  ctx.restore();
}

// 绘制定稿主视觉海报屏幕（已加载 WebP 时直接贴真实主视觉并叠霓虹灯框，未就绪时用同色系矢量兜底）
function drawKvScreenPanel(ctx, x, y, w, h, borderColor = '#34d399', glowAlpha = 0.28) {
  ctx.save();
  // 屏幕外发光晕染
  const halo = ctx.createRadialGradient(
    x + w / 2,
    y + h / 2,
    Math.min(w, h) * 0.15,
    x + w / 2,
    y + h / 2,
    Math.max(w, h) * 0.78
  );
  halo.addColorStop(0, `rgba(56, 189, 248, ${glowAlpha})`);
  halo.addColorStop(0.6, `rgba(16, 185, 129, ${(glowAlpha * 0.45).toFixed(3)})`);
  halo.addColorStop(1, 'rgba(5, 8, 20, 0)');
  ctx.fillStyle = halo;
  ctx.fillRect(x - w * 0.25, y - h * 0.25, w * 1.5, h * 1.5);

  ctx.beginPath();
  ctx.roundRect(x, y, w, h, Math.max(4, Math.round(w * 0.025)));
  ctx.clip();

  if (EVENT_CONFIG.brand.useCustomKvImage && kvLoaded && kvImage) {
    ctx.drawImage(kvImage, x, y, w, h);
  } else {
    ctx.save();
    ctx.translate(x, y);
    drawSharpKvScreenContent(ctx, w, h, 'full');
    ctx.restore();
  }
  ctx.restore();

  ctx.save();
  ctx.strokeStyle = borderColor;
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, Math.max(4, Math.round(w * 0.025)));
  ctx.stroke();
  ctx.restore();
}

// 绘制两侧工业立柱悬挂的 3D 充气像素代码符号装置（对齐舞美设计图：{ } " * < ( ）
function drawInflatableSymbol(ctx, cx, cy, size, glyph, fillMain, fillRim) {
  ctx.save();
  ctx.translate(cx, cy);
  // 背光霓虹光晕
  const g = ctx.createRadialGradient(0, 0, 2, 0, 0, size * 1.15);
  g.addColorStop(0, fillRim);
  g.addColorStop(1, 'rgba(5, 8, 20, 0)');
  ctx.fillStyle = g;
  ctx.globalAlpha = 0.42;
  ctx.beginPath();
  ctx.arc(0, 0, size * 1.15, 0, Math.PI * 2);
  ctx.fill();

  // 像素立体厚度阴影层
  ctx.globalAlpha = 0.95;
  ctx.font = `900 ${Math.round(size)}px ui-monospace, SFMono-Regular, Menlo, monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = fillRim;
  ctx.fillText(glyph, 3, 3);
  ctx.fillStyle = fillMain;
  ctx.fillText(glyph, 0, 0);
  ctx.restore();
}

// 场景 1：现代大会内场主舞台（矢量兜底绘制）
function drawIndoorStageVenue(ctx, w, h) {
  const horizonY = Math.round(h * 0.36);

  // 1. 工业场馆深邃钢结构穹顶
  const skyGrad = ctx.createLinearGradient(0, 0, 0, horizonY);
  skyGrad.addColorStop(0, '#030611');
  skyGrad.addColorStop(0.55, '#071028');
  skyGrad.addColorStop(1, '#0d1d47');
  ctx.fillStyle = skyGrad;
  ctx.fillRect(0, 0, w, horizonY);

  // 工业厂房纵深钢梁桁架与两侧立柱透视
  ctx.save();
  ctx.strokeStyle = 'rgba(51, 65, 85, 0.42)';
  ctx.lineWidth = 2;
  for (let r = 0; r < 5; r++) {
    const ty = Math.round(8 + r * (horizonY * 0.14));
    ctx.beginPath();
    ctx.moveTo(w * (0.03 * r), ty);
    ctx.lineTo(w * (1 - 0.03 * r), ty);
    ctx.stroke();
  }
  // 左右工业水泥立柱群
  for (let c = 0; c < 4; c++) {
    const depth = c / 4;
    const colW = Math.max(8, Math.round(w * (0.026 - depth * 0.004)));
    const lx = Math.round(w * (0.02 + depth * 0.17));
    const rx = Math.round(w - lx - colW);
    const colTop = Math.round(horizonY * (0.08 + depth * 0.18));
    ctx.fillStyle = `rgba(15, 23, 42, ${(0.88 - depth * 0.16).toFixed(2)})`;
    ctx.fillRect(lx, colTop, colW, horizonY - colTop);
    ctx.fillRect(rx, colTop, colW, horizonY - colTop);
  }
  ctx.restore();

  // 2. 顶部 14 盏冰蓝/暖金矩阵光束灯（还原主舞台顶棚密集光束阵列）
  ctx.save();
  const beamCount = 14;
  const rigY = Math.round(horizonY * 0.16);
  ctx.strokeStyle = 'rgba(100, 116, 139, 0.55)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(w * 0.14, rigY);
  ctx.lineTo(w * 0.86, rigY);
  ctx.stroke();

  for (let i = 0; i < beamCount; i++) {
    const t = i / (beamCount - 1);
    const lx = w * (0.16 + t * 0.68);
    const spreadX = (t - 0.5) * w * 0.28;
    const isGold = i % 3 === 1;
    const beam = ctx.createLinearGradient(lx, rigY, lx + spreadX, horizonY + h * 0.24);
    beam.addColorStop(0, isGold ? 'rgba(254, 240, 138, 0.30)' : 'rgba(56, 189, 248, 0.32)');
    beam.addColorStop(0.48, 'rgba(59, 130, 246, 0.10)');
    beam.addColorStop(1, 'rgba(15, 23, 42, 0)');
    ctx.fillStyle = beam;
    ctx.beginPath();
    ctx.moveTo(lx - 3, rigY);
    ctx.lineTo(lx + 3, rigY);
    ctx.lineTo(lx + spreadX + 34, horizonY + h * 0.24);
    ctx.lineTo(lx + spreadX - 34, horizonY + h * 0.24);
    ctx.closePath();
    ctx.fill();

    // 灯头璀璨高光点
    ctx.fillStyle = isGold ? '#fef08a' : '#bae6fd';
    ctx.beginPath();
    ctx.arc(lx, rigY, 2.6, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  // 3. 两侧墙柱悬挂的 3D 像素充气符号（对齐舞美图：左 { ( " ，右 } * < ）
  drawInflatableSymbol(ctx, w * 0.055, horizonY * 0.78, w * 0.032, '{', '#10b981', '#fde047');
  drawInflatableSymbol(ctx, w * 0.125, horizonY * 0.72, w * 0.026, '(', '#a855f7', '#4ade80');
  drawInflatableSymbol(ctx, w * 0.185, horizonY * 0.84, w * 0.025, '”', '#f97316', '#fde047');

  drawInflatableSymbol(ctx, w * 0.815, horizonY * 0.82, w * 0.026, '}', '#2563eb', '#f97316');
  drawInflatableSymbol(ctx, w * 0.875, horizonY * 0.74, w * 0.026, '*', '#eab308', '#ec4899');
  drawInflatableSymbol(ctx, w * 0.945, horizonY * 0.78, w * 0.032, '<', '#06b6d4', '#38bdf8');

  // 4. 左右两侧巨幅吊装定稿主视觉大屏（AI CODING {嘉年华} · 码上 2027）
  const sideKvW = Math.round(w * 0.23);
  const sideKvH = Math.round(sideKvW * 0.5625);
  const sideKvY = Math.round(horizonY * 0.24);
  drawKvScreenPanel(ctx, Math.round(w * 0.03), sideKvY, sideKvW, sideKvH, 'rgba(56, 189, 248, 0.65)', 0.24);
  drawKvScreenPanel(ctx, Math.round(w * 0.74), sideKvY, sideKvW, sideKvH, 'rgba(56, 189, 248, 0.65)', 0.24);

  // 5. 远景中央三联屏主舞台（还原舞美图中央递归透视：左竖屏 + 中主视觉屏 + 右竖屏 + 发光舞台地台）
  const centerKvW = Math.round(w * 0.25);
  const centerKvH = Math.round(centerKvW * 0.5625);
  const centerKvX = Math.round((w - centerKvW) / 2);
  const centerKvY = Math.round(horizonY - centerKvH - 12);
  drawKvScreenPanel(ctx, centerKvX, centerKvY, centerKvW, centerKvH, '#34d399', 0.36);

  // 远景中央舞台两侧微缩副屏
  const miniSideW = Math.round(w * 0.058);
  const miniSideH = Math.round(centerKvH * 0.88);
  const miniSideY = centerKvY + Math.round((centerKvH - miniSideH) / 2);
  for (const sx of [centerKvX - miniSideW - 10, centerKvX + centerKvW + 10]) {
    ctx.save();
    ctx.fillStyle = '#07112c';
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.58)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.roundRect(sx, miniSideY, miniSideW, miniSideH, 4);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#34d399';
    ctx.font = `700 ${Math.max(7, Math.round(w * 0.008))}px ui-monospace, monospace`;
    ctx.textAlign = 'center';
    ctx.fillText(sx < w / 2 ? '< IN' : 'IN >', sx + miniSideW / 2, miniSideY + miniSideH * 0.54);
    ctx.restore();
  }

  // 中央主舞台发光 T 台阶梯（主持人与迎宾焦点舞台前沿）
  const riserW = Math.round(centerKvW * 1.12);
  const riserX = Math.round((w - riserW) / 2);
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(riserX, horizonY - 8, riserW, 8);
  const riserEdge = ctx.createLinearGradient(riserX, 0, riserX + riserW, 0);
  riserEdge.addColorStop(0, '#38bdf8');
  riserEdge.addColorStop(0.5, '#4ade80');
  riserEdge.addColorStop(1, '#f97316');
  ctx.fillStyle = riserEdge;
  ctx.fillRect(riserX, horizonY - 8, riserW, 2.5);

  // 6. 会场镜面电光钴蓝反光地板
  const floorGrad = ctx.createLinearGradient(0, horizonY, 0, h);
  floorGrad.addColorStop(0, '#0f2460');
  floorGrad.addColorStop(0.28, '#1d4ed8');
  floorGrad.addColorStop(0.62, '#17368a');
  floorGrad.addColorStop(1, '#08122e');
  ctx.fillStyle = floorGrad;
  ctx.fillRect(0, horizonY, w, h - horizonY);

  // 镜面地板上的屏幕彩色倒影光柱
  ctx.save();
  for (const rx of [w * 0.15, w * 0.5, w * 0.85]) {
    const refl = ctx.createRadialGradient(rx, horizonY + 18, 8, rx, horizonY + (h - horizonY) * 0.45, w * 0.24);
    refl.addColorStop(0, rx === w * 0.5 ? 'rgba(52, 211, 153, 0.22)' : 'rgba(56, 189, 248, 0.18)');
    refl.addColorStop(0.6, 'rgba(96, 165, 250, 0.08)');
    refl.addColorStop(1, 'rgba(8, 18, 46, 0)');
    ctx.fillStyle = refl;
    ctx.fillRect(rx - w * 0.25, horizonY, w * 0.5, h - horizonY);
  }
  ctx.restore();

  // 地平线霓虹导光条
  ctx.fillStyle = 'rgba(56, 189, 248, 0.55)';
  ctx.fillRect(0, horizonY - 1, w, 2);

  // 细腻镜面地砖透视接缝网线
  ctx.strokeStyle = 'rgba(147, 197, 253, 0.14)';
  ctx.lineWidth = 1;
  for (let i = -9; i <= 9; i++) {
    ctx.beginPath();
    ctx.moveTo(w / 2 + i * (w * 0.042), horizonY);
    ctx.lineTo(w / 2 + i * (w * 0.135), h);
    ctx.stroke();
  }
  for (let r = 1; r <= 7; r++) {
    const ry = horizonY + Math.pow(r / 7, 1.55) * (h - horizonY);
    ctx.beginPath();
    ctx.moveTo(0, ry);
    ctx.lineTo(w, ry);
    ctx.stroke();
  }
}

// 场景 2：现代科技峰会户外广场（完全由 EVENT_CONFIG 动态驱动，无任何写死地标或第三方品牌）
function drawOutdoorSummitPlaza(ctx, w, h) {
  const skyBottom = Math.round(h * 0.14);
  const buildingBottom = Math.round(h * 0.33);
  const roadBottom = Math.round(h * 0.44);

  // 黄浦江畔晴朗微暮天空
  const sky = ctx.createLinearGradient(0, 0, 0, buildingBottom);
  sky.addColorStop(0, '#0f172a');
  sky.addColorStop(1, '#1e3a8a');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, w, buildingBottom);

  // 现代展馆工业红砖与混凝土立面
  ctx.fillStyle = '#334155';
  ctx.fillRect(Math.round(w * 0.04), skyBottom, Math.round(w * 0.92), buildingBottom - skyBottom);
  ctx.fillStyle = '#475569';
  for (let x = Math.round(w * 0.06); x < w * 0.94; x += 56) {
    ctx.fillRect(x, skyBottom + 8, 36, buildingBottom - skyBottom - 16);
  }

  // 建筑正中悬挂大会定稿主视觉巨幅横幅（AI CODING {嘉年华} · 码上 2027）
  const bannerW = Math.round(w * 0.30);
  const bannerH = Math.round(bannerW * 0.50);
  const bannerX = Math.round((w - bannerW) / 2);
  const bannerY = Math.round(buildingBottom - bannerH - 10);
  drawKvScreenPanel(ctx, bannerX, bannerY, bannerW, bannerH, '#4ade80', 0.30);

  // 左右外墙副标语牌
  ctx.fillStyle = '#0f172a';
  ctx.strokeStyle = '#38bdf8';
  ctx.lineWidth = 1.4;
  for (const [bx, label] of [
    [Math.round(w * 0.10), EVENT_CONFIG.brand.venue || '大会主会场'],
    [Math.round(w * 0.72), EVENT_CONFIG.brand.dateLabel || EVENT_CONFIG.brand.badge]
  ]) {
    ctx.fillRect(bx, buildingBottom - 34, Math.round(w * 0.18), 22);
    ctx.strokeRect(bx, buildingBottom - 34, Math.round(w * 0.18), 22);
    ctx.fillStyle = '#e0f2fe';
    ctx.font = `700 ${Math.max(9, Math.round(w * 0.011))}px -apple-system, ui-monospace, sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText(label, bx + Math.round(w * 0.09), buildingBottom - 19);
    ctx.fillStyle = '#0f172a';
  }

  // 户外步道与像素斑马线
  ctx.fillStyle = '#475569';
  ctx.fillRect(0, buildingBottom, w, roadBottom - buildingBottom);
  ctx.fillStyle = '#94a3b8';
  ctx.fillRect(0, buildingBottom, w, 3);
  ctx.fillRect(0, roadBottom - 3, w, 3);

  for (const cx of [w * 0.16, w * 0.84]) {
    for (let y = buildingBottom + 8; y < roadBottom - 6; y += 9) {
      ctx.fillStyle = '#e2e8f0';
      ctx.fillRect(Math.round(cx - 24), y, 48, 4);
    }
  }

  // 外围艺术广场石材铺装地面
  const plazaGrad = ctx.createLinearGradient(0, roadBottom, 0, h);
  plazaGrad.addColorStop(0, '#cbd5e1');
  plazaGrad.addColorStop(1, '#94a3b8');
  ctx.fillStyle = plazaGrad;
  ctx.fillRect(0, roadBottom, w, h - roadBottom);

  ctx.fillStyle = 'rgba(71, 85, 105, 0.14)';
  for (let y = roadBottom; y < h; y += 24) {
    for (let x = y % 48 === 0 ? 0 : 18; x < w; x += 36) {
      ctx.fillRect(x, y, 18, 12);
    }
  }

  // 户外绿植树池与主视觉同款充气符号雕塑
  const drawTree = (tx, ty) => {
    ctx.fillStyle = '#64748b';
    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 2;
    ctx.fillRect(tx - 22, ty - 8, 44, 18);
    ctx.strokeRect(tx - 22, ty - 8, 44, 18);
    ctx.fillStyle = '#16a34a';
    ctx.fillRect(tx - 18, ty - 4, 36, 10);
    ctx.fillStyle = '#78350f';
    ctx.fillRect(tx - 4, ty - 22, 8, 18);
    ctx.fillStyle = '#15803d';
    ctx.beginPath();
    ctx.arc(tx, ty - 30, 16, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#4ade80';
    ctx.beginPath();
    ctx.arc(tx - 4, ty - 33, 9, 0, Math.PI * 2);
    ctx.fill();
  };
  drawTree(Math.round(w * 0.20), Math.round(h * 0.56));
  drawTree(Math.round(w * 0.80), Math.round(h * 0.56));

  drawInflatableSymbol(ctx, w * 0.31, h * 0.50, w * 0.026, '{', '#10b981', '#0f172a');
  drawInflatableSymbol(ctx, w * 0.69, h * 0.50, w * 0.026, '}', '#2563eb', '#f97316');

  // 广场中央大会主题打卡圆台
  const cx = Math.round(w * 0.5);
  const cy = Math.round(h * 0.55);
  const accent = EVENT_CONFIG.theme?.accentColor || '#10b981';
  const secondary = EVENT_CONFIG.theme?.secondaryColor || '#38bdf8';
  ctx.fillStyle = '#0f172a';
  ctx.beginPath();
  ctx.ellipse(cx, cy + 8, 72, 24, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = accent;
  ctx.lineWidth = 3;
  ctx.stroke();

  // 霓虹几何地标柱
  const pillarGrad = ctx.createLinearGradient(cx - 18, cy - 28, cx + 18, cy);
  pillarGrad.addColorStop(0, secondary);
  pillarGrad.addColorStop(1, accent);
  ctx.fillStyle = pillarGrad;
  ctx.beginPath();
  ctx.roundRect(cx - 22, cy - 24, 44, 22, 6);
  ctx.fill();
  ctx.fillStyle = '#041022';
  ctx.font = '800 12px ui-monospace, monospace';
  ctx.textAlign = 'center';
  ctx.fillText('{ }', cx, cy - 9);

  ctx.fillStyle = accent;
  ctx.font = '700 11px ui-monospace, monospace';
  ctx.textAlign = 'center';
  ctx.fillText(EVENT_CONFIG.brand.dateLabel || EVENT_CONFIG.brand.badge, cx, cy + 14);
}
