import { contextBridge, ipcRenderer } from 'electron';
import type {
  AppSettings,
  DictationStatusPayload,
  HistoryItem,
  ModelStatusSnapshot,
  PlatformInfo,
  UpdateStateSnapshot,
} from '../shared/types';

// Keep channel names self-contained so preload.js requires ONLY 'electron'
// under Electron's default renderer sandbox (sandbox: true).
const CHANNELS = {
  GET_SETTINGS: 'settings:get',
  UPDATE_SETTINGS: 'settings:update',
  IMPORT_T3_WORDS: 'settings:import-t3-words',
  GET_HISTORY: 'history:get',
  CLEAR_HISTORY: 'history:clear',
  COPY_HISTORY_ITEM: 'history:copy',
  GET_MODEL_STATUS: 'models:status',
  DOWNLOAD_MODELS: 'models:download',
  RELOAD_ENGINE: 'models:reload',
  GET_PLATFORM_INFO: 'platform:info',
  REQUEST_ACCESSIBILITY: 'platform:request-accessibility',
  TOGGLE_DICTATION: 'dictation:toggle',
  CANCEL_DICTATION: 'dictation:cancel',
  SUBMIT_AUDIO: 'dictation:submit-audio',
  SUBMIT_PREVIEW_AUDIO: 'dictation:submit-preview-audio',
  CAPTURE_ENDED: 'dictation:capture-ended',
  CAPTURE_SHORTCUT: 'settings:capture-shortcut',
  OPEN_MODELS_FOLDER: 'models:open-folder',
  OPEN_MODEL_DOWNLOAD: 'models:open-download',
  GET_UPDATE_STATUS: 'updates:status',
  CHECK_UPDATES: 'updates:check',
  INSTALL_UPDATE: 'updates:install',
  STATUS_CHANGED: 'dictation:status-changed',
  COMMAND_CAPTURE: 'capture:command',
  MODEL_STATUS_CHANGED: 'models:status-changed',
  UPDATE_STATUS_CHANGED: 'updates:status-changed',
  HISTORY_UPDATED: 'history:updated',
  SETTINGS_UPDATED: 'settings:updated',
} as const;

export interface CaptureCommand {
  action: 'start' | 'stop' | 'cancel';
  dictationId: number;
  deviceId?: string;
  playSounds?: boolean;
  streamingPreview?: boolean;
}

const api = {
  getSettings: (): Promise<AppSettings> =>
    ipcRenderer.invoke(CHANNELS.GET_SETTINGS),

  updateSettings: (patch: Partial<AppSettings>): Promise<{
    settings: AppSettings;
    shortcutError?: string;
  }> => ipcRenderer.invoke(CHANNELS.UPDATE_SETTINGS, patch),

  importT3Words: (): Promise<{ added: number | null; settings: AppSettings }> =>
    ipcRenderer.invoke(CHANNELS.IMPORT_T3_WORDS),

  getHistory: (): Promise<HistoryItem[]> =>
    ipcRenderer.invoke(CHANNELS.GET_HISTORY),

  clearHistory: (): Promise<HistoryItem[]> =>
    ipcRenderer.invoke(CHANNELS.CLEAR_HISTORY),

  copyHistoryItem: (text: string): Promise<void> =>
    ipcRenderer.invoke(CHANNELS.COPY_HISTORY_ITEM, text),

  getModelStatus: (): Promise<ModelStatusSnapshot> =>
    ipcRenderer.invoke(CHANNELS.GET_MODEL_STATUS),

  downloadModels: (): Promise<ModelStatusSnapshot> =>
    ipcRenderer.invoke(CHANNELS.DOWNLOAD_MODELS),

  reloadEngine: (): Promise<ModelStatusSnapshot> =>
    ipcRenderer.invoke(CHANNELS.RELOAD_ENGINE),

  openModelsFolder: (): Promise<void> =>
    ipcRenderer.invoke(CHANNELS.OPEN_MODELS_FOLDER),

  openModelDownload: (id: 'asr' | 'vad'): Promise<void> =>
    ipcRenderer.invoke(CHANNELS.OPEN_MODEL_DOWNLOAD, id),

  getUpdateStatus: (): Promise<UpdateStateSnapshot> =>
    ipcRenderer.invoke(CHANNELS.GET_UPDATE_STATUS),

  checkForUpdates: (): Promise<UpdateStateSnapshot> =>
    ipcRenderer.invoke(CHANNELS.CHECK_UPDATES),

  installUpdate: (): Promise<UpdateStateSnapshot> =>
    ipcRenderer.invoke(CHANNELS.INSTALL_UPDATE),

  getPlatformInfo: (): Promise<PlatformInfo> =>
    ipcRenderer.invoke(CHANNELS.GET_PLATFORM_INFO),

  requestAccessibility: (): Promise<boolean> =>
    ipcRenderer.invoke(CHANNELS.REQUEST_ACCESSIBILITY),

  toggleDictation: (): Promise<void> =>
    ipcRenderer.invoke(CHANNELS.TOGGLE_DICTATION),

  cancelDictation: (): Promise<void> =>
    ipcRenderer.invoke(CHANNELS.CANCEL_DICTATION),

  submitAudio: (
    dictationId: number,
    pcmBuffer: ArrayBuffer,
    durationMs: number,
  ): Promise<void> =>
    ipcRenderer.invoke(CHANNELS.SUBMIT_AUDIO, dictationId, pcmBuffer, durationMs),

  submitPreviewAudio: (dictationId: number, pcmBuffer: ArrayBuffer): Promise<void> =>
    ipcRenderer.invoke(CHANNELS.SUBMIT_PREVIEW_AUDIO, dictationId, pcmBuffer),

  /** The microphone stopped on its own: with an error, or null if it was just unplugged */
  captureEnded: (dictationId: number, error: string | null): Promise<void> =>
    ipcRenderer.invoke(CHANNELS.CAPTURE_ENDED, dictationId, error),

  /** Pauses the global shortcut so it can be typed into the recorder */
  setShortcutCapture: (active: boolean): Promise<void> =>
    ipcRenderer.invoke(CHANNELS.CAPTURE_SHORTCUT, active),

  onStatusChanged: (
    listener: (payload: DictationStatusPayload) => void,
  ): (() => void) => {
    const wrapped = (
      _event: Electron.IpcRendererEvent,
      payload: DictationStatusPayload,
    ) => listener(payload);
    ipcRenderer.on(CHANNELS.STATUS_CHANGED, wrapped);
    return () => ipcRenderer.removeListener(CHANNELS.STATUS_CHANGED, wrapped);
  },

  onCaptureCommand: (
    listener: (cmd: CaptureCommand) => void,
  ): (() => void) => {
    const wrapped = (
      _event: Electron.IpcRendererEvent,
      cmd: CaptureCommand,
    ) => listener(cmd);
    ipcRenderer.on(CHANNELS.COMMAND_CAPTURE, wrapped);
    return () => ipcRenderer.removeListener(CHANNELS.COMMAND_CAPTURE, wrapped);
  },

  onModelStatusChanged: (
    listener: (snapshot: ModelStatusSnapshot) => void,
  ): (() => void) => {
    const wrapped = (
      _event: Electron.IpcRendererEvent,
      snapshot: ModelStatusSnapshot,
    ) => listener(snapshot);
    ipcRenderer.on(CHANNELS.MODEL_STATUS_CHANGED, wrapped);
    return () =>
      ipcRenderer.removeListener(CHANNELS.MODEL_STATUS_CHANGED, wrapped);
  },

  onUpdateStatusChanged: (
    listener: (snapshot: UpdateStateSnapshot) => void,
  ): (() => void) => {
    const wrapped = (
      _event: Electron.IpcRendererEvent,
      snapshot: UpdateStateSnapshot,
    ) => listener(snapshot);
    ipcRenderer.on(CHANNELS.UPDATE_STATUS_CHANGED, wrapped);
    return () =>
      ipcRenderer.removeListener(CHANNELS.UPDATE_STATUS_CHANGED, wrapped);
  },

  onHistoryUpdated: (listener: (items: HistoryItem[]) => void): (() => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, items: HistoryItem[]) =>
      listener(items);
    ipcRenderer.on(CHANNELS.HISTORY_UPDATED, wrapped);
    return () =>
      ipcRenderer.removeListener(CHANNELS.HISTORY_UPDATED, wrapped);
  },

  onSettingsUpdated: (listener: (settings: AppSettings) => void): (() => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, settings: AppSettings) =>
      listener(settings);
    ipcRenderer.on(CHANNELS.SETTINGS_UPDATED, wrapped);
    return () =>
      ipcRenderer.removeListener(CHANNELS.SETTINGS_UPDATED, wrapped);
  },
};

contextBridge.exposeInMainWorld('dictadoApi', api);
