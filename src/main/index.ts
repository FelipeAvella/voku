import {
  app,
  BrowserWindow,
  clipboard,
  ipcMain,
  Menu,
  net,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
} from 'electron';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AppSettings,
  DictationPhase,
  DictationStatusPayload,
  HistoryItem,
  IPC_CHANNELS,
  ModelStatusSnapshot,
  PlatformInfo,
} from '../shared/types';
import {
  isAcceleratorStillHeld,
  isAccessibilityTrusted,
  pasteTextAtCursor,
  requestAccessibility,
} from './auto-paste';
import { DownloadProgress, ModelManager } from './model-manager';
import { postProcessTranscript } from './post-processor';
import { SettingsStore } from './settings-store';
import { formatShortcutLabel, ShortcutManager } from './shortcut-manager';
import { SpeechWorkerClient } from './speech-worker-client';
import { createTrayIcon, TrayVisualState } from './tray-icon';
import {
  AppUpdater,
  cleanupStaleUpdateFiles,
  maybeHandlePortableUpdateSwap,
} from './updater';

// Handle Windows portable self-update swap before acquiring single-instance lock
const isPortableSwapHelper = maybeHandlePortableUpdateSwap();

// Enforce single instance so global shortcuts never fight across duplicates
const gotLock = isPortableSwapHelper ? false : app.requestSingleInstanceLock();
if (!gotLock && !isPortableSwapHelper) {
  app.quit();
}

let store: SettingsStore;
let modelManager: ModelManager;
let engine: SpeechWorkerClient;
let shortcuts: ShortcutManager;
let updater: AppUpdater;

let tray: Tray | null = null;
let pillWindow: BrowserWindow | null = null;
let pillReadyPromise: Promise<void> | null = null;
let settingsWindow: BrowserWindow | null = null;

let isQuitting = false;
let currentPhase: DictationPhase = 'idle';
let engineLoading = false;
let engineError: string | null = null;
let downloadError: string | null = null;
let activeDownloadPromise: Promise<boolean> | null = null;
let downloadRetryTimer: NodeJS.Timeout | null = null;
const DOWNLOAD_RETRY_INTERVAL_MS = 5 * 60_000;
let downloadState: ModelStatusSnapshot['downloadProgress'] = {
  active: false,
  fileId: null,
  filename: '',
  receivedBytes: 0,
  totalBytes: 0,
  percent: 0,
};

let hidePillTimer: NodeJS.Timeout | null = null;
let pillTopmostTimer: NodeJS.Timeout | null = null;
const PILL_TOPMOST_INTERVAL_MS = 500;
let idleUnloadTimer: NodeJS.Timeout | null = null;
let holdReleasePoller: NodeJS.Timeout | null = null;
let activeLoadPromise: Promise<boolean> | null = null;
let lastHotkeyAt = 0;

function getPreloadPath(): string {
  return path.join(__dirname, '..', 'preload', 'preload.js');
}

function getRendererFile(filename: string): string {
  return path.join(__dirname, '..', 'renderer', filename);
}

function buildModelStatusSnapshot(): ModelStatusSnapshot {
  const settings = store.getSettings();
  const resolved = modelManager.resolveModels(settings.modelQuality);
  const missingAny = resolved.asr.source === 'missing' || resolved.vad.source === 'missing';
  return {
    ready: resolved.asr.source !== 'missing',
    engineLoaded: engine.isLoaded(),
    loading: engineLoading,
    backend: engine.getBackendDescription(),
    asr: resolved.asr,
    vad: resolved.vad,
    downloadProgress: { ...downloadState },
    // A failed download stops mattering once the files show up, e.g. copied by hand
    error: engineError ?? (missingAny ? downloadError : null),
  };
}

function safeSend(win: BrowserWindow | null, channel: string, ...args: unknown[]): void {
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send(channel, ...args);
  } catch {
    // ignore if window is tearing down
  }
}

function broadcastModelStatus(): void {
  const snap = buildModelStatusSnapshot();
  safeSend(settingsWindow, IPC_CHANNELS.MODEL_STATUS_CHANGED, snap);
  safeSend(pillWindow, IPC_CHANNELS.MODEL_STATUS_CHANGED, snap);
  rebuildTrayMenu();
}

function setTrayState(state: TrayVisualState): void {
  if (!tray) return;
  tray.setImage(createTrayIcon(state));
}

function broadcastStatus(
  phase: DictationPhase,
  message: string,
  extra?: Partial<DictationStatusPayload>,
): void {
  currentPhase = phase;
  const settings = store.getSettings();
  const payload: DictationStatusPayload = {
    phase,
    message,
    shortcutLabel: formatShortcutLabel(settings.shortcut),
    ...extra,
  };

  safeSend(pillWindow, IPC_CHANNELS.STATUS_CHANGED, payload);
  safeSend(settingsWindow, IPC_CHANNELS.STATUS_CHANGED, payload);

  if (phase === 'recording') setTrayState('recording');
  else if (phase === 'transcribing') setTrayState('transcribing');
  else if (phase === 'loading-model') setTrayState('loading');
  else if (phase === 'error') setTrayState('error');
  else setTrayState('idle');

  rebuildTrayMenu();
}

function positionPillNearCursor(): void {
  if (!pillWindow || pillWindow.isDestroyed()) return;
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  const { x, y, width } = display.workArea;
  const [winW] = pillWindow.getSize();
  const targetX = Math.round(x + (width - winW) / 2);
  // workArea.y already clears the macOS menu bar / notch and Windows top work area
  const targetY = Math.round(y + 14);
  pillWindow.setPosition(targetX, targetY, false);
}

function showPill(): void {
  if (!pillWindow || pillWindow.isDestroyed()) return;
  if (hidePillTimer) {
    clearTimeout(hidePillTimer);
    hidePillTimer = null;
  }
  positionPillNearCursor();
  if (!pillWindow.isVisible()) {
    pillWindow.showInactive();
  }
  keepPillOnTop();
}

// Windows can bury a hidden topmost window behind regular ones while it still
// reports itself as topmost, and showInactive() does not change its z-order.
// Re-asserting the level raises it without stealing focus (moveTop() does not
// restore the topmost band). Repeat while visible so other topmost apps or
// borderless fullscreen windows opened mid-dictation cannot cover it.
function keepPillOnTop(): void {
  if (process.platform !== 'win32') return;
  stopPillTopmostTimer();
  const raise = (): void => {
    if (!pillWindow || pillWindow.isDestroyed() || !pillWindow.isVisible()) {
      stopPillTopmostTimer();
      return;
    }
    pillWindow.setAlwaysOnTop(true, 'screen-saver');
  };
  raise();
  pillTopmostTimer = setInterval(raise, PILL_TOPMOST_INTERVAL_MS);
}

function stopPillTopmostTimer(): void {
  if (pillTopmostTimer) {
    clearInterval(pillTopmostTimer);
    pillTopmostTimer = null;
  }
}

function scheduleHidePill(delayMs: number): void {
  if (hidePillTimer) clearTimeout(hidePillTimer);
  const settings = store.getSettings();
  if (settings.showPillWhenIdle) return;
  hidePillTimer = setTimeout(() => {
    hidePillTimer = null;
    if (currentPhase === 'idle' || currentPhase === 'pasted' || currentPhase === 'error') {
      if (pillWindow && !pillWindow.isDestroyed()) {
        pillWindow.hide();
      }
    }
  }, delayMs);
}

function cancelIdleUnload(): void {
  if (idleUnloadTimer) {
    clearTimeout(idleUnloadTimer);
    idleUnloadTimer = null;
  }
}

function enterDeepIdle(): void {
  cancelIdleUnload();
  if (currentPhase === 'recording' || currentPhase === 'transcribing') {
    return;
  }
  // Unload the heavy speech worker (100% of model RAM + GPU VRAM freed),
  // while keeping the lightweight pill window hidden (0% CPU, no audio/RAF)
  // so pressing the hotkey shows the waveform instantaneously with zero delay.
  engine.unload();
  if (pillWindow && !pillWindow.isDestroyed()) {
    pillWindow.hide();
  }
  broadcastModelStatus();
}

function scheduleIdleUnload(): void {
  cancelIdleUnload();
  const seconds = store.getSettings().idleUnloadSeconds;
  // Negative value means keep loaded permanently
  if (seconds < 0) return;

  // When set to 0 ("al terminar cada dictado"), wait 1.8s so the pill fade-out finishes first
  const delayMs = seconds === 0 ? 1800 : seconds * 1000;
  idleUnloadTimer = setTimeout(() => {
    idleUnloadTimer = null;
    enterDeepIdle();
  }, delayMs);
}

function stopHoldPoller(): void {
  if (holdReleasePoller) {
    clearInterval(holdReleasePoller);
    holdReleasePoller = null;
  }
}

async function ensureEngineReady(autoDownloadIfMissing = false): Promise<boolean> {
  if (engine.isLoaded()) return true;
  if (activeLoadPromise) return activeLoadPromise;

  const settings = store.getSettings();
  let resolved = modelManager.resolveModels(settings.modelQuality);

  if (resolved.asr.source === 'missing') {
    if (!autoDownloadIfMissing) {
      downloadError ??=
        'Falta descargar el modelo Parakeet Ultra. Haz clic en "Descargar modelos" en Ajustes.';
      broadcastModelStatus();
      return false;
    }
    const ok = await runModelsDownload();
    if (!ok) return false;
    resolved = modelManager.resolveModels(settings.modelQuality);
  }

  const asrPath = resolved.asr.path;
  if (!asrPath) return false;

  engineLoading = true;
  engineError = null;
  broadcastModelStatus();

  activeLoadPromise = (async () => {
    try {
      await engine.load(asrPath, resolved.vad.path);
      engineLoading = false;
      engineError = null;
      broadcastModelStatus();
      // If user is currently recording, switch pill label cleanly to "Escuchando…"
      // so they see in real time that the model finished loading in the background.
      if (currentPhase === 'recording') {
        safeSend(pillWindow, IPC_CHANNELS.STATUS_CHANGED, {
          phase: 'recording',
          message: 'Escuchando',
          shortcutLabel: formatShortcutLabel(store.getSettings().shortcut),
        } satisfies DictationStatusPayload);
      }
      return true;
    } catch (err) {
      engineLoading = false;
      engineError = err instanceof Error ? err.message : String(err);
      broadcastModelStatus();
      return false;
    } finally {
      activeLoadPromise = null;
    }
  })();

  return activeLoadPromise;
}

const NO_DOWNLOAD: ModelStatusSnapshot['downloadProgress'] = {
  active: false,
  fileId: null,
  filename: '',
  receivedBytes: 0,
  totalBytes: 0,
  percent: 0,
};

function areModelsMissing(): boolean {
  const { asr, vad } = modelManager.resolveModels(store.getSettings().modelQuality);
  return asr.source === 'missing' || vad.source === 'missing';
}

/** Concurrent callers share the same download */
function runModelsDownload(): Promise<boolean> {
  activeDownloadPromise ??= downloadMissingModels().finally(() => {
    activeDownloadPromise = null;
  });
  return activeDownloadPromise;
}

async function downloadMissingModels(): Promise<boolean> {
  if (downloadRetryTimer) {
    clearTimeout(downloadRetryTimer);
    downloadRetryTimer = null;
  }
  engineError = null;
  downloadError = null;
  downloadState = { ...NO_DOWNLOAD, active: true };
  broadcastModelStatus();

  let ok = false;
  try {
    await modelManager.ensureModelsDownloaded(
      store.getSettings().modelQuality,
      (progress: DownloadProgress) => {
        downloadState = { active: true, ...progress };
        broadcastModelStatus();
      },
    );
    ok = true;
  } catch (err) {
    const cancelled = err instanceof Error && err.name === 'AbortError';
    if (!cancelled) {
      console.warn('[Models] Download failed:', err);
      downloadError = err instanceof Error ? err.message : String(err);
      // E.g. the PC booted without network: recover without the user having to come back
      downloadRetryTimer = setTimeout(() => {
        downloadRetryTimer = null;
        if (!isQuitting && areModelsMissing()) void runModelsDownload();
      }, DOWNLOAD_RETRY_INTERVAL_MS);
    }
  }
  downloadState = { ...NO_DOWNLOAD };
  if (!isQuitting) broadcastModelStatus();
  return ok;
}

/** The running download may be for the quantization the user just moved away from */
async function restartModelsDownload(): Promise<void> {
  modelManager.cancelDownload();
  await activeDownloadPromise;
  if (!isQuitting && areModelsMissing()) await runModelsDownload();
}

async function ensureMicPermissionOnMac(): Promise<boolean> {
  if (process.platform !== 'darwin') return true;
  const status = systemPreferences.getMediaAccessStatus('microphone');
  if (status === 'granted') return true;
  if (status === 'not-determined') {
    return await systemPreferences.askForMediaAccess('microphone');
  }
  return false;
}

async function ensurePillWindowReady(): Promise<void> {
  if (pillWindow && !pillWindow.isDestroyed()) {
    if (pillReadyPromise) await pillReadyPromise;
    return;
  }

  const win = new BrowserWindow({
    // macOS decides when the window is created whether it may join fullscreen Spaces, and
    // refuses regular windows of apps showing a Dock icon, as Voku does while launching or
    // with Settings open. Panels are always allowed.
    ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
    width: 480,
    height: 208,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    webPreferences: {
      preload: getPreloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  win.setAlwaysOnTop(true, 'screen-saver');
  if (process.platform === 'darwin') {
    // Follow the user across every Space. The Dock icon is managed with the Settings window.
    win.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
  }

  pillWindow = win;
  win.on('closed', () => {
    if (pillWindow === win) {
      pillWindow = null;
      pillReadyPromise = null;
    }
  });

  pillReadyPromise = new Promise<void>((resolve) => {
    win.webContents.once('did-finish-load', () => resolve());
  });

  void win.loadFile(getRendererFile('pill.html'));
  await pillReadyPromise;
}

function destroyPillWindow(): void {
  if (hidePillTimer) {
    clearTimeout(hidePillTimer);
    hidePillTimer = null;
  }
  if (pillWindow && !pillWindow.isDestroyed()) {
    try {
      pillWindow.destroy();
    } catch {
      // ignore
    }
  }
  pillWindow = null;
  pillReadyPromise = null;
}

async function startDictation(): Promise<void> {
  if (currentPhase === 'recording' || currentPhase === 'transcribing') return;
  cancelIdleUnload();

  const settings = store.getSettings();
  const resolved = modelManager.resolveModels(settings.modelQuality);
  if (resolved.asr.source === 'missing') {
    showSettingsWindow('models');
    await ensurePillWindowReady();
    showPill();
    void runModelsDownload();
    broadcastStatus('error', `Descargando el modelo de voz (${downloadState.percent}%)`, {
      error: 'Podrás dictar cuando termine la descarga.',
    });
    scheduleHidePill(3000);
    scheduleIdleUnload();
    return;
  }

  // 1. SHOW THE WAVEFORM PILL IMMEDIATELY (synchronously when pre-warmed)
  // so pressing the hotkey has zero perceived visual delay even while the mic
  // opens and Parakeet Ultra loads in the background.
  const pillWasReady = Boolean(pillWindow && !pillWindow.isDestroyed());
  if (pillWasReady) {
    showPill();
    broadcastStatus(
      'recording',
      engine.isLoaded() ? 'Escuchando' : 'Escuchando (cargando modelo…)',
      { partialText: '' },
    );
  }

  // 2. Start loading Parakeet Ultra + Silero VAD + GPU warmup IN PARALLEL right away
  if (!engine.isLoaded()) {
    void ensureEngineReady(false);
  }

  const hasMic = await ensureMicPermissionOnMac();
  if (!hasMic) {
    await ensurePillWindowReady();
    showPill();
    broadcastStatus(
      'error',
      'Activa el permiso de micrófono en Ajustes del Sistema',
      { error: 'Permiso de micrófono denegado.' },
    );
    scheduleHidePill(3200);
    scheduleIdleUnload();
    return;
  }

  if (!pillWasReady) {
    await ensurePillWindowReady();
    showPill();
    broadcastStatus(
      'recording',
      engine.isLoaded() ? 'Escuchando' : 'Escuchando (cargando modelo…)',
      { partialText: '' },
    );
  }

  shortcuts.setCancelActive(true, () => {
    void cancelDictation();
  });

  safeSend(pillWindow, IPC_CHANNELS.COMMAND_CAPTURE, {
    action: 'start',
    deviceId: settings.microphoneDeviceId,
    playSounds: settings.playSounds,
    streamingPreview: settings.streamingPreview,
  });

  // In push-to-talk (hold) mode, poll key state cleanly while recording
  stopHoldPoller();
  if (settings.activationMode === 'hold') {
    const accel = settings.shortcut;
    const startedAt = Date.now();
    holdReleasePoller = setInterval(() => {
      if (currentPhase !== 'recording') {
        stopHoldPoller();
        return;
      }
      if (Date.now() - startedAt < 180) return;
      if (!isAcceleratorStillHeld(accel)) {
        stopHoldPoller();
        stopDictation();
      }
    }, 35);
  }
}

function stopDictation(): void {
  if (currentPhase !== 'recording') return;
  stopHoldPoller();
  shortcuts.setCancelActive(false);
  // Immediately abort any in-flight warmup/preview so GPU is free before SUBMIT_AUDIO arrives
  engine.cancelPreview();
  broadcastStatus(
    engine.isLoaded() ? 'transcribing' : 'loading-model',
    engine.isLoaded() ? 'Transcribiendo…' : 'Cargando Parakeet Ultra…',
  );
  safeSend(pillWindow, IPC_CHANNELS.COMMAND_CAPTURE, {
    action: 'stop',
    playSounds: store.getSettings().playSounds,
  });
}

async function cancelDictation(): Promise<void> {
  stopHoldPoller();
  shortcuts.setCancelActive(false);
  engine.cancelPreview();
  safeSend(pillWindow, IPC_CHANNELS.COMMAND_CAPTURE, {
    action: 'cancel',
    playSounds: false,
  });
  broadcastStatus('idle', 'Cancelado');
  scheduleHidePill(650);
  scheduleIdleUnload();
}

async function toggleDictation(): Promise<void> {
  const now = Date.now();
  if (now - lastHotkeyAt < 220) return;
  lastHotkeyAt = now;

  if (currentPhase === 'recording') {
    stopDictation();
  } else if (
    currentPhase === 'idle' ||
    currentPhase === 'pasted' ||
    currentPhase === 'error'
  ) {
    await startDictation();
  }
}

async function handleSubmittedAudio(
  pcmBuffer: ArrayBuffer,
  durationMs: number,
): Promise<void> {
  const settings = store.getSettings();
  const pcm = new Float32Array(pcmBuffer);

  try {
    if (!engine.isLoaded()) {
      broadcastStatus('loading-model', 'Cargando Parakeet Ultra…');
      const loaded = await ensureEngineReady(false);
      if (!loaded) {
        broadcastStatus('error', engineError ?? 'Error cargando el modelo');
        scheduleHidePill(3200);
        scheduleIdleUnload();
        return;
      }
      broadcastStatus('transcribing', 'Transcribiendo…');
    }

    const vocabulary = settings.customWords.map((w) => w.term);
    const out = await engine.transcribeFinal(pcm, {
      language: settings.language,
      useVad: settings.useVad,
      vocabulary,
    });

    const processed = postProcessTranscript(out.text, {
      removeFillerWords: settings.removeFillerWords,
      customWords: settings.customWords,
    });

    if (!processed) {
      broadcastStatus('idle', 'Sin voz detectada');
      scheduleHidePill(1000);
      scheduleIdleUnload();
      return;
    }

    const pasteResult = await pasteTextAtCursor(processed, {
      autoPaste: settings.autoPaste,
      preserveClipboard: settings.preserveClipboard,
      pasteMethod: settings.pasteMethod,
    });

    const item: HistoryItem = {
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      text: processed,
      rawText: out.text,
      durationMs: Math.round(durationMs),
      inferenceMs: out.inferenceMs,
      language: out.language || undefined,
      pasted: pasteResult.pasted,
    };

    const nextHistory = store.addHistoryItem(item);
    safeSend(settingsWindow, IPC_CHANNELS.HISTORY_UPDATED, nextHistory);

    if (pasteResult.pasted) {
      broadcastStatus('pasted', `Pegado (${out.inferenceMs} ms)`, {
        finalText: processed,
        inferenceMs: out.inferenceMs,
      });
      scheduleHidePill(1250);
    } else if (pasteResult.copiedOnly) {
      broadcastStatus(
        'pasted',
        pasteResult.error ? 'Copiado al portapapeles' : `Copiado (${out.inferenceMs} ms)`,
        {
          finalText: processed,
          inferenceMs: out.inferenceMs,
          error: pasteResult.error,
        },
      );
      scheduleHidePill(2200);
    }

    scheduleIdleUnload();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    broadcastStatus('error', `Error al transcribir: ${msg}`, { error: msg });
    scheduleHidePill(3200);
    scheduleIdleUnload();
  }
}

async function handlePreviewAudio(pcmBuffer: ArrayBuffer): Promise<string> {
  if (currentPhase !== 'recording' || !engine.isLoaded()) return '';
  const settings = store.getSettings();
  if (!settings.streamingPreview) return '';

  const pcm = new Float32Array(pcmBuffer);
  const out = await engine.transcribePreview(pcm, {
    language: settings.language,
    useVad: false,
    vocabulary: settings.customWords.map((w) => w.term),
  });

  if (!out || !out.text || currentPhase !== 'recording') return '';

  const processed = postProcessTranscript(out.text, {
    removeFillerWords: settings.removeFillerWords,
    customWords: settings.customWords,
  });

  if (processed && currentPhase === 'recording') {
    safeSend(pillWindow, IPC_CHANNELS.STATUS_CHANGED, {
      phase: 'recording',
      message: 'Escuchando',
      partialText: processed,
      shortcutLabel: formatShortcutLabel(settings.shortcut),
    } satisfies DictationStatusPayload);
  }
  return processed;
}

function registerConfiguredShortcut(): { ok: boolean; error?: string } {
  const settings = store.getSettings();
  return shortcuts.registerPrimary(settings.shortcut, () => {
    void toggleDictation();
  });
}

function getLoginExecPath(): string {
  return process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
}

function getEffectiveLaunchAtLogin(): boolean {
  if (!app.isPackaged) {
    return store.getSettings().launchAtLogin;
  }
  try {
    if (process.platform === 'win32') {
      return app.getLoginItemSettings({
        path: getLoginExecPath(),
        args: ['--hidden'],
      }).openAtLogin;
    }
    return app.getLoginItemSettings().openAtLogin;
  } catch {
    return store.getSettings().launchAtLogin;
  }
}

function applyLaunchAtLogin(enabled: boolean): void {
  if (!app.isPackaged) return;
  try {
    if (process.platform === 'win32') {
      app.setLoginItemSettings({
        openAtLogin: enabled,
        path: getLoginExecPath(),
        args: ['--hidden'],
      });
    } else if (process.platform === 'darwin') {
      app.setLoginItemSettings({
        openAtLogin: enabled,
      });
    }
  } catch (err) {
    console.warn('[LaunchAtLogin] Failed to update OS login item:', err);
  }
}

function showSettingsWindow(initialTab?: string): void {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    if (settingsWindow.isMinimized()) settingsWindow.restore();
    settingsWindow.show();
    settingsWindow.focus();
    if (initialTab) {
      settingsWindow.webContents
        .executeJavaScript(
          `window.__selectTab && window.__selectTab(${JSON.stringify(initialTab)})`,
        )
        .catch(() => undefined);
    }
    return;
  }

  if (process.platform === 'darwin') {
    app.dock?.show();
  }

  const iconPath = path.join(__dirname, '..', '..', 'build', 'icon.png');
  const win = new BrowserWindow({
    width: 800,
    height: 610,
    minWidth: 700,
    minHeight: 500,
    title: 'Voku',
    icon: iconPath,
    backgroundColor: '#0f1418',
    autoHideMenuBar: true,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: getPreloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  settingsWindow = win;

  void win.loadFile(
    getRendererFile('settings.html'),
    initialTab ? { hash: initialTab } : undefined,
  );

  // Pick up models the user just copied into the folder by hand
  win.on('focus', broadcastModelStatus);

  // Destroy the window on close instead of hiding it, releasing its renderer process & RAM
  win.on('closed', () => {
    if (settingsWindow === win) {
      settingsWindow = null;
    }
    if (!isQuitting && process.platform === 'darwin') {
      app.dock?.hide();
    }
  });
}

function rebuildTrayMenu(): void {
  if (!tray) return;
  const settings = store.getSettings();
  const label = formatShortcutLabel(settings.shortcut);
  const history = store.getHistory();
  const last = history[0];
  const modelSnap = buildModelStatusSnapshot();

  const statusLine = modelSnap.engineLoaded
    ? `Parakeet activo (${modelSnap.backend})`
    : modelSnap.loading
      ? 'Cargando Parakeet Ultra…'
      : modelSnap.downloadProgress.active
        ? `Descargando modelo (${modelSnap.downloadProgress.percent}%)`
      : modelSnap.asr.source === 'missing'
        ? 'Modelo pendiente de descarga'
        : 'En reposo (0 MB modelo — listo al dictar)';

  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label:
        currentPhase === 'recording'
          ? `Detener dictado (${label})`
          : `Iniciar dictado (${label})`,
      click: () => void toggleDictation(),
    },
    ...(currentPhase === 'recording'
      ? [
          {
            label: 'Cancelar dictado (Esc)',
            click: () => void cancelDictation(),
          },
        ]
      : []),
    { type: 'separator' },
    { label: statusLine, enabled: false },
    ...(modelSnap.engineLoaded && currentPhase !== 'recording' && currentPhase !== 'transcribing'
      ? [
          {
            label: 'Liberar memoria ahora (reposo)',
            click: () => enterDeepIdle(),
          },
        ]
      : []),
    ...(last
      ? [
          {
            label: `Copiar último: "${last.text.slice(0, 34)}${last.text.length > 34 ? '…' : ''}"`,
            click: () => void clipboard.writeText(last.text),
          },
        ]
      : []),
    { type: 'separator' },
    {
      label: 'Abrir Voku',
      click: () => showSettingsWindow(),
    },
    {
      label: 'Diccionario personal',
      click: () => showSettingsWindow('dictionary'),
    },
    {
      label: 'Historial de dictados',
      click: () => showSettingsWindow('history'),
    },
    {
      label:
        updater.getState().phase === 'available' && updater.getState().latestVersion
          ? `Actualizar a v${updater.getState().latestVersion}…`
          : 'Buscar actualizaciones…',
      click: () => {
        showSettingsWindow('updates');
        if (updater.getState().phase !== 'available') {
          void updater.checkForUpdates(store.getSettings().updateServerUrl);
        }
      },
    },
    {
      label:
        process.platform === 'darwin'
          ? 'Iniciar al abrir sesión en macOS'
          : 'Iniciar al abrir sesión en Windows',
      type: 'checkbox',
      checked: getEffectiveLaunchAtLogin(),
      enabled: app.isPackaged,
      click: (menuItem) => {
        const nextVal = menuItem.checked;
        applyLaunchAtLogin(nextVal);
        const updated = store.updateSettings({ launchAtLogin: nextVal });
        safeSend(settingsWindow, IPC_CHANNELS.SETTINGS_UPDATED, updated);
        rebuildTrayMenu();
      },
    },
    { type: 'separator' },
    {
      label: 'Salir',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ];

  tray.setContextMenu(Menu.buildFromTemplate(template));
  tray.setToolTip(`Voku — ${label}`);
}

function setupTray(): void {
  tray = new Tray(createTrayIcon('idle'));
  tray.on('double-click', () => showSettingsWindow());
  rebuildTrayMenu();
}

function registerIpcHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.GET_SETTINGS, () => store.getSettings());

  ipcMain.handle(
    IPC_CHANNELS.UPDATE_SETTINGS,
    async (_evt, patch: Partial<AppSettings>) => {
      const prev = store.getSettings();
      const updated = store.updateSettings(patch);

      let shortcutError: string | undefined;
      if (patch.shortcut !== undefined && patch.shortcut !== prev.shortcut) {
        const res = registerConfiguredShortcut();
        if (!res.ok) {
          shortcutError = res.error;
          store.updateSettings({ shortcut: prev.shortcut });
          registerConfiguredShortcut();
        }
      }

      if (patch.launchAtLogin !== undefined) {
        applyLaunchAtLogin(updated.launchAtLogin);
      }

      if (patch.modelQuality !== undefined && patch.modelQuality !== prev.modelQuality) {
        // Release old loaded weights; next dictation loads the newly chosen quantization
        engine.unload();
        broadcastModelStatus();
        void restartModelsDownload();
      }

      if (patch.idleUnloadSeconds !== undefined && engine.isLoaded()) {
        if (updated.idleUnloadSeconds < 0) {
          cancelIdleUnload();
        } else if (currentPhase === 'idle' || currentPhase === 'pasted') {
          scheduleIdleUnload();
        }
      }

      const finalSettings = store.getSettings();
      safeSend(settingsWindow, IPC_CHANNELS.SETTINGS_UPDATED, finalSettings);
      safeSend(pillWindow, IPC_CHANNELS.SETTINGS_UPDATED, finalSettings);
      rebuildTrayMenu();
      return { settings: finalSettings, shortcutError };
    },
  );

  ipcMain.handle(IPC_CHANNELS.IMPORT_T3_WORDS, () => {
    const res = store.importT3CustomWords();
    const updated = store.getSettings();
    safeSend(settingsWindow, IPC_CHANNELS.SETTINGS_UPDATED, updated);
    return { added: res.added, settings: updated };
  });

  ipcMain.handle(IPC_CHANNELS.GET_HISTORY, () => store.getHistory());

  ipcMain.handle(IPC_CHANNELS.CLEAR_HISTORY, () => {
    const empty = store.clearHistory();
    safeSend(settingsWindow, IPC_CHANNELS.HISTORY_UPDATED, empty);
    rebuildTrayMenu();
    return empty;
  });

  ipcMain.handle(IPC_CHANNELS.COPY_HISTORY_ITEM, async (_evt, text: string) => {
    await clipboard.writeText(text);
  });

  ipcMain.handle(IPC_CHANNELS.GET_MODEL_STATUS, () => buildModelStatusSnapshot());

  ipcMain.handle(IPC_CHANNELS.DOWNLOAD_MODELS, async () => {
    await runModelsDownload();
    return buildModelStatusSnapshot();
  });

  ipcMain.handle(IPC_CHANNELS.RELOAD_ENGINE, async () => {
    if (engine.isLoaded()) {
      enterDeepIdle();
    } else {
      await ensureEngineReady(false);
      scheduleIdleUnload();
    }
    return buildModelStatusSnapshot();
  });

  ipcMain.handle(IPC_CHANNELS.OPEN_MODELS_FOLDER, async () => {
    const snap = buildModelStatusSnapshot();
    // While something is missing, open the folder where Voku expects it to be placed
    const folder =
      snap.asr.path && snap.vad.path
        ? path.dirname(snap.asr.path)
        : modelManager.getLocalModelsDir();
    fs.mkdirSync(folder, { recursive: true });
    await shell.openPath(folder);
  });

  ipcMain.handle(IPC_CHANNELS.OPEN_MODEL_DOWNLOAD, async (_evt, id: unknown) => {
    const snap = buildModelStatusSnapshot();
    await shell.openExternal(id === 'vad' ? snap.vad.downloadUrl : snap.asr.downloadUrl);
  });

  ipcMain.handle(IPC_CHANNELS.GET_UPDATE_STATUS, () => updater.getState());

  ipcMain.handle(IPC_CHANNELS.CHECK_UPDATES, async () => {
    return await updater.checkForUpdates(store.getSettings().updateServerUrl);
  });

  ipcMain.handle(IPC_CHANNELS.INSTALL_UPDATE, async () => {
    return await updater.downloadAndInstall(
      store.getSettings().updateServerUrl,
      () => {
        isQuitting = true;
      },
    );
  });

  ipcMain.handle(IPC_CHANNELS.GET_PLATFORM_INFO, (): PlatformInfo => {
    const active = shortcuts.getActiveAccelerator();
    return {
      platform:
        process.platform === 'darwin'
          ? 'darwin'
          : process.platform === 'win32'
            ? 'win32'
            : 'linux',
      arch: process.arch,
      isPackaged: app.isPackaged,
      accessibilityTrusted: isAccessibilityTrusted(false),
      t3CustomWordsAvailable: store.hasT3ClientSettings(),
      shortcutRegistered: Boolean(active),
      activeShortcut: active ?? store.getSettings().shortcut,
    };
  });

  ipcMain.handle(IPC_CHANNELS.REQUEST_ACCESSIBILITY, () => {
    return requestAccessibility();
  });

  ipcMain.handle(IPC_CHANNELS.TOGGLE_DICTATION, async () => {
    await toggleDictation();
  });

  ipcMain.handle(IPC_CHANNELS.CANCEL_DICTATION, async () => {
    await cancelDictation();
  });

  ipcMain.handle(
    IPC_CHANNELS.SUBMIT_AUDIO,
    async (_evt, pcmBuffer: ArrayBuffer, durationMs: number) => {
      await handleSubmittedAudio(pcmBuffer, durationMs);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.SUBMIT_PREVIEW_AUDIO,
    async (_evt, pcmBuffer: ArrayBuffer) => {
      return await handlePreviewAudio(pcmBuffer);
    },
  );
}

app.on('second-instance', () => {
  showSettingsWindow();
});

// Voku only shows bundled pages: block navigation (e.g. a file dropped on the window)
// and popups so foreign content can never reach the preload API.
app.on('web-contents-created', (_evt, contents) => {
  contents.on('will-navigate', (ev) => ev.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
});

app.on('window-all-closed', () => {
  // Stay resident in tray / menu bar with zero renderer processes alive
});

app.on('before-quit', () => {
  isQuitting = true;
  cancelIdleUnload();
  if (downloadRetryTimer) clearTimeout(downloadRetryTimer);
  stopHoldPoller();
  shortcuts?.dispose();
  modelManager?.cancelDownload();
  updater?.cancel();
  destroyPillWindow();
  engine?.dispose();
});

/**
 * If macOS auto-updated in place from legacy "Dictado Local.app", cleanly rename
 * the bundle to "Voku.app" and relaunch once so /Applications stays tidy.
 */
function maybeRenameLegacyMacAppBundle(): boolean {
  if (process.platform !== 'darwin' || !app.isPackaged) return false;

  let current = process.execPath;
  let bundlePath: string | null = null;
  for (let i = 0; i < 8; i++) {
    if (current.endsWith('.app')) {
      bundlePath = current;
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  if (!bundlePath || path.basename(bundlePath) !== 'Dictado Local.app') {
    return false;
  }
  if (bundlePath.startsWith('/Volumes/')) {
    return false;
  }

  const parentDir = path.dirname(bundlePath);
  const targetBundle = path.join(parentDir, 'Voku.app');
  if (fs.existsSync(targetBundle)) {
    return false;
  }

  try {
    fs.accessSync(parentDir, fs.constants.W_OK);
  } catch {
    return false;
  }

  const scriptPath = path.join(os.tmpdir(), `voku-rename-${Date.now()}.sh`);
  const script = `#!/bin/sh
OLD_PID="$1"
OLD_APP="$2"
NEW_APP="$3"
i=0
while kill -0 "$OLD_PID" 2>/dev/null && [ $i -lt 100 ]; do
  sleep 0.2
  i=$((i + 1))
done
if [ -d "$OLD_APP" ] && [ ! -e "$NEW_APP" ]; then
  mv "$OLD_APP" "$NEW_APP" 2>/dev/null || true
  xattr -dr com.apple.quarantine "$NEW_APP" 2>/dev/null || true
fi
if [ -d "$NEW_APP" ]; then
  open -n "$NEW_APP"
else
  open -n "$OLD_APP"
fi
rm -f "$0"
`;

  try {
    fs.writeFileSync(scriptPath, script, { mode: 0o755 });
    const child = spawn('/bin/sh', [scriptPath, String(process.pid), bundlePath, targetBundle], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    isQuitting = true;
    app.quit();
    return true;
  } catch {
    return false;
  }
}

void app.whenReady().then(async () => {
  if (isPortableSwapHelper) {
    return;
  }
  if (maybeRenameLegacyMacAppBundle()) {
    return;
  }

  session.defaultSession.setPermissionRequestHandler(
    (_webContents, permission, callback) => {
      if (permission === 'media' || permission === ('audioCapture' as string)) {
        callback(true);
      } else {
        callback(false);
      }
    },
  );

  const userDataDir = app.getPath('userData');
  store = new SettingsStore(userDataDir);
  // Chromium's stack honours the system proxy and certificate store; Node's is the fallback
  modelManager = new ModelManager(userDataDir, [
    (url, init) => net.fetch(url, init),
    (url, init) => fetch(url, init),
  ]);
  engine = new SpeechWorkerClient();
  shortcuts = new ShortcutManager();
  updater = new AppUpdater((snap) => {
    safeSend(settingsWindow, IPC_CHANNELS.UPDATE_STATUS_CHANGED, snap);
    rebuildTrayMenu();
  });

  registerIpcHandlers();
  setupTray();
  // Pre-warm hidden pill window (no mic, no RAF when hidden) so first hotkey shows instantaneously
  void ensurePillWindowReady();

  const reg = registerConfiguredShortcut();
  if (!reg.ok) {
    console.warn('[Shortcuts] Failed to register default shortcut:', reg.error);
  }

  if (app.isPackaged) {
    if (store.wasMigratedFromLegacy() && store.getSettings().launchAtLogin) {
      applyLaunchAtLogin(true);
    } else {
      const osOpenAtLogin = getEffectiveLaunchAtLogin();
      if (osOpenAtLogin !== store.getSettings().launchAtLogin) {
        store.updateSettings({ launchAtLogin: osOpenAtLogin });
      }
    }
  }

  if (areModelsMissing()) void runModelsDownload();

  // Only preload the speech worker at startup if the user explicitly chose "never unload" (-1).
  // By default (idleUnloadSeconds >= 0), boot in deep sleep: 0 MB model RAM, 0 MB VRAM, 0 renderers!
  if (store.getSettings().idleUnloadSeconds < 0) {
    const resolved = modelManager.resolveModels(store.getSettings().modelQuality);
    if (resolved.asr.source !== 'missing') {
      void ensureEngineReady(false);
    }
  }

  let openedAsHidden = false;
  if (app.isPackaged && process.platform === 'darwin') {
    try {
      openedAsHidden = Boolean(app.getLoginItemSettings().wasOpenedAtLogin);
    } catch {
      openedAsHidden = false;
    }
  }

  if (!process.argv.includes('--hidden') && !openedAsHidden) {
    showSettingsWindow();
  } else if (process.platform === 'darwin') {
    app.dock?.hide();
  }

  // Clean up any leftover installer files in %TEMP%/voku-updates after launch
  setTimeout(() => {
    if (!isQuitting) {
      cleanupStaleUpdateFiles();
    }
  }, 5000);

  // Lightweight one-shot update check 15s after launch (no ongoing polling)
  if (store.getSettings().autoCheckUpdates) {
    setTimeout(() => {
      if (!isQuitting) {
        void updater.checkForUpdates(store.getSettings().updateServerUrl);
      }
    }, 15000);
  }
});
