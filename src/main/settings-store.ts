import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assessComputer, MODEL_QUALITIES } from './model-manager';
import {
  AppSettings,
  CustomWordEntry,
  DEFAULT_SETTINGS,
  DEFAULT_UPDATE_FEED_URL,
  HistoryItem,
} from '../shared/types';
import { isSecureUpdateUrl } from '../shared/update-url';

const MAX_HISTORY_ITEMS = 100;
const LEGACY_FOLDERS = ['Dictado Local', 'dictado-local'];

export class SettingsStore {
  private readonly dir: string;
  private readonly settingsPath: string;
  private readonly historyPath: string;
  private settings: AppSettings;
  private history: HistoryItem[];
  private migratedFromLegacy = false;
  private damagedBackup: string | null = null;

  constructor(
    userDataDir: string,
    private readonly t3SettingsPath: string = getT3ClientSettingsPath(),
  ) {
    this.dir = userDataDir;
    this.settingsPath = path.join(this.dir, 'settings.json');
    this.historyPath = path.join(this.dir, 'history.json');
    fs.mkdirSync(this.dir, { recursive: true });
    this.migrateLegacyIfNeeded();
    this.settings = this.loadSettings();
    this.history = this.loadHistory();
  }

  getSettings(): AppSettings {
    return structuredClone(this.settings);
  }

  wasMigratedFromLegacy(): boolean {
    return this.migratedFromLegacy;
  }

  /** Name of the copy kept when settings.json could not be read at startup */
  getDamagedBackup(): string | null {
    return this.damagedBackup;
  }

  /** Throws without changing anything if the file cannot be written */
  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const next = sanitizeSettings(patch, this.settings);
    this.saveJson(this.settingsPath, next);
    this.settings = next;
    return this.getSettings();
  }

  getHistory(): HistoryItem[] {
    return structuredClone(this.history);
  }

  addHistoryItem(item: HistoryItem): HistoryItem[] {
    this.history = [item, ...this.history].slice(0, MAX_HISTORY_ITEMS);
    this.saveJson(this.historyPath, this.history);
    return this.getHistory();
  }

  clearHistory(): HistoryItem[] {
    this.saveJson(this.historyPath, []);
    this.history = [];
    // Migration copied the history from these folders, so clearing must reach them too
    for (const folder of LEGACY_FOLDERS) {
      fs.rmSync(path.join(path.dirname(this.dir), folder, 'history.json'), { force: true });
    }
    // Damaged copies set aside and writes cut short hold dictations as well
    for (const name of fs.readdirSync(this.dir)) {
      if (/^history\.(damaged-\d+\.json|json\.\d+\.tmp)$/.test(name)) {
        fs.rmSync(path.join(this.dir, name), { force: true });
      }
    }
    return [];
  }

  hasT3ClientSettings(): boolean {
    return fs.existsSync(this.t3SettingsPath);
  }

  /** `added` is null when the words could not be imported */
  importT3CustomWords(): { added: number | null } {
    try {
      const imported = readT3CustomWords(this.t3SettingsPath);
      const existingMap = new Map(
        this.settings.customWords.map((w) => [w.term.toLowerCase(), w]),
      );
      let added = 0;
      for (const entry of imported) {
        const key = entry.term.toLowerCase();
        const prev = existingMap.get(key);
        if (!prev) {
          existingMap.set(key, entry);
          added++;
        } else {
          const mergedAliases = Array.from(
            new Set([...prev.aliases, ...entry.aliases]),
          );
          existingMap.set(key, { term: prev.term, aliases: mergedAliases });
        }
      }
      const merged = Array.from(existingMap.values());
      this.updateSettings({ customWords: merged });
      return { added };
    } catch (err) {
      console.warn('[Settings] Could not import T3 Code words:', err);
      return { added: null };
    }
  }

  /**
   * Seamlessly migrates existing local preferences and history from earlier
   * prototype folder "dictado-local" on first launch of Voku.
   */
  private migrateLegacyIfNeeded(): void {
    if (fs.existsSync(this.settingsPath)) return;
    const appDataParent = path.dirname(this.dir);
    let legacyDir: string | null = null;
    for (const folder of LEGACY_FOLDERS) {
      const candidate = path.join(appDataParent, folder);
      if (fs.existsSync(path.join(candidate, 'settings.json'))) {
        legacyDir = candidate;
        break;
      }
    }
    if (!legacyDir) return;
    const legacySettings = path.join(legacyDir, 'settings.json');

    try {
      const parsed = JSON.parse(
        fs.readFileSync(legacySettings, 'utf8'),
      ) as Partial<AppSettings>;
      const migrated: AppSettings = {
        ...sanitizeSettings(parsed, DEFAULT_SETTINGS),
        // Point updates to GitHub Releases by default after migration
        updateServerUrl: DEFAULT_UPDATE_FEED_URL,
      };
      this.saveJson(this.settingsPath, migrated);
      this.migratedFromLegacy = true;

      const legacyHistory = path.join(legacyDir, 'history.json');
      if (fs.existsSync(legacyHistory) && !fs.existsSync(this.historyPath)) {
        fs.copyFileSync(legacyHistory, this.historyPath);
      }
    } catch {
      // Ignore migration errors and start with fresh defaults
    }
  }

  private loadSettings(): AppSettings {
    if (!fs.existsSync(this.settingsPath)) {
      const initial = structuredClone(DEFAULT_SETTINGS);
      initial.modelQuality = assessComputer().recommendedModel;
      // Merge any custom words already configured in T3 Code on first launch
      const t3Words = readT3CustomWordsQuietly(this.t3SettingsPath);
      if (t3Words.length > 0) {
        const byKey = new Map(
          initial.customWords.map((w) => [w.term.toLowerCase(), w]),
        );
        for (const w of t3Words) {
          if (!byKey.has(w.term.toLowerCase())) {
            byKey.set(w.term.toLowerCase(), w);
          }
        }
        initial.customWords = Array.from(byKey.values());
      }
      try {
        this.saveJson(this.settingsPath, initial);
      } catch (err) {
        // Still usable with defaults; the next change will try to save again
        console.warn('[Settings] Could not write the initial settings:', err);
      }
      return initial;
    }

    try {
      return sanitizeSettings(readJson(this.settingsPath), DEFAULT_SETTINGS);
    } catch (err) {
      console.warn('[Settings] Unreadable settings.json, starting with defaults:', err);
      this.damagedBackup = setAsideDamagedFile(this.settingsPath);
      return structuredClone(DEFAULT_SETTINGS);
    }
  }

  private loadHistory(): HistoryItem[] {
    if (!fs.existsSync(this.historyPath)) return [];
    try {
      const parsed = readJson(this.historyPath);
      if (!Array.isArray(parsed)) throw new Error('history.json is not a list');
      return parsed.filter(isHistoryItem).map((item) => {
        // Older versions also stored the unprocessed transcript, which nothing used
        const { rawText: _unused, ...rest } = item as HistoryItem & { rawText?: string };
        return rest;
      });
    } catch (err) {
      console.warn('[Settings] Unreadable history.json, starting empty:', err);
      setAsideDamagedFile(this.historyPath);
      return [];
    }
  }

  private saveJson(filePath: string, data: unknown): void {
    const tmp = `${filePath}.${process.pid}.tmp`;
    try {
      const fd = fs.openSync(tmp, 'w', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(data, null, 2), 'utf8');
        // Otherwise a power cut can leave the renamed file empty
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      retryWhileLocked(() => fs.renameSync(tmp, filePath));
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }
}

export function getT3ClientSettingsPath(): string {
  return path.join(os.homedir(), '.t3', 'userdata', 'client-settings.json');
}

function readT3CustomWords(t3Path: string): CustomWordEntry[] {
  const raw = JSON.parse(fs.readFileSync(t3Path, 'utf8')) as {
    speechCustomWords?: unknown;
  };
  return Array.isArray(raw.speechCustomWords) ? sanitizeCustomWords(raw.speechCustomWords) : [];
}

function readT3CustomWordsQuietly(t3Path: string): CustomWordEntry[] {
  try {
    return readT3CustomWords(t3Path);
  } catch {
    return [];
  }
}

function readJson(filePath: string): unknown {
  return JSON.parse(retryWhileLocked(() => fs.readFileSync(filePath, 'utf8')));
}

/** Windows antivirus often holds a file for a moment; give up after ~250 ms */
function retryWhileLocked<T>(fn: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

/** Keeps the unreadable file next to the original so the next save cannot destroy it */
function setAsideDamagedFile(filePath: string): string | null {
  const { dir, name, ext } = path.parse(filePath);
  const backup = `${name}.damaged-${Date.now()}${ext}`;
  try {
    fs.renameSync(filePath, path.join(dir, backup));
    return backup;
  } catch (err) {
    console.warn(`[Settings] Could not set aside ${filePath}:`, err);
    return null;
  }
}

function isHistoryItem(value: unknown): value is HistoryItem {
  const item = value as Partial<HistoryItem> | null;
  return (
    typeof item === 'object' &&
    item !== null &&
    typeof item.text === 'string' &&
    typeof item.timestamp === 'number' &&
    typeof item.durationMs === 'number' &&
    typeof item.inferenceMs === 'number'
  );
}

/** Applies only known keys with valid values on top of `base` */
export function sanitizeSettings(raw: unknown, base: AppSettings): AppSettings {
  const next = structuredClone(base);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return next;
  const patch = raw as Record<string, unknown>;

  const booleans = [
    'useVad',
    'removeFillerWords',
    'preserveClipboard',
    'autoPaste',
    'playSounds',
    'showPillWhenIdle',
    'launchAtLogin',
    'streamingPreview',
    'autoCheckUpdates',
  ] as const;
  for (const key of booleans) {
    const value = patch[key];
    if (typeof value === 'boolean') next[key] = value;
  }

  if (typeof patch.shortcut === 'string' && patch.shortcut.trim()) {
    next.shortcut = patch.shortcut.trim();
  }
  if (patch.activationMode === 'toggle' || patch.activationMode === 'hold') {
    next.activationMode = patch.activationMode;
  }
  if (typeof patch.language === 'string' && /^(auto|[a-z]{2,3})$/.test(patch.language)) {
    next.language = patch.language;
  }
  if (typeof patch.microphoneDeviceId === 'string') {
    next.microphoneDeviceId = patch.microphoneDeviceId;
  }
  if (patch.pasteMethod === 'ctrl-v' || patch.pasteMethod === 'shift-insert') {
    next.pasteMethod = patch.pasteMethod;
  }
  // Up to 0.3.13 the light model was Parakeet Ultra Q4_K_M
  const savedQuality = patch.modelQuality === 'Q4_K_M' ? 'cohere-2.0-nano' : patch.modelQuality;
  const quality = MODEL_QUALITIES.find((known) => known === savedQuality);
  if (quality) {
    next.modelQuality = quality;
  }
  if (typeof patch.idleUnloadSeconds === 'number' && Number.isFinite(patch.idleUnloadSeconds)) {
    next.idleUnloadSeconds = Math.min(86_400, Math.max(-1, patch.idleUnloadSeconds));
  }
  if (typeof patch.updateServerUrl === 'string') {
    const url = patch.updateServerUrl.trim();
    if (!url) next.updateServerUrl = DEFAULT_UPDATE_FEED_URL;
    else if (isSecureUpdateUrl(url)) next.updateServerUrl = url;
  }
  if (Array.isArray(patch.customWords)) {
    next.customWords = sanitizeCustomWords(patch.customWords);
  }
  return next;
}

function sanitizeCustomWords(entries: Array<Partial<CustomWordEntry> | null>): CustomWordEntry[] {
  const result: CustomWordEntry[] = [];
  const seen = new Set<string>();
  for (const item of entries) {
    if (!item || typeof item.term !== 'string') continue;
    const term = item.term.trim();
    if (!term) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const aliases = Array.isArray(item.aliases)
      ? Array.from(
          new Set(
            item.aliases
              .filter((a): a is string => typeof a === 'string')
              .map((a) => a.trim())
              .filter((a) => a.length > 0 && a.toLowerCase() !== key),
          ),
        )
      : [];
    result.push({ term, aliases });
  }
  return result;
}
