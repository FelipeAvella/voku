import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppSettings, ModelFileStatus } from '../shared/types';
import { downloadResumable, FetchLike } from './resumable-download';

export interface ResolvedModelPaths {
  asr: ModelFileStatus;
  vad: ModelFileStatus;
}

export interface DownloadProgress {
  fileId: 'asr' | 'vad';
  filename: string;
  receivedBytes: number;
  totalBytes: number;
  percent: number;
}

interface ModelSpec {
  name: string;
  filename: string;
  url: string;
  sizeBytes: number;
  sha256: string;
}

// URLs are pinned to a commit so the size and hash below can never drift from the file.
const PARAKEET_BASE =
  'https://huggingface.co/handy-computer/parakeet-ultra-gguf/resolve/a1539be1b849ea7463b88343e5277b373d0c4ea9';
const SILERO_BASE =
  'https://huggingface.co/handy-computer/silero-vad-v6.2-gguf/resolve/a9b2d61c20ae4ddf3644edb34969e8185a485448';

const MODEL_CATALOG: Record<AppSettings['modelQuality'] | 'VAD', ModelSpec> = {
  Q8_0: {
    name: 'Parakeet Ultra 0.6B (Q8_0)',
    filename: 'parakeet-ultra-Q8_0.gguf',
    url: `${PARAKEET_BASE}/parakeet-ultra-Q8_0.gguf`,
    sizeBytes: 740_363_168,
    sha256: '007a59761e9258779f189df396b50d12b83bb5b79e66df4b955c230d2f2a0a59',
  },
  Q4_K_M: {
    name: 'Parakeet Ultra 0.6B (Q4_K_M)',
    filename: 'parakeet-ultra-Q4_K_M.gguf',
    url: `${PARAKEET_BASE}/parakeet-ultra-Q4_K_M.gguf`,
    sizeBytes: 486_280_096,
    sha256: 'c69b7a5f9071a7afd8a1818ef7ae542c386c4b01ed0cac380c19a99947646bf9',
  },
  VAD: {
    name: 'Silero VAD v6.2',
    filename: 'silero-vad-v6.2-F32.gguf',
    url: `${SILERO_BASE}/silero-vad-v6.2-F32.gguf`,
    sizeBytes: 1_241_056,
    sha256: '0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6',
  },
};

export class ModelManager {
  private readonly localModelsDir: string;
  private readonly t3SharedModelsDir: string;
  private activeAbort: AbortController | null = null;

  constructor(
    userDataDir: string,
    private readonly fetchers: FetchLike[] = [fetch],
    homeDir: string = os.homedir(),
  ) {
    this.localModelsDir = path.join(userDataDir, 'models');
    this.t3SharedModelsDir = path.join(
      homeDir,
      '.t3',
      'userdata',
      'speech',
      'models',
    );
    fs.mkdirSync(this.localModelsDir, { recursive: true });
    this.removeObsoletePartials();
  }

  /** Partials are kept to resume later, except when the model arrived another way */
  private removeObsoletePartials(): void {
    for (const spec of Object.values(MODEL_CATALOG)) {
      if (this.resolveSingle('asr', spec).source === 'missing') continue;
      try {
        fs.rmSync(path.join(this.localModelsDir, `${spec.filename}.part`), { force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }

  getLocalModelsDir(): string {
    return this.localModelsDir;
  }

  resolveModels(quality: AppSettings['modelQuality']): ResolvedModelPaths {
    const asrSpec = MODEL_CATALOG[quality] ?? MODEL_CATALOG.Q8_0;
    const vadSpec = MODEL_CATALOG.VAD;

    return {
      asr: this.resolveSingle('asr', asrSpec),
      vad: this.resolveSingle('vad', vadSpec),
    };
  }

  /** Falls back to the other installed quality while the chosen one is still missing */
  resolveForLoading(quality: AppSettings['modelQuality']): ResolvedModelPaths {
    const chosen = this.resolveModels(quality);
    if (chosen.asr.source !== 'missing') return chosen;
    const other = this.resolveModels(quality === 'Q8_0' ? 'Q4_K_M' : 'Q8_0');
    return other.asr.source === 'missing' ? chosen : other;
  }

  private resolveSingle(
    id: 'asr' | 'vad',
    spec: ModelSpec,
  ): ModelFileStatus {
    // 1. Check T3 Code's shared speech models first (read-only reuse, avoids duplicating 706 MB)
    const t3Path = path.join(this.t3SharedModelsDir, spec.filename);
    const t3Size = getCompleteFileSize(t3Path, spec.sizeBytes);
    if (t3Size !== null) {
      return {
        id,
        name: spec.name,
        filename: spec.filename,
        path: t3Path,
        source: 't3-shared',
        sizeBytes: t3Size,
        downloadUrl: spec.url,
      };
    }

    // 2. Check our own app cache directory
    const localPath = path.join(this.localModelsDir, spec.filename);
    const localSize = getCompleteFileSize(localPath, spec.sizeBytes);
    if (localSize !== null) {
      return {
        id,
        name: spec.name,
        filename: spec.filename,
        path: localPath,
        source: 'local-cache',
        sizeBytes: localSize,
        downloadUrl: spec.url,
      };
    }

    return {
      id,
      name: spec.name,
      filename: spec.filename,
      path: null,
      source: 'missing',
      sizeBytes: 0,
      downloadUrl: spec.url,
    };
  }

  cancelDownload(): void {
    this.activeAbort?.abort();
    this.activeAbort = null;
  }

  async ensureModelsDownloaded(
    quality: AppSettings['modelQuality'],
    onProgress?: (progress: DownloadProgress) => void,
  ): Promise<ResolvedModelPaths> {
    const resolved = this.resolveModels(quality);
    const missing: Array<{ id: 'asr' | 'vad'; spec: ModelSpec }> = [];
    if (resolved.vad.source === 'missing') missing.push({ id: 'vad', spec: MODEL_CATALOG.VAD });
    if (resolved.asr.source === 'missing') {
      missing.push({ id: 'asr', spec: MODEL_CATALOG[quality] ?? MODEL_CATALOG.Q8_0 });
    }

    if (missing.length === 0) {
      return resolved;
    }

    const abortController = new AbortController();
    this.activeAbort = abortController;

    try {
      for (const { id, spec } of missing) {
        let lastEmit = 0;
        await downloadResumable({
          url: spec.url,
          destPath: path.join(this.localModelsDir, spec.filename),
          sizeBytes: spec.sizeBytes,
          sha256: spec.sha256,
          fetchers: this.fetchers,
          signal: abortController.signal,
          onProgress: (receivedBytes) => {
            const now = Date.now();
            if (now - lastEmit <= 120 && receivedBytes !== spec.sizeBytes) return;
            lastEmit = now;
            onProgress?.({
              fileId: id,
              filename: spec.filename,
              receivedBytes,
              totalBytes: spec.sizeBytes,
              percent: Math.floor((receivedBytes / spec.sizeBytes) * 100),
            });
          },
        });
      }
      return this.resolveModels(quality);
    } finally {
      if (this.activeAbort === abortController) {
        this.activeAbort = null;
      }
    }
  }
}

/** Exact size, so a truncated copy counts as missing instead of failing to load */
function getCompleteFileSize(filePath: string, expectedBytes: number): number | null {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size === expectedBytes ? stat.size : null;
  } catch {
    return null;
  }
}
