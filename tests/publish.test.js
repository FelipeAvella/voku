const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { openSignedFeed } = require('../dist/shared/update-signature.js');

const repoRoot = path.join(__dirname, '..');

/** A copy of the project with its own key, so nothing here depends on the real one */
function makeProject(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voku-publish-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['scripts', 'release', 'src/shared', 'keys']) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  for (const name of ['publish-github-release.mjs', 'update-signing.mjs']) {
    fs.copyFileSync(path.join(repoRoot, 'scripts', name), path.join(root, 'scripts', name));
  }
  fs.writeFileSync(path.join(root, 'package.json'), '{"version":"9.0.0"}');
  const artifacts = ['Voku Setup 9.0.0.exe', 'Voku Portable 9.0.0.exe', 'Voku-9.0.0-arm64-mac.zip'];
  for (const name of artifacts) fs.writeFileSync(path.join(root, 'release', name), name);

  const run = (script, ...args) =>
    spawnSync(process.execPath, [path.join(root, 'scripts', script), ...args], {
      encoding: 'utf8',
      env: { ...process.env, VOKU_SIGNING_DIR: path.join(root, 'keys'), VOKU_UPDATE_KEY: '' },
    });
  const trust = (...keys) =>
    fs.writeFileSync(path.join(root, 'src/shared/update-public-keys.json'), JSON.stringify(keys));
  return { root, run, trust, feedPath: path.join(root, 'release', 'latest.json') };
}

test('The published list is signed the way the app expects', (t) => {
  const { root, run, trust, feedPath } = makeProject(t);
  const key = run('update-signing.mjs', '--generate').stdout.trim();
  assert.notEqual(run('update-signing.mjs', '--generate').status, 0, 'never replaces a key');

  trust();
  assert.match(run('publish-github-release.mjs', '--sign-only').stderr, /installed copies would reject/);
  trust(key);
  const signed = run('publish-github-release.mjs', '--sign-only', '--require-all', '--notes', 'Ñandú «10 mm»');
  assert.equal(signed.status, 0, signed.stderr);

  const feed = JSON.parse(fs.readFileSync(feedPath, 'utf8'));
  const { signed: _text, signature: _signature, ...plain } = feed;
  const opened = openSignedFeed(feed, [key]);
  assert.deepEqual(opened, plain, 'older versions read the same content');
  assert.equal(opened.notes, 'Ñandú «10 mm»');
  assert.equal(Object.keys(opened.platforms).length, 3);

  // The upload step refuses anything that is not exactly what was signed
  fs.appendFileSync(path.join(root, 'release', 'Voku Setup 9.0.0.exe'), 'x');
  assert.match(run('publish-github-release.mjs', '--signed').stderr, /does not match/);
  fs.writeFileSync(feedPath, JSON.stringify({ ...feed, signature: crypto.randomBytes(64).toString('base64') }));
  assert.match(run('publish-github-release.mjs', '--signed').stderr, /trusted signature/);
});

test('The app only trusts valid Ed25519 update keys', () => {
  const keys = require('../dist/shared/update-public-keys.json');
  assert.ok(keys.length > 0, 'without a key no update could ever be installed');
  for (const key of keys) {
    const parsed = crypto.createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' });
    assert.equal(parsed.asymmetricKeyType, 'ed25519');
  }
});
