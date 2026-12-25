import { app } from 'electron';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { compareSemver } from '../shared/semver';
import { isSecureUpdateUrl } from '../shared/update-url';
import {
  DEFAULT_UPDATE_FEED_URL,
  UpdateStateSnapshot,
} from '../shared/types';

export { compareSemver };

const execFileAsync = promisify(execFile);

export interface PlatformArtifact {
  filename: string;
  url: string;
  sha256: string;
  size: number;
}

export interface UpdateManifest {
  version: string;
  releasedAt?: string;
  notes?: string;
  platforms: Record<string, PlatformArtifact>;
}

export class AppUpdater {
  private state: UpdateStateSnapshot;
  private onChange: (snap: UpdateStateSnapshot) => void;
  private pendingArtifact: {
    baseUrl: string;
    artifact: PlatformArtifact;
    version: string;
  } | null = null;
  private activeAbort: AbortController | null = null;

  constructor(onChange: (snap: UpdateStateSnapshot) => void) {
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
    const platforms = manifest.platforms ?? {};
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
    if (
      this.state.phase === 'downloading' ||
      this.state.phase === 'verifying' ||
      this.state.phase === 'installing'
    ) {
      return this.getState();
    }

    this.setState({
      phase: 'checking',
      error: null,
    });

    const baseUrl = this.resolveFeedUrl(configuredUrl);
    const manifestUrl = baseUrl.endsWith('.json')
      ? baseUrl
      : `${baseUrl}/latest.json`;

    // The SHA-256 travels in this manifest, so it only protects us over HTTPS
    if (!isSecureUpdateUrl(manifestUrl)) {
      this.pendingArtifact = null;
      return this.setState({
        phase: 'error',
        error: 'El servidor de actualizaciones debe usar https://.',
        lastCheckedAt: Date.now(),
      });
    }

    try {
      const response = await fetch(manifestUrl, {
        redirect: 'follow',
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

      if (!isSecureUpdateUrl(response.url)) {
        throw new Error('el servidor redirigió a una dirección sin https.');
      }

      const manifest = (await response.json()) as UpdateManifest;
      if (!manifest || typeof manifest.version !== 'string') {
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
    if (!pending) {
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

    const updateDir = path.join(os.tmpdir(), 'voku-updates');
    fs.mkdirSync(updateDir, { recursive: true });
    const safeName = path.basename(artifact.filename || 'update.bin');
    const destPath = path.join(updateDir, safeName);
    const partPath = `${destPath}.part`;

    this.activeAbort?.abort();
    const controller = new AbortController();
    this.activeAbort = controller;

    this.setState({
      phase: 'downloading',
      downloadPercent: 0,
      receivedBytes: 0,
      totalBytes: artifact.size || 0,
      error: null,
    });

    try {
      const response = await fetch(downloadUrl, {
        redirect: 'follow',
        signal: controller.signal,
        headers: { 'User-Agent': `voku/${app.getVersion()}` },
      });

      if (!response.ok || !response.body) {
        throw new Error(
          `No se pudo descargar la actualización (HTTP ${response.status}).`,
        );
      }

      const totalBytes =
        Number(response.headers.get('content-length') ?? 0) || artifact.size || 0;
      let receivedBytes = 0;
      let lastEmit = 0;

      const hash = crypto.createHash('sha256');
      const writer = fs.createWriteStream(partPath);
      const reader = response.body.getReader();

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            hash.update(value);
            receivedBytes += value.byteLength;
            if (!writer.write(value)) {
              await new Promise<void>((resolve) => writer.once('drain', resolve));
            }
            const now = Date.now();
            if (now - lastEmit > 120 || receivedBytes === totalBytes) {
              lastEmit = now;
              this.setState({
                phase: 'downloading',
                receivedBytes,
                totalBytes,
                downloadPercent:
                  totalBytes > 0
                    ? Math.min(100, Math.round((receivedBytes / totalBytes) * 100))
                    : 0,
              });
            }
          }
        }

        await new Promise<void>((resolve, reject) => {
          writer.end(() => resolve());
          writer.on('error', reject);
        });
      } catch (err) {
        writer.destroy();
        try {
          if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
        } catch {
          // ignore
        }
        throw err;
      }

      this.setState({ phase: 'verifying', downloadPercent: 100 });
      const actualSha = hash.digest('hex').toLowerCase();
      const expectedSha = (artifact.sha256 || '').trim().toLowerCase();
      if (!expectedSha || actualSha !== expectedSha) {
        try {
          if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
        } catch {
          // ignore
        }
        throw new Error(
          'Verificación SHA-256 fallida; la actualización se canceló por seguridad.',
        );
      }

      if (fs.existsSync(destPath)) {
        fs.unlinkSync(destPath);
      }
      fs.renameSync(partPath, destPath);

      this.setState({ phase: 'installing' });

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
      const msg = err instanceof Error ? err.message : String(err);
      return this.setState({
        phase: 'error',
        error: msg,
      });
    } finally {
      if (this.activeAbort === controller) {
        this.activeAbort = null;
      }
    }
  }

  cancel(): void {
    this.activeAbort?.abort();
    this.activeAbort = null;
  }
}

const PORTABLE_SWAP_PID_ENV = 'VOKU_PORTABLE_SWAP_PID';
const PORTABLE_SWAP_SRC_ENV = 'VOKU_PORTABLE_SWAP_SRC';
const PORTABLE_SWAP_TARGET_ENV = 'VOKU_PORTABLE_SWAP_TARGET';

/**
 * Cleanly removes leftover installers/scripts from previous updates in %TEMP%/voku-updates.
 * Safe to call shortly after startup; skips any file still locked by the OS.
 */
export function cleanupStaleUpdateFiles(): void {
  const updateDir = path.join(os.tmpdir(), 'voku-updates');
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
  if (!oldPidStr || !srcExe || !targetExe) return false;

  const oldPid = Number(oldPidStr);
  void (async () => {
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline && isPidAlive(oldPid)) {
      await new Promise((r) => setTimeout(r, 150));
    }
    await new Promise((r) => setTimeout(r, 350));

    const backupExe = `${targetExe}.old`;
    try {
      if (fs.existsSync(backupExe)) {
        try {
          fs.unlinkSync(backupExe);
        } catch {
          // ignore
        }
      }
      if (fs.existsSync(targetExe)) {
        let renamed = false;
        for (let attempt = 0; attempt < 15; attempt++) {
          try {
            fs.renameSync(targetExe, backupExe);
            renamed = true;
            break;
          } catch {
            await new Promise((r) => setTimeout(r, 300));
          }
        }
        if (!renamed) {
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

      const cleanEnv = { ...process.env };
      delete cleanEnv[PORTABLE_SWAP_PID_ENV];
      delete cleanEnv[PORTABLE_SWAP_SRC_ENV];
      delete cleanEnv[PORTABLE_SWAP_TARGET_ENV];

      const child = spawn(targetExe, [], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: cleanEnv,
      });
      child.unref();

      try {
        if (fs.existsSync(backupExe)) fs.unlinkSync(backupExe);
      } catch {
        // ignore
      }
    } catch {
      try {
        if (fs.existsSync(backupExe) && !fs.existsSync(targetExe)) {
          fs.renameSync(backupExe, targetExe);
        }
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
    const child = spawn(downloadedFile, [], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        [PORTABLE_SWAP_PID_ENV]: String(process.pid),
        [PORTABLE_SWAP_SRC_ENV]: downloadedFile,
        [PORTABLE_SWAP_TARGET_ENV]: portableTarget,
      },
    });
    child.unref();
    return;
  }

  // Launch the NSIS GUI installer directly with electron-builder's native silent
  // auto-update flags (--updated waits cleanly for Voku.exe to exit; /S runs silently;
  // --force-run relaunches Voku.exe directly as the current user) — zero PowerShell or cmd window.
  const child = spawn(downloadedFile, ['--updated', '--force-run', '/S'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
}

function resolveRunningMacAppBundle(): string | null {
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

  await execFileAsync('ditto', ['-xk', downloadedZip, stagingDir]);

  const entries = fs.readdirSync(stagingDir);
  const appEntry = entries.find((name) => name.endsWith('.app'));
  if (!appEntry) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw new Error('El paquete descargado no contiene un archivo .app válido.');
  }
  const newAppPath = path.join(stagingDir, appEntry);

  const scriptPath = path.join(workDir, `apply-update-${Date.now()}.sh`);
  const shScript = `#!/bin/sh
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
    mv "$BACKUP_APP" "$TARGET_APP" 2>/dev/null || true
  fi
fi

rm -rf "$STAGING_DIR" "$ZIP_FILE"
open -n "$TARGET_APP"
rm -f "$0"
`;

  fs.writeFileSync(scriptPath, shScript, { mode: 0o755 });
  const child = spawn(
    '/bin/sh',
    [scriptPath, String(process.pid), targetApp, newAppPath, stagingDir, downloadedZip],
    { detached: true, stdio: 'ignore' },
  );
  child.unref();
}
