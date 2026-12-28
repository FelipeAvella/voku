import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface ResumableDownloadOptions {
  url: string;
  destPath: string;
  sizeBytes: number;
  sha256: string;
  /** First bytes of a valid file, to spot web pages served in its place */
  magic?: string;
  /** Tried in rotation, so a network stack blocked on this machine doesn't doom every attempt */
  fetchers: FetchLike[];
  signal: AbortSignal;
  onProgress?: (receivedBytes: number) => void;
  /** Waits between consecutive attempts that make no progress; its length bounds the retries */
  retryDelaysMs?: number[];
  stallTimeoutMs?: number;
}

const DEFAULT_RETRY_DELAYS_MS = [1_000, 3_000, 8_000, 20_000];
const DEFAULT_STALL_TIMEOUT_MS = 45_000;
const FREE_SPACE_MARGIN_BYTES = 50 * 1024 * 1024;
const LOCAL_DISK_ERRORS = new Set(['ENOSPC', 'EACCES', 'EPERM', 'EROFS', 'EDQUOT']);

/** Retrying cannot fix these (disk full, no write permission, corrupt twice in a row) */
class FatalDownloadError extends Error {}

/**
 * Downloads to `<destPath>.part`, resuming whatever is already there, and only
 * moves it to `destPath` once its size and SHA-256 match.
 */
export async function downloadResumable(options: ResumableDownloadOptions): Promise<void> {
  const { destPath, sizeBytes, signal } = options;
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const partPath = `${destPath}.part`;
  const filename = path.basename(destPath);

  let failuresWithoutProgress = 0;
  let furthestByte = getFileSize(partPath);
  let corruptDownloads = 0;

  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
      if (getFileSize(partPath) > sizeBytes) await fs.promises.rm(partPath, { force: true });

      if (getFileSize(partPath) < sizeBytes) {
        await assertFreeSpace(path.dirname(destPath), sizeBytes - getFileSize(partPath));
        await fetchRemaining(options, partPath, options.fetchers[attempt % options.fetchers.length]);
      }

      if ((await hashFile(partPath, signal)) !== options.sha256) {
        await fs.promises.rm(partPath, { force: true });
        corruptDownloads++;
        const message = `${filename} llegó dañado (SHA-256 no coincide).`;
        throw corruptDownloads > 1 ? new FatalDownloadError(message) : new Error(message);
      }

      await renameWithRetry(partPath, destPath);
      return;
    } catch (err) {
      signal.throwIfAborted();
      if (err instanceof FatalDownloadError) throw err;
      if (LOCAL_DISK_ERRORS.has(getErrorCode(err))) {
        throw new Error(describeDownloadError(err, filename), { cause: err });
      }

      const reached = getFileSize(partPath);
      if (reached > furthestByte) {
        furthestByte = reached;
        failuresWithoutProgress = 0;
      }
      if (failuresWithoutProgress >= delays.length) {
        throw new Error(describeDownloadError(err, filename), { cause: err });
      }
      await sleep(delays[failuresWithoutProgress], signal);
      failuresWithoutProgress++;
    }
  }
}

async function fetchRemaining(
  options: ResumableDownloadOptions,
  partPath: string,
  fetcher: FetchLike,
): Promise<void> {
  const { url, sizeBytes, signal, onProgress } = options;
  const magic = options.magic ?? 'GGUF';
  const attemptAbort = new AbortController();
  const attemptSignal = AbortSignal.any([signal, attemptAbort.signal]);
  // Raced against every network wait, in case a fetch implementation ignores the signal mid-body
  const aborted = new Promise<never>((_, reject) => {
    attemptSignal.addEventListener('abort', () => reject(attemptSignal.reason), { once: true });
  });
  aborted.catch(() => {});

  let stallTimer: NodeJS.Timeout | undefined;
  const armStallTimer = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(
      () => attemptAbort.abort(new Error('la conexión dejó de responder')),
      options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS,
    );
  };

  let file: fs.promises.FileHandle | null = null;
  try {
    armStallTimer();
    let received = getFileSize(partPath);
    const response = await Promise.race([
      fetcher(url, {
        redirect: 'follow',
        cache: 'no-store',
        signal: attemptSignal,
        headers: {
          'User-Agent': 'voku',
          ...(received > 0 ? { Range: `bytes=${received}-` } : {}),
        },
      }),
      aborted,
    ]);

    if (!response.ok || !response.body) {
      throw new Error(`el servidor respondió HTTP ${response.status}`);
    }

    const resumes =
      response.status === 206 &&
      (response.headers.get('content-range') ?? '').startsWith(`bytes ${received}-`);
    if (response.status === 206 && !resumes) {
      throw new Error('el servidor devolvió un fragmento distinto al pedido');
    }
    if (!resumes) received = 0;

    file = await fs.promises.open(partPath, resumes ? 'a' : 'w');
    const reader = response.body.getReader();
    const startsFile = received === 0;
    let header = Buffer.alloc(0);

    while (true) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      armStallTimer();

      // Captive portals and web filters answer 200 with an HTML page
      if (startsFile && header.length < magic.length) {
        header = Buffer.concat([header, value.subarray(0, magic.length - header.length)]);
        if (!magic.startsWith(header.toString('latin1'))) {
          await file.truncate(0);
          throw new Error('la red devolvió una página web en lugar del archivo');
        }
      }
      if (received + value.byteLength > sizeBytes) {
        await file.truncate(0);
        throw new Error('el archivo recibido es más grande de lo esperado');
      }

      await file.appendFile(value);
      received += value.byteLength;
      onProgress?.(received);
    }

    if (received < sizeBytes) throw new Error('la conexión se cortó antes de terminar');
  } finally {
    clearTimeout(stallTimer);
    await file?.close();
    // Releases the socket when we bailed out early; a no-op after a complete body
    attemptAbort.abort();
  }
}

export function describeDownloadError(err: unknown, filename: string): string {
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause : null;
  const code = getErrorCode(err);
  const detail = [err instanceof Error ? err.message : String(err), cause?.message, code]
    .filter((part, i, all) => part && all.indexOf(part) === i)
    .join(' / ');

  let hint = 'Revisa tu conexión y vuelve a intentarlo; la descarga continuará donde quedó.';
  if (code === 'ENOSPC' || code === 'EDQUOT') {
    hint = 'El disco está lleno. Libera espacio y vuelve a intentarlo.';
  } else if (LOCAL_DISK_ERRORS.has(code)) {
    hint = 'Windows, macOS o el antivirus no dejan escribir en la carpeta de destino.';
  } else if (/desviada/.test(detail)) {
    hint = 'Tu red está redirigiendo la descarga a otro sitio. Prueba con otra conexión.';
  } else if (/CERT|SSL|SELF_SIGNED|UNABLE_TO/i.test(detail)) {
    hint = 'Un antivirus o la red está interceptando la conexión segura.';
  } else if (/ENOTFOUND|EAI_AGAIN|NAME_NOT_RESOLVED|INTERNET_DISCONNECTED/i.test(detail)) {
    hint = 'No hay conexión a internet o la red bloquea la descarga.';
  }
  return `No se pudo descargar ${filename}. ${hint} (Detalle: ${detail})`;
}

function getErrorCode(err: unknown): string {
  const own = (err as NodeJS.ErrnoException | null)?.code;
  if (typeof own === 'string') return own;
  const nested = ((err as Error | null)?.cause as NodeJS.ErrnoException | undefined)?.code;
  return typeof nested === 'string' ? nested : '';
}

function getFileSize(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

async function assertFreeSpace(dir: string, neededBytes: number): Promise<void> {
  let freeBytes: number;
  try {
    const stats = await fs.promises.statfs(dir);
    freeBytes = stats.bavail * stats.bsize;
  } catch {
    return; // Unknown free space: let the write itself decide
  }
  if (freeBytes < neededBytes + FREE_SPACE_MARGIN_BYTES) {
    const toMb = (bytes: number) => Math.ceil(bytes / (1024 * 1024));
    throw new FatalDownloadError(
      `No hay espacio en el disco: faltan por descargar ${toMb(neededBytes)} MB y quedan ${toMb(freeBytes)} MB libres.`,
    );
  }
}

export async function hashFile(filePath: string, signal?: AbortSignal): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath, { signal, highWaterMark: 1 << 20 })) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

/** Windows antivirus often holds a freshly written file open for a moment */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.promises.rename(from, to);
      return;
    } catch (err) {
      if (attempt >= 10 || !['EPERM', 'EACCES', 'EBUSY'].includes(getErrorCode(err))) throw err;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
