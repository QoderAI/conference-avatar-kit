// 移动端照片格式识别与内存固化转码：
// 1) 一次性把相册 File 读入内存（Uint8Array），避免 Android 钉钉/微信 WebView 的 content:// 文件句柄在二次读取或清空 input.value 后失效；
// 2) 小于 160KB 的 JPG/PNG/WebP 直接封装为内存 Blob 透传并打标，点击生成时零重复解码；
// 3) 其余大图及 HEIC/HEIF/AVIF/GIF/BMP/TIFF 统一解码并缩放到 ≤768px JPEG，带 Image / createImageBitmap / DataURL / heic2any 多级兜底。

const PASSTHROUGH_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_PICK_BYTES = 30 * 1024 * 1024;
const UPLOAD_LIMIT_BYTES = Math.round(2.8 * 1024 * 1024);

export const photoUnusable = (message) => Object.assign(new Error(message), { code: 'photo_unusable' });

export function sniffImageBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return '';
  const ascii = (from, to) => String.fromCharCode(...bytes.slice(from, Math.min(to, bytes.length)));
  if (bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(0, 4) === 'GIF8') return 'image/gif';
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  if ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a) || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[3] === 0x2a)) return 'image/tiff';
  if (bytes.length >= 12 && ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    if (/^(avif|avis)$/.test(brand)) return 'image/avif';
    if (/^(heic|heix|hevc|hevx|heim|heis|hevm|hevs|mif1|msf1|miaf)$/.test(brand)) return 'image/heic';
  }
  return '';
}

export async function readBlobBytes(blob) {
  if (!blob) throw new Error('empty_blob');
  if (typeof blob.arrayBuffer === 'function') {
    try {
      return new Uint8Array(await blob.arrayBuffer());
    } catch { /* 部分 Android WebView 上 blob.arrayBuffer 对 content:// 偶发失败，回退 FileReader */ }
  }
  if (typeof FileReader !== 'undefined') {
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result));
      reader.onerror = () => reject(reader.error || new Error('file_read_failed'));
      reader.readAsArrayBuffer(blob);
    });
  }
  throw new Error('blob_unreadable');
}

function markNormalizedBlob(blob) {
  if (blob && typeof blob === 'object') {
    try {
      Object.defineProperty(blob, '__qcaNormalized', { value: true, configurable: true });
    } catch {
      blob.__qcaNormalized = true;
    }
  }
  return blob;
}

function decodeWithImg(blob) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(blob);
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve({ source: img, width: img.naturalWidth || img.width, height: img.naturalHeight || img.height });
    };
    img.onerror = (error) => {
      URL.revokeObjectURL(url);
      reject(error);
    };
    img.src = url;
  });
}

function decodeWithDataUrl(blob) {
  if (typeof FileReader === 'undefined') return Promise.reject(new Error('no_filereader'));
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => resolve({ source: img, width: img.naturalWidth || img.width, height: img.naturalHeight || img.height });
      img.onerror = reject;
      img.src = String(reader.result || '');
    };
    reader.onerror = () => reject(reader.error || new Error('dataurl_read_failed'));
    reader.readAsDataURL(blob);
  });
}

async function decodeWithBitmap(blob) {
  if (typeof createImageBitmap !== 'function') throw new Error('no_bitmap');
  const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' }).catch(() => createImageBitmap(blob));
  return { source: bitmap, width: bitmap.width, height: bitmap.height };
}

let heicDecoderPromise = null;
function loadHeicDecoder() {
  // 仅当手机浏览器无法原生解码 HEIC/HEIF 时按需加载（约 1.3MB），其余用户零成本。
  if (!heicDecoderPromise) heicDecoderPromise = new Promise((resolve, reject) => {
    if (window.heic2any) { resolve(window.heic2any); return; }
    const script = document.createElement('script');
    script.src = '/vendor/heic2any.min.js';
    script.async = true;
    script.onload = () => (window.heic2any ? resolve(window.heic2any) : reject(new Error('heic_decoder_missing')));
    script.onerror = () => { heicDecoderPromise = null; reject(new Error('heic_decoder_load_failed')); };
    document.head.appendChild(script);
  });
  return heicDecoderPromise;
}

async function decodeAnyImage(memBlob, origMeta, sniffed) {
  try { return await decodeWithImg(memBlob); } catch { /* 继续尝试其他解码方式 */ }
  try { return await decodeWithBitmap(memBlob); } catch { /* 继续尝试其他解码方式 */ }
  try { return await decodeWithDataUrl(memBlob); } catch { /* 部分 Android WebView 仅 DataURL 可解码 */ }
  if (sniffed === 'image/heic' || /\.(heic|heif)$/i.test(origMeta.name || '') || /hei[cf]/i.test(origMeta.type || '')) {
    const heic2any = await loadHeicDecoder();
    const converted = await heic2any({ blob: memBlob, toType: 'image/jpeg', quality: 0.9 });
    const jpeg = Array.isArray(converted) ? converted[0] : converted;
    return decodeWithImg(jpeg).catch(() => decodeWithDataUrl(jpeg));
  }
  throw new Error('undecodable');
}

function dataUrlToBlob(dataUrl, fallbackMime = 'image/jpeg') {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return null;
  const header = dataUrl.slice(0, comma);
  const mimeMatch = /^data:([^;,]+)/i.exec(header);
  const mime = mimeMatch ? mimeMatch[1] : fallbackMime;
  const bin = atob(dataUrl.slice(comma + 1));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return new Blob([out], { type: mime });
}

async function canvasToJpeg(canvas, quality) {
  if (typeof canvas.toBlob === 'function') {
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (blob && blob.size > 0) return blob;
  }
  if (typeof canvas.toDataURL === 'function') {
    try {
      const dataUrl = canvas.toDataURL('image/jpeg', quality);
      if (dataUrl && dataUrl.startsWith('data:image/')) return dataUrlToBlob(dataUrl, 'image/jpeg');
    } catch { /* ignore */ }
  }
  return null;
}

export async function preparePhotoUploadBlob(file) {
  if (!file) throw photoUnusable('请先选择一张人物照片');
  // 已在选图阶段规整并固化进内存的 Blob 直接复用，杜绝重复解码和 Android WebView 文件句柄失效
  if (file.__qcaNormalized === true && file.size > 0) {
    return file;
  }
  if (file.size > MAX_PICK_BYTES) {
    throw photoUnusable(`这张照片有 ${(file.size / 1048576).toFixed(0)}MB，超过 30MB 上限，请换一张或直接用相机拍照上传`);
  }

  // 一次性把原始文件读入内存 Uint8Array，后续嗅探、解码与透传全部基于内存字节，不再二次触碰 OS/content:// 句柄
  let bytes = null;
  try {
    bytes = await readBlobBytes(file);
  } catch {
    bytes = null;
  }
  const sniffed = bytes ? sniffImageBytes(bytes) : '';
  const effectiveType = sniffed || (PASSTHROUGH_TYPES.has(file.type) ? file.type : '');

  if (bytes && PASSTHROUGH_TYPES.has(sniffed) && bytes.byteLength <= 160 * 1024) {
    return markNormalizedBlob(new Blob([bytes], { type: sniffed }));
  }

  const memBlob = bytes ? new Blob([bytes], { type: effectiveType || file.type || 'application/octet-stream' }) : file;
  let decoded;
  try {
    decoded = await decodeAnyImage(memBlob, { name: file.name || '', type: file.type || '' }, sniffed);
  } catch {
    if (bytes && PASSTHROUGH_TYPES.has(sniffed) && bytes.byteLength <= UPLOAD_LIMIT_BYTES) {
      return markNormalizedBlob(new Blob([bytes], { type: sniffed }));
    }
    throw photoUnusable(sniffed === 'image/heic'
      ? '这张 HEIC 照片暂时无法在当前浏览器转换，请在相册中选择「兼容格式/JPG」或直接用相机拍照上传'
      : '这张照片的格式暂时无法识别，请换一张 JPG / PNG 照片，或直接用相机拍照上传');
  }

  const maxDim = 768;
  const scale = Math.min(1, maxDim / Math.max(decoded.width, decoded.height, 1));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(32, Math.round(decoded.width * scale));
  canvas.height = Math.max(32, Math.round(decoded.height * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(decoded.source, 0, 0, canvas.width, canvas.height);
  decoded.source.close?.();
  for (const quality of [0.80, 0.68, 0.56]) {
    const blob = await canvasToJpeg(canvas, quality);
    if (blob && blob.size <= UPLOAD_LIMIT_BYTES) return markNormalizedBlob(blob);
  }
  if (bytes && PASSTHROUGH_TYPES.has(sniffed) && bytes.byteLength <= UPLOAD_LIMIT_BYTES) {
    return markNormalizedBlob(new Blob([bytes], { type: sniffed }));
  }
  throw photoUnusable('图片编码失败，请换一张照片或直接用相机拍照上传');
}
