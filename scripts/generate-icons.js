const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const buildDir = path.resolve(__dirname, '..', 'build');
fs.mkdirSync(buildDir, { recursive: true });

function renderAppIconRgba(size) {
  const buf = Buffer.alloc(size * size * 4, 0);
  const half = size / 2;
  const cornerR = size * 0.22;
  const pad = size * 0.04;
  const innerMin = pad;
  const innerMax = size - pad;

  function setPx(x, y, r, g, b, a) {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const idx = (y * size + x) * 4;
    const srcA = a / 255;
    const dstA = buf[idx + 3] / 255;
    const outA = srcA + dstA * (1 - srcA);
    if (outA <= 0) return;
    buf[idx] = Math.round((r * srcA + buf[idx] * dstA * (1 - srcA)) / outA);
    buf[idx + 1] = Math.round((g * srcA + buf[idx + 1] * dstA * (1 - srcA)) / outA);
    buf[idx + 2] = Math.round((b * srcA + buf[idx + 2] * dstA * (1 - srcA)) / outA);
    buf[idx + 3] = Math.round(outA * 255);
  }

  function roundedRectSignedDist(px, py, x0, y0, x1, y1, r) {
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    const hx = (x1 - x0) / 2 - r;
    const hy = (y1 - y0) / 2 - r;
    const dx = Math.abs(px - cx) - hx;
    const dy = Math.abs(py - cy) - hy;
    const outDist = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
    const inDist = Math.min(Math.max(dx, dy), 0);
    return outDist + inDist - r;
  }

  function capsuleSignedDist(px, py, cx, yTop, yBot, radius) {
    const clampedY = Math.max(yTop, Math.min(yBot, py));
    return Math.hypot(px - cx, py - clampedY) - radius;
  }

  function smoothAlpha(sd) {
    // 1.2px anti-aliased edge
    return Math.max(0, Math.min(1, 0.5 - sd / 1.4));
  }

  const micCx = half;
  const capRadius = size * 0.115;
  const capTop = size * 0.30;
  const capBot = size * 0.48;

  const arcCy = size * 0.47;
  const arcRadius = size * 0.215;
  const strokeW = size * 0.044;

  const stemTop = arcCy + arcRadius;
  const stemBot = size * 0.77;
  const baseY = size * 0.785;
  const baseHalfW = size * 0.135;

  const ledCx = size * 0.745;
  const ledCy = size * 0.255;
  const ledR = size * 0.056;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5;
      const py = y + 0.5;

      // 1. Anodized graphite squircle chassis (#141619 -> #1D2128 subtle studio light)
      const bgSd = roundedRectSignedDist(px, py, innerMin, innerMin, innerMax, innerMax, cornerR);
      const bgAlpha = smoothAlpha(bgSd);
      if (bgAlpha > 0) {
        const grad = 1 - py / size;
        const r = Math.round(20 + grad * 11);
        const g = Math.round(22 + grad * 13);
        const b = Math.round(25 + grad * 16);
        setPx(x, y, r, g, b, Math.round(bgAlpha * 255));

        // Crisp subtle bezel highlight ring
        const rimDist = Math.abs(bgSd + size * 0.012);
        if (rimDist < size * 0.012) {
          const rimA = (1 - rimDist / (size * 0.012)) * 0.18 * bgAlpha;
          setPx(x, y, 225, 232, 242, Math.round(rimA * 255));
        }
      }

      // 2. Condenser microphone capsule
      const capSd = capsuleSignedDist(px, py, micCx, capTop, capBot, capRadius);
      const capAlpha = smoothAlpha(capSd);
      if (capAlpha > 0) {
        // Subtle acoustic grille slits across upper capsule
        const isGrille =
          py > size * 0.26 &&
          py < size * 0.46 &&
          Math.abs(px - micCx) < capRadius * 0.62 &&
          Math.sin((py / size) * 145) > 0.62;
        if (isGrille) {
          setPx(x, y, 165, 175, 190, Math.round(capAlpha * 255));
        } else {
          setPx(x, y, 238, 241, 245, Math.round(capAlpha * 255));
        }
      }

      // 3. U-shaped cradle arc
      if (py >= arcCy - strokeW * 0.5) {
        const distFromArcCenter = Math.hypot(px - micCx, py - arcCy);
        let arcSd;
        if (py >= arcCy) {
          arcSd = Math.abs(distFromArcCenter - arcRadius) - strokeW / 2;
        } else {
          // Rounded end caps at the top of the U
          const leftEnd = Math.hypot(px - (micCx - arcRadius), py - arcCy) - strokeW / 2;
          const rightEnd = Math.hypot(px - (micCx + arcRadius), py - arcCy) - strokeW / 2;
          arcSd = Math.min(leftEnd, rightEnd);
        }
        const arcAlpha = smoothAlpha(arcSd);
        if (arcAlpha > 0) {
          setPx(x, y, 226, 231, 238, Math.round(arcAlpha * 255));
        }
      }

      // 4. Vertical stem
      const stemSd = capsuleSignedDist(px, py, micCx, stemTop, stemBot, strokeW * 0.48);
      const stemAlpha = smoothAlpha(stemSd);
      if (stemAlpha > 0) {
        setPx(x, y, 226, 231, 238, Math.round(stemAlpha * 255));
      }

      // 5. Horizontal stand base
      const clampedBaseX = Math.max(micCx - baseHalfW, Math.min(micCx + baseHalfW, px));
      const baseSd = Math.hypot(px - clampedBaseX, py - baseY) - strokeW * 0.48;
      const baseAlpha = smoothAlpha(baseSd);
      if (baseAlpha > 0) {
        setPx(x, y, 226, 231, 238, Math.round(baseAlpha * 255));
      }

      // 6. Signature phosphor teal studio status LED (#2EC4A6) with subtle glow
      const ledDist = Math.hypot(px - ledCx, py - ledCy);
      if (ledDist < ledR * 2.4) {
        const glow = Math.max(0, 1 - ledDist / (ledR * 2.4));
        setPx(x, y, 46, 196, 166, Math.round(glow * glow * 85));
      }
      const ledAlpha = smoothAlpha(ledDist - ledR);
      if (ledAlpha > 0) {
        setPx(x, y, 46, 196, 166, Math.round(ledAlpha * 255));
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
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // icon type
  header.writeUInt16LE(pngEntries.length, 4);

  const dirEntries = [];
  let offset = 6 + pngEntries.length * 16;

  for (const { size, png } of pngEntries) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4); // color planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += png.length;
  }

  return Buffer.concat([header, ...dirEntries, ...pngEntries.map((e) => e.png)]);
}

// Generate 512x512 master PNG (used by macOS electron-builder & BrowserWindow icon)
const png512 = encodePng(512, 512, renderAppIconRgba(512));
fs.writeFileSync(path.join(buildDir, 'icon.png'), png512);

// Generate multi-resolution Windows ICO (16, 32, 48, 64, 128, 256)
const icoSizes = [16, 32, 48, 64, 128, 256];
const icoEntries = icoSizes.map((s) => ({
  size: s,
  png: encodePng(s, s, renderAppIconRgba(s)),
}));
fs.writeFileSync(path.join(buildDir, 'icon.ico'), encodeIco(icoEntries));

console.log('Generated build/icon.png (512x512) and build/icon.ico (multi-res)');
