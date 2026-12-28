const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Main-process modules import Electron; replace it with the few pieces they touch
const workers = [];
const electron = {
  app: { getVersion: () => '0.3.0', isPackaged: false },
  globalShortcut: { register: () => true, unregister: () => {} },
  utilityProcess: {
    fork: () => {
      const child = Object.assign(new EventEmitter(), {
        sent: [],
        postMessage: (msg) => child.sent.push(msg),
        kill: () => {},
        reply: (type, result) => {
          const { id } = child.sent.find((m) => m.type === type);
          child.emit('message', { id, ok: true, result });
        },
      });
      workers.push(child);
      return child;
    },
  },
};
require.cache[require.resolve('electron')] = { exports: electron, loaded: true };

const { SettingsStore } = require('../dist/main/settings-store.js');
const { SpeechWorkerClient, EngineUnloadedError } = require('../dist/main/speech-worker-client.js');
const { ShortcutManager } = require('../dist/main/shortcut-manager.js');
const { AppUpdater, parseCertificateRequirement } = require('../dist/main/updater.js');
const { parseUpdateManifest } = require('../dist/shared/update-manifest.js');
const { openSignedFeed } = require('../dist/shared/update-signature.js');
const { DEFAULT_SETTINGS, IPC_CHANNELS } = require('../dist/shared/types.js');

function makeStoreDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voku-store-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'Voku');
  fs.mkdirSync(dir);
  return { root, dir, open: () => new SettingsStore(dir, path.join(root, 't3.json')) };
}

const crypto = require('node:crypto');
const feedKeys = crypto.generateKeyPairSync('ed25519');
const publicKeyOf = ({ publicKey }) =>
  publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const trusted = [publicKeyOf(feedKeys)];
function signFeed(content, { privateKey } = feedKeys) {
  const signed = JSON.stringify(content);
  const message = Buffer.from(`voku-update-feed-v1\n${signed}`);
  return { ...content, signed, signature: crypto.sign(null, message, privateKey).toString('base64') };
}

const item = (text) => ({
  id: text, timestamp: 1, text, durationMs: 1, inferenceMs: 1, pasted: true,
});

test('SettingsStore sets a damaged file aside instead of overwriting it', (t) => {
  const { dir, open } = makeStoreDir(t);
  fs.writeFileSync(path.join(dir, 'settings.json'), '{"shortcut": "F8", ');
  fs.writeFileSync(path.join(dir, 'history.json'), 'x');
  const store = open();
  assert.equal(store.getSettings().shortcut, DEFAULT_SETTINGS.shortcut);
  store.updateSettings({ language: 'es' });
  store.addHistoryItem(item('hola'));

  assert.match(
    fs.readFileSync(path.join(dir, store.getDamagedBackup()), 'utf8'),
    /"shortcut": "F8"/,
  );
  assert.ok(fs.readdirSync(dir).some((name) => name.startsWith('history.damaged-')));
  const reopened = open();
  assert.equal(reopened.getSettings().language, 'es');
  assert.equal(reopened.getDamagedBackup(), null);
});

test('SettingsStore ignores unknown keys and invalid values', (t) => {
  const { dir, open } = makeStoreDir(t);
  fs.writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify({ shortcut: null, language: 'pt', customWords: 'x', extra: 1 }),
  );
  const store = open();
  assert.equal(store.getSettings().shortcut, 'Alt+H');
  assert.equal(store.getSettings().language, 'pt');
  assert.equal('extra' in store.getSettings(), false);

  store.updateSettings({ updateServerUrl: 'https://example.com/voku' });
  store.updateSettings({ updateServerUrl: 'http://example.com', useVad: 'no' });
  assert.equal(store.getSettings().updateServerUrl, 'https://example.com/voku');
  assert.equal(store.getSettings().useVad, true);
  store.updateSettings({ updateServerUrl: ' ' });
  assert.equal(store.getSettings().updateServerUrl, DEFAULT_SETTINGS.updateServerUrl);
});

test('SettingsStore keeps memory and disk in step when a save fails', (t) => {
  const { dir, open } = makeStoreDir(t);
  const store = open();
  t.mock.method(fs, 'renameSync', () => {
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  });
  assert.throws(() => store.updateSettings({ language: 'en' }), /disk full/);
  assert.equal(store.getSettings().language, 'auto');
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')), []);
});

test('SettingsStore migrates, caps the history and clears the old copy too', (t) => {
  const { root, open } = makeStoreDir(t);
  const legacy = path.join(root, 'Dictado Local');
  fs.mkdirSync(legacy);
  fs.writeFileSync(path.join(legacy, 'settings.json'), '{"language":"es"}');
  fs.writeFileSync(
    path.join(legacy, 'history.json'),
    JSON.stringify([{ ...item('viejo'), rawText: 'eh viejo' }]),
  );
  const store = open();
  assert.equal(store.wasMigratedFromLegacy(), true);
  assert.equal(store.getSettings().language, 'es');
  assert.deepEqual(store.getHistory(), [item('viejo')]);

  for (let i = 0; i < 120; i++) store.addHistoryItem(item(`n${i}`));
  assert.equal(store.getHistory().length, 100);
  store.clearHistory();
  assert.deepEqual(open().getHistory(), []);
  assert.equal(fs.existsSync(path.join(legacy, 'history.json')), false);
});

test('SettingsStore clears damaged history copies but keeps damaged settings', (t) => {
  const { root, open } = makeStoreDir(t);
  const { dir } = open();
  fs.writeFileSync(path.join(dir, 'history.json'), '[{"text":"privado"');
  fs.writeFileSync(path.join(dir, 'history.json.123.tmp'), '[{"text":"privado"');
  fs.writeFileSync(path.join(dir, 'settings.damaged-1.json'), '{');
  const store = open();
  assert.ok(fs.readdirSync(dir).some((name) => name.startsWith('history.damaged-')));
  store.clearHistory();
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.startsWith('history')),
    ['history.json'],
  );
  assert.equal(fs.existsSync(path.join(dir, 'settings.damaged-1.json')), true);
});

test('SettingsStore reports a failed T3 Code import', (t) => {
  const { root, open } = makeStoreDir(t);
  const store = open();
  fs.writeFileSync(path.join(root, 't3.json'), 'broken');
  assert.equal(store.importT3CustomWords().added, null);
  fs.writeFileSync(
    path.join(root, 't3.json'),
    JSON.stringify({ speechCustomWords: [{ term: 'Nuevo', aliases: [] }] }),
  );
  assert.equal(store.importT3CustomWords().added, 1);
});

test('SpeechWorkerClient: an unloaded worker exiting late does not break its replacement', async () => {
  workers.length = 0;
  let crashes = 0;
  const client = new SpeechWorkerClient(() => crashes++);
  const first = client.load('a', null);
  client.unload();
  await assert.rejects(first, EngineUnloadedError);

  const second = client.load('a', null);
  workers[0].emit('exit');
  workers[1].reply('load', { loaded: true, backend: 'x' });
  await second;
  assert.equal(client.isLoaded(), true);
  assert.equal(crashes, 0);

  const job = client.transcribeFinal(new Float32Array(4), {});
  workers[1].emit('exit');
  await assert.rejects(job, /inesperadamente/);
  assert.equal(client.isLoaded(), false);
  assert.equal(crashes, 1);
});

test('ShortcutManager rejects shortcuts that ordinary typing would trigger', () => {
  const shortcuts = new ShortcutManager();
  for (const accel of ['Shift+A', 'A', 'Shift+Space']) {
    assert.equal(shortcuts.registerPrimary(accel, () => {}).ok, false, accel);
  }
  for (const accel of ['Alt+H', 'F8', 'Control+Shift+A', 'Shift+F8']) {
    assert.equal(shortcuts.registerPrimary(accel, () => {}).ok, true, accel);
  }
});

test('parseUpdateManifest drops artifacts it could not install safely', () => {
  const good = { filename: 'Voku-1.exe', url: 'x', sha256: 'A'.repeat(64), size: 5 };
  const manifest = parseUpdateManifest({
    version: '1.0.0',
    platforms: {
      good,
      traversal: { ...good, filename: '../Voku.exe' },
      dots: { ...good, filename: '..' },
      unsigned: { ...good, sha256: '' },
      sizeless: { ...good, size: undefined },
    },
  });
  assert.deepEqual(Object.keys(manifest.platforms), ['good']);
  assert.equal(manifest.platforms.good.sha256, 'a'.repeat(64));
  assert.equal(parseUpdateManifest({ version: 3 }), null);
  assert.equal(parseUpdateManifest(null), null);
});

test('openSignedFeed only trusts the exact text signed with a known key', () => {
  const content = { version: '9.0.0', platforms: {} };
  const feed = signFeed(content);
  assert.deepEqual(openSignedFeed(feed, trusted), content);
  // Unsigned fields are only there for older versions and must not leak in
  assert.deepEqual(openSignedFeed({ ...feed, version: '99.0.0' }, trusted), content);
  // A retired key next to the current one
  const other = crypto.generateKeyPairSync('ed25519');
  assert.deepEqual(openSignedFeed(feed, [publicKeyOf(other), ...trusted]), content);

  const forged = JSON.stringify({ ...content, version: '99.0.0' });
  for (const bad of [
    content,
    { ...feed, signed: forged },
    { ...feed, signature: '' },
    signFeed(content, other),
    { signed: feed.signed, signature: crypto.sign(null, Buffer.from(feed.signed), feedKeys.privateKey).toString('base64') },
    null,
    'x',
  ]) {
    assert.equal(openSignedFeed(bad, trusted), null);
  }
  assert.equal(openSignedFeed(feed, []), null);
});

test('AppUpdater ignores a list that Voku did not sign', async (t) => {
  let feed = { version: '9.0.0', platforms: {} };
  const server = require('node:http').createServer((_req, res) => res.end(JSON.stringify(feed)));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const updater = new AppUpdater(() => {}, trusted);
  for (const other of [feed, signFeed(feed, crypto.generateKeyPairSync('ed25519'))]) {
    feed = other;
    const state = await updater.checkForUpdates(`http://127.0.0.1:${server.address().port}`);
    assert.equal(state.phase, 'error');
    assert.match(state.error, /firma de Voku/);
    assert.equal(state.latestVersion, null);
  }
});

test('AppUpdater says so when the new version lacks this platform', async (t) => {
  const server = require('node:http').createServer((_req, res) =>
    res.end(JSON.stringify(signFeed({ version: '9.0.0', platforms: {} }))),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const updater = new AppUpdater(() => {}, trusted);
  const state = await updater.checkForUpdates(`http://127.0.0.1:${server.address().port}`);
  assert.equal(state.phase, 'error');
  assert.match(state.error, /9\.0\.0/);
});

test('AppUpdater downloads once, verifies the file and rejects a tampered one', async (t) => {
  const file = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(50_000, 7)]);
  let served = file;
  let downloads = 0;
  const artifact = {
    filename: `voku-test-${process.pid}.exe`,
    url: 'file.exe',
    sha256: require('node:crypto').createHash('sha256').update(file).digest('hex'),
    size: file.length,
  };
  const server = require('node:http').createServer((req, res) => {
    if (req.url === '/file.exe') {
      downloads++;
      res.end(served);
    } else res.end(JSON.stringify(signFeed({ version: '9.0.0', platforms: { [`${process.platform}-${process.arch}`]: artifact } })));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dest = path.join(os.tmpdir(), 'voku-updates', artifact.filename);
  electron.app.isPackaged = true;
  // Stops right after the verified download, whatever system runs the tests
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => {
    Object.defineProperty(process, 'platform', platform);
    electron.app.isPackaged = false;
    server.close();
    fs.rmSync(dest, { force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const updater = new AppUpdater(() => {}, trusted);
  await updater.checkForUpdates(url);
  Object.defineProperty(process, 'platform', { ...platform, value: 'test' });

  const quit = () => assert.fail('must not quit');
  const [state] = await Promise.all([
    updater.downloadAndInstall(url, quit),
    updater.downloadAndInstall(url, quit),
  ]);
  assert.match(state.error, /no soportada/);
  assert.equal(downloads, 1);
  assert.deepEqual(fs.readFileSync(dest), file);

  served = Buffer.from(file);
  served[100] ^= 1;
  assert.match((await updater.downloadAndInstall(url, quit)).error, /SHA-256/);
  assert.equal(fs.existsSync(dest), false);
});

test('parseCertificateRequirement only accepts certificate-based signatures', () => {
  const signed = 'identifier "com.synkru.voku" and certificate leaf = H"abc"';
  assert.equal(parseCertificateRequirement(`designated => ${signed}\n`), signed);
  assert.equal(parseCertificateRequirement('# designated => cdhash H"abc"\n'), null);
});

test('preload channels match the shared list', () => {
  const preload = fs.readFileSync(path.join(__dirname, '../dist/preload/preload.js'), 'utf8');
  const block = /const CHANNELS = (\{[\s\S]*?\});/.exec(preload)[1];
  assert.deepEqual(new Function(`return ${block}`)(), { ...IPC_CHANNELS });
});
