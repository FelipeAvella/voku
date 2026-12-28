type DictationPhase =
  | 'idle'
  | 'loading-model'
  | 'recording'
  | 'transcribing'
  | 'pasted'
  | 'error';

type ActivationMode = 'toggle' | 'hold';
type PasteMethod = 'ctrl-v' | 'shift-insert';

interface CustomWordEntry {
  term: string;
  aliases: string[];
}

interface HistoryItem {
  id: string;
  timestamp: number;
  text: string;
  durationMs: number;
  inferenceMs: number;
  language?: string;
  pasted: boolean;
}

type ModelQuality = 'cohere-2.0-nano' | 'Q8_0' | 'cohere-2.0';

interface AppSettings {
  shortcut: string;
  activationMode: ActivationMode;
  language: string;
  microphoneDeviceId: string;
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
  idleUnloadSeconds: number;
  updateServerUrl: string;
  autoCheckUpdates: boolean;
}

type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'error';

interface UpdateStateSnapshot {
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

interface ModelFileStatus {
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

interface ModelStatusSnapshot {
  options: Array<{ quality: ModelQuality; sizeBytes: number; installed: boolean }>;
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

interface DictationStatusPayload {
  phase: DictationPhase;
  message: string;
  partialText?: string;
  finalText?: string;
  inferenceMs?: number;
  shortcutLabel: string;
  error?: string;
}

interface PlatformInfo {
  platform: 'win32' | 'darwin' | 'linux';
  arch: string;
  isPackaged: boolean;
  accessibilityTrusted: boolean;
  t3CustomWordsAvailable: boolean;
  recommendedModel: ModelQuality;
  canRunLargeModel: boolean;
  shortcutRegistered: boolean;
  dictationPhase: DictationPhase;
  damagedSettingsBackup: string | null;
}

interface CaptureCommand {
  action: 'start' | 'stop' | 'cancel';
  dictationId: number;
  deviceId?: string;
  playSounds?: boolean;
  streamingPreview?: boolean;
}

interface DictadoBridgeApi {
  getSettings(): Promise<AppSettings>;
  updateSettings(patch: Partial<AppSettings>): Promise<{
    settings: AppSettings;
    shortcutError?: string;
  }>;
  importT3Words(): Promise<{ added: number | null; settings: AppSettings }>;
  getHistory(): Promise<HistoryItem[]>;
  clearHistory(): Promise<HistoryItem[]>;
  copyHistoryItem(text: string): Promise<void>;
  getModelStatus(): Promise<ModelStatusSnapshot>;
  downloadModels(): Promise<ModelStatusSnapshot>;
  reloadEngine(): Promise<ModelStatusSnapshot>;
  openModelsFolder(): Promise<void>;
  openModelDownload(id: 'asr' | 'vad'): Promise<void>;
  getUpdateStatus(): Promise<UpdateStateSnapshot>;
  checkForUpdates(): Promise<UpdateStateSnapshot>;
  installUpdate(): Promise<UpdateStateSnapshot>;
  getPlatformInfo(): Promise<PlatformInfo>;
  requestAccessibility(): Promise<boolean>;
  toggleDictation(): Promise<void>;
  cancelDictation(): Promise<void>;
  submitAudio(dictationId: number, pcmBuffer: ArrayBuffer, durationMs: number): Promise<void>;
  submitPreviewAudio(dictationId: number, pcmBuffer: ArrayBuffer): Promise<void>;
  captureEnded(dictationId: number, error: string | null): Promise<void>;
  setShortcutCapture(active: boolean): Promise<void>;
  onStatusChanged(listener: (payload: DictationStatusPayload) => void): () => void;
  onCaptureCommand(listener: (cmd: CaptureCommand) => void): () => void;
  onModelStatusChanged(listener: (snapshot: ModelStatusSnapshot) => void): () => void;
  onUpdateStatusChanged(listener: (snapshot: UpdateStateSnapshot) => void): () => void;
  onHistoryUpdated(listener: (items: HistoryItem[]) => void): () => void;
  onSettingsUpdated(listener: (settings: AppSettings) => void): () => void;
}

interface Window {
  dictadoApi: DictadoBridgeApi;
  __selectTab?: (tabId: string) => void;
}
