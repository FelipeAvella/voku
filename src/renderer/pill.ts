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

  /** The engine only looks at the last 14 s of a preview */
  const PREVIEW_SECONDS = 14;

  /** Everything one dictation opens, so closing it never touches a newer one */
  interface CaptureSession {
    dictationId: number;
    startMs: number;
    closed: boolean;
    /** Microphone open and audio flowing */
    capturing: boolean;
    stream: MediaStream | null;
    audioCtx: AudioContext | null;
    analyser: AnalyserNode | null;
    freqData: Uint8Array<ArrayBuffer>;
    sampleRate: number;
    chunks: Float32Array[];
    totalSamples: number;
    level: number;
    rollingPeak: number;
    timerInterval: number | null;
    previewInterval: number | null;
    lastPreviewSamples: number;
    previewBusy: boolean;
  }

  let session: CaptureSession | null = null;
  let workletBlobUrl: string | null = null;
  let currentPhase: DictationPhase = 'idle';

  // Waveform animation state (36 bold symmetric voice spectrum bars)
  const bars = new Float32Array(BAR_COUNT);
  const targets = new Float32Array(BAR_COUNT);
  let rafId: number | null = null;
  let wavePhase = 0;
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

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

  /** Joins the last `maxSamples` samples (all of them by default) */
  function mergeChunks(chunks: Float32Array[], total: number, maxSamples = total): Float32Array {
    const out = new Float32Array(Math.min(total, maxSamples));
    let end = out.length;
    for (let i = chunks.length - 1; i >= 0 && end > 0; i--) {
      const chunk = chunks[i];
      const part = chunk.length > end ? chunk.subarray(chunk.length - end) : chunk;
      end -= part.length;
      out.set(part, end);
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

  async function openMicrophone(deviceId: string | undefined): Promise<MediaStream> {
    const audio: MediaTrackConstraints = {
      channelCount: 1,
      echoCancellation: false,
      noiseSuppression: true,
      autoGainControl: true,
    };
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: { ...audio, deviceId: deviceId ? { exact: deviceId } : undefined },
        video: false,
      });
    } catch {
      // The chosen device may be gone: use the system default
      return await navigator.mediaDevices.getUserMedia({ audio, video: false });
    }
  }

  /** At 16 kHz the browser resamples with proper filtering */
  function createCaptureContext(): AudioContext {
    try {
      return new AudioContext({ sampleRate: TARGET_SAMPLE_RATE });
    } catch {
      return new AudioContext();
    }
  }

  async function startCapture(cmd: CaptureCommand): Promise<void> {
    closeSession(session);

    const s: CaptureSession = {
      dictationId: cmd.dictationId,
      startMs: performance.now(),
      closed: false,
      capturing: false,
      stream: null,
      audioCtx: null,
      analyser: null,
      freqData: new Uint8Array(0),
      sampleRate: TARGET_SAMPLE_RATE,
      chunks: [],
      totalSamples: 0,
      level: 0,
      rollingPeak: 0.04,
      timerInterval: null,
      previewInterval: null,
      lastPreviewSamples: 0,
      previewBusy: false,
    };
    session = s;
    previewTextEl.textContent = '';

    // Show immediate active wave & timer right away even before getUserMedia resolves
    timerLabelEl.textContent = '0:00';
    s.timerInterval = window.setInterval(() => {
      timerLabelEl.textContent = formatElapsed(performance.now() - s.startMs);
    }, 250);

    if (cmd.playSounds) {
      playChime('start');
    }

    startAnimation();

    try {
      await openCapture(s, cmd);
    } catch (err) {
      if (s.closed) return;
      closeSession(s);
      await window.dictadoApi.captureEnded(
        s.dictationId,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  async function openCapture(s: CaptureSession, cmd: CaptureCommand): Promise<void> {
    s.stream = await openMicrophone(cmd.deviceId);
    // Stopped or cancelled while the microphone was opening
    if (s.closed) {
      releaseAudio(s);
      return;
    }

    const audioCtx = createCaptureContext();
    s.audioCtx = audioCtx;
    s.sampleRate = audioCtx.sampleRate;
    if (!workletBlobUrl) {
      const blob = new Blob([WORKLET_CODE], { type: 'application/javascript' });
      workletBlobUrl = URL.createObjectURL(blob);
    }
    await audioCtx.audioWorklet.addModule(workletBlobUrl);
    if (s.closed) return;

    const sourceNode = audioCtx.createMediaStreamSource(s.stream);

    // Real-time FFT analyser for rich, expressive voice-band spectrum bars
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = s.sampleRate > 24000 ? 256 : 128;
    analyser.smoothingTimeConstant = 0.62;
    analyser.minDecibels = -82;
    analyser.maxDecibels = -18;
    s.freqData = new Uint8Array(analyser.frequencyBinCount);
    s.analyser = analyser;
    sourceNode.connect(analyser);

    const workletNode = new AudioWorkletNode(audioCtx, 'dictado-capture-processor');
    workletNode.port.onmessage = (event: MessageEvent<Float32Array>) => {
      if (s.closed) return;
      const raw = event.data;

      // Adaptive normalized RMS so normal speaking volume fills the big waveform vividly
      let sumSq = 0;
      for (let i = 0; i < raw.length; i += 2) {
        sumSq += raw[i] * raw[i];
      }
      const rms = Math.sqrt(sumSq / Math.max(1, raw.length / 2));
      // Same speed at any sample rate: the factors were tuned for 128 samples at 48 kHz
      const steps = (raw.length / s.sampleRate) * (48000 / 128);
      s.rollingPeak = Math.max(0.03, s.rollingPeak * Math.pow(0.992, steps), rms);
      const normalized = Math.min(1, Math.pow(rms / s.rollingPeak, 0.72) * 1.05);
      const keep = Math.pow(0.42, steps);
      s.level = s.level * keep + normalized * (1 - keep);

      s.chunks.push(raw);
      s.totalSamples += raw.length;
    };

    sourceNode.connect(workletNode);
    const zeroGain = audioCtx.createGain();
    zeroGain.gain.value = 0;
    workletNode.connect(zeroGain);
    zeroGain.connect(audioCtx.destination);

    s.stream.getAudioTracks()[0]?.addEventListener('ended', () => {
      if (!s.closed) void window.dictadoApi.captureEnded(s.dictationId, null);
    });

    s.capturing = true;

    if (cmd.streamingPreview) {
      s.previewInterval = window.setInterval(() => {
        void maybeSendPreview(s);
      }, 1500);
    }
  }

  async function maybeSendPreview(s: CaptureSession): Promise<void> {
    if (s.closed || s.previewBusy) return;
    if (s.totalSamples - s.lastPreviewSamples < s.sampleRate * 0.85) return;

    s.previewBusy = true;
    s.lastPreviewSamples = s.totalSamples;
    try {
      const tail = mergeChunks(s.chunks, s.totalSamples, s.sampleRate * PREVIEW_SECONDS);
      const pcm = resampleLinear(tail, s.sampleRate, TARGET_SAMPLE_RATE);
      await window.dictadoApi.submitPreviewAudio(s.dictationId, pcm.buffer as ArrayBuffer);
    } catch {
      // ignore transient preview error
    } finally {
      s.previewBusy = false;
    }
  }

  async function stopCapture(cmd: CaptureCommand): Promise<void> {
    const s = session;
    closeSession(s);
    if (!s?.capturing || s.dictationId !== cmd.dictationId) {
      await window.dictadoApi.submitAudio(cmd.dictationId, new ArrayBuffer(0), 0);
      return;
    }

    if (cmd.playSounds) {
      playChime('stop');
    }

    const pcm = resampleLinear(
      mergeChunks(s.chunks, s.totalSamples),
      s.sampleRate,
      TARGET_SAMPLE_RATE,
    );
    await window.dictadoApi.submitAudio(
      s.dictationId,
      pcm.buffer as ArrayBuffer,
      performance.now() - s.startMs,
    );
  }

  function cancelCapture(): void {
    closeSession(session);
    previewTextEl.textContent = '';
    timerLabelEl.textContent = '';
  }

  function closeSession(s: CaptureSession | null): void {
    if (!s || s.closed) return;
    s.closed = true;
    if (s.timerInterval !== null) clearInterval(s.timerInterval);
    if (s.previewInterval !== null) clearInterval(s.previewInterval);
    releaseAudio(s);
    if (session === s) session = null;
  }

  function releaseAudio(s: CaptureSession): void {
    for (const track of s.stream?.getTracks() ?? []) track.stop();
    void s.audioCtx?.close().catch(() => undefined);
    s.stream = null;
    s.audioCtx = null;
    s.analyser = null;
  }

  function startAnimation(): void {
    if (rafId !== null) return;
    const draw = () => {
      if (!ctx) return;
      const w = canvas.width;
      const h = canvas.height;
      ctx.clearRect(0, 0, w, h);

      if (!reducedMotion.matches) wavePhase += 0.12;
      const s = session;
      const barWidth = 10;
      const gap = (w - BAR_COUNT * barWidth) / (BAR_COUNT - 1);
      const center = (BAR_COUNT - 1) / 2;

      if (currentPhase === 'recording' && s?.analyser) {
        s.analyser.getByteFrequencyData(s.freqData);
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
          if (s?.analyser) {
            // Map the human voice band (375 Hz..6 kHz) symmetrically from center outward
            const hz = (2 + Math.floor(distNorm * 30)) * 187.5;
            const binIdx = Math.min(
              s.freqData.length - 1,
              Math.round(hz / (s.sampleRate / s.analyser.fftSize)),
            );
            const spec = Math.pow(s.freqData[binIdx] / 255, 0.8);
            const organic =
              0.76 +
              0.24 *
                Math.sin(wavePhase * 1.45 + i * 0.52) *
                Math.cos(wavePhase * 0.72 - i * 0.28);
            const combined = Math.max(spec * 1.25, s.level * 0.98) * organic;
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
      void startCapture(cmd);
    } else if (cmd.action === 'stop') {
      void stopCapture(cmd);
    } else if (cmd.action === 'cancel') {
      cancelCapture();
    }
  });

  startAnimation();
})();
