// Plan C 方案 2A：纯浏览器端同源 MediaPipe 抠人头（贴纸描边）+ 官方高清 2 头身像素身体合成。
// 仅在管理员开启开关且 ImageGen 触发限流时按需懒加载，正常路径零开销。

const BODY_TEMPLATES = [
  { url: '/assets/crowd/ai_06.webp', neckY: 204, rgb: [58, 105, 192] },
  { url: '/assets/crowd/ai_30.webp', neckY: 242, rgb: [50, 62, 82] },
  { url: '/assets/crowd/ai_04.webp', neckY: 229, rgb: [120, 122, 126] },
  { url: '/assets/crowd/ai_01.webp', neckY: 213, rgb: [165, 175, 182] },
  { url: '/assets/crowd/ai_11.webp', neckY: 212, rgb: [154, 191, 168] },
  { url: '/assets/crowd/ai_02.webp', neckY: 238, rgb: [201, 169, 211] }
];

const MP_WASM_FILESET = {
  wasmLoaderPath: '/vendor/mediapipe/wasm/vision_wasm_nosimd_internal.js',
  wasmBinaryPath: '/vendor/mediapipe/wasm/vision_wasm_nosimd_internal.wasm'
};

let visionRuntimePromise = null;
const bodyImageCache = new Map();

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`image_load_failed:${src}`));
    img.src = src;
  });
}

async function loadPhotoCanvas(blobOrFile) {
  const url = URL.createObjectURL(blobOrFile);
  try {
    const img = await loadImage(url);
    const maxSide = 640;
    const nw = img.naturalWidth || img.width || 512;
    const nh = img.naturalHeight || img.height || 512;
    const scale = Math.min(1, maxSide / Math.max(nw, nh));
    const w = Math.max(64, Math.round(nw * scale));
    const h = Math.max(64, Math.round(nh * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function loadVisionRuntime() {
  if (!visionRuntimePromise) {
    visionRuntimePromise = (async () => {
    const mp = await import('/vendor/mediapipe/vision_bundle.mjs');
    const createOpt = (modelAssetPath, extra = {}) => ({
      baseOptions: { modelAssetPath, delegate: 'CPU' },
      runningMode: 'IMAGE',
      ...extra
    });
    const [segmenter, faceDetector] = await Promise.all([
      mp.ImageSegmenter.createFromOptions(MP_WASM_FILESET, createOpt('/vendor/mediapipe/models/selfie_segmenter.tflite', {
        outputConfidenceMasks: true,
        outputCategoryMask: false
      })),
      mp.FaceDetector.createFromOptions(MP_WASM_FILESET, createOpt('/vendor/mediapipe/models/blaze_face_short_range.tflite', {
        minDetectionConfidence: 0.35
      }))
    ]);
    return { segmenter, faceDetector };
  })().catch((err) => {
    visionRuntimePromise = null;
    throw err;
  });
  }
  return visionRuntimePromise;
}

function sampleTorsoRgb(ctx, w, h, faceBox) {
  const x0 = Math.max(0, Math.floor(faceBox.x));
  const x1 = Math.min(w, Math.ceil(faceBox.x + faceBox.w));
  const y0 = Math.min(h - 1, Math.floor(faceBox.y + faceBox.h * 1.35));
  const y1 = Math.min(h, Math.ceil(faceBox.y + faceBox.h * 2.3));
  if (x1 <= x0 || y1 <= y0) return [58, 105, 192];
  const data = ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data;
  let r = 0, g = 0, b = 0, n = 0;
  for (let i = 0; i < data.length; i += 16) {
    r += data[i]; g += data[i + 1]; b += data[i + 2]; n += 1;
  }
  return n ? [r / n, g / n, b / n] : [58, 105, 192];
}

function pickBestBody(torsoRgb) {
  let best = BODY_TEMPLATES[0];
  let bestDist = Infinity;
  for (const tpl of BODY_TEMPLATES) {
    const dr = torsoRgb[0] - tpl.rgb[0];
    const dg = torsoRgb[1] - tpl.rgb[1];
    const db = torsoRgb[2] - tpl.rgb[2];
    const dist = dr * dr + dg * dg + db * db;
    if (dist < bestDist) {
      bestDist = dist;
      best = tpl;
    }
  }
  return best;
}

function getBodyImage(url) {
  let promise = bodyImageCache.get(url);
  if (!promise) {
    promise = loadImage(url).catch((err) => {
      bodyImageCache.delete(url);
      throw err;
    });
    bodyImageCache.set(url, promise);
  }
  return promise;
}

function trimTransparent(canvas) {
  const w = canvas.width;
  const h = canvas.height;
  const data = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3] > 16) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return canvas;
  const tw = maxX - minX + 1;
  const th = maxY - minY + 1;
  const out = document.createElement('canvas');
  out.width = tw;
  out.height = th;
  out.getContext('2d').drawImage(canvas, minX, minY, tw, th, 0, 0, tw, th);
  return out;
}

function applyJawlineEllipseMask(headCanvas) {
  const w = headCanvas.width;
  const h = headCanvas.height;
  const ctx = headCanvas.getContext('2d', { willReadFrequently: true });
  const imgData = ctx.getImageData(0, 0, w, h);
  const d = imgData.data;
  const cx = w * 0.5;
  const cy = h * 0.52;
  const rx = w * 0.48;
  const ry = h * 0.47;
  const startY = Math.floor(h * 0.58);
  for (let y = startY; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = (x - cx) / rx;
      const dy = (y - cy) / ry;
      const dist = Math.hypot(dx, dy);
      const idx = (y * w + x) * 4 + 3;
      if (dist > 1.0) {
        d[idx] = 0;
      } else if (dist > 0.90) {
        d[idx] = Math.round(d[idx] * ((1.0 - dist) / 0.10));
      }
    }
  }
  ctx.putImageData(imgData, 0, 0);
  return trimTransparent(headCanvas);
}

function buildHeadCutout(photoCanvas, segMask, maskW, maskH, faceBox) {
  const W = photoCanvas.width;
  const H = photoCanvas.height;
  const x0 = Math.max(0, Math.floor(faceBox.x - faceBox.w * 0.38));
  const x1 = Math.min(W, Math.ceil(faceBox.x + faceBox.w * 1.38));
  const y0 = Math.max(0, Math.floor(faceBox.y - faceBox.h * 0.62));
  const y1 = Math.min(H, Math.ceil(faceBox.y + faceBox.h * 1.12));
  const cw = Math.max(32, x1 - x0);
  const ch = Math.max(32, y1 - y0);

  const headCanvas = document.createElement('canvas');
  headCanvas.width = cw;
  headCanvas.height = ch;
  const hctx = headCanvas.getContext('2d', { willReadFrequently: true });
  hctx.drawImage(photoCanvas, x0, y0, cw, ch, 0, 0, cw, ch);

  const imgData = hctx.getImageData(0, 0, cw, ch);
  const d = imgData.data;

  if (segMask && maskW > 0 && maskH > 0) {
    for (let y = 0; y < ch; y++) {
      const my = Math.min(maskH - 1, Math.floor(((y0 + y) / H) * maskH));
      for (let x = 0; x < cw; x++) {
        const mx = Math.min(maskW - 1, Math.floor(((x0 + x) / W) * maskW));
        const conf = segMask[my * maskW + mx];
        // 平滑陡峭阈值：去背景灰边同时保留发丝过渡
        let alpha = 0;
        if (conf >= 0.78) alpha = 255;
        else if (conf > 0.42) alpha = Math.round(((conf - 0.42) / 0.36) * 255);
        const idx = (y * cw + x) * 4;
        // 轻微提亮饱和度与对比度，让真人脸在深色大屏舞台上更通透
        d[idx] = Math.min(255, Math.max(0, Math.round((d[idx] - 128) * 1.05 + 131)));
        d[idx + 1] = Math.min(255, Math.max(0, Math.round((d[idx + 1] - 128) * 1.05 + 131)));
        d[idx + 2] = Math.min(255, Math.max(0, Math.round((d[idx + 2] - 128) * 1.05 + 131)));
        d[idx + 3] = alpha;
      }
    }
    hctx.putImageData(imgData, 0, 0);
    return applyJawlineEllipseMask(trimTransparent(headCanvas));
  }

  // 兜底：若极旧 WebView 无法初始化 WASM，则用平滑椭圆人头裁切，确保绝不报错
  const cx = cw * 0.5;
  const cy = ch * 0.5;
  const rx = cw * 0.44;
  const ry = ch * 0.46;
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const dist = Math.hypot((x - cx) / rx, (y - cy) / ry);
      const idx = (y * cw + x) * 4 + 3;
      if (dist > 1.0) d[idx] = 0;
      else if (dist > 0.88) d[idx] = Math.round(((1.0 - dist) / 0.12) * 255);
    }
  }
  hctx.putImageData(imgData, 0, 0);
  return trimTransparent(headCanvas);
}

function addStickerOutline(headCanvas, targetW, targetH, thickness = 4) {
  const pad = thickness + 2;
  const outW = targetW + pad * 2;
  const outH = targetH + pad * 2;

  const scaled = document.createElement('canvas');
  scaled.width = targetW;
  scaled.height = targetH;
  const sctx = scaled.getContext('2d');
  sctx.imageSmoothingEnabled = true;
  sctx.imageSmoothingQuality = 'high';
  sctx.drawImage(headCanvas, 0, 0, targetW, targetH);

  // 用深色剪影多方向微偏移叠绘，生成贴纸风格外轮廓（兼容全平台 WebView）
  const silhouette = document.createElement('canvas');
  silhouette.width = targetW;
  silhouette.height = targetH;
  const silCtx = silhouette.getContext('2d');
  silCtx.drawImage(scaled, 0, 0);
  silCtx.globalCompositeOperation = 'source-in';
  silCtx.fillStyle = '#181c26';
  silCtx.fillRect(0, 0, targetW, targetH);

  const sticker = document.createElement('canvas');
  sticker.width = outW;
  sticker.height = outH;
  const ctx = sticker.getContext('2d');
  const steps = 16;
  for (let i = 0; i < steps; i++) {
    const angle = (i / steps) * Math.PI * 2;
    ctx.drawImage(silhouette, Math.round(pad + Math.cos(angle) * thickness), Math.round(pad + Math.sin(angle) * thickness));
  }
  ctx.drawImage(scaled, pad, pad);
  return { canvas: sticker, pad };
}

/**
 * 将真人照片本地合成为 512x512 透明背景「高清抠人头贴纸 + 官方高清 2 头身像素身体」PNG Blob。
 * @param {Blob|File} photoBlob
 * @param {(msg: string) => void} [onProgress]
 * @returns {Promise<{ blob: Blob, usedMediapipe: boolean, bodyUrl: string }>}
 */
export async function generateCutoutFallbackAvatar(photoBlob, onProgress = () => {}) {
  onProgress('✂️ 正在加载智能抠图引擎…');
  const photoCanvas = await loadPhotoCanvas(photoBlob);
  const W = photoCanvas.width;
  const H = photoCanvas.height;
  const pctx = photoCanvas.getContext('2d', { willReadFrequently: true });

  // 默认先验人脸框（当照片角度特殊未检出时使用）
  let faceBox = { x: W * 0.28, y: H * 0.16, w: W * 0.44, h: H * 0.34 };
  let segMask = null;
  let maskW = 0;
  let maskH = 0;
  let usedMediapipe = false;

  try {
    const { segmenter, faceDetector } = await loadVisionRuntime();
    onProgress('✂️ 正在智能抠取你的专属人像…');
    const faceResult = faceDetector.detect(photoCanvas);
    if (faceResult?.detections?.length) {
      // 取面积最大的主人物人脸框
      const best = [...faceResult.detections]
        .filter((det) => det?.boundingBox && det.boundingBox.width > 0 && det.boundingBox.height > 0)
        .sort((a, b) => (b.boundingBox.width * b.boundingBox.height) - (a.boundingBox.width * a.boundingBox.height))[0];
      if (best?.boundingBox) {
        faceBox = {
          x: best.boundingBox.originX,
          y: best.boundingBox.originY,
          w: best.boundingBox.width,
          h: best.boundingBox.height
        };
      }
    }

    const segResult = segmenter.segment(photoCanvas);
    try {
      const confMask = segResult?.confidenceMasks?.[0];
      if (confMask) {
        maskW = confMask.width;
        maskH = confMask.height;
        segMask = new Float32Array(confMask.getAsFloat32Array());
        usedMediapipe = true;
      }
    } finally {
      segResult?.close?.();
    }
  } catch {
    // WebView 不支持 WASM 或加载异常时走内置柔边裁剪兜底
  }

  onProgress('🎨 正在为你搭配高清像素身体…');
  const torsoRgb = sampleTorsoRgb(pctx, W, H, faceBox);
  const bodyTpl = pickBestBody(torsoRgb);
  const bodyImg = await getBodyImage(bodyTpl.url);

  // 擦除官方像素素材原本的头部（只保留 neckY 以下的衣服、裤子与球鞋）
  const bw = bodyImg.naturalWidth || bodyImg.width;
  const bh = bodyImg.naturalHeight || bodyImg.height;
  const bodyCanvas = document.createElement('canvas');
  bodyCanvas.width = bw;
  bodyCanvas.height = bh;
  const bctx = bodyCanvas.getContext('2d');
  bctx.drawImage(bodyImg, 0, 0);
  bctx.clearRect(0, 0, bw, Math.min(bh, bodyTpl.neckY + 2));

  // 512x512 主画布合成
  const out = document.createElement('canvas');
  out.width = 512;
  out.height = 512;
  const ctx = out.getContext('2d');

  const scale = 0.96;
  const bwS = Math.round(bw * scale);
  const bhS = Math.round(bh * scale);
  const bx = Math.round((512 - bwS) / 2);
  const by = 500 - bhS;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(bodyCanvas, bx, by, bwS, bhS);

  const headCutout = buildHeadCutout(photoCanvas, segMask, maskW, maskH, faceBox);
  const targetH = 205;
  const targetW = Math.min(260, Math.max(120, Math.round(headCutout.width * (targetH / Math.max(1, headCutout.height)))));
  const { canvas: stickerHead, pad } = addStickerOutline(headCutout, targetW, targetH, 4);

  const hx = Math.round((512 - targetW) / 2) - pad;
  const hy = by + Math.round((bodyTpl.neckY + 4) * scale) - targetH + 16 - pad;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(stickerHead, hx, hy);

  const blob = await new Promise((resolve, reject) => {
    out.toBlob((b) => (b ? resolve(b) : reject(new Error('cutout_encode_failed'))), 'image/png');
  });
  return { blob, usedMediapipe, bodyUrl: bodyTpl.url };
}
