import {
  EngineTranscribeOptions,
  SpeechEngine,
} from './speech-engine';

interface WorkerRequest {
  id: number;
  type:
    | 'load'
    | 'warmup'
    | 'transcribeFinal'
    | 'transcribePreview'
    | 'cancelPreview'
    | 'shutdown';
  asrPath?: string;
  vadPath?: string | null;
  pcm?: Uint8Array;
  options?: EngineTranscribeOptions;
}

const parentPort = process.parentPort;
if (!parentPort) {
  throw new Error('speech-worker must run inside Electron utilityProcess');
}

const engine = new SpeechEngine();

parentPort.on('message', (event) => {
  void handleMessage(event.data as WorkerRequest);
});

async function handleMessage(msg: WorkerRequest): Promise<void> {
  if (!parentPort) return;

  try {
    if (msg.type === 'load') {
      await engine.load(msg.asrPath ?? '', msg.vadPath ?? null);
      parentPort.postMessage({
        id: msg.id,
        ok: true,
        result: {
          loaded: engine.isLoaded(),
          backend: engine.getBackendDescription(),
        },
      });
      return;
    }

    if (msg.type === 'warmup') {
      await engine.warmup();
      parentPort.postMessage({ id: msg.id, ok: true, result: null });
      return;
    }

    if (msg.type === 'transcribeFinal') {
      const f32 = toFloat32Array(msg.pcm);
      const result = await engine.transcribeFinal(
        f32,
        msg.options ?? { language: 'auto', useVad: true, vocabulary: [] },
      );
      parentPort.postMessage({ id: msg.id, ok: true, result });
      return;
    }

    if (msg.type === 'transcribePreview') {
      const f32 = toFloat32Array(msg.pcm);
      const result = await engine.transcribePreview(
        f32,
        msg.options ?? { language: 'auto', useVad: false, vocabulary: [] },
      );
      parentPort.postMessage({ id: msg.id, ok: true, result });
      return;
    }

    if (msg.type === 'cancelPreview') {
      engine.cancelWarmup();
      engine.cancelPreview();
      parentPort.postMessage({ id: msg.id, ok: true, result: null });
      return;
    }

    if (msg.type === 'shutdown') {
      engine.dispose();
      parentPort.postMessage({ id: msg.id, ok: true, result: null });
      process.exit(0);
    }
  } catch (err) {
    parentPort.postMessage({
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function toFloat32Array(raw: Uint8Array | Float32Array | ArrayBuffer | undefined): Float32Array {
  if (!raw) return new Float32Array(0);
  if (raw instanceof Float32Array) return raw;
  if (raw instanceof ArrayBuffer) return new Float32Array(raw);
  return new Float32Array(
    raw.buffer,
    raw.byteOffset,
    Math.floor(raw.byteLength / 4),
  );
}
