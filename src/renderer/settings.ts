(() => {
  let settings: AppSettings | null = null;
  let platformInfo: PlatformInfo | null = null;
  let modelStatus: ModelStatusSnapshot | null = null;
  let updateStatus: UpdateStateSnapshot | null = null;
  let historyItems: HistoryItem[] = [];
  let accessibilityWatch: number | null = null;
  let isCapturingShortcut = false;
  let currentPhase: DictationPhase = 'idle';

  // Live mic meter state
  let meterStream: MediaStream | null = null;
  let meterCtx: AudioContext | null = null;
  let meterRaf: number | null = null;

  // Navigation
  const navButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('.nav-btn'),
  );
  const panels = Array.from(document.querySelectorAll<HTMLElement>('.panel'));

  function selectTab(tabId: string): void {
    for (const btn of navButtons) {
      btn.classList.toggle('is-active', btn.dataset.tab === tabId);
    }
    for (const panel of panels) {
      panel.classList.toggle('is-active', panel.id === `tab-${tabId}`);
    }
    if (tabId !== 'status') {
      stopMicMeter();
    }
  }

  window.__selectTab = selectTab;

  for (const btn of navButtons) {
    btn.addEventListener('click', () => {
      if (btn.dataset.tab) selectTab(btn.dataset.tab);
    });
  }

  // Element references
  const sidebarDot = document.getElementById('sidebarDot') as HTMLSpanElement;
  const sidebarStatusText = document.getElementById('sidebarStatusText') as HTMLSpanElement;
  const railBackend = document.getElementById('railBackend') as HTMLSpanElement;

  const macAccessBanner = document.getElementById('macAccessBanner') as HTMLDivElement;
  const grantAccessBtn = document.getElementById('grantAccessBtn') as HTMLButtonElement;
  const updateAvailableBanner = document.getElementById('updateAvailableBanner') as HTMLDivElement;
  const updateBannerText = document.getElementById('updateBannerText') as HTMLSpanElement;
  const bannerUpdateBtn = document.getElementById('bannerUpdateBtn') as HTMLButtonElement;
  const modelMissingBanner = document.getElementById('modelMissingBanner') as HTMLDivElement;
  const modelMissingText = document.getElementById('modelMissingText') as HTMLSpanElement;
  const bannerDownloadBtn = document.getElementById('bannerDownloadBtn') as HTMLButtonElement;

  const statusKeycaps = document.getElementById('statusKeycaps') as HTMLDivElement;
  const statusShortcutHint = document.getElementById('statusShortcutHint') as HTMLDivElement;
  const goShortcutBtn = document.getElementById('goShortcutBtn') as HTMLButtonElement;
  const micSelect = document.getElementById('micSelect') as HTMLSelectElement;
  const micTestBtn = document.getElementById('micTestBtn') as HTMLButtonElement;
  const micMeterFill = document.getElementById('micMeterFill') as HTMLDivElement;
  const quickDictateBtn = document.getElementById('quickDictateBtn') as HTMLButtonElement;
  const testTextarea = document.getElementById('testTextarea') as HTMLTextAreaElement;

  const shortcutRecorder = document.getElementById('shortcutRecorder') as HTMLDivElement;
  const recorderDisplay = document.getElementById('recorderDisplay') as HTMLDivElement;
  const recordShortcutBtn = document.getElementById('recordShortcutBtn') as HTMLButtonElement;
  const presetRow = document.getElementById('presetRow') as HTMLDivElement;
  const shortcutFeedback = document.getElementById('shortcutFeedback') as HTMLDivElement;

  const activationModeSelect = document.getElementById('activationModeSelect') as HTMLSelectElement;
  const languageSelect = document.getElementById('languageSelect') as HTMLSelectElement;
  const autoPasteToggle = document.getElementById('autoPasteToggle') as HTMLInputElement;
  const preserveClipboardToggle = document.getElementById('preserveClipboardToggle') as HTMLInputElement;
  const pasteMethodRow = document.getElementById('pasteMethodRow') as HTMLDivElement;
  const pasteMethodSelect = document.getElementById('pasteMethodSelect') as HTMLSelectElement;
  const useVadToggle = document.getElementById('useVadToggle') as HTMLInputElement;
  const streamingPreviewToggle = document.getElementById('streamingPreviewToggle') as HTMLInputElement;
  const playSoundsToggle = document.getElementById('playSoundsToggle') as HTMLInputElement;
  const launchAtLoginToggle = document.getElementById('launchAtLoginToggle') as HTMLInputElement;
  const statusLaunchAtLoginToggle = document.getElementById('statusLaunchAtLoginToggle') as HTMLInputElement;
  const statusLaunchAtLoginHint = document.getElementById('statusLaunchAtLoginHint') as HTMLDivElement;
  const launchAtLoginHint = document.getElementById('launchAtLoginHint') as HTMLDivElement;
  const statusIdleUnloadSelect = document.getElementById('statusIdleUnloadSelect') as HTMLSelectElement;
  const modelIdleUnloadSelect = document.getElementById('modelIdleUnloadSelect') as HTMLSelectElement;

  const removeFillersToggle = document.getElementById('removeFillersToggle') as HTMLInputElement;
  const importT3Btn = document.getElementById('importT3Btn') as HTMLButtonElement;
  const wordForm = document.getElementById('wordForm') as HTMLFormElement;
  const wordTermInput = document.getElementById('wordTermInput') as HTMLInputElement;
  const wordAliasesInput = document.getElementById('wordAliasesInput') as HTMLInputElement;
  const dictFeedback = document.getElementById('dictFeedback') as HTMLDivElement;
  const wordList = document.getElementById('wordList') as HTMLDivElement;

  const clearHistoryBtn = document.getElementById('clearHistoryBtn') as HTMLButtonElement;
  const historyList = document.getElementById('historyList') as HTMLDivElement;

  const modelBackendText = document.getElementById('modelBackendText') as HTMLDivElement;
  const reloadEngineBtn = document.getElementById('reloadEngineBtn') as HTMLButtonElement;
  const openModelsFolderBtn = document.getElementById('openModelsFolderBtn') as HTMLButtonElement;
  const modelQualitySelect = document.getElementById('modelQualitySelect') as HTMLSelectElement;
  const asrModelName = document.getElementById('asrModelName') as HTMLDivElement;
  const asrModelMeta = document.getElementById('asrModelMeta') as HTMLDivElement;
  const asrModelPath = document.getElementById('asrModelPath') as HTMLDivElement;
  const vadModelName = document.getElementById('vadModelName') as HTMLDivElement;
  const vadModelMeta = document.getElementById('vadModelMeta') as HTMLDivElement;
  const vadModelPath = document.getElementById('vadModelPath') as HTMLDivElement;
  const downloadLabel = document.getElementById('downloadLabel') as HTMLDivElement;
  const downloadModelsBtn = document.getElementById('downloadModelsBtn') as HTMLButtonElement;
  const manualDownloadRow = document.getElementById('manualDownloadRow') as HTMLDivElement;
  const manualAsrBtn = document.getElementById('manualAsrBtn') as HTMLButtonElement;
  const manualVadBtn = document.getElementById('manualVadBtn') as HTMLButtonElement;
  const manualFolderBtn = document.getElementById('manualFolderBtn') as HTMLButtonElement;
  const downloadProgressWrap = document.getElementById('downloadProgressWrap') as HTMLDivElement;
  const downloadProgressFill = document.getElementById('downloadProgressFill') as HTMLDivElement;

  const updateCurrentVersion = document.getElementById('updateCurrentVersion') as HTMLDivElement;
  const updateStatusText = document.getElementById('updateStatusText') as HTMLDivElement;
  const checkUpdatesBtn = document.getElementById('checkUpdatesBtn') as HTMLButtonElement;
  const installUpdateBtn = document.getElementById('installUpdateBtn') as HTMLButtonElement;
  const updateProgressRow = document.getElementById('updateProgressRow') as HTMLDivElement;
  const updateProgressLabel = document.getElementById('updateProgressLabel') as HTMLDivElement;
  const updateProgressFill = document.getElementById('updateProgressFill') as HTMLDivElement;
  const updateNotesRow = document.getElementById('updateNotesRow') as HTMLDivElement;
  const updateNotesText = document.getElementById('updateNotesText') as HTMLDivElement;
  const autoCheckUpdatesToggle = document.getElementById('autoCheckUpdatesToggle') as HTMLInputElement;
  const updateServerInput = document.getElementById('updateServerInput') as HTMLInputElement;
  const saveUpdateServerBtn = document.getElementById('saveUpdateServerBtn') as HTMLButtonElement;
  const updateServerFeedback = document.getElementById('updateServerFeedback') as HTMLDivElement;

  const SHORTCUT_PRESETS = [
    { accel: 'Alt+H', note: 'Recomendado' },
    { accel: 'Alt+Space', note: 'Espacio' },
    { accel: 'Alt+D', note: 'Dictado' },
    { accel: 'F8', note: '1 tecla' },
  ];

  function isMac(): boolean {
    return platformInfo?.platform === 'darwin';
  }

  function formatToken(token: string): string {
    const low = token.trim().toLowerCase();
    if (low === 'alt' || low === 'option') return isMac() ? '⌥ Option' : 'Alt';
    if (low === 'command' || low === 'cmd') return isMac() ? '⌘ Cmd' : 'Win';
    if (low === 'commandorcontrol') return isMac() ? '⌘ Cmd' : 'Ctrl';
    if (low === 'control' || low === 'ctrl') return isMac() ? '⌃ Ctrl' : 'Ctrl';
    if (low === 'shift') return isMac() ? '⇧ Shift' : 'Shift';
    if (low === 'space') return 'Espacio';
    return token.trim().toUpperCase();
  }

  function formatCompactShortcut(accel: string): string {
    return accel
      .split('+')
      .map((t) => {
        const low = t.trim().toLowerCase();
        if (low === 'alt' || low === 'option') return isMac() ? '⌥' : 'Alt';
        if (low === 'space') return 'Espacio';
        return t.trim().toUpperCase();
      })
      .join(' + ');
  }

  function renderKeycaps(container: HTMLElement, accelerator: string): void {
    container.innerHTML = '';
    const tokens = accelerator.split('+').filter(Boolean);
    tokens.forEach((tok, idx) => {
      if (idx > 0) {
        const plus = document.createElement('span');
        plus.className = 'keycap-plus';
        plus.textContent = '+';
        container.appendChild(plus);
      }
      const cap = document.createElement('kbd');
      cap.className = 'keycap';
      cap.textContent = formatToken(tok);
      container.appendChild(cap);
    });
  }

  function formatBytes(bytes: number): string {
    if (!bytes) return '0 MB';
    const mb = bytes / (1024 * 1024);
    return mb >= 100 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
  }

  function renderSettings(): void {
    if (!settings) return;

    renderKeycaps(statusKeycaps, settings.shortcut);
    if (!isCapturingShortcut) {
      renderKeycaps(recorderDisplay, settings.shortcut);
    }

    statusShortcutHint.textContent =
      settings.activationMode === 'hold'
        ? 'Mantén presionado el atajo mientras hablas y suelta para transcribir y pegar.'
        : 'Pulsa una vez para empezar a hablar y otra vez para transcribir y pegar.';

    activationModeSelect.value = settings.activationMode;
    languageSelect.value = settings.language;
    autoPasteToggle.checked = settings.autoPaste;
    preserveClipboardToggle.checked = settings.preserveClipboard;
    pasteMethodSelect.value = settings.pasteMethod;
    useVadToggle.checked = settings.useVad;
    streamingPreviewToggle.checked = settings.streamingPreview;
    playSoundsToggle.checked = settings.playSounds;
    launchAtLoginToggle.checked = settings.launchAtLogin;
    statusLaunchAtLoginToggle.checked = settings.launchAtLogin;
    const packaged = Boolean(platformInfo?.isPackaged);
    launchAtLoginToggle.disabled = !packaged;
    statusLaunchAtLoginToggle.disabled = !packaged;
    const loginText = packaged
      ? isMac()
        ? 'Abre Voku en la barra de menú al iniciar sesión en macOS.'
        : 'Abre Voku minimizado en la bandeja al iniciar sesión en Windows.'
      : 'Disponible al ejecutar el instalador / ejecutable empaquetado.';
    statusLaunchAtLoginHint.textContent = loginText;
    launchAtLoginHint.textContent = loginText;
    removeFillersToggle.checked = settings.removeFillerWords;
    modelQualitySelect.value = settings.modelQuality;
    const unloadVal = String(settings.idleUnloadSeconds ?? 60);
    statusIdleUnloadSelect.value = unloadVal;
    modelIdleUnloadSelect.value = unloadVal;
    autoCheckUpdatesToggle.checked = settings.autoCheckUpdates !== false;
    if (document.activeElement !== updateServerInput) {
      updateServerInput.value = settings.updateServerUrl || '';
    }

    if (micSelect.options.length > 0) {
      micSelect.value = settings.microphoneDeviceId || '';
    }

    pasteMethodRow.style.display = isMac() ? 'none' : 'flex';

    // Render shortcut presets
    presetRow.innerHTML = '';
    for (const preset of SHORTCUT_PRESETS) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'preset-chip';
      if (settings.shortcut.toLowerCase() === preset.accel.toLowerCase()) {
        chip.classList.add('is-selected');
      }
      chip.textContent = formatCompactShortcut(preset.accel);
      chip.title = preset.note;
      chip.addEventListener('click', () => {
        void saveShortcut(preset.accel);
      });
      presetRow.appendChild(chip);
    }

    renderDictionary();
  }

  function renderDictionary(): void {
    if (!settings) return;
    wordList.innerHTML = '';

    if (settings.customWords.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent =
        'Agrega nombres propios, servidores o herramientas para que Parakeet Ultra los escriba exactamente como quieres.';
      wordList.appendChild(empty);
      return;
    }

    for (const entry of settings.customWords) {
      const row = document.createElement('div');
      row.className = 'word-item';

      const left = document.createElement('div');
      const termEl = document.createElement('div');
      termEl.className = 'word-term';
      termEl.textContent = entry.term;
      left.appendChild(termEl);

      if (entry.aliases.length > 0) {
        const aliasEl = document.createElement('div');
        aliasEl.className = 'word-aliases';
        aliasEl.textContent = `Corrige: ${entry.aliases.join(', ')}`;
        left.appendChild(aliasEl);
      }

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-ghost btn-sm';
      delBtn.textContent = 'Quitar';
      delBtn.addEventListener('click', async () => {
        if (!settings) return;
        const nextWords = settings.customWords.filter(
          (w) => w.term.toLowerCase() !== entry.term.toLowerCase(),
        );
        const res = await window.dictadoApi.updateSettings({ customWords: nextWords });
        settings = res.settings;
        renderSettings();
      });

      row.appendChild(left);
      row.appendChild(delBtn);
      wordList.appendChild(row);
    }
  }

  function renderHistory(): void {
    historyList.innerHTML = '';

    if (historyItems.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent =
        'Aún no hay dictados guardados. Usa tu atajo en cualquier aplicación para ver tu historial aquí.';
      historyList.appendChild(empty);
      return;
    }

    for (const item of historyItems) {
      const row = document.createElement('div');
      row.className = 'history-item';

      const textEl = document.createElement('div');
      textEl.className = 'history-text';
      textEl.textContent = item.text;

      const meta = document.createElement('div');
      meta.className = 'history-meta';

      const timeStr = new Date(item.timestamp).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });
      const durSec = (item.durationMs / 1000).toFixed(1);
      const infoSpan = document.createElement('span');
      infoSpan.textContent = `${timeStr}  |  ${durSec} s de audio  |  ${item.inferenceMs} ms`;

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-ghost btn-sm';
      copyBtn.textContent = 'Copiar';
      copyBtn.addEventListener('click', async () => {
        await window.dictadoApi.copyHistoryItem(item.text);
        copyBtn.textContent = 'Copiado';
        setTimeout(() => {
          copyBtn.textContent = 'Copiar';
        }, 1200);
      });

      meta.appendChild(infoSpan);
      meta.appendChild(copyBtn);
      row.appendChild(textEl);
      row.appendChild(meta);
      historyList.appendChild(row);
    }
  }

  function sourceBadge(src: ModelFileStatus['source']): string {
    if (src === 't3-shared') return 'Compartido con T3 Code (sin duplicar espacio)';
    if (src === 'local-cache') return 'Descargado en caché local';
    return 'Falta descargar';
  }

  function renderModelStatus(): void {
    if (!modelStatus) return;

    if (currentPhase === 'recording') {
      sidebarDot.dataset.state = 'recording';
      sidebarStatusText.textContent = modelStatus.loading
        ? 'Escuchando (cargando…)'
        : 'Escuchando…';
    } else if (modelStatus.downloadProgress.active) {
      sidebarDot.dataset.state = 'loading';
      sidebarStatusText.textContent = `Descargando ${modelStatus.downloadProgress.percent}%`;
    } else if (modelStatus.loading) {
      sidebarDot.dataset.state = 'loading';
      sidebarStatusText.textContent = 'Cargando modelo…';
    } else if (modelStatus.engineLoaded) {
      sidebarDot.dataset.state = 'ready';
      sidebarStatusText.textContent = 'Parakeet activo';
    } else if (modelStatus.asr.source === 'missing') {
      sidebarDot.dataset.state = 'error';
      sidebarStatusText.textContent = 'Falta modelo';
    } else {
      sidebarDot.dataset.state = 'ready';
      sidebarStatusText.textContent = 'En reposo (0 MB)';
    }

    railBackend.textContent = modelStatus.engineLoaded
      ? modelStatus.backend
      : 'En reposo — carga al dictar';

    modelBackendText.textContent = modelStatus.engineLoaded
      ? `Activo en memoria: ${modelStatus.backend}`
      : modelStatus.loading
        ? 'Cargando pesos en memoria…'
        : modelStatus.error
          ? modelStatus.error
          : 'En reposo (0 MB de modelo y 0 MB de VRAM hasta que dictes)';

    reloadEngineBtn.textContent = modelStatus.engineLoaded
      ? 'Liberar memoria ahora'
      : 'Cargar ahora';
    reloadEngineBtn.disabled = modelStatus.loading || modelStatus.asr.source === 'missing';

    asrModelName.textContent = modelStatus.asr.name;
    asrModelMeta.textContent =
      modelStatus.asr.source === 'missing'
        ? 'Falta descargar desde HuggingFace'
        : `${sourceBadge(modelStatus.asr.source)} (${formatBytes(modelStatus.asr.sizeBytes)})`;
    asrModelPath.textContent = modelStatus.asr.path ?? '';

    vadModelName.textContent = modelStatus.vad.name;
    vadModelMeta.textContent =
      modelStatus.vad.source === 'missing'
        ? 'Falta descargar (1.2 MB)'
        : `${sourceBadge(modelStatus.vad.source)} (${formatBytes(modelStatus.vad.sizeBytes)})`;
    vadModelPath.textContent = modelStatus.vad.path ?? '';

    const missingAny =
      modelStatus.asr.source === 'missing' || modelStatus.vad.source === 'missing';

    modelMissingBanner.classList.toggle(
      'is-hidden',
      !(modelStatus.asr.source === 'missing' && !modelStatus.downloadProgress.active),
    );
    modelMissingText.textContent =
      modelStatus.error ?? 'Falta descargar Parakeet Ultra para comenzar a dictar.';

    manualDownloadRow.classList.toggle('is-hidden', !missingAny);
    manualAsrBtn.classList.toggle('is-hidden', modelStatus.asr.source !== 'missing');
    manualAsrBtn.textContent = `Descargar ${modelStatus.asr.filename}`;
    manualVadBtn.classList.toggle('is-hidden', modelStatus.vad.source !== 'missing');
    manualVadBtn.textContent = `Descargar ${modelStatus.vad.filename}`;

    downloadModelsBtn.disabled = modelStatus.downloadProgress.active || !missingAny;
    downloadModelsBtn.textContent = modelStatus.downloadProgress.active
      ? 'Descargando…'
      : missingAny
        ? 'Descargar modelos faltantes'
        : 'Modelos completos';

    if (modelStatus.downloadProgress.active) {
      const dp = modelStatus.downloadProgress;
      downloadLabel.textContent = !dp.filename
        ? 'Conectando con Hugging Face…'
        : dp.receivedBytes === dp.totalBytes
          ? `Comprobando ${dp.filename}…`
          : `Descargando ${dp.filename}: ${formatBytes(dp.receivedBytes)} / ${formatBytes(dp.totalBytes)} (${dp.percent}%)`;
      downloadProgressWrap.style.display = 'block';
      downloadProgressFill.style.width = `${dp.percent}%`;
    } else {
      downloadProgressWrap.style.display = 'none';
      downloadLabel.textContent = modelStatus.error
        ? modelStatus.error
        : missingAny
          ? 'Se guardarán en tu carpeta local de Voku.'
          : 'Parakeet Ultra y Silero VAD listos para usar sin conexión.';
    }
  }

  function renderUpdateStatus(): void {
    if (!updateStatus) return;
    const u = updateStatus;
    updateCurrentVersion.textContent = `Versión instalada: v${u.currentVersion}`;

    const isBusy =
      u.phase === 'checking' ||
      u.phase === 'downloading' ||
      u.phase === 'verifying' ||
      u.phase === 'installing';

    checkUpdatesBtn.disabled = isBusy;
    checkUpdatesBtn.textContent =
      u.phase === 'checking' ? 'Buscando…' : 'Buscar actualizaciones';

    const showInstall = u.phase === 'available';
    installUpdateBtn.style.display = showInstall ? 'inline-flex' : 'none';
    installUpdateBtn.disabled = isBusy || !u.canSelfInstall;
    installUpdateBtn.textContent = u.latestVersion
      ? `Actualizar a v${u.latestVersion}`
      : 'Descargar e instalar';

    updateAvailableBanner.classList.toggle('is-hidden', u.phase !== 'available');
    if (u.phase === 'available' && u.latestVersion) {
      updateBannerText.textContent = `Nueva versión v${u.latestVersion} disponible en GitHub Releases.`;
    }

    if (u.phase === 'checking') {
      updateStatusText.textContent = 'Consultando actualizaciones en GitHub Releases…';
    } else if (u.phase === 'up-to-date') {
      updateStatusText.textContent = `Estás al día (última versión publicada: v${u.latestVersion ?? u.currentVersion}).`;
    } else if (u.phase === 'available') {
      updateStatusText.textContent = u.canSelfInstall
        ? `Disponible v${u.latestVersion} (${formatBytes(u.totalBytes)}). Se descargará, verificará con SHA-256 y reiniciará sola.`
        : `Disponible v${u.latestVersion}. La instalación automática se activa en el ejecutable empaquetado.`;
    } else if (u.phase === 'downloading') {
      updateStatusText.textContent = `Descargando v${u.latestVersion}…`;
    } else if (u.phase === 'verifying') {
      updateStatusText.textContent = 'Verificando integridad SHA-256…';
    } else if (u.phase === 'installing') {
      updateStatusText.textContent = 'Aplicando actualización y reiniciando Voku…';
    } else if (u.phase === 'error') {
      updateStatusText.textContent = u.error || 'No se pudo comprobar actualizaciones.';
    } else {
      updateStatusText.textContent = 'Pulsa "Buscar actualizaciones" para consultar GitHub Releases.';
    }

    const showProgress =
      u.phase === 'downloading' || u.phase === 'verifying' || u.phase === 'installing';
    updateProgressRow.style.display = showProgress ? 'flex' : 'none';
    if (showProgress) {
      updateProgressLabel.textContent =
        u.phase === 'downloading'
          ? `${formatBytes(u.receivedBytes)} / ${formatBytes(u.totalBytes)} (${u.downloadPercent}%)`
          : u.phase === 'verifying'
            ? 'Verificando firma SHA-256…'
            : 'Reemplazando archivos y reiniciando…';
      updateProgressFill.style.width = `${u.downloadPercent}%`;
    }

    if (u.notes && (u.phase === 'available' || u.phase === 'up-to-date')) {
      updateNotesRow.style.display = 'flex';
      updateNotesText.textContent = u.notes;
    } else {
      updateNotesRow.style.display = 'none';
    }
  }

  async function populateMicrophones(): Promise<void> {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const inputs = devices.filter((d) => d.kind === 'audioinput');
      micSelect.innerHTML = '';

      const defOpt = document.createElement('option');
      defOpt.value = '';
      defOpt.textContent = 'Predeterminado del sistema';
      micSelect.appendChild(defOpt);

      for (const dev of inputs) {
        if (!dev.deviceId || dev.deviceId === 'default' || dev.deviceId === 'communications') {
          continue;
        }
        const opt = document.createElement('option');
        opt.value = dev.deviceId;
        opt.textContent = dev.label || `Micrófono (${dev.deviceId.slice(0, 8)})`;
        micSelect.appendChild(opt);
      }

      if (settings) {
        micSelect.value = settings.microphoneDeviceId || '';
      }
    } catch {
      // ignore enumeration errors
    }
  }

  function stopMicMeter(): void {
    if (meterRaf !== null) {
      cancelAnimationFrame(meterRaf);
      meterRaf = null;
    }
    if (meterStream) {
      for (const track of meterStream.getTracks()) track.stop();
      meterStream = null;
    }
    if (meterCtx) {
      void meterCtx.close().catch(() => undefined);
      meterCtx = null;
    }
    micMeterFill.style.width = '0%';
    micTestBtn.textContent = 'Probar micrófono';
  }

  async function toggleMicMeter(): Promise<void> {
    if (meterStream) {
      stopMicMeter();
      return;
    }

    try {
      const deviceId = settings?.microphoneDeviceId;
      meterStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: deviceId ? { exact: deviceId } : undefined,
        },
      });
      await populateMicrophones();

      meterCtx = new AudioContext();
      const src = meterCtx.createMediaStreamSource(meterStream);
      const analyser = meterCtx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);

      const data = new Float32Array(analyser.fftSize);
      micTestBtn.textContent = 'Detener prueba';

      const tick = () => {
        if (!meterStream) return;
        analyser.getFloatTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
        const rms = Math.sqrt(sum / data.length);
        const pct = Math.min(100, Math.round(rms * 420));
        micMeterFill.style.width = `${pct}%`;
        meterRaf = requestAnimationFrame(tick);
      };
      meterRaf = requestAnimationFrame(tick);
    } catch {
      stopMicMeter();
    }
  }

  async function saveShortcut(accel: string): Promise<void> {
    shortcutFeedback.textContent = '';
    shortcutFeedback.classList.remove('is-error');
    const res = await window.dictadoApi.updateSettings({ shortcut: accel });
    settings = res.settings;
    renderSettings();
    if (res.shortcutError) {
      shortcutFeedback.textContent = res.shortcutError;
      shortcutFeedback.classList.add('is-error');
    } else {
      shortcutFeedback.textContent = `Atajo guardado: ${formatCompactShortcut(settings.shortcut)}`;
    }
  }

  function mapKeyboardEventToAccelerator(ev: KeyboardEvent): string | null {
    const ignoredKeys = new Set(['Control', 'Alt', 'Shift', 'Meta', 'OS', 'Dead']);
    if (ignoredKeys.has(ev.key)) return null;

    const mods: string[] = [];
    if (ev.ctrlKey) mods.push('Control');
    if (ev.altKey) mods.push('Alt');
    if (ev.shiftKey) mods.push('Shift');
    if (ev.metaKey) mods.push('Command');

    let keyToken = '';
    if (ev.code === 'Space') {
      keyToken = 'Space';
    } else if (/^Key[A-Z]$/.test(ev.code)) {
      keyToken = ev.code.slice(3);
    } else if (/^Digit[0-9]$/.test(ev.code)) {
      keyToken = ev.code.slice(5);
    } else if (/^F([1-9]|1[0-2])$/.test(ev.code)) {
      keyToken = ev.code;
    } else {
      return null;
    }

    // Allow F1-F12 as 1-key shortcut; require at least one modifier for letters/Space
    if (mods.length === 0 && !/^F([1-9]|1[0-2])$/.test(keyToken)) {
      return null;
    }

    return [...mods, keyToken].join('+');
  }

  function startShortcutCapture(): void {
    isCapturingShortcut = true;
    shortcutRecorder.classList.add('is-capturing');
    recorderDisplay.innerHTML =
      '<span style="color: var(--ink-secondary); font-size: 12.5px;">Pulsa tu combinación (ej. Alt + H)… Esc para cancelar</span>';
    recordShortcutBtn.textContent = 'Escuchando…';
    shortcutFeedback.textContent = '';
  }

  function stopShortcutCapture(): void {
    isCapturingShortcut = false;
    shortcutRecorder.classList.remove('is-capturing');
    recordShortcutBtn.textContent = 'Grabar atajo';
    if (settings) renderKeycaps(recorderDisplay, settings.shortcut);
  }

  window.addEventListener('keydown', (ev) => {
    if (!isCapturingShortcut) return;
    ev.preventDefault();
    ev.stopPropagation();

    if (ev.key === 'Escape') {
      stopShortcutCapture();
      return;
    }

    const accel = mapKeyboardEventToAccelerator(ev);
    if (!accel) {
      shortcutFeedback.textContent =
        'Usa un modificador + una letra/Espacio (ej. Alt + H) o una tecla de función (F8).';
      shortcutFeedback.classList.add('is-error');
      return;
    }

    stopShortcutCapture();
    void saveShortcut(accel);
  });

  // Wire UI actions
  goShortcutBtn.addEventListener('click', () => selectTab('shortcut'));
  micTestBtn.addEventListener('click', () => void toggleMicMeter());

  micSelect.addEventListener('change', async () => {
    const res = await window.dictadoApi.updateSettings({
      microphoneDeviceId: micSelect.value,
    });
    settings = res.settings;
    if (meterStream) {
      stopMicMeter();
      void toggleMicMeter();
    }
  });

  quickDictateBtn.addEventListener('click', () => {
    testTextarea.focus();
    void window.dictadoApi.toggleDictation();
  });

  recordShortcutBtn.addEventListener('click', () => {
    if (isCapturingShortcut) stopShortcutCapture();
    else startShortcutCapture();
  });

  activationModeSelect.addEventListener('change', async () => {
    const res = await window.dictadoApi.updateSettings({
      activationMode: activationModeSelect.value as ActivationMode,
    });
    settings = res.settings;
    renderSettings();
  });

  languageSelect.addEventListener('change', async () => {
    const res = await window.dictadoApi.updateSettings({
      language: languageSelect.value,
    });
    settings = res.settings;
  });

  autoPasteToggle.addEventListener('change', async () => {
    const res = await window.dictadoApi.updateSettings({
      autoPaste: autoPasteToggle.checked,
    });
    settings = res.settings;
  });

  preserveClipboardToggle.addEventListener('change', async () => {
    const res = await window.dictadoApi.updateSettings({
      preserveClipboard: preserveClipboardToggle.checked,
    });
    settings = res.settings;
  });

  pasteMethodSelect.addEventListener('change', async () => {
    const res = await window.dictadoApi.updateSettings({
      pasteMethod: pasteMethodSelect.value as PasteMethod,
    });
    settings = res.settings;
  });

  useVadToggle.addEventListener('change', async () => {
    const res = await window.dictadoApi.updateSettings({
      useVad: useVadToggle.checked,
    });
    settings = res.settings;
  });

  streamingPreviewToggle.addEventListener('change', async () => {
    const res = await window.dictadoApi.updateSettings({
      streamingPreview: streamingPreviewToggle.checked,
    });
    settings = res.settings;
  });

  playSoundsToggle.addEventListener('change', async () => {
    const res = await window.dictadoApi.updateSettings({
      playSounds: playSoundsToggle.checked,
    });
    settings = res.settings;
  });

  const handleLaunchAtLoginChange = async (checked: boolean) => {
    const res = await window.dictadoApi.updateSettings({
      launchAtLogin: checked,
    });
    settings = res.settings;
    renderSettings();
  };

  launchAtLoginToggle.addEventListener('change', () => {
    void handleLaunchAtLoginChange(launchAtLoginToggle.checked);
  });

  statusLaunchAtLoginToggle.addEventListener('change', () => {
    void handleLaunchAtLoginChange(statusLaunchAtLoginToggle.checked);
  });

  const handleIdleUnloadChange = async (value: string) => {
    const seconds = Number(value);
    const res = await window.dictadoApi.updateSettings({
      idleUnloadSeconds: Number.isFinite(seconds) ? seconds : 60,
    });
    settings = res.settings;
    renderSettings();
  };

  statusIdleUnloadSelect.addEventListener('change', () => {
    void handleIdleUnloadChange(statusIdleUnloadSelect.value);
  });

  modelIdleUnloadSelect.addEventListener('change', () => {
    void handleIdleUnloadChange(modelIdleUnloadSelect.value);
  });

  window.addEventListener('beforeunload', () => {
    stopMicMeter();
  });

  removeFillersToggle.addEventListener('change', async () => {
    const res = await window.dictadoApi.updateSettings({
      removeFillerWords: removeFillersToggle.checked,
    });
    settings = res.settings;
  });

  wordForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!settings) return;
    const term = wordTermInput.value.trim();
    if (!term) return;
    const aliases = wordAliasesInput.value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const filtered = settings.customWords.filter(
      (w) => w.term.toLowerCase() !== term.toLowerCase(),
    );
    const nextWords: CustomWordEntry[] = [{ term, aliases }, ...filtered];
    const res = await window.dictadoApi.updateSettings({ customWords: nextWords });
    settings = res.settings;
    wordTermInput.value = '';
    wordAliasesInput.value = '';
    dictFeedback.textContent = `Agregado "${term}" al diccionario.`;
    renderSettings();
  });

  importT3Btn.addEventListener('click', async () => {
    const res = await window.dictadoApi.importT3Words();
    settings = res.settings;
    dictFeedback.textContent =
      res.added > 0
        ? `Importadas ${res.added} palabra(s) nueva(s) desde T3 Code.`
        : 'Todas tus palabras de T3 Code ya estaban en el diccionario.';
    renderSettings();
  });

  clearHistoryBtn.addEventListener('click', async () => {
    historyItems = await window.dictadoApi.clearHistory();
    renderHistory();
  });

  modelQualitySelect.addEventListener('change', async () => {
    const res = await window.dictadoApi.updateSettings({
      modelQuality: modelQualitySelect.value as 'Q8_0' | 'Q4_K_M',
    });
    settings = res.settings;
    modelStatus = await window.dictadoApi.getModelStatus();
    renderModelStatus();
  });

  downloadModelsBtn.addEventListener('click', async () => {
    modelStatus = await window.dictadoApi.downloadModels();
    renderModelStatus();
  });

  bannerDownloadBtn.addEventListener('click', async () => {
    selectTab('models');
    modelStatus = await window.dictadoApi.downloadModels();
    renderModelStatus();
  });

  reloadEngineBtn.addEventListener('click', async () => {
    reloadEngineBtn.disabled = true;
    try {
      modelStatus = await window.dictadoApi.reloadEngine();
      renderModelStatus();
    } finally {
      reloadEngineBtn.disabled = false;
    }
  });

  manualAsrBtn.addEventListener('click', () => {
    void window.dictadoApi.openModelDownload('asr');
  });

  manualVadBtn.addEventListener('click', () => {
    void window.dictadoApi.openModelDownload('vad');
  });

  manualFolderBtn.addEventListener('click', () => {
    void window.dictadoApi.openModelsFolder();
  });

  openModelsFolderBtn.addEventListener('click', () => {
    void window.dictadoApi.openModelsFolder();
  });

  grantAccessBtn.addEventListener('click', async () => {
    const trusted = await window.dictadoApi.requestAccessibility();
    macAccessBanner.classList.toggle('is-hidden', trusted);
    if (!trusted) watchAccessibilityGrant();
  });

  // The grant happens in System Settings, so poll until macOS reports it
  function watchAccessibilityGrant(): void {
    if (accessibilityWatch !== null) window.clearInterval(accessibilityWatch);
    const deadline = Date.now() + 5 * 60_000;
    accessibilityWatch = window.setInterval(async () => {
      const { accessibilityTrusted } = await window.dictadoApi.getPlatformInfo();
      if (accessibilityTrusted) macAccessBanner.classList.add('is-hidden');
      if ((accessibilityTrusted || Date.now() > deadline) && accessibilityWatch !== null) {
        window.clearInterval(accessibilityWatch);
        accessibilityWatch = null;
      }
    }, 1500);
  }

  bannerUpdateBtn.addEventListener('click', () => selectTab('updates'));

  checkUpdatesBtn.addEventListener('click', async () => {
    updateStatus = await window.dictadoApi.checkForUpdates();
    renderUpdateStatus();
  });

  installUpdateBtn.addEventListener('click', async () => {
    updateStatus = await window.dictadoApi.installUpdate();
    renderUpdateStatus();
  });

  autoCheckUpdatesToggle.addEventListener('change', async () => {
    const res = await window.dictadoApi.updateSettings({
      autoCheckUpdates: autoCheckUpdatesToggle.checked,
    });
    settings = res.settings;
  });

  saveUpdateServerBtn.addEventListener('click', async () => {
    const url = updateServerInput.value.trim();
    if (!url) return;
    const res = await window.dictadoApi.updateSettings({ updateServerUrl: url });
    settings = res.settings;
    updateServerFeedback.textContent = 'Servidor guardado. Comprobando…';
    updateStatus = await window.dictadoApi.checkForUpdates();
    renderUpdateStatus();
    updateServerFeedback.textContent =
      updateStatus.phase === 'error' ? '' : 'Conexión verificada.';
  });

  // Live IPC subscriptions
  window.dictadoApi.onStatusChanged((payload) => {
    currentPhase = payload.phase;
    if (payload.phase === 'recording') {
      quickDictateBtn.textContent = 'Detener y pegar';
      quickDictateBtn.classList.remove('btn-primary');
      quickDictateBtn.classList.add('btn-rec');
    } else if (payload.phase === 'transcribing') {
      quickDictateBtn.textContent = 'Transcribiendo…';
    } else {
      quickDictateBtn.textContent = 'Dictar ahora';
      quickDictateBtn.classList.remove('btn-rec');
      quickDictateBtn.classList.add('btn-primary');
    }
    renderModelStatus();
  });

  window.dictadoApi.onModelStatusChanged((snap) => {
    modelStatus = snap;
    renderModelStatus();
  });

  window.dictadoApi.onUpdateStatusChanged((snap) => {
    updateStatus = snap;
    renderUpdateStatus();
  });

  window.dictadoApi.onHistoryUpdated((items) => {
    historyItems = items;
    renderHistory();
  });

  window.dictadoApi.onSettingsUpdated((updated) => {
    settings = updated;
    renderSettings();
  });

  async function init(): Promise<void> {
    const [pInfo, loadedSettings, loadedModels, loadedHistory, loadedUpdates] =
      await Promise.all([
        window.dictadoApi.getPlatformInfo(),
        window.dictadoApi.getSettings(),
        window.dictadoApi.getModelStatus(),
        window.dictadoApi.getHistory(),
        window.dictadoApi.getUpdateStatus(),
      ]);

    platformInfo = pInfo;
    settings = loadedSettings;
    modelStatus = loadedModels;
    historyItems = loadedHistory;
    updateStatus = loadedUpdates;

    document.body.dataset.platform = pInfo.platform;

    if (pInfo.platform === 'darwin' && !pInfo.accessibilityTrusted) {
      macAccessBanner.classList.remove('is-hidden');
    }

    if (!pInfo.t3CustomWordsAvailable) {
      importT3Btn.style.display = 'none';
    }

    if (window.location.hash) {
      const hashTab = window.location.hash.slice(1);
      if (
        ['status', 'shortcut', 'dictionary', 'history', 'models', 'updates'].includes(
          hashTab,
        )
      ) {
        selectTab(hashTab);
      }
    }

    renderSettings();
    renderModelStatus();
    renderUpdateStatus();
    renderHistory();
    await populateMicrophones();
  }

  void init();
})();
