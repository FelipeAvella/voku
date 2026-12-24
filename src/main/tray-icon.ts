import { nativeImage, NativeImage } from 'electron';
import zlib from 'node:zlib';

export type TrayVisualState = 'idle' | 'recording' | 'transcribing' | 'loading' | 'error';

/**
 * Generates crisp 32x32 RGBA PNG tray icons in memory without external binary assets.
 * On macOS, idle icons can use template mode so the menu bar adapts to light/dark themes.
 */
export function createTrayIcon(state: TrayVisualState): NativeImage {
  const size = 32;
  const pixels = Buffer.alloc(size * size * 4, 0);

  const isMac = process.platform === 'darwin';

  // Color palette matching studio hardware UI
  let fg: [number, number, number, number];
  let badge: [number, number, number, number] | null = null;

  switch (state) {
    case 'recording':
      fg = [238, 241, 245, 255];
      badge = [229, 72, 77, 255]; // #E5484D studio REC red
      break;
    case 'transcribing':
      fg = [238, 241, 245, 255];
      badge = [76, 139, 245, 255]; // #4C8BF5 processing cobalt
      break;
    case 'loading':
      fg = [180, 190, 204, 255];
      badge = [240, 179, 66, 255]; // amber loading
      break;
    case 'error':
      fg = [238, 241, 245, 255];
      badge = [229, 72, 77, 255];
      break;
    case 'idle':
    default:
      fg = isMac ? [0, 0, 0, 255] : [238, 241, 245, 255];
      badge = isMac ? null : [46, 196, 166, 255]; // subtle ready teal dot on Windows
      break;
  }

  // Draw a clean studio condenser microphone glyph centered in 32x32
  // Capsule: x in [12..19], y in [5..17] with rounded top/bottom
  for (let y = 5; y <= 17; y++) {
    for (let x = 12; x <= 19; x++) {
      const dx = x - 15.5;
      if (y < 9) {
        const dy = y - 8.5;
        if (dx * dx + dy * dy <= 14.5) setPixel(pixels, size, x, y, fg);
      } else if (y > 13) {
        const dy = y - 13.5;
        if (dx * dx + dy * dy <= 14.5) setPixel(pixels, size, x, y, fg);
      } else {
        setPixel(pixels, size, x, y, fg);
      }
    }
  }

  // U-shaped cradle arc around capsule
  for (let y = 13; y <= 23; y++) {
    for (let x = 8; x <= 23; x++) {
      const dx = x - 15.5;
      const dy = y - 14.5;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (y >= 14 && dist >= 6.1 && dist <= 7.8) {
        setPixel(pixels, size, x, y, fg);
      }
    }
  }

  // Stem & base
  for (let y = 22; y <= 26; y++) {
    setPixel(pixels, size, 15, y, fg);
    setPixel(pixels, size, 16, y, fg);
  }
  for (let x = 11; x <= 20; x++) {
    setPixel(pixels, size, x, 26, fg);
    setPixel(pixels, size, x, 27, fg);
  }

  // Status LED dot in bottom-right corner
  if (badge) {
    const cx = 25;
    const cy = 25;
    for (let y = 20; y <= 30; y++) {
      for (let x = 20; x <= 30; x++) {
        const d = Math.hypot(x - cx, y - cy);
        if (d <= 4.6) {
          setPixel(pixels, size, x, y, badge);
        }
      }
    }
  }

  const png = encodeRgbaPng(size, size, pixels);
  const img = nativeImage.createFromBuffer(png, {
    width: size,
    height: size,
    scaleFactor: 2,
  });

  if (isMac && state === 'idle') {
    img.setTemplateImage(true);
  }

  return img;
}

function setPixel(
  buf: Buffer,
  width: number,
  x: number,
  y: number,
  rgba: [number, number, number, number],
): void {
  if (x < 0 || y < 0 || x >= width || y >= width) return;
  const idx = (y * width + x) * 4;
  buf[idx] = rgba[0];
  buf[idx + 1] = rgba[1];
  buf[idx + 2] = rgba[2];
  buf[idx + 3] = rgba[3];
}

function encodeRgbaPng(width: number, height: number, rgba: Buffer): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(raw);

  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}
