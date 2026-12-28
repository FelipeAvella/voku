import {
  app,
  BrowserWindow,
  clipboard,
  ipcMain,
  Menu,
  nativeTheme,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
} from 'electron';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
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
import { assessComputer, DownloadProgress, ModelManager } from './model-manager';
import { fetchModelWithChromium, fetchModelWithNode } from './model-source';
import { postProcessTranscript } from './post-processor';
import { SettingsStore } from './settings-store';
import { formatShortcutLabel, ShortcutManager } from './shortcut-manager';
import { EngineUnloadedError, SpeechWorkerClient } from './speech-worker-client';
import { createTrayIcon, TrayVisualState } from './tray-icon';
import {
  AppUpdater,
  cleanupStaleUpdateFiles,
  maybeHandlePortableUpdateSwap,
  resolveRunningMacAppBundle,
} from './updater';

// Handle Windows portable self-update swap before acquiring single-instance lock
const isPortableSwapHelper = maybeHandlePortableUpdateSwap();

// Development keeps its own settings, so it neither edits nor blocks the installed app
const installedUserDataDir = path.join(app.getPath('appData'), 'Voku');
if (!app.isPackaged) app.setPath('userData', path.join(app.getPath('appData'), 'Voku Dev'));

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

/** Identifies the current dictation; cancelling or failing moves on, orphaning late results */
let dictationId = 0;
let startingDictation = false;
let submitTimer: NodeJS.Timeout | null = null;
const SUBMIT_TIMEOUT_MS = 10_000;
/** The chosen model changed mid-dictation: swap it once the dictation ends */
let engineResetPending = false;
let shortcutSuspended = false;

function isDictationActive(): boolean {
  return (
    currentPhase === 'recording' ||
    currentPhase === 'transcribing' ||
    currentPhase === 'loading-model'
  );
}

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
    options: modelManager.getOptions(),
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
  if (startingDictation || isDictationActive()) return;
  if (engineLoading) {
    scheduleIdleUnload();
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

/** Next load uses the model chosen in Settings; never interrupts a dictation */
function resetEngine(): void {
  engineResetPending = startingDictation || isDictationActive();
  if (engineResetPending) return;
  engine.unload();
  broadcastModelStatus();
}

/** Every dictation ends here, whatever its outcome */
function scheduleIdleUnload(): void {
  cancelIdleUnload();
  if (engineResetPending) resetEngine();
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
  let resolved = modelManager.resolveForLoading(settings.modelQuality);

  if (resolved.asr.source === 'missing') {
    if (!autoDownloadIfMissing) {
      downloadError ??=
        'Falta descargar el modelo de voz. Haz clic en "Descargar modelos" en Ajustes.';
      broadcastModelStatus();
      return false;
    }
    const ok = await runModelsDownload();
    if (!ok) return false;
    resolved = modelManager.resolveForLoading(settings.modelQuality);
  }

  if (!resolved.asr.path) return false;

  engineLoading = true;
  engineError = null;
  broadcastModelStatus();

  activeLoadPromise = (async () => {
    try {
      // Instant unless a file is new here: then its contents are checked first
      let quality: AppSettings['modelQuality'];
      let verified;
      do {
        quality = store.getSettings().modelQuality;
        verified = await modelManager.verifyForLoading(quality);
      } while (quality !== store.getSettings().modelQuality); // Changed while checking
      const { asr, vad } = verified;
      if (areModelsMissing()) void runModelsDownload();
      if (!asr.path) {
        // Set after the download starts, which clears it; it goes away once the file arrives
        downloadError = 'El modelo de voz no era el original. Voku lo está descargando de nuevo.';
        engineLoading = false;
        broadcastModelStatus();
        return false;
      }
      await engine.load(asr.path, vad.path);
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
      if (!(err instanceof EngineUnloadedError)) {
        engineError = err instanceof Error ? err.message : String(err);
      }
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
    // It may be running another model, or still loading it, used while this one was downloading
    void Promise.resolve(activeLoadPromise).then(() => {
      if (!isQuitting && engine.isLoaded()) resetEngine();
    });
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
    if (!isQuitting && isDictationActive()) {
      failDictation('La grabación se interrumpió', 'Vuelve a dictar.');
    }
  });
  // Without its renderer the window is useless; the next dictation creates a new one
  win.webContents.on('render-process-gone', () => {
    if (!win.isDestroyed()) win.destroy();
  });

  pillReadyPromise = new Promise<void>((resolve) => {
    win.webContents.once('did-finish-load', () => resolve());
    win.once('closed', () => resolve());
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
  if (startingDictation || isDictationActive()) return;
  startingDictation = true;
  try {
    await beginDictation(++dictationId);
  } finally {
    startingDictation = false;
  }
}

async function beginDictation(id: number): Promise<void> {
  cancelIdleUnload();

  const settings = store.getSettings();
  const resolved = modelManager.resolveForLoading(settings.modelQuality);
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
  // Cancelled or stopped while macOS was asking for permission
  if (id !== dictationId || (pillWasReady && currentPhase !== 'recording')) return;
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
    if (id !== dictationId) return;
    showPill();
    broadcastStatus(
      'recording',
      engine.isLoaded() ? 'Escuchando' : 'Escuchando (cargando modelo…)',
      { partialText: '' },
    );
  }

  shortcuts.setCancelActive(true, cancelDictation);

  safeSend(pillWindow, IPC_CHANNELS.COMMAND_CAPTURE, {
    action: 'start',
    dictationId: id,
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
  if (!pillWindow || pillWindow.isDestroyed()) {
    failDictation('La grabación se interrumpió', 'Vuelve a dictar.');
    return;
  }
  // Immediately abort any in-flight warmup/preview so GPU is free before SUBMIT_AUDIO arrives
  engine.cancelPreview();
  broadcastStatus(
    engine.isLoaded() ? 'transcribing' : 'loading-model',
    engine.isLoaded() ? 'Transcribiendo…' : 'Cargando modelo de voz…',
  );
  safeSend(pillWindow, IPC_CHANNELS.COMMAND_CAPTURE, {
    action: 'stop',
    dictationId,
    playSounds: store.getSettings().playSounds,
  });
  clearSubmitTimer();
  submitTimer = setTimeout(() => {
    failDictation('No se recibió el audio', 'Vuelve a dictar.');
  }, SUBMIT_TIMEOUT_MS);
}

function clearSubmitTimer(): void {
  if (submitTimer) clearTimeout(submitTimer);
  submitTimer = null;
}

/** Releases everything a dictation holds, so nothing it left running can act later */
function endDictationEarly(): void {
  dictationId++;
  clearSubmitTimer();
  stopHoldPoller();
  shortcuts.setCancelActive(false);
  engine.cancelPreview();
}

function failDictation(message: string, detail: string): void {
  endDictationEarly();
  broadcastStatus('error', message, { error: detail });
  scheduleHidePill(3200);
  scheduleIdleUnload();
}

function cancelDictation(): void {
  if (!startingDictation && !isDictationActive()) return;
  endDictationEarly();
  safeSend(pillWindow, IPC_CHANNELS.COMMAND_CAPTURE, {
    action: 'cancel',
    dictationId,
    playSounds: false,
  });
  broadcastStatus('idle', 'Cancelado');
  scheduleHidePill(650);
  scheduleIdleUnload();
}

async function toggleDictation(fromShortcut = false): Promise<void> {
  // Held keys may auto-repeat; in hold mode only releasing them stops the dictation
  if (
    fromShortcut &&
    currentPhase === 'recording' &&
    store.getSettings().activationMode === 'hold'
  ) {
    return;
  }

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
  id: number,
  pcmBuffer: ArrayBuffer,
  durationMs: number,
): Promise<void> {
  if (id !== dictationId || !isDictationActive()) return;
  clearSubmitTimer();
  const settings = store.getSettings();
  const pcm = new Float32Array(pcmBuffer);

  try {
    if (!engine.isLoaded()) {
      broadcastStatus('loading-model', 'Cargando modelo de voz…');
      const loaded = await ensureEngineReady(false);
      if (id !== dictationId) return;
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
    if (id !== dictationId) return;

    const processed = postProcessTranscript(out.text, {
      removeFillerWords: settings.removeFillerWords,
      language: settings.language === 'auto' ? out.language : settings.language,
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
      durationMs: Math.round(durationMs),
      inferenceMs: out.inferenceMs,
      language: out.language || undefined,
      pasted: pasteResult.pasted,
    };

    try {
      const nextHistory = store.addHistoryItem(item);
      safeSend(settingsWindow, IPC_CHANNELS.HISTORY_UPDATED, nextHistory);
    } catch (err) {
      // The text is already delivered: a full disk must not look like a failed dictation
      console.warn('[History] Could not save the dictation:', err);
    }
    if (id !== dictationId) return;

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
    if (id !== dictationId) return;
    const msg = err instanceof Error ? err.message : String(err);
    broadcastStatus('error', `Error al transcribir: ${msg}`, { error: msg });
    scheduleHidePill(3200);
    scheduleIdleUnload();
  }
}

async function handlePreviewAudio(id: number, pcmBuffer: ArrayBuffer): Promise<void> {
  const isCurrent = () => id === dictationId && currentPhase === 'recording';
  if (!isCurrent() || !engine.isLoaded()) return;
  const settings = store.getSettings();
  if (!settings.streamingPreview) return;

  const pcm = new Float32Array(pcmBuffer);
  const out = await engine.transcribePreview(pcm, {
    language: settings.language,
    useVad: false,
    vocabulary: settings.customWords.map((w) => w.term),
  });

  if (!out?.text || !isCurrent()) return;

  const processed = postProcessTranscript(out.text, {
    removeFillerWords: settings.removeFillerWords,
    language: settings.language === 'auto' ? out.language : settings.language,
    customWords: settings.customWords,
  });

  if (processed) {
    safeSend(pillWindow, IPC_CHANNELS.STATUS_CHANGED, {
      phase: 'recording',
      message: 'Escuchando',
      partialText: processed,
      shortcutLabel: formatShortcutLabel(settings.shortcut),
    } satisfies DictationStatusPayload);
  }
}

function registerConfiguredShortcut(): { ok: boolean; error?: string } {
  const settings = store.getSettings();
  return shortcuts.registerPrimary(settings.shortcut, () => {
    void toggleDictation(true);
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

/** Returns what the system actually ended up with, which may refuse the change */
function applyLaunchAtLogin(enabled: boolean): boolean {
  if (!app.isPackaged) return enabled;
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
  return getEffectiveLaunchAtLogin();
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
      if (!isQuitting) setShortcutSuspended(false);
    }
    if (!isQuitting && process.platform === 'darwin') {
      app.dock?.hide();
    }
  });
}

/** While recording a new shortcut, the current one must reach the window instead of dictating */
function setShortcutSuspended(suspended: boolean): void {
  if (suspended === shortcutSuspended) return;
  shortcutSuspended = suspended;
  if (suspended) shortcuts.unregisterPrimary();
  else registerConfiguredShortcut();
}

function rebuildTrayMenu(): void {
  if (!tray) return;
  const settings = store.getSettings();
  const label = formatShortcutLabel(settings.shortcut);
  const history = store.getHistory();
  const last = history[0];
  const modelSnap = buildModelStatusSnapshot();

  const statusLine = modelSnap.engineLoaded
    ? `Modelo activo (${modelSnap.backend})`
    : modelSnap.loading
      ? 'Cargando modelo de voz…'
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
            click: () => cancelDictation(),
          },
        ]
      : []),
    { type: 'separator' },
    { label: statusLine, enabled: false },
    ...(modelSnap.engineLoaded && !isDictationActive()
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
        const launchAtLogin = applyLaunchAtLogin(menuItem.checked);
        try {
          const updated = store.updateSettings({ launchAtLogin });
          safeSend(settingsWindow, IPC_CHANNELS.SETTINGS_UPDATED, updated);
        } catch (err) {
          console.warn('[LaunchAtLogin] Could not save the setting:', err);
        }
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

type IpcSender = 'settings' | 'pill' | 'any';

/** Each window can only use the channels it needs */
function handle(
  channel: string,
  from: IpcSender,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  listener: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown,
): void {
  ipcMain.handle(channel, (event, ...args) => {
    const isFrom = (win: BrowserWindow | null) =>
      Boolean(win && !win.isDestroyed() && win.webContents === event.sender);
    const allowed =
      (from !== 'pill' && isFrom(settingsWindow)) || (from !== 'settings' && isFrom(pillWindow));
    if (!allowed) throw new Error(`${channel} no está permitido desde esta ventana.`);
    return listener(event, ...args);
  });
}

function toPcmBuffer(value: unknown): ArrayBuffer {
  if (!(value instanceof ArrayBuffer) || value.byteLength % 4 !== 0) {
    throw new Error('Audio con formato inválido.');
  }
  return value;
}

function registerIpcHandlers(): void {
  handle(IPC_CHANNELS.GET_SETTINGS, 'settings', () => store.getSettings());

  handle(
    IPC_CHANNELS.UPDATE_SETTINGS,
    'settings',
    async (_evt, patch: Partial<AppSettings>) => {
      const prev = store.getSettings();
      const updated = store.updateSettings(patch);
      const shortcutChanged = updated.shortcut !== prev.shortcut;

      let shortcutError: string | undefined;
      // Choosing the same shortcut again retries it if another app had taken it
      if (patch.shortcut !== undefined && (shortcutChanged || !shortcuts.getActiveAccelerator())) {
        const res = registerConfiguredShortcut();
        if (!res.ok) {
          shortcutError = res.error;
          if (shortcutChanged) {
            store.updateSettings({ shortcut: prev.shortcut });
            registerConfiguredShortcut();
          }
        }
      }

      if (patch.launchAtLogin !== undefined) {
        const actual = applyLaunchAtLogin(updated.launchAtLogin);
        if (actual !== updated.launchAtLogin) store.updateSettings({ launchAtLogin: actual });
      }

      if (updated.modelQuality !== prev.modelQuality) {
        // Release old loaded weights; next dictation loads the newly chosen quantization
        resetEngine();
        void restartModelsDownload();
      }

      if (patch.idleUnloadSeconds !== undefined && engine.isLoaded()) {
        if (updated.idleUnloadSeconds < 0) {
          cancelIdleUnload();
        } else if (!isDictationActive()) {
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

  handle(IPC_CHANNELS.IMPORT_T3_WORDS, 'settings', () => {
    const res = store.importT3CustomWords();
    const updated = store.getSettings();
    safeSend(settingsWindow, IPC_CHANNELS.SETTINGS_UPDATED, updated);
    return { added: res.added, settings: updated };
  });

  handle(IPC_CHANNELS.GET_HISTORY, 'settings', () => store.getHistory());

  handle(IPC_CHANNELS.CLEAR_HISTORY, 'settings', () => {
    const empty = store.clearHistory();
    safeSend(settingsWindow, IPC_CHANNELS.HISTORY_UPDATED, empty);
    rebuildTrayMenu();
    return empty;
  });

  handle(IPC_CHANNELS.COPY_HISTORY_ITEM, 'settings', async (_evt, text: unknown) => {
    if (typeof text === 'string') await clipboard.writeText(text);
  });

  handle(IPC_CHANNELS.GET_MODEL_STATUS, 'settings', () => buildModelStatusSnapshot());

  handle(IPC_CHANNELS.DOWNLOAD_MODELS, 'settings', async () => {
    await runModelsDownload();
    return buildModelStatusSnapshot();
  });

  handle(IPC_CHANNELS.RELOAD_ENGINE, 'settings', async () => {
    if (engine.isLoaded()) {
      enterDeepIdle();
    } else {
      await ensureEngineReady(false);
      if (!startingDictation && !isDictationActive()) scheduleIdleUnload();
    }
    return buildModelStatusSnapshot();
  });

  handle(IPC_CHANNELS.OPEN_MODELS_FOLDER, 'settings', async () => {
    const snap = buildModelStatusSnapshot();
    // While something is missing, open the folder where Voku expects it to be placed
    const folder =
      snap.asr.path && snap.vad.path
        ? path.dirname(snap.asr.path)
        : modelManager.getLocalModelsDir();
    fs.mkdirSync(folder, { recursive: true });
    await shell.openPath(folder);
  });

  handle(IPC_CHANNELS.OPEN_MODEL_DOWNLOAD, 'settings', async (_evt, id: unknown) => {
    const snap = buildModelStatusSnapshot();
    await shell.openExternal(id === 'vad' ? snap.vad.downloadUrl : snap.asr.downloadUrl);
  });

  handle(IPC_CHANNELS.GET_UPDATE_STATUS, 'settings', () => updater.getState());

  handle(IPC_CHANNELS.CHECK_UPDATES, 'settings', async () => {
    return await updater.checkForUpdates(store.getSettings().updateServerUrl);
  });

  handle(IPC_CHANNELS.INSTALL_UPDATE, 'settings', async () => {
    return await updater.downloadAndInstall(
      store.getSettings().updateServerUrl,
      () => {
        isQuitting = true;
      },
    );
  });

  handle(IPC_CHANNELS.GET_PLATFORM_INFO, 'settings', (): PlatformInfo => {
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
      ...assessComputer(),
      t3CustomWordsAvailable: store.hasT3ClientSettings(),
      shortcutRegistered: shortcutSuspended || Boolean(shortcuts.getActiveAccelerator()),
      dictationPhase: currentPhase,
      damagedSettingsBackup: store.getDamagedBackup(),
    };
  });

  handle(IPC_CHANNELS.REQUEST_ACCESSIBILITY, 'settings', () => {
    return requestAccessibility();
  });

  handle(IPC_CHANNELS.TOGGLE_DICTATION, 'settings', async () => {
    await toggleDictation();
  });

  handle(IPC_CHANNELS.CANCEL_DICTATION, 'any', () => cancelDictation());

  handle(IPC_CHANNELS.CAPTURE_SHORTCUT, 'settings', (_evt, active: unknown) => {
    setShortcutSuspended(active === true);
  });

  handle(IPC_CHANNELS.CAPTURE_ENDED, 'pill', (_evt, id: unknown, error: unknown) => {
    if (id !== dictationId || !isDictationActive()) return;
    if (typeof error === 'string') failDictation('No se pudo abrir el micrófono', error);
    // Unplugged halfway: keep what was already said
    else stopDictation();
  });

  handle(
    IPC_CHANNELS.SUBMIT_AUDIO,
    'pill',
    async (_evt, id: number, pcm: unknown, durationMs: unknown) => {
      const duration = Number.isFinite(durationMs) ? Math.max(0, durationMs as number) : 0;
      await handleSubmittedAudio(id, toPcmBuffer(pcm), duration);
    },
  );

  handle(
    IPC_CHANNELS.SUBMIT_PREVIEW_AUDIO,
    'pill',
    async (_evt, id: number, pcm: unknown) => {
      await handlePreviewAudio(id, toPcmBuffer(pcm));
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
  clearSubmitTimer();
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

  const bundlePath = resolveRunningMacAppBundle();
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

  const script = `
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
`;

  try {
    const child = spawn(
      '/bin/sh',
      ['-c', script, 'voku-rename', String(process.pid), bundlePath, targetBundle],
      { detached: true, stdio: 'ignore' },
    );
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
    (_webContents, permission, callback, details) => {
      const mediaTypes = 'mediaTypes' in details ? (details.mediaTypes ?? []) : [];
      callback(permission === 'media' && !mediaTypes.includes('video'));
    },
  );
  session.defaultSession.setPermissionCheckHandler(
    (_webContents, permission, _origin, details) =>
      permission === 'media' && details.mediaType !== 'video',
  );

  const userDataDir = app.getPath('userData');
  store = new SettingsStore(userDataDir);
  // Chromium's stack honours the system proxy and certificate store; Node's is the fallback
  modelManager = new ModelManager(app.isPackaged ? userDataDir : installedUserDataDir, [
    fetchModelWithChromium,
    fetchModelWithNode,
  ]);
  engine = new SpeechWorkerClient(broadcastModelStatus);
  shortcuts = new ShortcutManager();
  updater = new AppUpdater((snap) => {
    safeSend(settingsWindow, IPC_CHANNELS.UPDATE_STATUS_CHANGED, snap);
    rebuildTrayMenu();
  });

  registerIpcHandlers();
  setupTray();
  nativeTheme.on('updated', () => {
    if (!isDictationActive() && currentPhase !== 'error') setTrayState('idle');
  });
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
        try {
          store.updateSettings({ launchAtLogin: osOpenAtLogin });
        } catch (err) {
          console.warn('[LaunchAtLogin] Could not save the setting:', err);
        }
      }
    }
  }

  if (areModelsMissing()) void runModelsDownload();
  // Ahead of the first dictation, which would otherwise wait for it
  setTimeout(() => {
    if (isQuitting || activeLoadPromise) return;
    void modelManager.verifyForLoading(store.getSettings().modelQuality).then(() => {
      if (isQuitting) return;
      broadcastModelStatus();
      if (areModelsMissing()) void runModelsDownload();
    });
  }, 3000);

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
    if (!isQuitting && !updater.isBusy()) {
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
