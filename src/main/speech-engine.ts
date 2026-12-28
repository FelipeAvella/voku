import fs from 'node:fs';
import path from 'node:path';
import type * as TranscribeCppModule from 'transcribe-cpp';

type TranscribeCpp = typeof TranscribeCppModule;

// Avoid TypeScript CommonJS transpiler turning dynamic import() into require()
const importEsm = new Function(
  'specifier',
  'return import(specifier);',
) as <T>(specifier: string) => Promise<T>;

/**
 * Inside packaged Electron apps (app.asar), native DLLs/dylibs cannot be loaded
 * from virtual asar paths. Point TRANSCRIBE_LIBRARY to the unpacked location
 * inside app.asar.unpacked before transcribe-cpp loads its native library.
 */
function ensureUnpackedTranscribeLibraryEnv(): void {
  if (process.env.TRANSCRIBE_LIBRARY) return;

  const libName =
    process.platform === 'darwin'
      ? 'libtranscribe.dylib'
      : process.platform === 'win32'
        ? 'transcribe.dll'
        : 'libtranscribe.so';

  const tuples: string[] = [];
  if (process.platform === 'darwin') {
    tuples.push(process.arch === 'arm64' ? 'darwin-arm64-metal' : 'darwin-x64-cpu');
  } else if (process.platform === 'win32' && process.arch === 'x64') {
    tuples.push('win32-x64-cuda', 'win32-x64-cpu-vulkan');
  } else if (process.platform === 'linux') {
    tuples.push(`linux-${process.arch}-cpu-vulkan`);
  }

  const resourcesPath =
    process.env.DICTADO_RESOURCES_PATH ||
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const candidateRoots: string[] = [];
  if (resourcesPath) {
    candidateRoots.push(
      path.join(resourcesPath, 'app.asar.unpacked', 'node_modules', '@transcribe-cpp'),
    );
  }
  if (__dirname.includes('app.asar')) {
    const unpackedDir = __dirname.replace('app.asar', 'app.asar.unpacked');
    candidateRoots.push(
      path.resolve(unpackedDir, '..', '..', 'node_modules', '@transcribe-cpp'),
    );
  }

  for (const root of candidateRoots) {
    for (const tuple of tuples) {
      const candidate = path.join(root, tuple, libName);
      if (fs.existsSync(candidate)) {
        process.env.TRANSCRIBE_LIBRARY = candidate;
        return;
      }
    }
  }
}

export interface EngineTranscribeOptions {
  language: string; // 'auto' or ISO code like 'es', 'en'
  useVad: boolean;
  vocabulary: string[];
}

export interface EngineTranscribeOutput {
  text: string;
  rawText: string;
  language: string;
  inferenceMs: number;
  speechSamples: number;
  hadSpeech: boolean;
}

const SAMPLE_RATE = 16000;
const SEGMENT_GAP_SAMPLES = Math.floor(SAMPLE_RATE * 0.08); // 80 ms silence between stitched VAD segments

export class SpeechEngine {
  private mod: TranscribeCpp | null = null;
  private asrModel: TranscribeCppModule.TranscribeModel | null = null;
  private asrSession: TranscribeCppModule.Session | null = null;
  private vadModel: TranscribeCppModule.TranscribeModel | null = null;
  private vadSession: TranscribeCppModule.VadSession | null = null;

  private loadedAsrPath: string | null = null;
  private loadedVadPath: string | null = null;
  private backendDescription = 'Sin cargar';
  private supportsVocabulary = false;

  private loadPromise: Promise<void> | null = null;
  private warmupAbort: AbortController | null = null;
  private previewAbort: AbortController | null = null;
  private finalInFlight = false;
  private runChain: Promise<unknown> = Promise.resolve();

  isLoaded(): boolean {
    return Boolean(this.asrModel && this.asrSession);
  }

  getBackendDescription(): string {
    return this.backendDescription;
  }

  async load(asrPath: string, vadPath: string | null): Promise<void> {
    if (
      this.asrModel &&
      this.asrSession &&
      this.loadedAsrPath === asrPath &&
      this.loadedVadPath === vadPath
    ) {
      return;
    }

    if (this.loadPromise) {
      await this.loadPromise;
      if (this.loadedAsrPath === asrPath && this.loadedVadPath === vadPath) {
        return;
      }
    }

    this.loadPromise = this.doLoad(asrPath, vadPath);
    try {
      await this.loadPromise;
    } finally {
      this.loadPromise = null;
    }
  }

  private async doLoad(asrPath: string, vadPath: string | null): Promise<void> {
    this.disposeModels();

    if (!this.mod) {
      ensureUnpackedTranscribeLibraryEnv();
      this.mod = await importEsm<TranscribeCpp>('transcribe-cpp');
    }

    const { TranscribeModel } = this.mod;

    // Load ASR (Vulkan/Metal with CPU fallback) and Silero VAD (CPU) concurrently
    const loadAsrPromise = (async () => {
      try {
        return await TranscribeModel.load(asrPath, { backend: 'auto' });
      } catch (gpuErr) {
        console.warn(
          '[SpeechEngine] Auto backend failed, falling back to CPU:',
          gpuErr,
        );
        return await TranscribeModel.load(asrPath, { backend: 'cpu' });
      }
    })();

    const loadVadPromise = vadPath
      ? TranscribeModel.load(vadPath, { backend: 'cpu' }).catch((vadErr) => {
          console.warn('[SpeechEngine] Silero VAD failed to load:', vadErr);
          return null;
        })
      : Promise.resolve(null);

    const [asr, vad] = await Promise.all([loadAsrPromise, loadVadPromise]);

    const asrSession = asr.createSession();
    const device = asr.device;
    this.asrModel = asr;
    this.asrSession = asrSession;
    this.loadedAsrPath = asrPath;
    this.supportsVocabulary = asr.supports('vocabulary');
    this.backendDescription = device
      ? `${device.description} (${asr.backend})`
      : asr.backend;

    if (vad) {
      this.vadModel = vad;
      this.vadSession = vad.createVadSession();
      this.loadedVadPath = vadPath;
    } else {
      this.vadModel = null;
      this.vadSession = null;
      this.loadedVadPath = null;
    }
  }

  /**
   * Warms up the Vulkan/Metal compute graph and Silero VAD with a tiny 0.25s clip
   * in the background while the user is still speaking, eliminating the ~1s cold
   * first-inference penalty. Cooperatively cancelled immediately if final
   * transcription starts early.
   */
  async warmup(): Promise<void> {
    if (!this.asrSession || this.finalInFlight) return;
    this.cancelWarmup();
    const controller = new AbortController();
    this.warmupAbort = controller;

    const dummy = new Float32Array(Math.floor(SAMPLE_RATE * 0.25));
    for (let i = 0; i < dummy.length; i++) {
      dummy[i] = Math.sin(i * 0.05) * 0.005;
    }

    try {
      await this.enqueue(async () => {
        if (controller.signal.aborted || this.finalInFlight || !this.asrSession) {
          return;
        }
        if (this.vadSession) {
          try {
            await this.vadSession.run(dummy, { signal: controller.signal });
          } catch {
            // ignore cancelled/failed warmup VAD
          }
        }
        if (controller.signal.aborted || this.finalInFlight || !this.asrSession) {
          return;
        }
        try {
          await this.asrSession.run(dummy, {
            timestamps: 'none',
            signal: controller.signal,
          });
        } catch {
          // ignore cancelled warmup ASR
        }
      });
    } finally {
      if (this.warmupAbort === controller) {
        this.warmupAbort = null;
      }
    }
  }

  cancelWarmup(): void {
    this.warmupAbort?.abort();
    this.warmupAbort = null;
  }

  async transcribeFinal(
    pcm16k: Float32Array,
    options: EngineTranscribeOptions,
  ): Promise<EngineTranscribeOutput> {
    if (!this.asrSession) {
      throw new Error('El modelo de voz aún no está cargado.');
    }

    // Cancel any running warmup or live preview so the final pass runs immediately
    this.cancelWarmup();
    this.cancelPreview();
    this.finalInFlight = true;

    const job = this.enqueue(async () => {
      try {
        return await this.executeTranscribe(pcm16k, options, undefined);
      } finally {
        this.finalInFlight = false;
      }
    });

    return job;
  }

  async transcribePreview(
    pcm16k: Float32Array,
    options: EngineTranscribeOptions,
  ): Promise<EngineTranscribeOutput | null> {
    if (!this.asrSession || this.finalInFlight) {
      return null;
    }

    // Abort previous preview if still running
    this.cancelPreview();
    const controller = new AbortController();
    this.previewAbort = controller;

    // Limit live preview window to the most recent 14 seconds to stay snappy
    const maxPreviewSamples = SAMPLE_RATE * 14;
    const slice =
      pcm16k.length > maxPreviewSamples
        ? pcm16k.subarray(pcm16k.length - maxPreviewSamples)
        : pcm16k;

    try {
      return await this.enqueue(async () => {
        if (controller.signal.aborted || this.finalInFlight) return null;
        return await this.executeTranscribe(
          slice,
          { ...options, useVad: false },
          controller.signal,
        );
      });
    } catch {
      return null;
    } finally {
      if (this.previewAbort === controller) {
        this.previewAbort = null;
      }
    }
  }

  cancelPreview(): void {
    this.previewAbort?.abort();
    this.previewAbort = null;
  }

  dispose(): void {
    this.cancelWarmup();
    this.cancelPreview();
    this.disposeModels();
  }

  private disposeModels(): void {
    try {
      this.asrSession?.dispose();
    } catch {
      // ignore
    }
    try {
      this.asrModel?.dispose();
    } catch {
      // ignore
    }
    try {
      this.vadSession?.dispose();
    } catch {
      // ignore
    }
    try {
      this.vadModel?.dispose();
    } catch {
      // ignore
    }
    this.asrSession = null;
    this.asrModel = null;
    this.vadSession = null;
    this.vadModel = null;
    this.loadedAsrPath = null;
    this.loadedVadPath = null;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.runChain.then(fn, fn);
    this.runChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async executeTranscribe(
    pcm16k: Float32Array,
    options: EngineTranscribeOptions,
    signal?: AbortSignal,
  ): Promise<EngineTranscribeOutput> {
    if (!this.asrSession) {
      throw new Error('Sesión de transcripción no inicializada.');
    }

    const t0 = performance.now();

    if (pcm16k.length < SAMPLE_RATE * 0.12) {
      return {
        text: '',
        rawText: '',
        language: '',
        inferenceMs: 0,
        speechSamples: 0,
        hadSpeech: false,
      };
    }

    // Quick RMS silence guard for dead-quiet mic buffers
    const peak = computePeak(pcm16k);
    if (peak < 0.0025) {
      return {
        text: '',
        rawText: '',
        language: '',
        inferenceMs: Math.round(performance.now() - t0),
        speechSamples: 0,
        hadSpeech: false,
      };
    }

    let inputForAsr = pcm16k;

    if (options.useVad && this.vadSession) {
      try {
        const vadRes = await this.vadSession.run(pcm16k, {
          threshold: 0.42,
          minSpeechMs: 160,
          minSilenceMs: 280,
          speechPadMs: 120,
          signal,
        });
        if (signal?.aborted) {
          return {
            text: '',
            rawText: '',
            language: '',
            inferenceMs: Math.round(performance.now() - t0),
            speechSamples: 0,
            hadSpeech: false,
          };
        }
        if (vadRes.segments.length === 0) {
          // If VAD found no speech at all, treat as silence to avoid hallucinations
          return {
            text: '',
            rawText: '',
            language: '',
            inferenceMs: Math.round(performance.now() - t0),
            speechSamples: 0,
            hadSpeech: false,
          };
        }
        inputForAsr = stitchVadSegments(pcm16k, vadRes.segments);
      } catch (vadErr) {
        console.warn('[SpeechEngine] VAD run failed, using full audio:', vadErr);
      }
    }

    const transcribeOpts: TranscribeCppModule.TranscribeOptions = {
      timestamps: 'none',
      signal,
    };

    if (options.language && options.language !== 'auto') {
      transcribeOpts.language = options.language;
    }

    if (this.supportsVocabulary && options.vocabulary.length > 0) {
      transcribeOpts.vocabulary = options.vocabulary.slice(0, 64);
    }

    const result = await this.runWithoutLoops(inputForAsr, transcribeOpts);
    const text = result.text.trim();
    const inferenceMs = Math.round(performance.now() - t0);

    return {
      text,
      rawText: result.rawText.trim(),
      language: result.language,
      inferenceMs,
      speechSamples: inputForAsr.length,
      hadSpeech: text.length > 0,
    };
  }

  /**
   * Audio cut in the middle of a word sometimes sends the model into a loop that writes
   * thousands of characters. A slightly different ending is usually enough to avoid it.
   */
  private async runWithoutLoops(
    pcm: Float32Array,
    options: TranscribeCppModule.TranscribeOptions,
  ): Promise<{ text: string; rawText: string; language: string }> {
    // Live previews are replaced a moment later, so they are not worth a second run
    const paddings = options.signal ? [0] : [0, 0.25, 0.7];
    const attempts: Array<{ text: string; rawText: string; language: string }> = [];
    for (const seconds of paddings) {
      let input = pcm;
      if (seconds > 0) {
        input = new Float32Array(pcm.length + Math.round(seconds * SAMPLE_RATE));
        input.set(pcm);
      }
      let interrupted = false;
      let result: TranscribeCppModule.TranscriptionResult;
      try {
        result = await this.asrSession!.run(input, options);
      } catch (err) {
        // The engine noticed the loop by itself; it hands over what it had so far
        const partial =
          err instanceof this.mod!.OutputTruncated ? err.partialResult : undefined;
        if (!partial) throw err;
        interrupted = true;
        result = partial;
      }
      if (!interrupted && !isRunaway(result.text, pcm.length) && !hasRepeatedPhrase(result.text)) {
        return result;
      }
      console.warn(`[SpeechEngine] Retrying a repetitive transcript (${result.text.length} characters)`);
      attempts.push(result);
    }
    // Every attempt repeats something. If its length is plausible, it was probably said that way
    const best =
      attempts.find(({ text }) => text && !isRunaway(text, pcm.length)) ?? attempts[attempts.length - 1];
    return { ...best, text: keepBeforeLoop(best.text, pcm.length) };
  }
}

/** Nobody speaks this fast: normal dictation is around 15 characters per second */
function maxPlausibleLength(samples: number): number {
  return Math.round((samples / SAMPLE_RATE) * 30) + 40;
}

export function isRunaway(text: string, samples: number): boolean {
  return text.length > maxPlausibleLength(samples);
}

/** The same one to four words, four or more times in a row ("10 mil 10 mil 10 mil 10 mil") */
export function hasRepeatedPhrase(text: string): boolean {
  const words = text.toLowerCase().split(/[\s,.;:!?¿¡…]+/).filter(Boolean);
  for (let size = 1; size <= 4; size++) {
    let matches = 0;
    for (let i = size; i < words.length; i++) {
      matches = words[i] === words[i - size] ? matches + 1 : 0;
      if (matches >= size * 3) return true;
    }
  }
  return false;
}

/** The loop never finishes a sentence, so the complete ones before it are the real dictation */
export function keepBeforeLoop(text: string, samples: number): string {
  if (!isRunaway(text, samples)) return text;
  const plausible = text.slice(0, maxPlausibleLength(samples));
  const sentences = /^[\s\S]*[.!?…](?=\s)/.exec(plausible);
  return sentences ? sentences[0] : plausible.replace(/\s+\S*$/, '');
}

function stitchVadSegments(
  pcm: Float32Array,
  segments: Array<{ startSample: number; endSample: number }>,
): Float32Array {
  let totalLength = 0;
  const clamped: Array<{ start: number; end: number }> = [];

  for (const seg of segments) {
    const start = Math.max(0, Math.min(pcm.length, seg.startSample));
    const end = Math.max(start, Math.min(pcm.length, seg.endSample));
    if (end > start) {
      if (clamped.length > 0) {
        totalLength += SEGMENT_GAP_SAMPLES;
      }
      totalLength += end - start;
      clamped.push({ start, end });
    }
  }

  if (clamped.length === 0) return pcm;

  const out = new Float32Array(totalLength);
  let offset = 0;
  for (let i = 0; i < clamped.length; i++) {
    const { start, end } = clamped[i];
    if (i > 0) {
      offset += SEGMENT_GAP_SAMPLES;
    }
    out.set(pcm.subarray(start, end), offset);
    offset += end - start;
  }
  return out;
}

function computePeak(pcm: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < pcm.length; i += 4) {
    const v = Math.abs(pcm[i]);
    if (v > peak) peak = v;
  }
  return peak;
}
