import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppSettings, ModelFileStatus } from '../shared/types';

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

const MODEL_CATALOG = {
  Q8_0: {
    name: 'Parakeet Ultra 0.6B (Q8_0)',
    filename: 'parakeet-ultra-Q8_0.gguf',
    url: 'https://huggingface.co/handy-computer/parakeet-ultra-gguf/resolve/main/parakeet-ultra-Q8_0.gguf',
    minValidBytes: 100 * 1024 * 1024,
  },
  Q4_K_M: {
    name: 'Parakeet Ultra 0.6B (Q4_K_M)',
    filename: 'parakeet-ultra-Q4_K_M.gguf',
    url: 'https://huggingface.co/handy-computer/parakeet-ultra-gguf/resolve/main/parakeet-ultra-Q4_K_M.gguf',
    minValidBytes: 100 * 1024 * 1024,
  },
  VAD: {
    name: 'Silero VAD v6.2',
    filename: 'silero-vad-v6.2-F32.gguf',
    url: 'https://huggingface.co/handy-computer/silero-vad-v6.2-gguf/resolve/main/silero-vad-v6.2-F32.gguf',
    minValidBytes: 200 * 1024,
  },
} as const;

export class ModelManager {
  private readonly localModelsDir: string;
  private readonly t3SharedModelsDir: string;
  private activeAbort: AbortController | null = null;

  constructor(userDataDir: string) {
    this.localModelsDir = path.join(userDataDir, 'models');
    this.t3SharedModelsDir = path.join(
      os.homedir(),
      '.t3',
      'userdata',
      'speech',
      'models',
    );
    fs.mkdirSync(this.localModelsDir, { recursive: true });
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

  private resolveSingle(
    id: 'asr' | 'vad',
    spec: {
      name: string;
      filename: string;
      url: string;
      minValidBytes: number;
    },
  ): ModelFileStatus {
    // 1. Check T3 Code's shared speech models first (read-only reuse, avoids duplicating 706 MB)
    const t3Path = path.join(this.t3SharedModelsDir, spec.filename);
    const t3Size = getValidFileSize(t3Path, spec.minValidBytes);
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
    const localSize = getValidFileSize(localPath, spec.minValidBytes);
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
    const missing: ModelFileStatus[] = [];
    if (resolved.vad.source === 'missing') missing.push(resolved.vad);
    if (resolved.asr.source === 'missing') missing.push(resolved.asr);

    if (missing.length === 0) {
      return resolved;
    }

    const abortController = new AbortController();
    this.activeAbort = abortController;

    try {
      for (const item of missing) {
        const destPath = path.join(this.localModelsDir, item.filename);
        await this.downloadFile(
          item.id,
          item.filename,
          item.downloadUrl,
          destPath,
          abortController.signal,
          onProgress,
        );
      }
      return this.resolveModels(quality);
    } finally {
      if (this.activeAbort === abortController) {
        this.activeAbort = null;
      }
    }
  }

  private async downloadFile(
    fileId: 'asr' | 'vad',
    filename: string,
    url: string,
    destPath: string,
    signal: AbortSignal,
    onProgress?: (progress: DownloadProgress) => void,
  ): Promise<void> {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const partPath = `${destPath}.part`;

    const response = await fetch(url, {
      redirect: 'follow',
      signal,
      headers: {
        'User-Agent': 'voku/0.3.0',
      },
    });

    if (!response.ok || !response.body) {
      throw new Error(
        `No se pudo descargar ${filename} (HTTP ${response.status} ${response.statusText})`,
      );
    }

    const totalBytes = Number(response.headers.get('content-length') ?? 0);
    let receivedBytes = 0;
    let lastEmit = 0;

    const writer = fs.createWriteStream(partPath);
    const reader = response.body.getReader();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          receivedBytes += value.byteLength;
          if (!writer.write(value)) {
            await new Promise<void>((resolve) => writer.once('drain', resolve));
          }
          const now = Date.now();
          if (onProgress && (now - lastEmit > 120 || receivedBytes === totalBytes)) {
            lastEmit = now;
            onProgress({
              fileId,
              filename,
              receivedBytes,
              totalBytes,
              percent:
                totalBytes > 0
                  ? Math.min(100, Math.round((receivedBytes / totalBytes) * 100))
                  : 0,
            });
          }
        }
      }

      await new Promise<void>((resolve, reject) => {
        writer.end(() => resolve());
        writer.on('error', reject);
      });

      // Verify GGUF magic header ("GGUF") before committing
      const magicBuf = Buffer.alloc(4);
      const fd = fs.openSync(partPath, 'r');
      try {
        fs.readSync(fd, magicBuf, 0, 4, 0);
      } finally {
        fs.closeSync(fd);
      }
      if (magicBuf.toString('ascii') !== 'GGUF') {
        throw new Error(`El archivo descargado ${filename} no tiene cabecera GGUF válida.`);
      }

      fs.renameSync(partPath, destPath);
      onProgress?.({
        fileId,
        filename,
        receivedBytes,
        totalBytes: totalBytes || receivedBytes,
        percent: 100,
      });
    } catch (err) {
      writer.destroy();
      try {
        if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
  }
}

function getValidFileSize(filePath: string, minBytes: number): number | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < minBytes) return null;
    return stat.size;
  } catch {
    return null;
  }
}
