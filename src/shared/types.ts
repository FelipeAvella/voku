export type DictationPhase =
  | 'idle'
  | 'loading-model'
  | 'recording'
  | 'transcribing'
  | 'pasted'
  | 'error';

export type ActivationMode = 'toggle' | 'hold';

export type PasteMethod = 'ctrl-v' | 'shift-insert';

export interface CustomWordEntry {
  term: string;
  aliases: string[];
}

export interface HistoryItem {
  id: string;
  timestamp: number;
  text: string;
  durationMs: number;
  inferenceMs: number;
  language?: string;
  pasted: boolean;
}

/** From lightest to most demanding; the ids are saved in settings.json */
export type ModelQuality = 'cohere-2.0-nano' | 'Q8_0' | 'cohere-2.0';

export interface AppSettings {
  /** Electron Accelerator format, e.g. "Alt+H" (Alt+H on Win, Option+H on macOS) */
  shortcut: string;
  activationMode: ActivationMode;
  language: string; // 'auto' | 'es' | 'en' | ...
  microphoneDeviceId: string; // '' = system default
  useVad: boolean;
  removeFillerWords: boolean;
  preserveClipboard: boolean;
  autoPaste: boolean;
  pasteMethod: PasteMethod;
  playSounds: boolean;
  showPillWhenIdle: boolean;
  launchAtLogin: boolean;
  streamingPreview: boolean;
  customWords: CustomWordEntry[];
  modelQuality: ModelQuality;
  /**
   * Seconds of inactivity before terminating the speech worker and pill renderer
   * to release 100% of model RAM and GPU VRAM.
   * 0 = unload immediately after each dictation; -1 = keep always loaded.
   */
  idleUnloadSeconds: number;
  /** Base URL of the update feed (defaults to GitHub Releases) */
  updateServerUrl: string;
  /** Silently check once per session on startup */
  autoCheckUpdates: boolean;
}

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'error';

export interface UpdateStateSnapshot {
  phase: UpdatePhase;
  currentVersion: string;
  latestVersion: string | null;
  releasedAt: string | null;
  notes: string | null;
  serverUsed: string | null;
  downloadPercent: number;
  receivedBytes: number;
  totalBytes: number;
  error: string | null;
  lastCheckedAt: number | null;
  canSelfInstall: boolean;
}

export interface ModelFileStatus {
  id: 'asr' | 'vad';
  name: string;
  filename: string;
  path: string | null;
  source: 't3-shared' | 'local-cache' | 'missing';
  sizeBytes: number;
  downloadUrl: string;
  /** Missing because the file found is not the original, so it will be downloaded again */
  altered?: boolean;
}

export interface ModelOption {
  quality: ModelQuality;
  sizeBytes: number;
  installed: boolean;
}

export interface ModelStatusSnapshot {
  options: ModelOption[];
  ready: boolean;
  engineLoaded: boolean;
  loading: boolean;
  backend: string;
  asr: ModelFileStatus;
  vad: ModelFileStatus;
  downloadProgress: {
    active: boolean;
    fileId: 'asr' | 'vad' | null;
    filename: string;
    receivedBytes: number;
    totalBytes: number;
    percent: number;
  };
  error: string | null;
}

export interface DictationStatusPayload {
  phase: DictationPhase;
  message: string;
  partialText?: string;
  finalText?: string;
  inferenceMs?: number;
  shortcutLabel: string;
  error?: string;
}

export interface PlatformInfo {
  platform: 'win32' | 'darwin' | 'linux';
  arch: string;
  isPackaged: boolean;
  accessibilityTrusted: boolean;
  t3CustomWordsAvailable: boolean;
  recommendedModel: ModelQuality;
  /** Enough memory and processor for the largest model */
  canRunLargeModel: boolean;
  /** False when another app owns the shortcut, so pressing it does nothing */
  shortcutRegistered: boolean;
  /** Phase right now, for a window that opens mid-dictation */
  dictationPhase: DictationPhase;
  /** Name of the copy kept when settings.json could not be read at startup */
  damagedSettingsBackup: string | null;
}

export const DEFAULT_UPDATE_FEED_URL =
  'https://github.com/FelipeAvella/voku/releases/latest/download';

export const DEFAULT_CUSTOM_WORDS: CustomWordEntry[] = [
  {
    term: 'Voku',
    aliases: ['Goku', 'Boku', 'Boko', 'Voco', 'Foku'],
  },
  {
    term: 'Synkru',
    aliases: ['Syncru', 'Sincru'],
  },
  {
    term: 'T3 Code',
    aliases: ['Cheft Recode', 'Chief Recode', 'T 3 Code', 'Te tres code', 'T tres code'],
  },
];

export const DEFAULT_SETTINGS: AppSettings = {
  shortcut: 'Alt+H',
  activationMode: 'toggle',
  language: 'auto',
  microphoneDeviceId: '',
  useVad: true,
  removeFillerWords: true,
  preserveClipboard: true,
  autoPaste: true,
  pasteMethod: 'ctrl-v',
  playSounds: true,
  showPillWhenIdle: false,
  launchAtLogin: false,
  streamingPreview: true,
  customWords: DEFAULT_CUSTOM_WORDS,
  modelQuality: 'Q8_0',
  idleUnloadSeconds: 60,
  updateServerUrl: DEFAULT_UPDATE_FEED_URL,
  autoCheckUpdates: true,
};

export const IPC_CHANNELS = {
  // Renderer -> Main (invoke)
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
  // Main -> Renderer (send)
  STATUS_CHANGED: 'dictation:status-changed',
  COMMAND_CAPTURE: 'capture:command',
  MODEL_STATUS_CHANGED: 'models:status-changed',
  UPDATE_STATUS_CHANGED: 'updates:status-changed',
  HISTORY_UPDATED: 'history:updated',
  SETTINGS_UPDATED: 'settings:updated',
} as const;
