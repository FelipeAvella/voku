import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AppSettings,
  CustomWordEntry,
  DEFAULT_SETTINGS,
  DEFAULT_UPDATE_FEED_URL,
  HistoryItem,
} from '../shared/types';

const MAX_HISTORY_ITEMS = 100;

export class SettingsStore {
  private readonly dir: string;
  private readonly settingsPath: string;
  private readonly historyPath: string;
  private settings: AppSettings;
  private history: HistoryItem[];
  private migratedFromLegacy = false;

  constructor(userDataDir: string) {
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

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const next: AppSettings = {
      ...this.settings,
      ...patch,
      customWords: patch.customWords
        ? sanitizeCustomWords(patch.customWords)
        : this.settings.customWords,
    };
    this.settings = next;
    this.saveJson(this.settingsPath, this.settings);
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
    this.history = [];
    this.saveJson(this.historyPath, this.history);
    return [];
  }

  hasT3ClientSettings(): boolean {
    return fs.existsSync(getT3ClientSettingsPath());
  }

  importT3CustomWords(): { added: number; words: CustomWordEntry[] } {
    const t3Path = getT3ClientSettingsPath();
    if (!fs.existsSync(t3Path)) {
      return { added: 0, words: this.settings.customWords };
    }
    try {
      const raw = JSON.parse(fs.readFileSync(t3Path, 'utf8')) as {
        speechCustomWords?: CustomWordEntry[];
      };
      const imported = Array.isArray(raw.speechCustomWords)
        ? sanitizeCustomWords(raw.speechCustomWords)
        : [];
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
      return { added, words: merged };
    } catch {
      return { added: 0, words: this.settings.customWords };
    }
  }

  /**
   * Seamlessly migrates existing local preferences and history from earlier
   * prototype folder "dictado-local" on first launch of Voku.
   */
  private migrateLegacyIfNeeded(): void {
    if (fs.existsSync(this.settingsPath)) return;
    const appDataParent = path.dirname(this.dir);
    const legacyCandidates = ['Dictado Local', 'dictado-local'];
    let legacyDir: string | null = null;
    for (const folder of legacyCandidates) {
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
        ...structuredClone(DEFAULT_SETTINGS),
        ...parsed,
        // Point updates to GitHub Releases by default after migration
        updateServerUrl: DEFAULT_UPDATE_FEED_URL,
        customWords: Array.isArray(parsed.customWords)
          ? sanitizeCustomWords(parsed.customWords)
          : structuredClone(DEFAULT_SETTINGS.customWords),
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
      // Merge any custom words already configured in T3 Code on first launch
      const t3Words = readT3CustomWordsQuietly();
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
      this.saveJson(this.settingsPath, initial);
      return initial;
    }

    try {
      const parsed = JSON.parse(
        fs.readFileSync(this.settingsPath, 'utf8'),
      ) as Partial<AppSettings>;
      return {
        ...structuredClone(DEFAULT_SETTINGS),
        ...parsed,
        customWords: Array.isArray(parsed.customWords)
          ? sanitizeCustomWords(parsed.customWords)
          : structuredClone(DEFAULT_SETTINGS.customWords),
      };
    } catch {
      return structuredClone(DEFAULT_SETTINGS);
    }
  }

  private loadHistory(): HistoryItem[] {
    if (!fs.existsSync(this.historyPath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.historyPath, 'utf8'));
      return Array.isArray(parsed) ? (parsed as HistoryItem[]) : [];
    } catch {
      return [];
    }
  }

  private saveJson(filePath: string, data: unknown): void {
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  }
}

export function getT3ClientSettingsPath(): string {
  return path.join(os.homedir(), '.t3', 'userdata', 'client-settings.json');
}

function readT3CustomWordsQuietly(): CustomWordEntry[] {
  const t3Path = getT3ClientSettingsPath();
  if (!fs.existsSync(t3Path)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(t3Path, 'utf8')) as {
      speechCustomWords?: CustomWordEntry[];
    };
    return Array.isArray(raw.speechCustomWords)
      ? sanitizeCustomWords(raw.speechCustomWords)
      : [];
  } catch {
    return [];
  }
}

function sanitizeCustomWords(entries: CustomWordEntry[]): CustomWordEntry[] {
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
