import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ModelFileStatus, ModelOption, ModelQuality } from '../shared/types';
import { downloadResumable, FetchLike, hashFile } from './resumable-download';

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

export interface ModelSpec {
  name: string;
  filename: string;
  url: string;
  sizeBytes: number;
  sha256: string;
}

// URLs are pinned to a commit so the size and hash below can never drift from the file.
const PARAKEET_BASE =
  'https://huggingface.co/handy-computer/parakeet-ultra-gguf/resolve/a1539be1b849ea7463b88343e5277b373d0c4ea9';
const COHERE_BASE =
  'https://huggingface.co/handy-computer/cohere-transcribe-2.0-gguf/resolve/c5ee570b152bafdede71a08da15a10526d889209';
const SILERO_BASE =
  'https://huggingface.co/handy-computer/silero-vad-v6.2-gguf/resolve/a9b2d61c20ae4ddf3644edb34969e8185a485448';

const NANO_BASE =
  'https://huggingface.co/handy-computer/cohere-transcribe-2.0-nano-gguf/resolve/e964315c3683c5c767418452ccce0819f455ac11';

type ModelCatalog = Record<ModelQuality | 'VAD', ModelSpec> & {
  /** No longer offered: only used until the chosen model arrives, then deleted */
  retired?: ModelSpec;
};

const MODEL_CATALOG: ModelCatalog = {
  Q8_0: {
    name: 'Equilibrado (Parakeet Ultra)',
    filename: 'parakeet-ultra-Q8_0.gguf',
    url: `${PARAKEET_BASE}/parakeet-ultra-Q8_0.gguf`,
    sizeBytes: 740_363_168,
    sha256: '007a59761e9258779f189df396b50d12b83bb5b79e66df4b955c230d2f2a0a59',
  },
  // As accurate as Parakeet Ultra in Spanish and English, smaller and faster, but with fewer
  // languages and without custom vocabulary
  'cohere-2.0-nano': {
    name: 'Liviano (Cohere Transcribe 2.0 Nano)',
    filename: 'cohere-transcribe-2.0-nano-Q4_K_M.gguf',
    url: `${NANO_BASE}/cohere-transcribe-2.0-nano-Q4_K_M.gguf`,
    sizeBytes: 334_728_224,
    sha256: '96685bb54510d43e6cd7c729d02931a232466721cc4de3cec5d5d4f3438bcf81',
  },
  // More accurate than Parakeet Ultra, but slower, larger and without custom vocabulary
  'cohere-2.0': {
    name: 'Máxima precisión (Cohere Transcribe 2.0)',
    filename: 'cohere-transcribe-2.0-Q5_K_M.gguf',
    url: `${COHERE_BASE}/cohere-transcribe-2.0-Q5_K_M.gguf`,
    sizeBytes: 1_660_023_168,
    sha256: 'dc4636fdfaee6f073eedc9f596277571b0d8ae978d5cb350aea1b68f9b1d6c72',
  },
  // The light model up to 0.3.13
  retired: {
    name: 'Liviano anterior (Parakeet Ultra)',
    filename: 'parakeet-ultra-Q4_K_M.gguf',
    url: `${PARAKEET_BASE}/parakeet-ultra-Q4_K_M.gguf`,
    sizeBytes: 486_280_096,
    sha256: 'c69b7a5f9071a7afd8a1818ef7ae542c386c4b01ed0cac380c19a99947646bf9',
  },
  VAD: {
    name: 'Detector de voz (Silero VAD)',
    filename: 'silero-vad-v6.2-F32.gguf',
    url: `${SILERO_BASE}/silero-vad-v6.2-F32.gguf`,
    sizeBytes: 1_241_056,
    sha256: '0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6',
  },
};

export const MODEL_QUALITIES: ModelQuality[] = ['cohere-2.0-nano', 'Q8_0', 'cohere-2.0'];
/**
 * The retired one first: it is only here if it was in use, perhaps because Q8_0 is too much for
 * this computer. The largest one last for the same reason.
 */
const FALLBACK_ORDER = ['retired', 'Q8_0', 'cohere-2.0-nano', 'cohere-2.0'] as const;

const GIB = 1024 ** 3;

/** Judged by memory and processor, which are known before loading anything */
export function assessComputer(
  memoryBytes: number = os.totalmem(),
  threads: number = os.cpus().length,
): { recommendedModel: ModelQuality; canRunLargeModel: boolean } {
  // Systems report slightly less than the memory installed
  const modest = memoryBytes < 7 * GIB || threads < 4;
  return {
    recommendedModel: modest ? 'cohere-2.0-nano' : 'Q8_0',
    canRunLargeModel: memoryBytes >= 15 * GIB && threads >= 8,
  };
}

/** Changes whenever the file is written or replaced */
type FileFingerprint = string;
type VerifiedFiles = Record<string, { fingerprint: FileFingerprint; sha256: string }>;

export class ModelManager {
  private readonly localModelsDir: string;
  private readonly t3SharedModelsDir: string;
  private activeAbort: AbortController | null = null;
  /** Files whose contents were checked, kept on disk so each one is hashed only once */
  private readonly verifiedPath: string;
  private readonly verified: VerifiedFiles;
  /** Right size, wrong contents: never loaded */
  private readonly rejected = new Map<string, FileFingerprint>();

  constructor(
    userDataDir: string,
    private readonly fetchers: FetchLike[],
    homeDir: string = os.homedir(),
    private readonly catalog: ModelCatalog = MODEL_CATALOG,
  ) {
    this.localModelsDir = path.join(userDataDir, 'models');
    this.verifiedPath = path.join(this.localModelsDir, 'verified.json');
    this.verified = readVerified(this.verifiedPath);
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
    for (const spec of Object.values(this.catalog)) {
      if (this.resolveSingle('asr', spec).source === 'missing') continue;
      this.removeLocalFile(`${spec.filename}.part`);
    }
    if (this.catalog.retired) this.removeLocalFile(`${this.catalog.retired.filename}.part`);
  }

  private removeLocalFile(filename: string): void {
    try {
      fs.rmSync(path.join(this.localModelsDir, filename), { force: true });
    } catch {
      // On Windows it may still be loaded; the next load tries again
    }
  }

  getLocalModelsDir(): string {
    return this.localModelsDir;
  }

  resolveModels(quality: ModelQuality): ResolvedModelPaths {
    const asrSpec = this.catalog[quality] ?? this.catalog.Q8_0;
    const vadSpec = this.catalog.VAD;

    return {
      asr: this.resolveSingle('asr', asrSpec),
      vad: this.resolveSingle('vad', vadSpec),
    };
  }

  getOptions(): ModelOption[] {
    return MODEL_QUALITIES.map((quality) => ({
      quality,
      sizeBytes: this.catalog[quality].sizeBytes,
      installed: this.resolveModels(quality).asr.source !== 'missing',
    }));
  }

  /** Falls back to another installed model while the chosen one is still missing */
  resolveForLoading(quality: ModelQuality): ResolvedModelPaths {
    const chosen = this.resolveModels(quality);
    if (chosen.asr.source !== 'missing') return chosen;
    for (const other of FALLBACK_ORDER) {
      const spec = this.catalog[other];
      if (!spec) continue;
      const asr = this.resolveSingle('asr', spec);
      if (asr.source !== 'missing') return { ...chosen, asr };
    }
    return chosen;
  }

  /**
   * Like resolveForLoading, but only returns files with the exact contents published on
   * Hugging Face, however they got here: downloaded, copied by hand or shared by T3 Code.
   */
  async verifyForLoading(quality: ModelQuality): Promise<ResolvedModelPaths> {
    for (;;) {
      const resolved = this.resolveForLoading(quality);
      const checks = await Promise.all([resolved.asr, resolved.vad].map((file) => this.verify(file)));
      if (!checks.every(Boolean)) continue;
      const { retired } = this.catalog;
      if (retired && resolved.asr.path && resolved.asr.filename === this.catalog[quality].filename) {
        this.removeLocalFile(retired.filename);
      }
      return resolved;
    }
  }

  /** False if the file was just rejected, so that the caller looks for another one */
  private async verify(file: ModelFileStatus): Promise<boolean> {
    if (!file.path) return true;
    const spec = Object.values(this.catalog).find((item) => item.filename === file.filename);
    const before = getFingerprint(file.path);
    if (!spec || !before) return false;
    const known = this.verified[file.path];
    if (known?.fingerprint === before && known.sha256 === spec.sha256) return true;

    const sha256 = await hashFile(file.path).catch(() => null);
    if (getFingerprint(file.path) !== before) return false; // Replaced meanwhile: look again
    if (sha256 !== spec.sha256) {
      console.warn(`[Models] ${file.path} is not the original file; ignoring it.`);
      this.rejected.set(file.path, before);
      return false;
    }
    this.rememberVerified(file.path, before, sha256);
    return true;
  }

  private rememberVerified(filePath: string, fingerprint: FileFingerprint, sha256: string): void {
    this.verified[filePath] = { fingerprint, sha256 };
    try {
      fs.writeFileSync(this.verifiedPath, JSON.stringify(this.verified, null, 2));
    } catch (err) {
      console.warn('[Models] Could not save the verification record:', err);
    }
  }

  /** The complete file at this path, unless its contents turned out to be wrong */
  private getUsableSize(filePath: string, spec: ModelSpec): number | null {
    const size = getCompleteFileSize(filePath, spec.sizeBytes);
    if (size === null) return null;
    const rejected = this.rejected.get(filePath);
    return rejected && rejected === getFingerprint(filePath) ? null : size;
  }

  private resolveSingle(
    id: 'asr' | 'vad',
    spec: ModelSpec,
  ): ModelFileStatus {
    // 1. Check T3 Code's shared speech models first (read-only reuse, avoids duplicating 706 MB)
    const t3Path = path.join(this.t3SharedModelsDir, spec.filename);
    const t3Size = this.getUsableSize(t3Path, spec);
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
    const localSize = this.getUsableSize(localPath, spec);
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
      altered: this.rejected.has(t3Path) || this.rejected.has(localPath),
    };
  }

  cancelDownload(): void {
    this.activeAbort?.abort();
    this.activeAbort = null;
  }

  async ensureModelsDownloaded(
    quality: ModelQuality,
    onProgress?: (progress: DownloadProgress) => void,
  ): Promise<ResolvedModelPaths> {
    const resolved = this.resolveModels(quality);
    const missing: Array<{ id: 'asr' | 'vad'; spec: ModelSpec }> = [];
    if (resolved.vad.source === 'missing') missing.push({ id: 'vad', spec: this.catalog.VAD });
    if (resolved.asr.source === 'missing') {
      missing.push({ id: 'asr', spec: this.catalog[quality] ?? this.catalog.Q8_0 });
    }

    if (missing.length === 0) {
      return resolved;
    }

    const abortController = new AbortController();
    this.activeAbort = abortController;

    try {
      for (const { id, spec } of missing) {
        let lastEmit = 0;
        const destPath = path.join(this.localModelsDir, spec.filename);
        await downloadResumable({
          url: spec.url,
          destPath,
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
        this.rejected.delete(destPath);
        const fingerprint = getFingerprint(destPath);
        if (fingerprint) this.rememberVerified(destPath, fingerprint, spec.sha256);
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

/** ctime cannot be set back by whoever edits a file, unlike mtime */
function getFingerprint(filePath: string): FileFingerprint | null {
  try {
    const { size, mtimeMs, ctimeMs } = fs.statSync(filePath);
    return `${size}:${mtimeMs}:${ctimeMs}`;
  } catch {
    return null;
  }
}

function readVerified(filePath: string): VerifiedFiles {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as VerifiedFiles)
      : {};
  } catch {
    return {}; // Missing or damaged: the files are simply checked again
  }
}
