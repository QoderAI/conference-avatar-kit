// 纯标准 JS + 原生 Web CompressionStream('deflate') 轻量 PNG 缩图与调色板 PNG8 压缩：
// 零第三方原生依赖，兼容 Node 20+ 与 Deno Edge Runtime；异常或非标准 PNG 一律无损回退原图。

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function readU32(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function writeU32(bytes, offset, value) {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

async function runStream(StreamCtor, input) {
  const stream = new StreamCtor('deflate');
  const writer = stream.writable.getWriter();
  const writeDone = writer.write(input).then(() => writer.close());
  const reader = stream.readable.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await writeDone;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) { out.set(c, pos); pos += c.byteLength; }
  return out;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function makeChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  writeU32(out, 0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  writeU32(out, 8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function isPngSignature(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 33) return false;
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) return false;
  return true;
}

function decodePngHeaderAndIdat(bytes) {
  let offset = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idatParts = [];
  let idatTotal = 0;
  while (offset + 12 <= bytes.length) {
    const len = readU32(bytes, offset);
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.length) return null;
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    if (type === 'IHDR') {
      if (len < 13) return null;
      width = readU32(bytes, dataStart);
      height = readU32(bytes, dataStart + 4);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      interlace = bytes[dataStart + 12];
    } else if (type === 'IDAT') {
      idatParts.push(bytes.subarray(dataStart, dataEnd));
      idatTotal += len;
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }
  if (!width || !height || width > 4096 || height > 4096 || bitDepth !== 8 || interlace !== 0) return null;
  if (colorType !== 2 && colorType !== 6) return null;
  if (!idatTotal) return null;
  const idat = new Uint8Array(idatTotal);
  let pos = 0;
  for (const part of idatParts) { idat.set(part, pos); pos += part.length; }
  return { width, height, bpp: colorType === 6 ? 4 : 3, idat };
}

function unfilterScanlines(raw, width, height, bpp) {
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) return null;
  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const srcOff = y * (stride + 1);
    const filter = raw[srcOff];
    const dstOff = y * stride;
    const prevOff = (y - 1) * stride;
    if (filter === 0) {
      pixels.set(raw.subarray(srcOff + 1, srcOff + 1 + stride), dstOff);
    } else if (filter === 1) {
      for (let i = 0; i < stride; i++) {
        const left = i >= bpp ? pixels[dstOff + i - bpp] : 0;
        pixels[dstOff + i] = (raw[srcOff + 1 + i] + left) & 0xff;
      }
    } else if (filter === 2) {
      for (let i = 0; i < stride; i++) {
        const up = y > 0 ? pixels[prevOff + i] : 0;
        pixels[dstOff + i] = (raw[srcOff + 1 + i] + up) & 0xff;
      }
    } else if (filter === 3) {
      for (let i = 0; i < stride; i++) {
        const left = i >= bpp ? pixels[dstOff + i - bpp] : 0;
        const up = y > 0 ? pixels[prevOff + i] : 0;
        pixels[dstOff + i] = (raw[srcOff + 1 + i] + ((left + up) >>> 1)) & 0xff;
      }
    } else if (filter === 4) {
      for (let i = 0; i < stride; i++) {
        const left = i >= bpp ? pixels[dstOff + i - bpp] : 0;
        const up = y > 0 ? pixels[prevOff + i] : 0;
        const upLeft = y > 0 && i >= bpp ? pixels[prevOff + i - bpp] : 0;
        pixels[dstOff + i] = (raw[srcOff + 1 + i] + paeth(left, up, upLeft)) & 0xff;
      }
    } else {
      return null;
    }
  }
  return pixels;
}

// 像素风优先保留锐利硬边：对每个目标像素做中心采样，避免双线性模糊引入白边抗锯齿杂色。
function resizePixels(src, sw, sh, bpp, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(sw, sh));
  const dw = Math.max(16, Math.round(sw * scale));
  const dh = Math.max(16, Math.round(sh * scale));
  const dst = new Uint8Array(dw * dh * 4);
  const xMap = new Int32Array(dw);
  for (let x = 0; x < dw; x++) xMap[x] = Math.min(sw - 1, Math.floor(((x + 0.5) * sw) / dw));
  let hasTransparency = false;
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(sh - 1, Math.floor(((y + 0.5) * sh) / dh));
    const srcRow = sy * sw * bpp;
    const dstRow = y * dw * 4;
    for (let x = 0; x < dw; x++) {
      const si = srcRow + xMap[x] * bpp;
      const di = dstRow + x * 4;
      dst[di] = src[si];
      dst[di + 1] = src[si + 1];
      dst[di + 2] = src[si + 2];
      const a = bpp === 4 ? src[si + 3] : 255;
      dst[di + 3] = a;
      if (a < 128) hasTransparency = true;
    }
  }
  return { rgba: dst, width: dw, height: dh, hasTransparency };
}

// 5-bit 量化直方图 + 中位切分（Median-Cut）：O(N) 极速构建 <=256 色调色板，固定保留纯白 #FFFFFF 确保前端抠白底 100% 精准。
function quantizeToIndexed(rgba, width, height, hasTransparency, maxColors = 192) {
  const histCount = new Uint32Array(32768);
  const histR = new Uint32Array(32768);
  const histG = new Uint32Array(32768);
  const histB = new Uint32Array(32768);

  const totalPx = width * height;
  for (let i = 0; i < totalPx; i++) {
    const o = i * 4;
    if (rgba[o + 3] < 128) continue;
    const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
    if (r === 255 && g === 255 && b === 255) continue;
    const key = ((r >>> 3) << 10) | ((g >>> 3) << 5) | (b >>> 3);
    histCount[key]++;
    histR[key] += r;
    histG[key] += g;
    histB[key] += b;
  }

  const buckets = [];
  for (let key = 0; key < 32768; key++) {
    const c = histCount[key];
    if (c > 0) buckets.push({ key, count: c, r: (key >>> 10) & 31, g: (key >>> 5) & 31, b: key & 31 });
  }

  const palette = [];
  let transparentIdx = -1;
  if (hasTransparency) {
    transparentIdx = palette.length;
    palette.push([0, 0, 0]);
  }
  const whiteIdx = palette.length;
  palette.push([255, 255, 255]);

  const budget = Math.max(2, Math.min(256, maxColors) - palette.length);
  const makeBox = (list) => {
    let rMin = 31, rMax = 0, gMin = 31, gMax = 0, bMin = 31, bMax = 0, total = 0;
    for (const item of list) {
      if (item.r < rMin) rMin = item.r; if (item.r > rMax) rMax = item.r;
      if (item.g < gMin) gMin = item.g; if (item.g > gMax) gMax = item.g;
      if (item.b < bMin) bMin = item.b; if (item.b > bMax) bMax = item.b;
      total += item.count;
    }
    const span = Math.max(rMax - rMin, gMax - gMin, bMax - bMin);
    return { list, rMin, rMax, gMin, gMax, bMin, bMax, span, total };
  };

  const boxes = buckets.length ? [makeBox(buckets)] : [];
  while (boxes.length < budget) {
    let bestIdx = -1, bestScore = -1;
    for (let i = 0; i < boxes.length; i++) {
      const box = boxes[i];
      if (box.list.length < 2 || box.span === 0) continue;
      const score = box.span * Math.log2(box.total + 1);
      if (score > bestScore) { bestScore = score; bestIdx = i; }
    }
    if (bestIdx === -1) break;
    const box = boxes.splice(bestIdx, 1)[0];
    const rSpan = box.rMax - box.rMin, gSpan = box.gMax - box.gMin, bSpan = box.bMax - box.bMin;
    const ch = rSpan >= gSpan && rSpan >= bSpan ? 'r' : gSpan >= bSpan ? 'g' : 'b';
    const mid = ch === 'r' ? ((box.rMin + box.rMax) >>> 1) : ch === 'g' ? ((box.gMin + box.gMax) >>> 1) : ((box.bMin + box.bMax) >>> 1);
    const left = [];
    const right = [];
    for (const item of box.list) {
      if (item[ch] <= mid) left.push(item);
      else right.push(item);
    }
    if (!left.length || !right.length) {
      box.list.sort((a, b) => a[ch] - b[ch]);
      const cut = Math.max(1, box.list.length >>> 1);
      boxes.push(makeBox(box.list.slice(0, cut)), makeBox(box.list.slice(cut)));
    } else {
      boxes.push(makeBox(left), makeBox(right));
    }
  }

  const lut = new Uint8Array(32768);
  for (const box of boxes) {
    let sumR = 0, sumG = 0, sumB = 0, sumC = 0;
    for (const item of box.list) {
      sumR += histR[item.key];
      sumG += histG[item.key];
      sumB += histB[item.key];
      sumC += item.count;
    }
    const idx = palette.length;
    palette.push([Math.round(sumR / sumC), Math.round(sumG / sumC), Math.round(sumB / sumC)]);
    for (const item of box.list) lut[item.key] = idx;
  }

  const indices = new Uint8Array(totalPx);
  for (let i = 0; i < totalPx; i++) {
    const o = i * 4;
    if (rgba[o + 3] < 128 && transparentIdx >= 0) {
      indices[i] = transparentIdx;
      continue;
    }
    const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
    if (r === 255 && g === 255 && b === 255) {
      indices[i] = whiteIdx;
      continue;
    }
    const key = ((r >>> 3) << 10) | ((g >>> 3) << 5) | (b >>> 3);
    indices[i] = lut[key];
  }

  return { palette, indices, transparentIdx };
}

async function encodePng8(width, height, palette, indices, transparentIdx) {
  const ihdr = new Uint8Array(13);
  writeU32(ihdr, 0, width);
  writeU32(ihdr, 4, height);
  ihdr[8] = 8; // bit depth 8
  ihdr[9] = 3; // indexed-color (PLTE)
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const plte = new Uint8Array(palette.length * 3);
  for (let i = 0; i < palette.length; i++) {
    plte[i * 3] = palette[i][0];
    plte[i * 3 + 1] = palette[i][1];
    plte[i * 3 + 2] = palette[i][2];
  }

  // 每行加 filter=0 字节（对于大面积同色块的像素风调色板图，filter=0 配合 deflate 压缩率极佳且编码最快）
  const raw = new Uint8Array(height * (width + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (width + 1)] = 0;
    raw.set(indices.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
  }
  const idat = await runStream(CompressionStream, raw);

  const chunks = [
    PNG_SIG,
    makeChunk('IHDR', ihdr),
    makeChunk('PLTE', plte),
    ...(transparentIdx >= 0 ? [makeChunk('tRNS', new Uint8Array([0]))] : []),
    makeChunk('IDAT', idat),
    makeChunk('IEND', new Uint8Array(0))
  ];
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) { out.set(c, pos); pos += c.length; }
  return out;
}

/**
 * 将高分辨率 AI PNG 成片（如 1024×1536 ~1MB）在存盘前压缩为 maxSide=440 的 192 色调色板 PNG8（~15–25KB）。
 * 任何非 PNG / 已足够小 / 异常情况一律安全返回原图字节，保证零业务失败。
 */
export async function optimizeGeneratedAvatarImage(image, { maxSide = 440, minBytesToOptimize = 48 * 1024, maxColors = 192 } = {}) {
  if (!image?.bytes || !(image.bytes instanceof Uint8Array)) return image;
  if (image.mime !== 'image/png' || image.bytes.length <= minBytesToOptimize) return image;
  if (typeof DecompressionStream !== 'function' || typeof CompressionStream !== 'function') return image;
  if (!isPngSignature(image.bytes)) return image;
  try {
    const parsed = decodePngHeaderAndIdat(image.bytes);
    if (!parsed) return image;
    const raw = await runStream(DecompressionStream, parsed.idat);
    const pixels = unfilterScanlines(raw, parsed.width, parsed.height, parsed.bpp);
    if (!pixels) return image;
    const resized = resizePixels(pixels, parsed.width, parsed.height, parsed.bpp, maxSide);
    const { palette, indices, transparentIdx } = quantizeToIndexed(resized.rgba, resized.width, resized.height, resized.hasTransparency, maxColors);
    const encoded = await encodePng8(resized.width, resized.height, palette, indices, transparentIdx);
    if (!encoded || encoded.length >= image.bytes.length) return image;
    return { ...image, bytes: encoded, mime: 'image/png', ext: 'png', optimized: true };
  } catch {
    return image;
  }
}
