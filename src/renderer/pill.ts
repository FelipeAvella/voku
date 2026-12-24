(() => {
  const TARGET_SAMPLE_RATE = 16000;
  const BAR_COUNT = 22;

  const pillEl = document.getElementById('pill') as HTMLDivElement;
  const statusLabelEl = document.getElementById('statusLabel') as HTMLSpanElement;
  const timerLabelEl = document.getElementById('timerLabel') as HTMLSpanElement;
  const shortcutLabelEl = document.getElementById('shortcutLabel') as HTMLSpanElement;
  const previewTextEl = document.getElementById('previewText') as HTMLDivElement;
  const cancelBtn = document.getElementById('cancelBtn') as HTMLButtonElement;
  const canvas = document.getElementById('waveCanvas') as HTMLCanvasElement;
  const ctx = canvas.getContext('2d');

  // Audio capture state
  let audioCtx: AudioContext | null = null;
  let mediaStream: MediaStream | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let workletBlobUrl: string | null = null;

  let isCapturing = false;
  let captureStartMs = 0;
  let capturedChunks: Float32Array[] = [];
  let totalCapturedSamples = 0;
  let currentLevel = 0;
  let currentPhase: DictationPhase = 'idle';

  let timerInterval: number | null = null;
  let previewInterval: number | null = null;
  let lastPreviewSampleCount = 0;
  let previewBusy = false;

  // Waveform animation state
  const bars = new Float32Array(BAR_COUNT);
  const targets = new Float32Array(BAR_COUNT);
  let rafId: number | null = null;
  let wavePhase = 0;

  const WORKLET_CODE = `
    class DictadoCaptureProcessor extends AudioWorkletProcessor {
      process(inputs) {
        const input = inputs[0];
        if (input && input[0] && input[0].length > 0) {
          const copy = new Float32Array(input[0].length);
          copy.set(input[0]);
          this.port.postMessage(copy, [copy.buffer]);
        }
        return true;
      }
    }
    registerProcessor('dictado-capture-processor', DictadoCaptureProcessor);
  `;

  function resampleLinear(
    input: Float32Array,
    inRate: number,
    outRate: number,
  ): Float32Array {
    if (inRate === outRate || input.length === 0) return input;
    const ratio = inRate / outRate;
    const outLength = Math.max(1, Math.round(input.length / ratio));
    const output = new Float32Array(outLength);
    for (let i = 0; i < outLength; i++) {
      const srcIdx = i * ratio;
      const idx0 = Math.floor(srcIdx);
      const idx1 = Math.min(idx0 + 1, input.length - 1);
      const frac = srcIdx - idx0;
      output[i] = input[idx0] * (1 - frac) + input[idx1] * frac;
    }
    return output;
  }

  function mergeChunks(chunks: Float32Array[], totalLen: number): Float32Array {
    const out = new Float32Array(totalLen);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }

  function playChime(kind: 'start' | 'stop'): void {
    try {
      const toneCtx = new AudioContext();
      const now = toneCtx.currentTime;
      const osc = toneCtx.createOscillator();
      const gain = toneCtx.createGain();
      osc.type = 'sine';
      if (kind === 'start') {
        osc.frequency.setValueAtTime(520, now);
        osc.frequency.exponentialRampToValueAtTime(740, now + 0.085);
      } else {
        osc.frequency.setValueAtTime(660, now);
        osc.frequency.exponentialRampToValueAtTime(480, now + 0.075);
      }
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.09, now + 0.014);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.11);
      osc.connect(gain);
      gain.connect(toneCtx.destination);
      osc.start(now);
      osc.stop(now + 0.12);
      setTimeout(() => {
        void toneCtx.close().catch(() => undefined);
      }, 220);
    } catch {
      // Ignore audio playback errors
    }
  }

  function formatElapsed(ms: number): string {
    const sec = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${s.toString().padStart(2, '0')}`;
  }

  async function startCapture(cmd: CaptureCommand): Promise<void> {
    await teardownAudio();

    capturedChunks = [];
    totalCapturedSamples = 0;
    lastPreviewSampleCount = 0;
    previewBusy = false;
    currentLevel = 0;
    previewTextEl.textContent = '';

    const constraints: MediaStreamConstraints = {
      audio: {
        deviceId: cmd.deviceId ? { exact: cmd.deviceId } : undefined,
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    };

    try {
      mediaStream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch {
      // Fallback to default device if selected mic is disconnected
      mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: false,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
    }

    audioCtx = new AudioContext();
    if (!workletBlobUrl) {
      const blob = new Blob([WORKLET_CODE], { type: 'application/javascript' });
      workletBlobUrl = URL.createObjectURL(blob);
    }

    await audioCtx.audioWorklet.addModule(workletBlobUrl);
    sourceNode = audioCtx.createMediaStreamSource(mediaStream);
    workletNode = new AudioWorkletNode(audioCtx, 'dictado-capture-processor');

    const nativeRate = audioCtx.sampleRate;

    workletNode.port.onmessage = (event: MessageEvent<Float32Array>) => {
      if (!isCapturing) return;
      const raw = event.data;

      // Compute RMS level for responsive VU waveform
      let sumSq = 0;
      for (let i = 0; i < raw.length; i += 2) {
        sumSq += raw[i] * raw[i];
      }
      const rms = Math.sqrt(sumSq / Math.max(1, raw.length / 2));
      const scaled = Math.min(1, rms * 6.5);
      currentLevel = currentLevel * 0.55 + scaled * 0.45;

      const resampled = resampleLinear(raw, nativeRate, TARGET_SAMPLE_RATE);
      capturedChunks.push(resampled);
      totalCapturedSamples += resampled.length;
    };

    sourceNode.connect(workletNode);
    // Keep audio graph alive without audible feedback loop
    const zeroGain = audioCtx.createGain();
    zeroGain.gain.value = 0;
    workletNode.connect(zeroGain);
    zeroGain.connect(audioCtx.destination);

    isCapturing = true;
    captureStartMs = performance.now();

    if (cmd.playSounds) {
      playChime('start');
    }

    timerLabelEl.textContent = '0:00';
    timerInterval = window.setInterval(() => {
      timerLabelEl.textContent = formatElapsed(performance.now() - captureStartMs);
    }, 250);

    if (cmd.streamingPreview) {
      previewInterval = window.setInterval(() => {
        void maybeSendPreview();
      }, 1500);
    }

    startAnimation();
  }

  async function maybeSendPreview(): Promise<void> {
    if (!isCapturing || previewBusy) return;
    const minDeltaSamples = TARGET_SAMPLE_RATE * 0.85;
    if (totalCapturedSamples - lastPreviewSampleCount < minDeltaSamples) return;

    previewBusy = true;
    lastPreviewSampleCount = totalCapturedSamples;
    try {
      const merged = mergeChunks(capturedChunks, totalCapturedSamples);
      const copy = merged.slice();
      await window.dictadoApi.submitPreviewAudio(copy.buffer);
    } catch {
      // ignore transient preview error
    } finally {
      previewBusy = false;
    }
  }

  async function stopCapture(playStopSound: boolean): Promise<void> {
    if (!isCapturing) return;
    isCapturing = false;
    const durationMs = performance.now() - captureStartMs;

    const merged = mergeChunks(capturedChunks, totalCapturedSamples);
    capturedChunks = [];
    totalCapturedSamples = 0;

    await teardownAudio();

    if (playStopSound) {
      playChime('stop');
    }

    await window.dictadoApi.submitAudio(merged.buffer as ArrayBuffer, durationMs);
  }

  async function cancelCapture(): Promise<void> {
    isCapturing = false;
    capturedChunks = [];
    totalCapturedSamples = 0;
    previewTextEl.textContent = '';
    timerLabelEl.textContent = '';
    await teardownAudio();
  }

  async function teardownAudio(): Promise<void> {
    if (timerInterval !== null) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
    if (previewInterval !== null) {
      clearInterval(previewInterval);
      previewInterval = null;
    }
    try {
      workletNode?.disconnect();
    } catch {
      // ignore
    }
    try {
      sourceNode?.disconnect();
    } catch {
      // ignore
    }
    workletNode = null;
    sourceNode = null;

    if (mediaStream) {
      for (const track of mediaStream.getTracks()) {
        track.stop();
      }
      mediaStream = null;
    }

    if (audioCtx) {
      try {
        await audioCtx.close();
      } catch {
        // ignore
      }
      audioCtx = null;
    }
  }

  function startAnimation(): void {
    if (rafId !== null) return;
    const draw = () => {
      if (!ctx) return;
      const w = canvas.width;
      const h = canvas.height;
      ctx.clearRect(0, 0, w, h);

      wavePhase += 0.12;
      const barWidth = 4;
      const gap = (w - BAR_COUNT * barWidth) / (BAR_COUNT - 1);
      const center = (BAR_COUNT - 1) / 2;

      for (let i = 0; i < BAR_COUNT; i++) {
        const distFromCenter = Math.abs(i - center) / center;
        const envelope = Math.cos(distFromCenter * Math.PI * 0.48);

        if (currentPhase === 'recording') {
          const organic =
            0.55 +
            0.45 *
              Math.sin(wavePhase * 1.4 + i * 0.65) *
              Math.cos(wavePhase * 0.7 - i * 0.35);
          const energy = Math.max(0.08, currentLevel * 1.15);
          targets[i] = Math.min(1, Math.max(0.08, energy * envelope * (0.65 + 0.55 * organic)));
        } else if (currentPhase === 'transcribing' || currentPhase === 'loading-model') {
          const sweep = 0.2 + 0.45 * Math.pow(0.5 + 0.5 * Math.sin(wavePhase * 1.6 - i * 0.42), 2);
          targets[i] = sweep * envelope;
        } else if (currentPhase === 'pasted') {
          targets[i] = 0.16 * envelope + 0.08;
        } else {
          targets[i] = 0.08;
        }

        bars[i] += (targets[i] - bars[i]) * 0.28;
        const barH = Math.max(4, bars[i] * (h - 8));
        const x = i * (barWidth + gap);
        const y = (h - barH) / 2;

        if (currentPhase === 'recording') {
          ctx.fillStyle = '#e5484d';
        } else if (currentPhase === 'transcribing') {
          ctx.fillStyle = '#4c8bf5';
        } else if (currentPhase === 'loading-model') {
          ctx.fillStyle = '#e5a93c';
        } else if (currentPhase === 'pasted') {
          ctx.fillStyle = '#2ec4a6';
        } else {
          ctx.fillStyle = '#606b7d';
        }

        ctx.beginPath();
        ctx.roundRect(x, y, barWidth, barH, 2);
        ctx.fill();
      }

      if (
        currentPhase === 'recording' ||
        currentPhase === 'transcribing' ||
        currentPhase === 'loading-model'
      ) {
        rafId = requestAnimationFrame(draw);
      } else {
        rafId = null;
      }
    };
    rafId = requestAnimationFrame(draw);
  }

  cancelBtn.addEventListener('click', () => {
    void window.dictadoApi.cancelDictation();
  });

  window.dictadoApi.onStatusChanged((payload) => {
    currentPhase = payload.phase;
    pillEl.dataset.phase = payload.phase;
    statusLabelEl.textContent = payload.message;
    shortcutLabelEl.textContent = payload.shortcutLabel;

    if (payload.phase === 'recording') {
      cancelBtn.style.display = 'inline-flex';
      if (typeof payload.partialText === 'string') {
        previewTextEl.textContent = payload.partialText;
      }
      startAnimation();
    } else if (payload.phase === 'transcribing' || payload.phase === 'loading-model') {
      cancelBtn.style.display = 'none';
      startAnimation();
    } else if (payload.phase === 'pasted') {
      cancelBtn.style.display = 'none';
      timerLabelEl.textContent = '';
      if (payload.finalText) {
        previewTextEl.textContent = payload.finalText;
      }
      startAnimation();
    } else {
      cancelBtn.style.display = 'none';
      timerLabelEl.textContent = '';
      if (payload.error) {
        previewTextEl.textContent = payload.error;
      } else if (payload.phase === 'idle') {
        previewTextEl.textContent = '';
      }
      startAnimation();
    }
  });

  window.dictadoApi.onCaptureCommand((cmd) => {
    if (cmd.action === 'start') {
      void startCapture(cmd).catch((err) => {
        statusLabelEl.textContent = 'No se pudo abrir el micrófono';
        previewTextEl.textContent = err instanceof Error ? err.message : String(err);
        pillEl.dataset.phase = 'error';
      });
    } else if (cmd.action === 'stop') {
      void stopCapture(Boolean(cmd.playSounds));
    } else if (cmd.action === 'cancel') {
      void cancelCapture();
    }
  });

  // Render initial quiet baseline
  startAnimation();
})();
