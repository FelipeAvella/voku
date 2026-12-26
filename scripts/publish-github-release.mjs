#!/usr/bin/env node
/**
 * Builds latest.json (with SHA-256 checksums and versioned GitHub Release URLs)
 * and publishes a GitHub Release with all packaged artifacts via `gh release`.
 *
 * Usage:
 *   node scripts/publish-github-release.mjs [--notes "Release notes"] [--repo FelipeAvella/voku] [--require-all]
 *
 * Platforms already published for this version are kept, so Windows and macOS can be
 * uploaded from different machines. --require-all fails if any platform is missing.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = pkg.version;
const tag = `v${version}`;
const releaseDir = path.join(root, 'release');

const args = process.argv.slice(2);
function getFlag(name, fallback) {
  const idx = args.indexOf(name);
  if (idx >= 0 && args[idx + 1]) return args[idx + 1];
  return fallback;
}

const repo = getFlag('--repo', 'FelipeAvella/voku');
const notes = getFlag(
  '--notes',
  `Voku ${tag} — Dictado por voz local con Parakeet Ultra + Silero VAD, modo reposo ultra-liviano y actualizaciones integradas.`,
);

const requireAll = args.includes('--require-all');

const platformFiles = [
  {
    key: 'win32-x64',
    local: `Voku Setup ${version}.exe`,
    assetName: `Voku-Setup-${version}.exe`,
  },
  {
    key: 'win32-x64-portable',
    local: `Voku Portable ${version}.exe`,
    assetName: `Voku-Portable-${version}.exe`,
  },
  {
    key: 'darwin-arm64',
    local: `Voku-${version}-arm64-mac.zip`,
    assetName: `Voku-${version}-arm64-mac.zip`,
  },
];

// Extra human-friendly downloads to attach to the release (e.g. macOS DMG)
const extraDownloadFiles = [
  {
    local: `Voku-${version}-arm64.dmg`,
    assetName: `Voku-${version}-arm64.dmg`,
  },
];

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

const stagingDir = path.join(releaseDir, '.gh-upload');
fs.rmSync(stagingDir, { recursive: true, force: true });
fs.mkdirSync(stagingDir, { recursive: true });

const platforms = {};
const uploadPaths = [];

for (const item of platformFiles) {
  const srcPath = path.join(releaseDir, item.local);
  if (!fs.existsSync(srcPath)) {
    console.warn(`[publish] Missing optional artifact: ${item.local}`);
    continue;
  }
  const stat = fs.statSync(srcPath);
  const sha256 = sha256File(srcPath);
  const stagedPath = path.join(stagingDir, item.assetName);
  fs.copyFileSync(srcPath, stagedPath);
  uploadPaths.push(stagedPath);

  platforms[item.key] = {
    filename: item.assetName,
    url: `https://github.com/${repo}/releases/download/${tag}/${item.assetName}`,
    sha256,
    size: stat.size,
  };
  console.log(
    `[publish] ${item.key}: ${item.assetName} (${(stat.size / (1024 * 1024)).toFixed(1)} MB) sha256=${sha256.slice(0, 12)}...`,
  );
}

for (const extra of extraDownloadFiles) {
  const srcPath = path.join(releaseDir, extra.local);
  if (!fs.existsSync(srcPath)) continue;
  const stagedPath = path.join(stagingDir, extra.assetName);
  fs.copyFileSync(srcPath, stagedPath);
  uploadPaths.push(stagedPath);
}

const missing = platformFiles.filter((item) => !platforms[item.key]);
if (requireAll && missing.length > 0) {
  console.error(`[publish] Missing artifacts: ${missing.map((item) => item.local).join(', ')}`);
  process.exit(1);
}

if (Object.keys(platforms).length === 0) {
  console.error(`[publish] No release artifacts found in ${releaseDir} for version ${version}`);
  process.exit(1);
}

/** The published manifest for this version, if there is one */
function readPublishedManifest() {
  let release;
  try {
    release = JSON.parse(
      execFileSync('gh', ['release', 'view', tag, '--repo', repo, '--json', 'assets'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
  } catch (err) {
    // Anything else (network, login) must stop here instead of dropping the other platforms
    if (/release not found/i.test(String(err.stderr))) return { exists: false, platforms: {} };
    throw err;
  }
  if (!release.assets.some((asset) => asset.name === 'latest.json')) {
    return { exists: true, platforms: {} };
  }
  const published = JSON.parse(
    execFileSync(
      'gh',
      ['release', 'download', tag, '--repo', repo, '--pattern', 'latest.json', '--output', '-'],
      { encoding: 'utf8' },
    ),
  );
  return { exists: true, platforms: published.version === version ? published.platforms : {} };
}

const published = readPublishedManifest();
const releaseExists = published.exists;

const manifest = {
  version,
  releasedAt: new Date().toISOString(),
  notes,
  platforms: { ...published.platforms, ...platforms },
};

const manifestPath = path.join(stagingDir, 'latest.json');
fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
fs.copyFileSync(manifestPath, path.join(releaseDir, 'latest.json'));
uploadPaths.push(manifestPath);

if (releaseExists) {
  console.log(`[publish] Updating existing GitHub Release ${tag} on ${repo}...`);
  execFileSync(
    'gh',
    ['release', 'upload', tag, ...uploadPaths, '--clobber', '--repo', repo],
    { stdio: 'inherit' },
  );
  execFileSync(
    'gh',
    ['release', 'edit', tag, '--title', `Voku ${tag}`, '--notes', notes, '--repo', repo],
    { stdio: 'inherit' },
  );
} else {
  console.log(`[publish] Creating GitHub Release ${tag} on ${repo}...`);
  execFileSync(
    'gh',
    [
      'release',
      'create',
      tag,
      ...uploadPaths,
      '--title',
      `Voku ${tag}`,
      '--notes',
      notes,
      '--latest',
      '--repo',
      repo,
    ],
    { stdio: 'inherit' },
  );
}

fs.rmSync(stagingDir, { recursive: true, force: true });
console.log(
  `[publish] Published Voku ${tag}: https://github.com/${repo}/releases/tag/${tag}`,
);
