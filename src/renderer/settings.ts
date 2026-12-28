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
  /** Changes whenever the test starts or stops, so a slow microphone can tell it is late */
  let meterRequest = 0;

  // Navigation
  const navButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('.nav-btn'),
  );
  const panels = Array.from(document.querySelectorAll<HTMLElement>('.panel'));

  function selectTab(tabId: string): void {
    stopShortcutCapture();
    for (const btn of navButtons) {
      const active = btn.dataset.tab === tabId;
      btn.classList.toggle('is-active', active);
      if (active) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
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
  const modelChoices = document.getElementById('modelChoices') as HTMLFieldSetElement;
  const modelRadios = [...modelChoices.querySelectorAll<HTMLInputElement>('input')];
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

  const saveErrorBanner = document.getElementById('saveErrorBanner') as HTMLDivElement;
  const saveErrorText = document.getElementById('saveErrorText') as HTMLSpanElement;
  const shortcutInactiveBanner = document.getElementById('shortcutInactiveBanner') as HTMLDivElement;
  const retryShortcutBtn = document.getElementById('retryShortcutBtn') as HTMLButtonElement;
  const damagedSettingsBanner = document.getElementById('damagedSettingsBanner') as HTMLDivElement;
  const damagedSettingsText = document.getElementById('damagedSettingsText') as HTMLSpanElement;
  const micTestFeedback = document.getElementById('micTestFeedback') as HTMLDivElement;
  const updateProgressBar = document.getElementById('updateProgressBar') as HTMLDivElement;

  /** Saves and redraws; if saving fails, the controls go back to the stored value */
  async function save(
    patch: Partial<AppSettings>,
  ): Promise<{ ok: boolean; shortcutError?: string }> {
    try {
      const res = await window.dictadoApi.updateSettings(patch);
      settings = res.settings;
      saveErrorBanner.classList.add('is-hidden');
      return { ok: true, shortcutError: res.shortcutError };
    } catch (err) {
      showSaveError('No se pudo guardar el cambio', err);
      return { ok: false };
    } finally {
      renderSettings();
    }
  }

  function showSaveError(what: string, err: unknown): void {
    const detail = err instanceof Error ? err.message : String(err);
    saveErrorText.textContent = `${what}. Revisa el espacio en disco y vuelve a intentarlo. (Detalle: ${detail})`;
    saveErrorBanner.classList.remove('is-hidden');
  }

  function renderPlatformInfo(): void {
    if (!platformInfo) return;
    macAccessBanner.classList.toggle('is-hidden', platformInfo.accessibilityTrusted);
    shortcutInactiveBanner.classList.toggle('is-hidden', platformInfo.shortcutRegistered);
    const backup = platformInfo.damagedSettingsBackup;
    damagedSettingsBanner.classList.toggle('is-hidden', !backup);
    damagedSettingsText.textContent = `El archivo de ajustes estaba dañado y Voku empezó con los valores de fábrica. El anterior quedó guardado como ${backup}.`;
  }

  async function refreshPlatformInfo(): Promise<void> {
    platformInfo = await window.dictadoApi.getPlatformInfo();
    renderPlatformInfo();
  }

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
    if (mb >= 1000) return `${(mb / 1024).toFixed(1).replace('.', ',')} GB`;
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
    for (const radio of modelRadios) radio.checked = radio.value === settings.modelQuality;
    const unloadVal = String(settings.idleUnloadSeconds ?? 60);
    statusIdleUnloadSelect.value = unloadVal;
    modelIdleUnloadSelect.value = unloadVal;
    autoCheckUpdatesToggle.checked = settings.autoCheckUpdates !== false;
    if (document.activeElement !== updateServerInput) {
      updateServerInput.value = settings.updateServerUrl || '';
    }

    selectSavedMicrophone();

    pasteMethodRow.style.display = isMac() ? 'none' : 'flex';

    // Render shortcut presets
    const presetHadFocus = presetRow.contains(document.activeElement);
    presetRow.innerHTML = '';
    for (const preset of SHORTCUT_PRESETS) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'preset-chip';
      const selected = settings.shortcut.toLowerCase() === preset.accel.toLowerCase();
      chip.classList.toggle('is-selected', selected);
      chip.setAttribute('aria-pressed', String(selected));
      chip.textContent = formatCompactShortcut(preset.accel);
      chip.title = preset.note;
      chip.addEventListener('click', () => {
        void saveShortcut(preset.accel);
      });
      presetRow.appendChild(chip);
      if (selected && presetHadFocus) chip.focus();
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
        'Agrega nombres propios, servidores o herramientas para que Voku los escriba exactamente como quieres.';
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
      delBtn.setAttribute('aria-label', `Quitar ${entry.term}`);
      delBtn.addEventListener('click', async () => {
        if (!settings) return;
        const nextWords = settings.customWords.filter(
          (w) => w.term.toLowerCase() !== entry.term.toLowerCase(),
        );
        const { ok } = await save({ customWords: nextWords });
        if (ok) wordTermInput.focus();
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

      const timeStr = new Date(item.timestamp).toLocaleString([], {
        day: 'numeric',
        month: 'short',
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

  /** E.g. huggingface.co/handy-computer/parakeet-ultra-gguf */
  function describeSource(downloadUrl: string): string {
    const { host, pathname } = new URL(downloadUrl);
    return host + pathname.split('/').slice(0, 3).join('/');
  }

  function renderModelChoices(options: ModelStatusSnapshot['options']): void {
    for (const radio of modelRadios) {
      const choice = radio.closest('.model-choice') as HTMLElement;
      const option = options.find(({ quality }) => quality === radio.value);
      const tag = choice.querySelector('.model-choice-tag') as HTMLElement;
      const tooDemanding = radio.value === 'cohere-2.0' && platformInfo?.canRunLargeModel === false;
      tag.classList.toggle('is-warning', tooDemanding);
      tag.textContent = tooDemanding
        ? 'Puede ir lento en este equipo'
        : platformInfo?.recommendedModel === radio.value
          ? 'Recomendado para este equipo'
          : '';
      if (!option) continue;
      (choice.querySelector('.model-choice-size') as HTMLElement).textContent = option.installed
        ? 'Descargado'
        : formatBytes(option.sizeBytes);
    }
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
      sidebarStatusText.textContent = 'Modelo activo';
    } else if (modelStatus.asr.source === 'missing') {
      sidebarDot.dataset.state = 'error';
      sidebarStatusText.textContent = 'Falta modelo';
    } else if (modelStatus.error) {
      sidebarDot.dataset.state = 'error';
      sidebarStatusText.textContent = 'Error del modelo';
    } else {
      sidebarDot.dataset.state = 'ready';
      sidebarStatusText.textContent = 'En reposo (0 MB)';
    }

    railBackend.textContent = modelStatus.engineLoaded
      ? modelStatus.backend
      : modelStatus.asr.source === 'missing'
        ? 'Modelo sin descargar'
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

    renderModelChoices(modelStatus.options);

    asrModelName.textContent = modelStatus.asr.name;
    asrModelMeta.textContent =
      modelStatus.asr.source === 'missing'
        ? modelStatus.asr.altered
          ? 'El archivo encontrado no es el original. Voku descargará el correcto.'
          : `Se descarga de ${describeSource(modelStatus.asr.downloadUrl)}`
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
      modelStatus.error ?? 'Falta descargar el modelo de voz para comenzar a dictar.';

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
      downloadProgressWrap.setAttribute('aria-valuenow', String(dp.percent));
    } else {
      downloadProgressWrap.style.display = 'none';
      downloadLabel.textContent = modelStatus.error
        ? modelStatus.error
        : missingAny
          ? 'Se guardarán en tu carpeta local de Voku.'
          : 'Modelos listos para usar sin conexión.';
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
      updateBannerText.textContent = `Nueva versión v${u.latestVersion} disponible.`;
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
      updateProgressBar.setAttribute('aria-valuenow', String(u.downloadPercent));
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

      selectSavedMicrophone();
    } catch {
      // ignore enumeration errors
    }
  }

  function selectSavedMicrophone(): void {
    if (!settings || micSelect.options.length === 0) return;
    const saved = settings.microphoneDeviceId;
    if (saved && !Array.from(micSelect.options).some((o) => o.value === saved)) {
      const missing = document.createElement('option');
      missing.value = saved;
      missing.textContent = 'No conectado (se usa el predeterminado)';
      micSelect.appendChild(missing);
    }
    micSelect.value = saved;
  }

  function stopMicMeter(): void {
    meterRequest++;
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
    micTestBtn.disabled = false;
  }

  async function toggleMicMeter(): Promise<void> {
    if (meterStream) {
      stopMicMeter();
      return;
    }

    const request = ++meterRequest;
    micTestBtn.disabled = true;
    micTestFeedback.classList.add('is-hidden');
    try {
      const deviceId = settings?.microphoneDeviceId;
      const stream = await navigator.mediaDevices
        .getUserMedia({ audio: { deviceId: deviceId ? { exact: deviceId } : undefined } })
        // Same fallback as when dictating
        .catch(() => navigator.mediaDevices.getUserMedia({ audio: true }));
      if (request !== meterRequest) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      meterStream = stream;
      micTestBtn.disabled = false;
      await populateMicrophones();
      if (request !== meterRequest) return;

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
    } catch (err) {
      if (request !== meterRequest) return;
      stopMicMeter();
      micTestFeedback.textContent = `No se pudo abrir el micrófono. Comprueba que esté conectado y que Voku tenga permiso. (Detalle: ${err instanceof Error ? err.message : String(err)})`;
      micTestFeedback.classList.remove('is-hidden');
    }
  }

  async function saveShortcut(accel: string): Promise<void> {
    shortcutFeedback.textContent = '';
    shortcutFeedback.classList.remove('is-error');
    const res = await save({ shortcut: accel });
    await refreshPlatformInfo();
    if (!res.ok || !settings) return;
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

    // F1-F12 work alone; letters and Space need more than Shift, or typing would trigger them
    if (mods.every((m) => m === 'Shift') && !/^F([1-9]|1[0-2])$/.test(keyToken)) {
      return null;
    }

    return [...mods, keyToken].join('+');
  }

  function startShortcutCapture(): void {
    isCapturingShortcut = true;
    void window.dictadoApi.setShortcutCapture(true);
    shortcutRecorder.classList.add('is-capturing');
    recorderDisplay.innerHTML =
      '<span style="color: var(--ink-secondary); font-size: 12.5px;">Pulsa tu combinación (ej. Alt + H)… Esc para cancelar</span>';
    recordShortcutBtn.textContent = 'Escuchando…';
    shortcutFeedback.textContent = '';
  }

  function stopShortcutCapture(): void {
    if (!isCapturingShortcut) return;
    void window.dictadoApi.setShortcutCapture(false);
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
        'Usa Ctrl, Alt o Cmd con una letra o Espacio (ej. Alt + H), o una tecla de función (F8).';
      shortcutFeedback.classList.add('is-error');
      return;
    }

    stopShortcutCapture();
    void saveShortcut(accel);
  });

  window.addEventListener('blur', stopShortcutCapture);
  // Permissions and shortcut conflicts change outside this window
  window.addEventListener('focus', () => void refreshPlatformInfo());
  navigator.mediaDevices.addEventListener('devicechange', () => void populateMicrophones());

  // Wire UI actions
  retryShortcutBtn.addEventListener('click', () => {
    if (settings) void saveShortcut(settings.shortcut);
  });
  goShortcutBtn.addEventListener('click', () => selectTab('shortcut'));
  micTestBtn.addEventListener('click', () => void toggleMicMeter());

  micSelect.addEventListener('change', async () => {
    await save({
      microphoneDeviceId: micSelect.value,
    });
    if (meterStream || micTestBtn.disabled) {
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
    await save({
      activationMode: activationModeSelect.value as ActivationMode,
    });
  });

  languageSelect.addEventListener('change', async () => {
    await save({
      language: languageSelect.value,
    });
  });

  autoPasteToggle.addEventListener('change', async () => {
    await save({
      autoPaste: autoPasteToggle.checked,
    });
  });

  preserveClipboardToggle.addEventListener('change', async () => {
    await save({
      preserveClipboard: preserveClipboardToggle.checked,
    });
  });

  pasteMethodSelect.addEventListener('change', async () => {
    await save({
      pasteMethod: pasteMethodSelect.value as PasteMethod,
    });
  });

  useVadToggle.addEventListener('change', async () => {
    await save({
      useVad: useVadToggle.checked,
    });
  });

  streamingPreviewToggle.addEventListener('change', async () => {
    await save({
      streamingPreview: streamingPreviewToggle.checked,
    });
  });

  playSoundsToggle.addEventListener('change', async () => {
    await save({
      playSounds: playSoundsToggle.checked,
    });
  });

  const handleLaunchAtLoginChange = async (checked: boolean) => {
    await save({
      launchAtLogin: checked,
    });
  };

  launchAtLoginToggle.addEventListener('change', () => {
    void handleLaunchAtLoginChange(launchAtLoginToggle.checked);
  });

  statusLaunchAtLoginToggle.addEventListener('change', () => {
    void handleLaunchAtLoginChange(statusLaunchAtLoginToggle.checked);
  });

  const handleIdleUnloadChange = async (value: string) => {
    const seconds = Number(value);
    await save({
      idleUnloadSeconds: Number.isFinite(seconds) ? seconds : 60,
    });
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
    await save({
      removeFillerWords: removeFillersToggle.checked,
    });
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

    // Adding a word again extends it instead of dropping the aliases it had
    const existing = settings.customWords.find(
      (w) => w.term.toLowerCase() === term.toLowerCase(),
    );
    const filtered = settings.customWords.filter(
      (w) => w.term.toLowerCase() !== term.toLowerCase(),
    );
    const nextWords: CustomWordEntry[] = [
      { term, aliases: [...(existing?.aliases ?? []), ...aliases] },
      ...filtered,
    ];
    const { ok } = await save({ customWords: nextWords });
    if (!ok) return;
    wordTermInput.value = '';
    wordAliasesInput.value = '';
    dictFeedback.textContent = existing
      ? `Actualizado "${term}" en el diccionario.`
      : `Agregado "${term}" al diccionario.`;
  });

  importT3Btn.addEventListener('click', async () => {
    const res = await window.dictadoApi.importT3Words();
    settings = res.settings;
    dictFeedback.classList.toggle('is-error', res.added === null);
    dictFeedback.textContent =
      res.added === null
        ? 'No se pudieron importar las palabras de T3 Code.'
        : res.added > 0
          ? `Importadas ${res.added} palabra(s) nueva(s) desde T3 Code.`
          : 'Todas tus palabras de T3 Code ya estaban en el diccionario.';
    renderSettings();
  });

  clearHistoryBtn.addEventListener('click', async () => {
    if (historyItems.length === 0) return;
    if (!window.confirm('¿Borrar todos los dictados guardados? No se puede deshacer.')) return;
    try {
      historyItems = await window.dictadoApi.clearHistory();
    } catch (err) {
      showSaveError('No se pudo borrar el historial', err);
    }
    renderHistory();
  });

  modelChoices.addEventListener('change', async (ev) => {
    await save({ modelQuality: (ev.target as HTMLInputElement).value as ModelQuality });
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
      await refreshPlatformInfo();
      const accessibilityTrusted = Boolean(platformInfo?.accessibilityTrusted);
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
    await save({
      autoCheckUpdates: autoCheckUpdatesToggle.checked,
    });
  });

  saveUpdateServerBtn.addEventListener('click', async () => {
    const url = updateServerInput.value.trim();
    updateServerFeedback.classList.remove('is-error');
    const { ok } = await save({ updateServerUrl: url });
    if (!ok || !settings) return;
    // Left empty, it goes back to the official source
    if (url && settings.updateServerUrl !== url) {
      updateServerFeedback.textContent = 'Escribe una dirección que empiece por https://.';
      updateServerFeedback.classList.add('is-error');
      return;
    }
    updateServerInput.value = settings.updateServerUrl;
    updateServerFeedback.textContent = 'Servidor guardado. Comprobando…';
    updateStatus = await window.dictadoApi.checkForUpdates();
    renderUpdateStatus();
    updateServerFeedback.textContent =
      updateStatus.phase === 'error' ? '' : 'Conexión verificada.';
  });

  // Live IPC subscriptions
  function renderPhase(phase: DictationPhase): void {
    currentPhase = phase;
    if (phase === 'recording') {
      quickDictateBtn.textContent = 'Detener y pegar';
      quickDictateBtn.classList.remove('btn-primary');
      quickDictateBtn.classList.add('btn-rec');
    } else if (phase === 'transcribing') {
      quickDictateBtn.textContent = 'Transcribiendo…';
    } else {
      quickDictateBtn.textContent = 'Dictar ahora';
      quickDictateBtn.classList.remove('btn-rec');
      quickDictateBtn.classList.add('btn-primary');
    }
    renderModelStatus();
  }

  window.dictadoApi.onStatusChanged((payload) => renderPhase(payload.phase));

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

    renderPlatformInfo();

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
    renderPhase(pInfo.dictationPhase);
    renderUpdateStatus();
    renderHistory();
    await populateMicrophones();
  }

  void init();
})();
