import { utilityProcess, UtilityProcess } from 'electron';
import path from 'node:path';
import type {
  EngineTranscribeOptions,
  EngineTranscribeOutput,
} from './speech-engine';

interface WorkerResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

/** The worker was stopped on purpose, so this is not a failure to show */
export class EngineUnloadedError extends Error {}

/**
 * Manages the isolated speech inference utilityProcess so that when the app is
 * idle, terminating the worker returns 100% of model RAM, GGML buffers, and
 * Vulkan/Metal GPU VRAM back to the OS.
 */
export class SpeechWorkerClient {
  private worker: UtilityProcess | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingCall>();

  private loaded = false;
  private loadedAsrPath: string | null = null;
  private loadedVadPath: string | null = null;
  private backendDescription = 'En reposo (sin memoria en uso)';
  private loadPromise: Promise<void> | null = null;

  constructor(private readonly onCrash: () => void = () => undefined) {}

  isLoaded(): boolean {
    return Boolean(this.worker && this.loaded);
  }

  isRunning(): boolean {
    return Boolean(this.worker);
  }

  getBackendDescription(): string {
    return this.backendDescription;
  }

  async load(asrPath: string, vadPath: string | null): Promise<void> {
    if (
      this.worker &&
      this.loaded &&
      this.loadedAsrPath === asrPath &&
      this.loadedVadPath === vadPath
    ) {
      return;
    }

    if (this.loadPromise) {
      await this.loadPromise;
      if (
        this.worker &&
        this.loaded &&
        this.loadedAsrPath === asrPath &&
        this.loadedVadPath === vadPath
      ) {
        return;
      }
    }

    const load = this.doLoad(asrPath, vadPath);
    this.loadPromise = load;
    try {
      await load;
    } finally {
      if (this.loadPromise === load) this.loadPromise = null;
    }
  }

  private async doLoad(asrPath: string, vadPath: string | null): Promise<void> {
    if (!this.worker) {
      this.spawnWorker();
    }

    const res = (await this.call({
      type: 'load',
      asrPath,
      vadPath,
    })) as { loaded: boolean; backend: string };

    this.loaded = res.loaded;
    this.loadedAsrPath = asrPath;
    this.loadedVadPath = vadPath;
    this.backendDescription = res.backend || 'Parakeet Ultra';

    // Warm up Vulkan/Metal compute graphs asynchronously right away while the user
    // is still speaking (cancellable immediately if final transcription starts early).
    if (this.loaded && this.worker) {
      void this.call({ type: 'warmup' }).catch(() => undefined);
    }
  }

  async transcribeFinal(
    pcm16k: Float32Array,
    options: EngineTranscribeOptions,
  ): Promise<EngineTranscribeOutput> {
    if (!this.worker || !this.loaded) {
      throw new Error('El motor de voz no está cargado.');
    }
    const bytes = new Uint8Array(
      pcm16k.buffer,
      pcm16k.byteOffset,
      pcm16k.byteLength,
    );
    return (await this.call({
      type: 'transcribeFinal',
      pcm: bytes,
      options,
    })) as EngineTranscribeOutput;
  }

  async transcribePreview(
    pcm16k: Float32Array,
    options: EngineTranscribeOptions,
  ): Promise<EngineTranscribeOutput | null> {
    if (!this.worker || !this.loaded) return null;
    const bytes = new Uint8Array(
      pcm16k.buffer,
      pcm16k.byteOffset,
      pcm16k.byteLength,
    );
    try {
      return (await this.call({
        type: 'transcribePreview',
        pcm: bytes,
        options,
      })) as EngineTranscribeOutput | null;
    } catch {
      return null;
    }
  }

  cancelPreview(): void {
    if (!this.worker) return;
    void this.call({ type: 'cancelPreview' }).catch(() => undefined);
  }

  unload(): void {
    const proc = this.worker;
    this.worker = null;
    this.loaded = false;
    this.loadedAsrPath = null;
    this.loadedVadPath = null;
    this.loadPromise = null;
    this.backendDescription = 'En reposo (sin memoria en uso)';

    this.rejectPending(new EngineUnloadedError('Motor descargado por inactividad.'));

    if (proc) {
      try {
        proc.postMessage({ id: 0, type: 'shutdown' });
      } catch {
        // ignore
      }
      const killTimer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // ignore
        }
      }, 250);
      proc.once('exit', () => clearTimeout(killTimer));
    }
  }

  dispose(): void {
    this.unload();
  }

  private rejectPending(reason: Error): void {
    const calls = [...this.pending.values()];
    this.pending.clear();
    for (const call of calls) call.reject(reason);
  }

  private spawnWorker(): void {
    const workerScript = path.join(__dirname, 'speech-worker.js');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DICTADO_RESOURCES_PATH: process.resourcesPath ?? '',
    };

    const child = utilityProcess.fork(workerScript, [], {
      serviceName: 'voku-speech-worker',
      env,
    });

    child.on('message', (data: WorkerResponse) => {
      const pending = this.pending.get(data.id);
      if (!pending) return;
      this.pending.delete(data.id);
      if (data.ok) {
        pending.resolve(data.result);
      } else {
        pending.reject(new Error(data.error || 'Error en el motor de voz'));
      }
    });

    child.on('exit', () => {
      // An unloaded worker exits a moment later, when its replacement may already have calls
      if (this.worker !== child) return;
      this.worker = null;
      this.loaded = false;
      this.loadedAsrPath = null;
      this.loadedVadPath = null;
      this.backendDescription = 'En reposo (sin memoria en uso)';
      this.rejectPending(new Error('El proceso de voz finalizó inesperadamente.'));
      this.onCrash();
    });

    this.worker = child;
  }

  private call(payload: Record<string, unknown>): Promise<unknown> {
    const proc = this.worker;
    if (!proc) {
      return Promise.reject(new Error('Proceso de voz no iniciado.'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        proc.postMessage({ ...payload, id });
      } catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
}
