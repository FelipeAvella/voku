import { app } from 'electron';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { compareSemver } from '../shared/semver';
import { parseUpdateManifest, PlatformArtifact, UpdateManifest } from '../shared/update-manifest';
import { openSignedFeed } from '../shared/update-signature';
import { fetchSecureUpdate, isSecureUpdateUrl } from '../shared/update-url';
import {
  DEFAULT_UPDATE_FEED_URL,
  UpdateStateSnapshot,
} from '../shared/types';
import { downloadResumable } from './resumable-download';

const execFileAsync = promisify(execFile);

export class AppUpdater {
  private state: UpdateStateSnapshot;
  private onChange: (snap: UpdateStateSnapshot) => void;
  private pendingArtifact: {
    baseUrl: string;
    artifact: PlatformArtifact;
    version: string;
  } | null = null;
  private activeAbort: AbortController | null = null;

  constructor(
    onChange: (snap: UpdateStateSnapshot) => void,
    /** Only tests pass their own */
    private readonly trustedKeys?: readonly string[],
  ) {
    this.onChange = onChange;
    this.state = {
      phase: 'idle',
      currentVersion: app.getVersion(),
      latestVersion: null,
      releasedAt: null,
      notes: null,
      serverUsed: null,
      downloadPercent: 0,
      receivedBytes: 0,
      totalBytes: 0,
      error: null,
      lastCheckedAt: null,
      canSelfInstall: app.isPackaged,
    };
  }

  getState(): UpdateStateSnapshot {
    return { ...this.state };
  }

  private setState(patch: Partial<UpdateStateSnapshot>): UpdateStateSnapshot {
    this.state = { ...this.state, ...patch };
    const snap = this.getState();
    this.onChange(snap);
    return snap;
  }

  private resolveFeedUrl(configuredUrl: string): string {
    const cleaned = configuredUrl.trim().replace(/\/+$/, '');
    return cleaned || DEFAULT_UPDATE_FEED_URL;
  }

  private selectPlatformArtifact(manifest: UpdateManifest): PlatformArtifact | null {
    const platforms = manifest.platforms;
    if (process.platform === 'win32') {
      if (process.env.PORTABLE_EXECUTABLE_FILE && platforms['win32-x64-portable']) {
        return platforms['win32-x64-portable'];
      }
      return platforms[`win32-${process.arch}`] ?? platforms['win32-x64'] ?? null;
    }
    if (process.platform === 'darwin') {
      return platforms[`darwin-${process.arch}`] ?? null;
    }
    return platforms[`${process.platform}-${process.arch}`] ?? null;
  }

  async checkForUpdates(configuredUrl: string): Promise<UpdateStateSnapshot> {
    if (this.isBusy()) return this.getState();

    this.setState({
      phase: 'checking',
      error: null,
    });

    const baseUrl = this.resolveFeedUrl(configuredUrl);
    const manifestUrl = baseUrl.endsWith('.json')
      ? baseUrl
      : `${baseUrl}/latest.json`;

    if (!isSecureUpdateUrl(manifestUrl)) {
      this.pendingArtifact = null;
      return this.setState({
        phase: 'error',
        error: 'El servidor de actualizaciones debe usar https://.',
        lastCheckedAt: Date.now(),
      });
    }

    try {
      const response = await fetchSecureUpdate(manifestUrl, {
        cache: 'no-store',
        signal: AbortSignal.timeout(8000),
        headers: { 'User-Agent': `voku/${app.getVersion()}` },
      });

      if (!response.ok) {
        return this.setState({
          phase: 'error',
          error: `No se pudo consultar actualizaciones (HTTP ${response.status}).`,
          lastCheckedAt: Date.now(),
        });
      }

      // The SHA-256 of every installer travels in here, so the list itself must be ours
      const feed = openSignedFeed(await response.json(), this.trustedKeys);
      if (!feed) {
        this.pendingArtifact = null;
        return this.setState({
          phase: 'error',
          error:
            'La lista de actualizaciones no lleva la firma de Voku, así que no se instalará nada desde ahí.',
          lastCheckedAt: Date.now(),
        });
      }

      const manifest = parseUpdateManifest(feed);
      if (!manifest) {
        return this.setState({
          phase: 'error',
          error: 'El manifiesto latest.json no contiene una versión válida.',
          lastCheckedAt: Date.now(),
        });
      }

      const artifact = this.selectPlatformArtifact(manifest);
      const cmp = compareSemver(manifest.version, app.getVersion());

      if (cmp > 0 && artifact) {
        this.pendingArtifact = {
          baseUrl: baseUrl.endsWith('.json') ? path.posix.dirname(baseUrl) : baseUrl,
          artifact,
          version: manifest.version,
        };
        return this.setState({
          phase: 'available',
          latestVersion: manifest.version,
          releasedAt: manifest.releasedAt ?? null,
          notes: manifest.notes ?? null,
          serverUsed: baseUrl,
          totalBytes: artifact.size ?? 0,
          receivedBytes: 0,
          downloadPercent: 0,
          error: null,
          lastCheckedAt: Date.now(),
        });
      }

      this.pendingArtifact = null;
      if (cmp > 0) {
        return this.setState({
          phase: 'error',
          latestVersion: manifest.version,
          error: `Hay una versión nueva (v${manifest.version}), pero todavía no se publicó para este sistema.`,
          lastCheckedAt: Date.now(),
        });
      }
      return this.setState({
        phase: 'up-to-date',
        latestVersion: manifest.version,
        releasedAt: manifest.releasedAt ?? null,
        notes: manifest.notes ?? null,
        serverUsed: baseUrl,
        error: null,
        lastCheckedAt: Date.now(),
      });
    } catch (err) {
      return this.setState({
        phase: 'error',
        error:
          err instanceof Error
            ? `No se pudo conectar para buscar actualizaciones: ${err.message}`
            : String(err),
        lastCheckedAt: Date.now(),
      });
    }
  }

  async downloadAndInstall(
    configuredUrl: string,
    onBeforeQuit: () => void,
  ): Promise<UpdateStateSnapshot> {
    if (this.isBusy()) return this.getState();
    if (!app.isPackaged) {
      return this.setState({
        phase: 'error',
        error:
          'La instalación automática solo se aplica desde el ejecutable empaquetado (.exe / .app).',
      });
    }

    if (!this.pendingArtifact) {
      await this.checkForUpdates(configuredUrl);
    }

    const pending = this.pendingArtifact;
    // Checked again: a second click may have started the download during the check above
    if (!pending || this.isBusy()) {
      return this.getState();
    }

    if (process.platform === 'darwin') {
      const appPath = resolveRunningMacAppBundle();
      if (!appPath) {
        return this.setState({
          phase: 'error',
          error: 'No se pudo localizar el paquete .app en ejecución.',
        });
      }
      if (appPath.startsWith('/Volumes/')) {
        return this.setState({
          phase: 'error',
          error:
            'Estás ejecutando Voku desde el .dmg. Arrástrala a /Applications para poder actualizarla automáticamente.',
        });
      }
      try {
        fs.accessSync(path.dirname(appPath), fs.constants.W_OK);
      } catch {
        return this.setState({
          phase: 'error',
          error: `Sin permisos de escritura en ${path.dirname(appPath)} para reemplazar la app.`,
        });
      }
    }

    const { baseUrl, artifact } = pending;
    const downloadUrl = /^https?:\/\//i.test(artifact.url)
      ? artifact.url
      : `${baseUrl}/${artifact.url.replace(/^\/+/, '')}`;
    const updateDir = getUpdateDir();
    const destPath = path.join(updateDir, artifact.filename);

    const controller = new AbortController();
    this.activeAbort = controller;

    this.setState({
      phase: 'downloading',
      downloadPercent: 0,
      receivedBytes: 0,
      totalBytes: artifact.size,
      error: null,
    });

    try {
      fs.rmSync(destPath, { force: true });
      let lastEmit = 0;
      // Checks free space and hashes the finished file on disk before it gets its final name
      await downloadResumable({
        url: downloadUrl,
        destPath,
        sizeBytes: artifact.size,
        sha256: artifact.sha256,
        magic: artifact.filename.toLowerCase().endsWith('.zip') ? 'PK' : 'MZ',
        fetchers: [(url, init) => fetchSecureUpdate(url, init)],
        signal: controller.signal,
        onProgress: (receivedBytes) => {
          const done = receivedBytes === artifact.size;
          const now = Date.now();
          if (now - lastEmit <= 120 && !done) return;
          lastEmit = now;
          this.setState({
            phase: done ? 'verifying' : 'downloading',
            receivedBytes,
            downloadPercent: Math.floor((receivedBytes / artifact.size) * 100),
          });
        },
      });

      this.setState({ phase: 'installing', downloadPercent: 100 });

      if (process.platform === 'win32') {
        await launchWindowsUpdater(destPath);
      } else if (process.platform === 'darwin') {
        await launchMacUpdater(destPath, updateDir);
      } else {
        throw new Error('Actualización automática no soportada en esta plataforma.');
      }

      onBeforeQuit();
      setTimeout(() => {
        app.quit();
      }, 120);

      return this.getState();
    } catch (err) {
      return this.setState({
        phase: 'error',
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.activeAbort = null;
    }
  }

  isBusy(): boolean {
    return ['downloading', 'verifying', 'installing'].includes(this.state.phase);
  }

  cancel(): void {
    this.activeAbort?.abort();
    this.activeAbort = null;
  }
}

function getUpdateDir(): string {
  return path.join(os.tmpdir(), 'voku-updates');
}

const PORTABLE_SWAP_PID_ENV = 'VOKU_PORTABLE_SWAP_PID';
const PORTABLE_SWAP_SRC_ENV = 'VOKU_PORTABLE_SWAP_SRC';
const PORTABLE_SWAP_TARGET_ENV = 'VOKU_PORTABLE_SWAP_TARGET';

/**
 * Cleanly removes leftover installers/scripts from previous updates in %TEMP%/voku-updates.
 * Safe to call shortly after startup; skips any file still locked by the OS.
 */
export function cleanupStaleUpdateFiles(): void {
  const updateDir = getUpdateDir();
  if (!fs.existsSync(updateDir)) return;
  try {
    const entries = fs.readdirSync(updateDir);
    for (const name of entries) {
      const fullPath = path.join(updateDir, name);
      try {
        fs.rmSync(fullPath, { recursive: true, force: true });
      } catch {
        // Ignore if file is currently in use
      }
    }
  } catch {
    // Ignore cleanup errors
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

/**
 * Handles Windows portable self-update handoff inside the newly downloaded GUI executable,
 * eliminating any need for PowerShell, cmd.exe, or temporary script windows.
 * Returns true if this process is performing a portable swap and should not boot normally.
 */
export function maybeHandlePortableUpdateSwap(): boolean {
  if (process.platform !== 'win32') return false;
  const oldPidStr = process.env[PORTABLE_SWAP_PID_ENV];
  const srcExe = process.env[PORTABLE_SWAP_SRC_ENV];
  const targetExe = process.env[PORTABLE_SWAP_TARGET_ENV];
  // Only the portable launcher sets PORTABLE_EXECUTABLE_FILE; the installed app never swaps
  if (!process.env.PORTABLE_EXECUTABLE_FILE) return false;
  if (!oldPidStr || !srcExe || !targetExe) return false;

  const oldPid = Number(oldPidStr);
  void (async () => {
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline && isPidAlive(oldPid)) {
      await new Promise((r) => setTimeout(r, 150));
    }
    await new Promise((r) => setTimeout(r, 350));

    const backupExe = `${targetExe}.old`;
    const cleanEnv = { ...process.env };
    delete cleanEnv[PORTABLE_SWAP_PID_ENV];
    delete cleanEnv[PORTABLE_SWAP_SRC_ENV];
    delete cleanEnv[PORTABLE_SWAP_TARGET_ENV];
    let movedAside = false;
    try {
      if (isPidAlive(oldPid)) throw new Error('La versión anterior sigue abierta.');
      if (fs.existsSync(backupExe)) {
        try {
          fs.unlinkSync(backupExe);
        } catch {
          // ignore
        }
      }
      if (fs.existsSync(targetExe)) {
        for (let attempt = 0; attempt < 15; attempt++) {
          try {
            fs.renameSync(targetExe, backupExe);
            movedAside = true;
            break;
          } catch {
            await new Promise((r) => setTimeout(r, 300));
          }
        }
        if (!movedAside) {
          throw new Error('No se pudo reemplazar el ejecutable portable anterior.');
        }
      }

      let copied = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          fs.copyFileSync(srcExe, targetExe);
          copied = true;
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      if (!copied) {
        throw new Error('No se pudo copiar el ejecutable portable actualizado.');
      }

      await spawnDetached(targetExe, [], cleanEnv);

      try {
        if (fs.existsSync(backupExe)) fs.unlinkSync(backupExe);
      } catch {
        // ignore
      }
    } catch {
      try {
        // A half-written copy is worthless: put the previous version back and reopen it
        if (movedAside) {
          fs.rmSync(targetExe, { force: true });
          fs.renameSync(backupExe, targetExe);
        }
        await spawnDetached(targetExe, [], cleanEnv);
      } catch {
        // ignore
      }
    } finally {
      app.exit(0);
    }
  })();

  return true;
}

async function launchWindowsUpdater(downloadedFile: string): Promise<void> {
  const portableTarget = process.env.PORTABLE_EXECUTABLE_FILE;

  if (portableTarget) {
    // Launch the downloaded portable GUI binary directly to perform the swap
    // once this process exits — zero PowerShell, zero cmd.exe, zero console flash.
    await spawnDetached(downloadedFile, [], {
      ...process.env,
      [PORTABLE_SWAP_PID_ENV]: String(process.pid),
      [PORTABLE_SWAP_SRC_ENV]: downloadedFile,
      [PORTABLE_SWAP_TARGET_ENV]: portableTarget,
    });
    return;
  }

  // Launch the NSIS GUI installer directly with electron-builder's native silent
  // auto-update flags (--updated waits cleanly for Voku.exe to exit; /S runs silently;
  // --force-run relaunches Voku.exe directly as the current user) — zero PowerShell or cmd window.
  await spawnDetached(downloadedFile, ['--updated', '--force-run', '/S']);
}

/** Resolves once the process is running, so Voku never quits for an update that didn't start */
async function spawnDetached(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const child = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true, env });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
}

export function resolveRunningMacAppBundle(): string | null {
  let current = process.execPath;
  for (let i = 0; i < 8; i++) {
    if (current.endsWith('.app')) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

async function launchMacUpdater(
  downloadedZip: string,
  workDir: string,
): Promise<void> {
  const targetApp = resolveRunningMacAppBundle();
  if (!targetApp) {
    throw new Error('No se encontró el paquete .app de macOS.');
  }

  const stagingDir = path.join(workDir, `staging-${Date.now()}`);
  fs.mkdirSync(stagingDir, { recursive: true });

  let newAppPath: string;
  try {
    await execFileAsync('/usr/bin/ditto', ['-xk', downloadedZip, stagingDir]);
    const appEntry = fs
      .readdirSync(stagingDir, { withFileTypes: true })
      .find((entry) => entry.isDirectory() && entry.name.endsWith('.app'));
    if (!appEntry) {
      throw new Error('El paquete descargado no contiene un archivo .app válido.');
    }
    newAppPath = path.join(stagingDir, appEntry.name);
    await assertSameSigner(targetApp, newAppPath);
  } catch (err) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }

  const shScript = `
OLD_PID="$1"
TARGET_APP="$2"
NEW_APP="$3"
STAGING_DIR="$4"
ZIP_FILE="$5"
BACKUP_APP="\${TARGET_APP}.backup-update"

i=0
while kill -0 "$OLD_PID" 2>/dev/null && [ $i -lt 125 ]; do
  sleep 0.2
  i=$((i + 1))
done

rm -rf "$BACKUP_APP"
if mv "$TARGET_APP" "$BACKUP_APP"; then
  if mv "$NEW_APP" "$TARGET_APP"; then
    xattr -dr com.apple.quarantine "$TARGET_APP" 2>/dev/null || true
    rm -rf "$BACKUP_APP"
  else
    # A partial copy would make mv nest the backup inside it
    rm -rf "$TARGET_APP"
    mv "$BACKUP_APP" "$TARGET_APP" 2>/dev/null || true
  fi
fi

rm -rf "$STAGING_DIR" "$ZIP_FILE"
open -n "$TARGET_APP"
`;

  // Passed inline: a script file in the temp folder could be edited before it runs
  await spawnDetached('/bin/sh', [
    '-c',
    shScript,
    'voku-updater',
    String(process.pid),
    targetApp,
    newAppPath,
    stagingDir,
    downloadedZip,
  ]);
}

/**
 * The replacement must satisfy the signing requirement macOS already ties this app's
 * permissions to. Unsigned local builds have no certificate to compare, so they skip it.
 */
async function assertSameSigner(currentApp: string, newApp: string): Promise<void> {
  const { stdout } = await execFileAsync('/usr/bin/codesign', ['-d', '-r-', currentApp]);
  const requirement = parseCertificateRequirement(stdout);
  if (!requirement) return;
  try {
    await execFileAsync('/usr/bin/codesign', [
      '--verify',
      '--deep',
      '--strict',
      `-R=${requirement}`,
      newApp,
    ]);
  } catch (err) {
    console.warn('[Updater] Signature check failed:', err);
    throw new Error(
      'La versión descargada no está firmada por Voku; la actualización se canceló por seguridad.',
    );
  }
}

export function parseCertificateRequirement(codesignOutput: string): string | null {
  const requirement = /^(?:# )?designated => (.+)$/m.exec(codesignOutput)?.[1].trim();
  return requirement?.includes('certificate') ? requirement : null;
}
