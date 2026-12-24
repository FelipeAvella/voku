(() => {
  const TARGET_SAMPLE_RATE = 16000;
  const BAR_COUNT = 36;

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
  let analyserNode: AnalyserNode | null = null;
  let freqData: Uint8Array<ArrayBuffer> | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let workletBlobUrl: string | null = null;

  let isCapturing = false;
  let micReady = false;
  let captureStartMs = 0;
  let capturedChunks: Float32Array[] = [];
  let totalCapturedSamples = 0;
  let currentLevel = 0;
  let rollingPeak = 0.04;
  let currentPhase: DictationPhase = 'idle';

  let timerInterval: number | null = null;
  let previewInterval: number | null = null;
  let lastPreviewSampleCount = 0;
  let previewBusy = false;

  // Waveform animation state (36 bold symmetric voice spectrum bars)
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
    rollingPeak = 0.04;
    micReady = false;
    previewTextEl.textContent = '';

    // Show immediate active wave & timer right away even before getUserMedia resolves
    captureStartMs = performance.now();
    timerLabelEl.textContent = '0:00';
    timerInterval = window.setInterval(() => {
      timerLabelEl.textContent = formatElapsed(performance.now() - captureStartMs);
    }, 250);

    if (cmd.playSounds) {
      playChime('start');
    }

    startAnimation();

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

    // If user cancelled/stopped while getUserMedia was opening, clean up immediately
    if (currentPhase !== 'recording') {
      await teardownAudio();
      return;
    }

    audioCtx = new AudioContext();
    if (!workletBlobUrl) {
      const blob = new Blob([WORKLET_CODE], { type: 'application/javascript' });
      workletBlobUrl = URL.createObjectURL(blob);
    }

    await audioCtx.audioWorklet.addModule(workletBlobUrl);
    sourceNode = audioCtx.createMediaStreamSource(mediaStream);

    // Real-time FFT analyser for rich, expressive voice-band spectrum bars
    analyserNode = audioCtx.createAnalyser();
    analyserNode.fftSize = 256;
    analyserNode.smoothingTimeConstant = 0.62;
    analyserNode.minDecibels = -82;
    analyserNode.maxDecibels = -18;
    freqData = new Uint8Array(analyserNode.frequencyBinCount);
    sourceNode.connect(analyserNode);

    workletNode = new AudioWorkletNode(audioCtx, 'dictado-capture-processor');
    const nativeRate = audioCtx.sampleRate;

    workletNode.port.onmessage = (event: MessageEvent<Float32Array>) => {
      if (!isCapturing) return;
      const raw = event.data;

      // Adaptive normalized RMS so normal speaking volume fills the big waveform vividly
      let sumSq = 0;
      for (let i = 0; i < raw.length; i += 2) {
        sumSq += raw[i] * raw[i];
      }
      const rms = Math.sqrt(sumSq / Math.max(1, raw.length / 2));
      rollingPeak = Math.max(0.03, rollingPeak * 0.992, rms);
      const normalized = Math.min(1, Math.pow(rms / rollingPeak, 0.72) * 1.05);
      currentLevel = currentLevel * 0.42 + normalized * 0.58;

      const resampled = resampleLinear(raw, nativeRate, TARGET_SAMPLE_RATE);
      capturedChunks.push(resampled);
      totalCapturedSamples += resampled.length;
    };

    sourceNode.connect(workletNode);
    const zeroGain = audioCtx.createGain();
    zeroGain.gain.value = 0;
    workletNode.connect(zeroGain);
    zeroGain.connect(audioCtx.destination);

    isCapturing = true;
    micReady = true;

    if (cmd.streamingPreview) {
      previewInterval = window.setInterval(() => {
        void maybeSendPreview();
      }, 1500);
    }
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
    if (!isCapturing) {
      await teardownAudio();
      await window.dictadoApi.submitAudio(new Float32Array(0).buffer, 0);
      return;
    }
    isCapturing = false;
    micReady = false;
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
    micReady = false;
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
      analyserNode?.disconnect();
    } catch {
      // ignore
    }
    try {
      sourceNode?.disconnect();
    } catch {
      // ignore
    }
    workletNode = null;
    analyserNode = null;
    freqData = null;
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
      const barWidth = 10;
      const gap = (w - BAR_COUNT * barWidth) / (BAR_COUNT - 1);
      const center = (BAR_COUNT - 1) / 2;

      if (currentPhase === 'recording' && micReady && analyserNode && freqData) {
        analyserNode.getByteFrequencyData(freqData);
      }

      // Vertical Voku brand gradient: Ice Cyan tips -> Acoustic Jade core -> Deep Jade base
      const jadeGrad = ctx.createLinearGradient(0, 6, 0, h - 6);
      jadeGrad.addColorStop(0, '#67e8f9');
      jadeGrad.addColorStop(0.48, '#2dd4bf');
      jadeGrad.addColorStop(1, '#14b8a6');

      for (let i = 0; i < BAR_COUNT; i++) {
        const distNorm = Math.abs(i - center) / center; // 0 at center, 1 at edges
        const envelope = 0.36 + 0.64 * Math.cos(distNorm * Math.PI * 0.46);

        if (currentPhase === 'recording') {
          if (micReady && freqData) {
            // Map human voice bins (bins 2..36 ≈ 300Hz..6kHz) symmetrically from center outward
            const binIdx = Math.min(
              freqData.length - 1,
              2 + Math.floor(distNorm * 30),
            );
            const spec = Math.pow(freqData[binIdx] / 255, 0.8);
            const organic =
              0.76 +
              0.24 *
                Math.sin(wavePhase * 1.45 + i * 0.52) *
                Math.cos(wavePhase * 0.72 - i * 0.28);
            const combined = Math.max(spec * 1.25, currentLevel * 0.98) * organic;
            targets[i] = Math.min(1, Math.max(0.18, combined * envelope));
          } else {
            // Bold, unmistakable breathing wave from the very first frame on hotkey press
            const waveA = 0.5 + 0.5 * Math.sin(wavePhase * 1.3 - distNorm * 4.0);
            const waveB = 0.5 + 0.5 * Math.cos(wavePhase * 0.85 + i * 0.38);
            const readyPulse = 0.26 + 0.44 * (0.65 * waveA + 0.35 * waveB);
            targets[i] = Math.min(0.82, readyPulse * envelope);
          }
        } else if (currentPhase === 'transcribing' || currentPhase === 'loading-model') {
          const sweep =
            0.22 +
            0.6 * Math.pow(0.5 + 0.5 * Math.sin(wavePhase * 1.75 - i * 0.32), 2);
          targets[i] = sweep * envelope;
        } else if (currentPhase === 'pasted') {
          targets[i] = 0.18 + 0.24 * envelope;
        } else {
          targets[i] = 0.14;
        }

        bars[i] += (targets[i] - bars[i]) * 0.36;
        const barH = Math.max(12, bars[i] * (h - 10));
        const x = i * (barWidth + gap);
        const y = (h - barH) / 2;

        if (currentPhase === 'recording') {
          const intensity = bars[i];
          ctx.globalAlpha = 0.58 + 0.42 * intensity;
          ctx.fillStyle = jadeGrad;
          ctx.shadowColor = 'rgba(45, 212, 191, 0.36)';
          ctx.shadowBlur = intensity > 0.45 ? 10 : 0;
        } else if (currentPhase === 'transcribing') {
          ctx.globalAlpha = 0.92;
          ctx.fillStyle = '#67e8f9';
          ctx.shadowColor = 'rgba(103, 232, 249, 0.35)';
          ctx.shadowBlur = 8;
        } else if (currentPhase === 'loading-model') {
          ctx.globalAlpha = 0.9;
          ctx.fillStyle = '#f0b44c';
          ctx.shadowBlur = 0;
        } else if (currentPhase === 'pasted') {
          ctx.globalAlpha = 0.95;
          ctx.fillStyle = '#34d399';
          ctx.shadowBlur = 0;
        } else {
          ctx.globalAlpha = 0.65;
          ctx.fillStyle = '#5a6b78';
          ctx.shadowBlur = 0;
        }

        ctx.beginPath();
        ctx.roundRect(x, y, barWidth, barH, 5);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      ctx.shadowBlur = 0;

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
      if (!timerLabelEl.textContent) {
        timerLabelEl.textContent = '0:00';
      }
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

  // Expose a clean visual test hook ONLY if needed by headless UI checks
  startAnimation();
})();
