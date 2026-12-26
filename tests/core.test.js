const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { postProcessTranscript } = require('../dist/main/post-processor.js');
const { ModelManager } = require('../dist/main/model-manager.js');
const { SpeechEngine } = require('../dist/main/speech-engine.js');
const { compareSemver } = require('../dist/shared/semver.js');
const { fetchSecureUpdate, isSecureUpdateUrl } = require('../dist/shared/update-url.js');
const { DEFAULT_CUSTOM_WORDS } = require('../dist/shared/types.js');

test('compareSemver compares versions accurately', () => {
  assert.equal(compareSemver('0.3.0', '0.2.1'), 1);
  assert.equal(compareSemver('0.3.0', '0.3.0'), 0);
  assert.equal(compareSemver('0.3.0', '0.3.1'), -1);
  assert.equal(compareSemver('v1.0.0', '0.9.9'), 1);
  assert.equal(compareSemver('0.10.0', '0.3.9'), 1);
  assert.equal(compareSemver('0.4.0-beta.1', '0.4.0'), -1);
  assert.equal(compareSemver('0.4.0-beta.1', '0.3.9'), 1);
});

test('postProcessTranscript removes Spanish/English vocal fillers without deleting real words', () => {
  const res1 = postProcessTranscript(
    'Eh, hola equipo, mmm, este es un ejemplo bueno para probar, uh, el dictado.',
    { removeFillerWords: true, customWords: [] },
  );
  assert.equal(
    res1,
    'Hola equipo, este es un ejemplo bueno para probar, el dictado.',
  );

  const res2 = postProcessTranscript('Uhh, check this out, hmm, please.', {
    removeFillerWords: true,
    customWords: [],
  });
  assert.equal(res2, 'Check this out, please.');
});

test('postProcessTranscript keeps units, foreign words and sentence endings', () => {
  const clean = (text, language) =>
    postProcessTranscript(text, { removeFillerWords: true, customWords: [], language });
  for (const text of [
    'Una broca de 10 mm de grosor.',
    'Mide 25 mm. Luego cortamos.',
    'Batería de 100 Ah.',
    'Estou em casa com um amigo.',
    'Wir treffen uns um 8 Uhr.',
    'Edita el archivo .env ahora.',
  ]) {
    assert.equal(clean(text), text);
  }
  assert.equal(clean('Nos vemos mañana, eh. ¿Te parece?'), 'Nos vemos mañana. ¿Te parece?');
  assert.equal(clean('¡Ah, qué bien!'), '¡Qué bien!');
  assert.equal(clean('Um, check this out.', 'en'), 'Check this out.');
});

test('postProcessTranscript never rewrites what another word produced', () => {
  const customWords = [
    { term: 'T3 Code', aliases: ['te tres code'] },
    { term: 'Codex', aliases: ['code'] },
  ];
  assert.equal(
    postProcessTranscript('abre te tres code y code', { removeFillerWords: false, customWords }),
    'abre T3 Code y Codex',
  );
});

test('postProcessTranscript applies custom word aliases and CamelCase split matches', () => {
  const words = [
    ...DEFAULT_CUSTOM_WORDS,
    { term: 'NextAuth', aliases: [] },
    { term: 'OpenCode', aliases: [] },
  ];
  const res = postProcessTranscript(
    'Quiero usar el dictado de Cheft Recode junto con next auth y open-code desde Chief Recode.',
    {
      removeFillerWords: true,
      customWords: words,
    },
  );
  assert.equal(
    res,
    'Quiero usar el dictado de T3 Code junto con NextAuth y OpenCode desde T3 Code.',
  );
});

test('ModelManager prefers shared T3 Code models and falls back to the installed quality', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'voku-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const shared = path.join(home, '.t3', 'userdata', 'speech', 'models');
  const mm = new ModelManager(path.join(home, 'voku'), [fetch], home);
  assert.equal(mm.resolveForLoading('Q8_0').asr.source, 'missing');

  fs.mkdirSync(shared, { recursive: true });
  const q4 = path.join(shared, 'parakeet-ultra-Q4_K_M.gguf');
  fs.writeFileSync(q4, 'GGUF');
  fs.truncateSync(q4, 486_280_096); // sparse, takes no disk space
  assert.equal(mm.resolveModels('Q4_K_M').asr.source, 't3-shared');
  assert.equal(mm.resolveModels('Q8_0').asr.source, 'missing');
  assert.equal(mm.resolveForLoading('Q8_0').asr.path, q4);
});

test('SpeechEngine loads Parakeet Ultra + Silero VAD and filters silence cleanly', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voku-eng-'));
  const mm = new ModelManager(tmpDir);
  const resolved = mm.resolveModels('Q8_0');

  if (!resolved.asr.path) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    t.skip('Parakeet Ultra GGUF not present locally');
    return;
  }

  const engine = new SpeechEngine();
  try {
    await engine.load(resolved.asr.path, resolved.vad.path);
    assert.equal(engine.isLoaded(), true);
    assert.ok(engine.getBackendDescription().length > 0);

    const silence = new Float32Array(16000);
    const out = await engine.transcribeFinal(silence, {
      language: 'auto',
      useVad: true,
      vocabulary: ['T3 Code', 'Voku'],
    });
    assert.equal(out.hadSpeech, false);
    assert.equal(out.text, '');
  } finally {
    engine.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('isSecureUpdateUrl rejects plain HTTP feeds except loopback', () => {
  assert.equal(isSecureUpdateUrl('https://github.com/x/latest.json'), true);
  assert.equal(isSecureUpdateUrl('http://127.0.0.1:8080/latest.json'), true);
  assert.equal(isSecureUpdateUrl('http://192.168.1.10/latest.json'), false);
  assert.equal(isSecureUpdateUrl('http://localhost.evil.com/latest.json'), false);
  assert.equal(isSecureUpdateUrl('file:///C:/latest.json'), false);
  assert.equal(isSecureUpdateUrl('nope'), false);
});

test('fetchSecureUpdate follows safe redirects and stops at an insecure hop', async (t) => {
  const http = require('node:http');
  const server = http.createServer((req, res) => {
    const to = {
      '/ok': '/final',
      '/insecure': 'http://insecure.invalid/latest.json',
      '/loop': '/loop',
    }[req.url];
    if (to) res.writeHead(302, { location: to }).end();
    else res.end('done');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  assert.equal(await (await fetchSecureUpdate(`${base}/ok`)).text(), 'done');
  await assert.rejects(fetchSecureUpdate(`${base}/insecure`), /https/);
  await assert.rejects(fetchSecureUpdate(`${base}/loop`), /redirecciones/);
});

const crypto = require('node:crypto');
const { downloadResumable } = require('../dist/main/resumable-download.js');

const MODEL = Buffer.concat([Buffer.from('GGUF'), crypto.randomBytes(300_000)]);
const MODEL_SHA = crypto.createHash('sha256').update(MODEL).digest('hex');

/** Serves MODEL through `handler(req, res, requestNumber)` and downloads it to a temp dir. */
async function downloadFrom(t, handler, overrides = {}) {
  const http = require('node:http');
  const ranges = [];
  const server = http.createServer((req, res) => {
    ranges.push(req.headers.range ?? null);
    handler(req, res, ranges.length);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voku-dl-'));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const destPath = path.join(dir, 'models', 'model.gguf');
  const run = () =>
    downloadResumable({
      url: `http://127.0.0.1:${server.address().port}/model.gguf`,
      destPath,
      sizeBytes: MODEL.length,
      sha256: MODEL_SHA,
      fetchers: [fetch],
      signal: new AbortController().signal,
      retryDelaysMs: [5, 5],
      stallTimeoutMs: 300,
      ...overrides,
    });
  return { run, ranges, destPath };
}

function serveRange(req, res, body = MODEL) {
  const start = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0);
  if (start > 0) {
    res.writeHead(206, { 'content-range': `bytes ${start}-${body.length - 1}/${body.length}` });
  }
  res.end(body.subarray(start));
}

test('downloadResumable resumes after a dropped and a stalled connection', async (t) => {
  const { run, ranges, destPath } = await downloadFrom(t, (req, res, n) => {
    if (n === 1) {
      res.writeHead(200, { 'content-length': MODEL.length });
      res.write(MODEL.subarray(0, 100_000), () => setTimeout(() => res.destroy(), 50));
    } else if (n === 2) {
      const start = Number(/bytes=(\d+)-/.exec(req.headers.range)[1]);
      res.writeHead(206, { 'content-range': `bytes ${start}-${MODEL.length - 1}/${MODEL.length}` });
      res.write(MODEL.subarray(start, start + 50_000)); // ...and never ends
    } else serveRange(req, res);
  });
  await run();
  assert.deepEqual(fs.readFileSync(destPath), MODEL);
  assert.deepEqual(ranges, [null, 'bytes=100000-', 'bytes=150000-']);
  assert.equal(fs.existsSync(`${destPath}.part`), false);
});

test('downloadResumable starts over when the server ignores Range', async (t) => {
  const { run, destPath } = await downloadFrom(t, (_req, res) => res.end(MODEL));
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(`${destPath}.part`, MODEL.subarray(0, 1000));
  await run();
  assert.deepEqual(fs.readFileSync(destPath), MODEL);
});

test('downloadResumable rejects web pages and corrupt files without installing them', async (t) => {
  const portal = await downloadFrom(t, (_req, res) => res.end('<html>login</html>'));
  await assert.rejects(portal.run(), /página web/);
  assert.equal(portal.ranges.length, 3);
  assert.equal(fs.existsSync(portal.destPath), false);

  const corrupt = Buffer.from(MODEL);
  corrupt[5000] ^= 0xff;
  const bad = await downloadFrom(t, (req, res) => serveRange(req, res, corrupt));
  await assert.rejects(bad.run(), /SHA-256/);
  assert.equal(bad.ranges.length, 2);
  assert.equal(fs.existsSync(bad.destPath), false);
});

test('downloadResumable falls back to the next network stack and explains failures', async (t) => {
  const certError = () =>
    Promise.reject(
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('bad chain'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }),
      }),
    );
  const ok = await downloadFrom(t, (req, res) => serveRange(req, res), { fetchers: [certError, fetch] });
  await ok.run();
  assert.deepEqual(fs.readFileSync(ok.destPath), MODEL);

  const blocked = await downloadFrom(t, (req, res) => serveRange(req, res), { fetchers: [certError] });
  await assert.rejects(blocked.run(), /antivirus.*UNABLE_TO_VERIFY_LEAF_SIGNATURE/);
});

test('downloadResumable stops on cancel and keeps the partial for later', async (t) => {
  const abort = new AbortController();
  const { run, destPath } = await downloadFrom(
    t,
    (_req, res) => void res.write(MODEL.subarray(0, 100_000)),
    { signal: abort.signal, stallTimeoutMs: 5000, onProgress: (n) => n >= 100_000 && abort.abort() },
  );
  await assert.rejects(run(), { name: 'AbortError' });
  assert.equal(fs.statSync(`${destPath}.part`).size, 100_000);
});

test('ModelManager treats a truncated model as missing', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voku-trunc-'));
  try {
    const mm = new ModelManager(tmpDir);
    const file = path.join(mm.getLocalModelsDir(), 'parakeet-ultra-Q4_K_M.gguf');
    fs.writeFileSync(file, 'GGUF');
    fs.truncateSync(file, 200 * 1024 * 1024);
    assert.notEqual(mm.resolveModels('Q4_K_M').asr.path, file);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
