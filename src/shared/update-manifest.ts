export interface PlatformArtifact {
  filename: string;
  url: string;
  sha256: string;
  size: number;
}

export interface UpdateManifest {
  version: string;
  releasedAt: string | null;
  notes: string | null;
  platforms: Record<string, PlatformArtifact>;
}

/** Returns null when latest.json is unusable; malformed platform entries are dropped. */
export function parseUpdateManifest(raw: unknown): UpdateManifest | null {
  if (!isRecord(raw) || typeof raw.version !== 'string' || !/^v?\d+\.\d+/.test(raw.version)) {
    return null;
  }
  const platforms: Record<string, PlatformArtifact> = {};
  if (isRecord(raw.platforms)) {
    for (const [key, value] of Object.entries(raw.platforms)) {
      const artifact = parseArtifact(value);
      if (artifact) platforms[key] = artifact;
    }
  }
  return {
    version: raw.version,
    releasedAt: typeof raw.releasedAt === 'string' ? raw.releasedAt : null,
    notes: typeof raw.notes === 'string' ? raw.notes : null,
    platforms,
  };
}

function parseArtifact(raw: unknown): PlatformArtifact | null {
  if (!isRecord(raw)) return null;
  const { filename, url, sha256, size } = raw;
  // A bare file name: it becomes a path on disk
  if (typeof filename !== 'string' || !/^[\w][\w .()-]*\.(exe|zip)$/i.test(filename)) return null;
  if (typeof url !== 'string' || !url) return null;
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(sha256.trim())) return null;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) return null;
  return { filename, url, sha256: sha256.trim().toLowerCase(), size };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
