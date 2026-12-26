import { app, clipboard, ClipboardItem, systemPreferences } from 'electron';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PasteMethod } from '../shared/types';

const execFileAsync = promisify(execFile);

type ClipboardSnapshot = Record<string, Blob>;

export interface PasteResult {
  pasted: boolean;
  copiedOnly: boolean;
  error?: string;
}

// Win32 virtual key codes
const VK_SHIFT = 0x10;
const VK_CONTROL = 0x11;
const VK_MENU = 0x12; // Alt
const VK_LMENU = 0xa4;
const VK_RMENU = 0xa5;
const VK_LCONTROL = 0xa2;
const VK_RCONTROL = 0xa3;
const VK_LSHIFT = 0xa0;
const VK_RSHIFT = 0xa1;
const VK_LWIN = 0x5b;
const VK_RWIN = 0x5c;
const VK_INSERT = 0x2d;
const VK_V = 0x56;

const INPUT_KEYBOARD = 1;
const KEYEVENTF_KEYUP = 0x0002;
const KEYEVENTF_EXTENDEDKEY = 0x0001;

interface Win32Api {
  SendInput: (cInputs: number, pInputs: Buffer, cbSize: number) => number;
  GetAsyncKeyState: (vKey: number) => number;
}

interface MacCgApi {
  CGEventCreateKeyboardEvent: (
    source: unknown,
    virtualKey: number,
    keyDown: boolean,
  ) => unknown;
  CGEventSetFlags: (event: unknown, flags: bigint) => void;
  CGEventPost: (tap: number, event: unknown) => void;
  CFRelease: (cf: unknown) => void;
  CGEventSourceFlagsState: (stateId: number) => bigint;
  CGEventSourceKeyState: (stateId: number, keyCode: number) => boolean;
}

let cachedWin32: Win32Api | null | undefined;
let cachedMacCg: MacCgApi | null | undefined;

function getWin32Api(): Win32Api | null {
  if (process.platform !== 'win32') return null;
  if (cachedWin32 !== undefined) return cachedWin32;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const koffi = require('koffi');
    const user32 = koffi.load('user32.dll');
    cachedWin32 = {
      SendInput: user32.func('uint32 __stdcall SendInput(uint32, uint8*, int32)'),
      GetAsyncKeyState: user32.func('int16 __stdcall GetAsyncKeyState(int32)'),
    };
  } catch (err) {
    console.warn('[AutoPaste] Failed to bind user32.dll via koffi:', err);
    cachedWin32 = null;
  }
  return cachedWin32;
}

function getMacCgApi(): MacCgApi | null {
  if (process.platform !== 'darwin') return null;
  if (cachedMacCg !== undefined) return cachedMacCg;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const koffi = require('koffi');
    const cg = koffi.load(
      '/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics',
    );
    const cf = koffi.load(
      '/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation',
    );
    cachedMacCg = {
      CGEventCreateKeyboardEvent: cg.func(
        'void* CGEventCreateKeyboardEvent(void*, uint16, bool)',
      ),
      CGEventSetFlags: cg.func('void CGEventSetFlags(void*, uint64)'),
      CGEventPost: cg.func('void CGEventPost(uint32, void*)'),
      CFRelease: cf.func('void CFRelease(void*)'),
      CGEventSourceFlagsState: cg.func('uint64 CGEventSourceFlagsState(int32)'),
      CGEventSourceKeyState: cg.func('bool CGEventSourceKeyState(int32, uint16)'),
    };
  } catch (err) {
    console.warn('[AutoPaste] Failed to bind CoreGraphics via koffi:', err);
    cachedMacCg = null;
  }
  return cachedMacCg;
}

export function isAccessibilityTrusted(prompt = false): boolean {
  if (process.platform !== 'darwin') return true;
  try {
    return systemPreferences.isTrustedAccessibilityClient(prompt);
  } catch {
    return false;
  }
}

const MAC_BUNDLE_ID = 'com.synkru.voku';

/**
 * Prompts for Accessibility. A grant given to a build with another code signature
 * still looks enabled in System Settings but never matches, and toggling it there
 * does not refresh it, so drop any stale entry before asking again.
 */
export async function requestAccessibility(): Promise<boolean> {
  if (process.platform !== 'darwin' || isAccessibilityTrusted(false)) return true;
  if (app.isPackaged) {
    try {
      await execFileAsync('/usr/bin/tccutil', ['reset', 'Accessibility', MAC_BUNDLE_ID]);
    } catch (err) {
      console.warn('[AutoPaste] Could not reset stale Accessibility entry:', err);
    }
  }
  return isAccessibilityTrusted(true);
}

export function isAnyModifierPressed(): boolean {
  if (process.platform === 'win32') {
    const api = getWin32Api();
    if (!api) return false;
    const keys = [
      VK_MENU,
      VK_LMENU,
      VK_RMENU,
      VK_CONTROL,
      VK_LCONTROL,
      VK_RCONTROL,
      VK_SHIFT,
      VK_LSHIFT,
      VK_RSHIFT,
      VK_LWIN,
      VK_RWIN,
    ];
    return keys.some((vk) => (api.GetAsyncKeyState(vk) & 0x8000) !== 0);
  }

  if (process.platform === 'darwin') {
    const api = getMacCgApi();
    if (!api) return false;
    // kCGEventSourceStateCombinedSessionState = 0
    // Shift (1<<17) | Control (1<<18) | Option/Alt (1<<19) | Command (1<<20)
    const MOD_MASK = 0x1e0000n;
    const flags = BigInt(api.CGEventSourceFlagsState(0));
    return (flags & MOD_MASK) !== 0n;
  }

  return false;
}

export function isAcceleratorStillHeld(accelerator: string): boolean {
  const parts = accelerator
    .split('+')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return false;

  if (process.platform === 'win32') {
    const api = getWin32Api();
    if (!api) return false;
    const isDown = (vk: number) => (api.GetAsyncKeyState(vk) & 0x8000) !== 0;
    for (const part of parts) {
      if (['command', 'cmd', 'super', 'meta'].includes(part)) {
        if (!isDown(VK_LWIN) && !isDown(VK_RWIN)) return false;
        continue;
      }
      const vk = mapAcceleratorTokenToWinVk(part);
      if (vk !== null && !isDown(vk)) {
        return false;
      }
    }
    return true;
  }

  if (process.platform === 'darwin') {
    const api = getMacCgApi();
    if (!api) return false;
    const flags = BigInt(api.CGEventSourceFlagsState(0));
    for (const part of parts) {
      if (part === 'alt' || part === 'option') {
        if ((flags & (1n << 19n)) === 0n) return false;
      } else if (part === 'command' || part === 'cmd' || part === 'commandorcontrol') {
        if ((flags & (1n << 20n)) === 0n) return false;
      } else if (part === 'control' || part === 'ctrl') {
        if ((flags & (1n << 18n)) === 0n) return false;
      } else if (part === 'shift') {
        if ((flags & (1n << 17n)) === 0n) return false;
      } else {
        const keyCode = mapAcceleratorTokenToMacKeyCode(part);
        if (keyCode !== null && !api.CGEventSourceKeyState(0, keyCode)) {
          return false;
        }
      }
    }
    return true;
  }

  return false;
}

async function waitForModifiersRelease(maxWaitMs = 450): Promise<void> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (!isAnyModifierPressed()) return;
    await sleep(16);
  }
}

export async function pasteTextAtCursor(
  text: string,
  options: {
    autoPaste: boolean;
    preserveClipboard: boolean;
    pasteMethod: PasteMethod;
  },
): Promise<PasteResult> {
  if (!text) return { pasted: false, copiedOnly: false };

  const snapshot = options.autoPaste && options.preserveClipboard ? await captureClipboard() : null;
  await clipboard.writeText(text);

  if (!options.autoPaste) {
    return { pasted: false, copiedOnly: true };
  }

  // Wait until user releases shortcut keys (e.g. Alt from Alt+H) so Ctrl+V isn't sent as Ctrl+Alt+V
  await waitForModifiersRelease(450);
  await sleep(25);

  let ok = false;
  let error: string | undefined;

  if (process.platform === 'win32') {
    const res = sendWindowsPaste(options.pasteMethod);
    ok = res.ok;
    error = res.error;
  } else if (process.platform === 'darwin') {
    if (!isAccessibilityTrusted(false)) {
      return {
        pasted: false,
        copiedOnly: true,
        error:
          'Permiso de Accesibilidad pendiente en macOS. El texto quedó copiado en el portapapeles.',
      };
    }
    const res = await sendMacPaste();
    ok = res.ok;
    error = res.error;
  } else {
    error = 'Pegado automático no soportado en esta plataforma (texto copiado).';
  }

  if (ok && snapshot) {
    // Allow target app time to consume clipboard before restoring previous content
    setTimeout(() => {
      void (async () => {
        try {
          if ((await clipboard.readText()) === text) {
            await restoreClipboard(snapshot);
          }
        } catch {
          // ignore restore error
        }
      })();
    }, 260);
  }

  return {
    pasted: ok,
    copiedOnly: !ok,
    error,
  };
}

function sendWindowsPaste(method: PasteMethod): { ok: boolean; error?: string } {
  const api = getWin32Api();
  if (!api) {
    return {
      ok: false,
      error: 'No se pudo cargar user32.dll para simular pegado.',
    };
  }

  const events: Array<{ vk: number; flags: number }> =
    method === 'shift-insert'
      ? [
          { vk: VK_SHIFT, flags: 0 },
          { vk: VK_INSERT, flags: KEYEVENTF_EXTENDEDKEY },
          { vk: VK_INSERT, flags: KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP },
          { vk: VK_SHIFT, flags: KEYEVENTF_KEYUP },
        ]
      : [
          { vk: VK_CONTROL, flags: 0 },
          { vk: VK_V, flags: 0 },
          { vk: VK_V, flags: KEYEVENTF_KEYUP },
          { vk: VK_CONTROL, flags: KEYEVENTF_KEYUP },
        ];

  const is64 = process.arch === 'x64' || process.arch === 'arm64';
  const inputSize = is64 ? 40 : 28;
  const kiOffset = is64 ? 8 : 4;
  const buf = Buffer.alloc(events.length * inputSize);

  for (let i = 0; i < events.length; i++) {
    const base = i * inputSize;
    buf.writeUInt32LE(INPUT_KEYBOARD, base);
    buf.writeUInt16LE(events[i].vk, base + kiOffset); // wVk
    buf.writeUInt16LE(0, base + kiOffset + 2); // wScan
    buf.writeUInt32LE(events[i].flags, base + kiOffset + 4); // dwFlags
    buf.writeUInt32LE(0, base + kiOffset + 8); // time
  }

  const sent = api.SendInput(events.length, buf, inputSize);
  if (sent !== events.length) {
    return {
      ok: false,
      error: `Windows bloqueó el pegado automático (enviados ${sent}/${events.length}; posible ventana con privilegios elevados).`,
    };
  }
  return { ok: true };
}

async function sendMacPaste(): Promise<{ ok: boolean; error?: string }> {
  const api = getMacCgApi();
  if (api) {
    try {
      const kVK_ANSI_V = 9;
      const kCGEventFlagMaskCommand = 1n << 20n;
      const kCGHIDEventTap = 0;

      const keyDown = api.CGEventCreateKeyboardEvent(null, kVK_ANSI_V, true);
      const keyUp = api.CGEventCreateKeyboardEvent(null, kVK_ANSI_V, false);
      if (keyDown && keyUp) {
        api.CGEventSetFlags(keyDown, kCGEventFlagMaskCommand);
        api.CGEventSetFlags(keyUp, kCGEventFlagMaskCommand);
        api.CGEventPost(kCGHIDEventTap, keyDown);
        await sleep(12);
        api.CGEventPost(kCGHIDEventTap, keyUp);
        api.CFRelease(keyDown);
        api.CFRelease(keyUp);
        return { ok: true };
      }
    } catch (err) {
      console.warn('[AutoPaste] CGEvent paste failed, falling back to osascript:', err);
    }
  }

  try {
    await execFileAsync('osascript', [
      '-e',
      'tell application "System Events" to key code 9 using command down',
    ]);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: `No se pudo enviar Cmd+V en macOS: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// Standard formats worth restoring; text/uri-list covers files copied in Explorer/Finder.
const PRESERVED_CLIPBOARD_TYPES = [
  'text/plain',
  'text/html',
  'text/rtf',
  'image/png',
  'text/uri-list',
];

async function captureClipboard(): Promise<ClipboardSnapshot | null> {
  try {
    const snapshot: ClipboardSnapshot = {};
    let hadContent = false;
    for (const item of await clipboard.read()) {
      hadContent ||= item.types.length > 0;
      for (const type of PRESERVED_CLIPBOARD_TYPES) {
        if (snapshot[type] || !item.types.includes(type)) continue;
        // Read eagerly: the payload is gone once the transcript is written
        try {
          const blob = (await item.getType(type)) as Blob;
          if (blob.size > 0) snapshot[type] = blob;
        } catch (err) {
          console.warn(`[AutoPaste] Could not read ${type} from the clipboard:`, err);
        }
      }
    }
    // Content we cannot reproduce is not an empty clipboard, so it must not be cleared later
    return hadContent && Object.keys(snapshot).length === 0 ? null : snapshot;
  } catch (err) {
    // Never block a dictation because the previous clipboard could not be saved
    console.warn('[AutoPaste] Could not snapshot clipboard:', err);
    return null;
  }
}

async function restoreClipboard(snapshot: ClipboardSnapshot): Promise<void> {
  if (Object.keys(snapshot).length > 0) {
    await clipboard.write([new ClipboardItem(snapshot)]);
  } else {
    await clipboard.clear();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mapAcceleratorTokenToWinVk(token: string): number | null {
  switch (token) {
    case 'alt':
    case 'option':
      return VK_MENU;
    case 'ctrl':
    case 'control':
    case 'commandorcontrol':
      return VK_CONTROL;
    case 'shift':
      return VK_SHIFT;
    case 'space':
      return 0x20;
    default:
      break;
  }
  if (/^[a-z]$/.test(token)) {
    return token.toUpperCase().charCodeAt(0);
  }
  if (/^[0-9]$/.test(token)) {
    return token.charCodeAt(0);
  }
  const fnMatch = token.match(/^f([1-9]|1[0-2])$/);
  if (fnMatch) {
    return 0x6f + Number(fnMatch[1]);
  }
  return null;
}

const MAC_KEYCODES: Record<string, number> = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9,
  b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17,
  '1': 18, '2': 19, '3': 20, '4': 21, '6': 22, '5': 23, '9': 25, '7': 26, '8': 28, '0': 29,
  o: 31, u: 32, i: 34, p: 35, l: 37, j: 38, k: 40, n: 45, m: 46,
  space: 49,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
};

function mapAcceleratorTokenToMacKeyCode(token: string): number | null {
  return token in MAC_KEYCODES ? MAC_KEYCODES[token] : null;
}
