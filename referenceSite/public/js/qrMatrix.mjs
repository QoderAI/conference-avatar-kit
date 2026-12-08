// 纯前端零依赖二维码矩阵编码器（支持 Version 1–6，ECC Level L，适用于入场与分享卡片二维码）

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();

const VERSIONS = [
  null,
  { total: 26, ec: 7, align: [] },
  { total: 44, ec: 10, align: [6, 18] },
  { total: 70, ec: 15, align: [6, 22] },
  { total: 100, ec: 20, align: [6, 26] },
  { total: 134, ec: 26, align: [6, 30] },
  { total: 172, ec: 18, blocks: 2, align: [6, 34] }
];

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return EXP[LOG[a] + LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeRemainder(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) rem[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return rem;
}

function encodeCodewords(text) {
  const bytes = new TextEncoder().encode(String(text));
  let ver = 1;
  while (ver <= 6) {
    const info = VERSIONS[ver];
    const blocks = info.blocks || 1;
    if (bytes.length + 2 <= info.total - info.ec * blocks) break;
    ver++;
  }
  if (ver > 6) throw new Error('QR URL 过长');
  const info = VERSIONS[ver];
  const blocks = info.blocks || 1;
  const dataCap = info.total - info.ec * blocks;

  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);
  const term = Math.min(4, dataCap * 8 - bits.length);
  pushBits(0, term);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataWords = new Uint8Array(dataCap);
  for (let i = 0; i < bits.length / 8; i++) {
    let byte = 0;
    for (let b = 0; b < 8; b++) byte = (byte << 1) | bits[i * 8 + b];
    dataWords[i] = byte;
  }
  const pads = [0xec, 0x11];
  for (let i = bits.length / 8, p = 0; i < dataCap; i++, p ^= 1) dataWords[i] = pads[p];

  if (blocks === 1) {
    const ec = rsComputeRemainder(dataWords, info.ec);
    const all = new Uint8Array(info.total);
    all.set(dataWords, 0);
    all.set(ec, dataWords.length);
    return { ver, codewords: all };
  }

  const blockDataLen = dataCap / blocks;
  const dataBlocks = [];
  const ecBlocks = [];
  for (let b = 0; b < blocks; b++) {
    const slice = dataWords.subarray(b * blockDataLen, (b + 1) * blockDataLen);
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeRemainder(slice, info.ec));
  }
  const out = new Uint8Array(info.total);
  let ptr = 0;
  for (let i = 0; i < blockDataLen; i++) {
    for (let b = 0; b < blocks; b++) out[ptr++] = dataBlocks[b][i];
  }
  for (let i = 0; i < info.ec; i++) {
    for (let b = 0; b < blocks; b++) out[ptr++] = ecBlocks[b][i];
  }
  return { ver, codewords: out };
}

export function buildQrMatrix(text) {
  const { ver, codewords } = encodeCodewords(text);
  const size = ver * 4 + 17;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunction = (x, y, dark) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    modules[y][x] = dark ? 1 : 0;
    isFunc[y][x] = 1;
  };
  const drawFinder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        setFunction(cx + dx, cy + dy, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);
  for (let i = 0; i < size; i++) {
    if (!isFunc[6][i]) setFunction(i, 6, i % 2 === 0);
    if (!isFunc[i][6]) setFunction(6, i, i % 2 === 0);
  }
  for (const ay of VERSIONS[ver].align) {
    for (const ax of VERSIONS[ver].align) {
      if ((ax === 6 && ay === 6) || (ax === 6 && ay === size - 7) || (ax === size - 7 && ay === 6)) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          setFunction(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      if (!isFunc[8][i]) setFunction(i, 8, false);
      if (!isFunc[i][8]) setFunction(8, i, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunction(size - 1 - i, 8, false);
    setFunction(8, size - 1 - i, false);
  }
  setFunction(8, size - 8, true);

  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const upward = ((right + 1) & 2) === 0;
      const y = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        if (!isFunc[y][x]) {
          let dark = false;
          if (bitIdx < totalBits) {
            dark = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1;
            bitIdx++;
          }
          if ((x + y) % 2 === 0) dark = !dark;
          modules[y][x] = dark ? 1 : 0;
        }
      }
    }
  }

  const formatBits = 0x77c4;
  const getFmt = (i) => ((formatBits >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) setFunction(8, i, getFmt(i));
  setFunction(8, 7, getFmt(6));
  setFunction(8, 8, getFmt(7));
  setFunction(7, 8, getFmt(8));
  for (let i = 9; i < 15; i++) setFunction(14 - i, 8, getFmt(i));
  for (let i = 0; i < 8; i++) setFunction(size - 1 - i, 8, getFmt(i));
  for (let i = 8; i < 15; i++) setFunction(8, size - 15 + i, getFmt(i));
  setFunction(8, size - 8, true);

  return { size, modules };
}
