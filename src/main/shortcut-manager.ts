import { globalShortcut } from 'electron';

export class ShortcutManager {
  private activeAccelerator: string | null = null;
  private cancelRegistered = false;

  registerPrimary(
    accelerator: string,
    onTrigger: () => void,
  ): { ok: boolean; error?: string } {
    this.unregisterPrimary();

    const cleaned = accelerator.trim();
    if (!cleaned) {
      return { ok: false, error: 'El atajo no puede estar vacío.' };
    }
    if (wouldHijackTyping(cleaned)) {
      return {
        ok: false,
        error: 'Ese atajo se activaría al escribir. Añade Ctrl, Alt o Cmd, o usa una tecla de función.',
      };
    }

    try {
      const registered = globalShortcut.register(cleaned, onTrigger);
      if (!registered) {
        return {
          ok: false,
          error: `No se pudo registrar "${formatShortcutLabel(cleaned)}" porque otra aplicación ya lo está usando.`,
        };
      }
      this.activeAccelerator = cleaned;
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: `Atajo inválido "${cleaned}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  unregisterPrimary(): void {
    if (this.activeAccelerator) {
      try {
        globalShortcut.unregister(this.activeAccelerator);
      } catch {
        // ignore
      }
      this.activeAccelerator = null;
    }
  }

  setCancelActive(active: boolean, onCancel?: () => void): void {
    if (active && !this.cancelRegistered && onCancel) {
      try {
        this.cancelRegistered = globalShortcut.register('Escape', onCancel);
      } catch {
        this.cancelRegistered = false;
      }
    } else if (!active && this.cancelRegistered) {
      try {
        globalShortcut.unregister('Escape');
      } catch {
        // ignore
      }
      this.cancelRegistered = false;
    }
  }

  getActiveAccelerator(): string | null {
    return this.activeAccelerator;
  }

  dispose(): void {
    this.setCancelActive(false);
    this.unregisterPrimary();
  }
}

/** A letter, digit or Space alone or with just Shift is ordinary typing */
export function wouldHijackTyping(accelerator: string): boolean {
  const parts = accelerator.split('+').map((p) => p.trim().toLowerCase());
  const key = parts.pop() ?? '';
  return /^([a-z0-9]|space)$/.test(key) && parts.every((p) => p === 'shift');
}

export function formatShortcutLabel(
  accelerator: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const isMac = platform === 'darwin';
  return accelerator
    .split('+')
    .map((part) => {
      const low = part.trim().toLowerCase();
      if (low === 'alt' || low === 'option') return isMac ? '⌥' : 'Alt';
      if (low === 'command' || low === 'cmd') return isMac ? '⌘' : 'Win';
      if (low === 'commandorcontrol') return isMac ? '⌘' : 'Ctrl';
      if (low === 'control' || low === 'ctrl') return isMac ? '⌃' : 'Ctrl';
      if (low === 'shift') return isMac ? '⇧' : 'Shift';
      if (low === 'space') return 'Espacio';
      return part.trim().toUpperCase();
    })
    .join(' + ');
}
