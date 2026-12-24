const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const buildDir = path.resolve(__dirname, '..', 'build');
fs.mkdirSync(buildDir, { recursive: true });

/**
 * Generates Voku's signature acoustic brand icon:
 * Deep obsidian-slate squircle chassis with 5 luminous vertical soundwave bars
 * arranged in a subtle geometric V-resonance silhouette in Acoustic Jade -> Ice Cyan.
 */
function renderVokuIconRgba(size) {
  const buf = Buffer.alloc(size * size * 4, 0);
  const pad = size * 0.04;
  const cornerR = size * 0.225;

  function blendPx(x, y, r, g, b, a) {
    if (x < 0 || y < 0 || x >= size || y >= size || a <= 0) return;
    const idx = (y * size + x) * 4;
    const srcA = Math.min(1, a / 255);
    const dstA = buf[idx + 3] / 255;
    const outA = srcA + dstA * (1 - srcA);
    if (outA <= 0) return;
    buf[idx] = Math.round((r * srcA + buf[idx] * dstA * (1 - srcA)) / outA);
    buf[idx + 1] = Math.round((g * srcA + buf[idx + 1] * dstA * (1 - srcA)) / outA);
    buf[idx + 2] = Math.round((b * srcA + buf[idx + 2] * dstA * (1 - srcA)) / outA);
    buf[idx + 3] = Math.round(outA * 255);
  }

  function roundedRectSd(px, py, x0, y0, x1, y1, r) {
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    const hx = (x1 - x0) / 2 - r;
    const hy = (y1 - y0) / 2 - r;
    const dx = Math.abs(px - cx) - hx;
    const dy = Math.abs(py - cy) - hy;
    return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
  }

  function capsuleSd(px, py, cx, yTop, yBot, radius) {
    const clampedY = Math.max(yTop, Math.min(yBot, py));
    return Math.hypot(px - cx, py - clampedY) - radius;
  }

  function smoothAlpha(sd) {
    return Math.max(0, Math.min(1, 0.5 - sd / 1.35));
  }

  // 5 resonant acoustic bars forming a crisp V-cadence emblem
  // Outer bars tall & high, middle bars stepped inward, center bar anchored lower -> reads as a sleek "V" + live soundwave
  const barSpecs = [
    { xNorm: 0.24, topNorm: 0.27, botNorm: 0.57, rNorm: 0.044, tint: 0.15 },
    { xNorm: 0.37, topNorm: 0.34, botNorm: 0.71, rNorm: 0.046, tint: 0.55 },
    { xNorm: 0.50, topNorm: 0.44, botNorm: 0.77, rNorm: 0.048, tint: 1.00 },
    { xNorm: 0.63, topNorm: 0.34, botNorm: 0.71, rNorm: 0.046, tint: 0.55 },
    { xNorm: 0.76, topNorm: 0.27, botNorm: 0.57, rNorm: 0.044, tint: 0.15 },
  ];

  const glowCx = size * 0.5;
  const glowCy = size * 0.54;
  const glowR = size * 0.42;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5;
      const py = y + 0.5;

      // 1. Deep nocturnal obsidian-slate chassis (#0B1014 -> #141E25)
      const bgSd = roundedRectSd(px, py, pad, pad, size - pad, size - pad, cornerR);
      const bgAlpha = smoothAlpha(bgSd);
      if (bgAlpha <= 0) continue;

      const vGrad = 1 - py / size;
      const baseR = Math.round(11 + vGrad * 10);
      const baseG = Math.round(16 + vGrad * 15);
      const baseB = Math.round(20 + vGrad * 19);
      blendPx(x, y, baseR, baseG, baseB, Math.round(bgAlpha * 255));

      // Subtle central acoustic jade ambient bloom behind the bars
      const gDist = Math.hypot(px - glowCx, py - glowCy);
      if (gDist < glowR) {
        const falloff = 1 - gDist / glowR;
        const glowA = falloff * falloff * 44 * bgAlpha;
        blendPx(x, y, 45, 212, 191, Math.round(glowA));
      }

      // Hairline metallic jade-tinted inner bezel
      const rimDist = Math.abs(bgSd + size * 0.014);
      if (rimDist < size * 0.014) {
        const rimA = (1 - rimDist / (size * 0.014)) * 0.22 * bgAlpha;
        blendPx(x, y, 165, 232, 224, Math.round(rimA * 255));
      }

      // 2. Render the 5 luminous V-wave bars
      for (const bar of barSpecs) {
        const bx = bar.xNorm * size;
        const bTop = bar.topNorm * size;
        const bBot = bar.botNorm * size;
        const bRad = bar.rNorm * size;
        const sd = capsuleSd(px, py, bx, bTop, bBot, bRad);

        // Soft phosphor halo around each bar
        if (sd > 0 && sd < size * 0.055) {
          const halo = 1 - sd / (size * 0.055);
          blendPx(x, y, 45, 212, 191, Math.round(halo * halo * 40 * bgAlpha));
        }

        const alpha = smoothAlpha(sd);
        if (alpha > 0) {
          // Vertical luminous gradient from Ice Cyan (#67E8F9) top -> Acoustic Jade (#2DD4BF) -> Deep Teal (#0D9488) bottom
          const t = Math.max(0, Math.min(1, (py - bTop) / Math.max(1, bBot - bTop)));
          const topBoost = bar.tint * 0.35;
          const r = Math.round(103 * (1 - t) + 20 * t + topBoost * 24);
          const g = Math.round(232 * (1 - t) + 184 * t + topBoost * 12);
          const b = Math.round(249 * (1 - t) + 166 * t + topBoost * 6);
          blendPx(
            x,
            y,
            Math.min(255, r),
            Math.min(255, g),
            Math.min(255, b),
            Math.round(alpha * 255),
          );
        }
      }
    }
  }

  return buf;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', zlib.deflateSync(raw)),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function encodeIco(pngEntries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngEntries.length, 4);

  const dirEntries = [];
  let offset = 6 + pngEntries.length * 16;

  for (const { size, png } of pngEntries) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += png.length;
  }

  return Buffer.concat([header, ...dirEntries, ...pngEntries.map((e) => e.png)]);
}

const png512 = encodePng(512, 512, renderVokuIconRgba(512));
fs.writeFileSync(path.join(buildDir, 'icon.png'), png512);

const icoSizes = [16, 32, 48, 64, 128, 256];
const icoEntries = icoSizes.map((s) => ({
  size: s,
  png: encodePng(s, s, renderVokuIconRgba(s)),
}));
fs.writeFileSync(path.join(buildDir, 'icon.ico'), encodeIco(icoEntries));

console.log('Generated Voku brand icons: build/icon.png (512x512) and build/icon.ico');
