import { nativeImage, NativeImage, nativeTheme } from 'electron';
import zlib from 'node:zlib';

export type TrayVisualState = 'idle' | 'recording' | 'transcribing' | 'loading' | 'error';

/**
 * Generates crisp 32x32 RGBA PNG tray icons matching Voku's 5-bar V-wave brand mark.
 * Uses macOS template mode when idle so the menu bar adapts cleanly to light/dark themes;
 * on Windows the idle colour follows the taskbar theme.
 */
export function createTrayIcon(state: TrayVisualState): NativeImage {
  const size = 32;
  const pixels = Buffer.alloc(size * size * 4, 0);
  const isMac = process.platform === 'darwin';

  let fg: [number, number, number, number];
  let badge: [number, number, number, number] | null = null;

  switch (state) {
    case 'recording':
      fg = [45, 212, 191, 255]; // Voku Acoustic Jade #2DD4BF
      badge = [103, 232, 249, 255]; // Ice Cyan live pulse
      break;
    case 'transcribing':
      fg = [103, 232, 249, 255]; // #67E8F9 transcribing cyan
      break;
    case 'loading':
      fg = [240, 180, 76, 255]; // warm amber loading
      break;
    case 'error':
      fg = [248, 113, 113, 255]; // soft coral error
      break;
    case 'idle':
    default:
      fg =
        isMac || !nativeTheme.shouldUseDarkColorsForSystemIntegratedUI
          ? [0, 0, 0, 255]
          : [232, 242, 245, 255];
      badge = isMac ? null : [45, 212, 191, 255];
      break;
  }

  // 5 crisp vertical rounded bars echoing Voku's signature V-wave mark
  const bars: Array<[number, number, number]> = [
    [5, 7, 19],
    [10, 9, 23],
    [15, 13, 26],
    [20, 9, 23],
    [25, 7, 19],
  ];

  for (const [bx, y0, y1] of bars) {
    for (let y = y0; y <= y1; y++) {
      for (let dx = 0; dx < 3; dx++) {
        // Round top and bottom corners slightly
        if ((y === y0 || y === y1) && (dx === 0 || dx === 2)) continue;
        setPixel(pixels, size, bx + dx, y, fg);
      }
    }
  }

  if (badge) {
    const cx = 26;
    const cy = 26;
    for (let y = 22; y <= 30; y++) {
      for (let x = 22; x <= 30; x++) {
        if (Math.hypot(x - cx, y - cy) <= 3.6) {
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
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', zlib.deflateSync(raw)),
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
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
