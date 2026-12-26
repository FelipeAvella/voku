interface ParsedVersion {
  core: [number, number, number];
  isPrerelease: boolean;
}

function parseVersion(version: string): ParsedVersion {
  const [core, ...prerelease] = version.trim().replace(/^v/i, '').split('+')[0].split('-');
  const parts = core.split('.').map((n) => Number.parseInt(n, 10) || 0);
  return {
    core: [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0],
    isPrerelease: prerelease.length > 0,
  };
}

/** Prereleases sort before their final version; two prereleases of one version are equal. */
export function compareSemver(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] > pb.core[i] ? 1 : -1;
  }
  if (pa.isPrerelease !== pb.isPrerelease) return pa.isPrerelease ? -1 : 1;
  return 0;
}
