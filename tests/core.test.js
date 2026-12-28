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
  const light = path.join(shared, 'cohere-transcribe-2.0-nano-Q4_K_M.gguf');
  fs.writeFileSync(light, 'GGUF');
  fs.truncateSync(light, 334_728_224); // sparse, takes no disk space
  assert.equal(mm.resolveModels('cohere-2.0-nano').asr.source, 't3-shared');
  assert.equal(mm.resolveModels('Q8_0').asr.source, 'missing');
  assert.equal(mm.resolveForLoading('Q8_0').asr.path, light);
});

test('SpeechEngine loads Parakeet Ultra + Silero VAD and filters silence cleanly', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voku-eng-'));
  const mm = new ModelManager(tmpDir, [fetch]);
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

test('SpeechEngine never returns a transcript stuck in a loop', async () => {
  const { hasRepeatedPhrase, isRunaway, keepBeforeLoop } = require('../dist/main/speech-engine.js');
  const seconds = (n) => n * 16000;
  const loop = `La mesa mide 10 mm. Hola, esta es una ${'médica '.repeat(500)}`;
  assert.equal(isRunaway(loop, seconds(12)), true);
  assert.equal(isRunaway('Una frase dicha muy rápido, casi sin respirar entre palabras.', seconds(2)), false);
  assert.equal(keepBeforeLoop(loop, seconds(12)), 'La mesa mide 10 mm.');
  assert.ok(keepBeforeLoop('médica '.repeat(500), seconds(2)).length <= 100);

  const short = 'La mesa mide 10 mil 10 mil 10 mil 10 mil 80 mm.';
  assert.equal(hasRepeatedPhrase(short), true);
  assert.equal(hasRepeatedPhrase('Vale 100 000 100 000 100 000 100 000 en total.'), true);
  assert.equal(hasRepeatedPhrase('No, no, no. Eso es muy muy grande y ya, ya está.'), false);

  class OutputTruncated extends Error {
    partialResult = result('A medias');
  }
  const result = (text) => ({ text, rawText: text, language: 'es' });
  const speech = Float32Array.from({ length: seconds(12) }, (_, i) => Math.sin(i / 10) / 2);
  const run = async (answers, preview = false) => {
    const lengths = [];
    const engine = new SpeechEngine();
    engine.mod = { OutputTruncated };
    engine.asrSession = {
      run: async (pcm) => {
        lengths.push(pcm.length);
        const answer = answers[lengths.length - 1];
        if (answer instanceof Error) throw answer;
        return result(answer);
      },
    };
    const options = { language: 'es', useVad: false, vocabulary: [] };
    const out = await engine[preview ? 'transcribePreview' : 'transcribeFinal'](speech, options);
    return { text: out.text, runs: lengths.length, longer: lengths.at(-1) > lengths[0] };
  };
  assert.deepEqual(await run(['Todo bien.']), { text: 'Todo bien.', runs: 1, longer: false });
  assert.deepEqual(await run([loop, 'Todo bien.']), { text: 'Todo bien.', runs: 2, longer: true });
  assert.deepEqual(await run([loop, loop, loop]), { text: 'La mesa mide 10 mm.', runs: 3, longer: true });
  assert.deepEqual(await run([new OutputTruncated(), 'Todo bien.']), { text: 'Todo bien.', runs: 2, longer: true });
  assert.equal((await run([loop, short, 'Todo bien.'])).text, 'Todo bien.');
  // Said that way on purpose: it comes out the same every time and is kept
  assert.equal((await run(['No no no no.', 'No no no no.', 'No no no no.'])).text, 'No no no no.');
  assert.equal((await run([loop], true)).runs, 1);
  await assert.rejects(run([new Error('GPU perdida')]), /GPU perdida/);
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

test('assessComputer recommends by capacity', () => {
  const { assessComputer } = require('../dist/main/model-manager.js');
  const GIB = 1024 ** 3;
  assert.deepEqual(assessComputer(3.8 * GIB, 8), { recommendedModel: 'cohere-2.0-nano', canRunLargeModel: false });
  assert.deepEqual(assessComputer(7.8 * GIB, 8), { recommendedModel: 'Q8_0', canRunLargeModel: false });
  assert.deepEqual(assessComputer(15.8 * GIB, 8), { recommendedModel: 'Q8_0', canRunLargeModel: true });
});

test('ModelManager treats a truncated model as missing', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voku-trunc-'));
  try {
    const mm = new ModelManager(tmpDir, [fetch]);
    const file = path.join(mm.getLocalModelsDir(), 'cohere-transcribe-2.0-nano-Q4_K_M.gguf');
    fs.writeFileSync(file, 'GGUF');
    fs.truncateSync(file, 200 * 1024 * 1024);
    assert.notEqual(mm.resolveModels('cohere-2.0-nano').asr.path, file);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ModelManager only uses files whose contents are the original ones', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'voku-verify-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const vad = Buffer.concat([Buffer.from('GGUF'), crypto.randomBytes(500)]);
  const spec = (filename, body) => ({
    name: filename,
    filename,
    url: `https://huggingface.co/x/${filename}`,
    sizeBytes: body.length,
    sha256: crypto.createHash('sha256').update(body).digest('hex'),
  });
  const asrSpec = spec('asr.gguf', MODEL);
  const catalog = {
    Q8_0: asrSpec,
    'cohere-2.0-nano': spec('light.gguf', vad),
    'cohere-2.0': spec('large.gguf', vad),
    VAD: spec('vad.gguf', vad),
  };
  let downloads = 0;
  const fetcher = async () => (downloads++, new Response(MODEL));
  const open = () => new ModelManager(path.join(home, 'voku'), [fetcher], home, catalog);
  const mm = open();
  const shared = path.join(home, '.t3', 'userdata', 'speech', 'models', 'asr.gguf');
  const local = path.join(mm.getLocalModelsDir(), 'asr.gguf');
  fs.mkdirSync(path.dirname(shared), { recursive: true });
  fs.writeFileSync(path.join(mm.getLocalModelsDir(), 'vad.gguf'), vad);

  // Same size and valid header, other contents
  const fake = Buffer.from(MODEL);
  fake[9000] ^= 1;
  fs.writeFileSync(shared, fake);
  fs.writeFileSync(local, fake);
  assert.equal(mm.resolveModels('Q8_0').asr.path, shared);
  const resolved = await mm.verifyForLoading('Q8_0');
  assert.equal(resolved.asr.path, null);
  assert.equal(resolved.asr.altered, true);
  assert.ok(resolved.vad.path);

  await mm.ensureModelsDownloaded('Q8_0');
  assert.equal(downloads, 1);
  assert.equal((await mm.verifyForLoading('Q8_0')).asr.path, local);
  assert.deepEqual(fs.readFileSync(shared), fake, 'files of other apps are left alone');

  // Remembered after a restart, but not if the file changes later, even with its old date
  const stat = fs.statSync(local);
  fs.writeFileSync(local, fake);
  fs.utimesSync(local, stat.atime, stat.mtime);
  assert.equal((await open().verifyForLoading('Q8_0')).asr.path, null);
});

test('The previous light model keeps working until its replacement is ready', async (t) => {
  const { sanitizeSettings } = require('../dist/main/settings-store.js');
  const { DEFAULT_SETTINGS } = require('../dist/shared/types.js');
  assert.equal(sanitizeSettings({ modelQuality: 'Q4_K_M' }, DEFAULT_SETTINGS).modelQuality, 'cohere-2.0-nano');

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'voku-retired-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const old = Buffer.concat([Buffer.from('GGUF'), crypto.randomBytes(500)]);
  const spec = (filename, body) => ({
    name: filename,
    filename,
    url: `https://huggingface.co/x/${filename}`,
    sizeBytes: body.length,
    sha256: crypto.createHash('sha256').update(body).digest('hex'),
  });
  const mm = new ModelManager(path.join(home, 'voku'), [async () => new Response(MODEL)], home, {
    'cohere-2.0-nano': spec('nano.gguf', MODEL),
    Q8_0: spec('balanced.gguf', MODEL),
    'cohere-2.0': spec('large.gguf', MODEL),
    retired: spec('old.gguf', old),
    VAD: spec('vad.gguf', old),
  });
  const inModels = (name) => path.join(mm.getLocalModelsDir(), name);
  fs.writeFileSync(inModels('old.gguf'), old);
  fs.writeFileSync(inModels('vad.gguf'), old);
  fs.writeFileSync(inModels('balanced.gguf'), MODEL);

  assert.equal(mm.getOptions()[0].installed, false);
  assert.equal((await mm.verifyForLoading('cohere-2.0-nano')).asr.path, inModels('old.gguf'));

  await mm.ensureModelsDownloaded('cohere-2.0-nano');
  assert.ok(fs.existsSync(inModels('old.gguf')), 'may still be loaded');
  assert.equal((await mm.verifyForLoading('cohere-2.0-nano')).asr.path, inModels('nano.gguf'));
  assert.ok(!fs.existsSync(inModels('old.gguf')));
});

test('Models are only downloaded from Hugging Face, whatever the redirects say', async (t) => {
  const { isTrustedModelUrl, fetchModelWithNode } = require('../dist/main/model-source.js');
  for (const url of [
    'https://huggingface.co/handy-computer/x',
    'https://us.aws.cdn.hf.co/xet/1?sig=a',
    'https://cdn-lfs.huggingface.co/a',
  ]) {
    assert.equal(isTrustedModelUrl(url), true, url);
  }
  for (const url of [
    'http://huggingface.co/x',
    'https://huggingface.co.evil.com/x',
    'https://evilhf.co/x',
    'https://hf.space/x',
    'https://huggingface.co@evil.com/x',
    'https://user:pass@huggingface.co/x',
    'https://huggingface.co:8443/x',
    'file:///etc/passwd',
    'nope',
  ]) {
    assert.equal(isTrustedModelUrl(url), false, url);
  }

  const visited = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    visited.push(url);
    const to = { 'https://huggingface.co/ok': 'https://cdn.hf.co/file', 'https://huggingface.co/bad': 'https://evil.com/file' }[url];
    return to ? new Response(null, { status: 302, headers: { location: to } }) : new Response('done');
  });
  assert.equal(await (await fetchModelWithNode('https://huggingface.co/ok', {})).text(), 'done');
  await assert.rejects(fetchModelWithNode('https://huggingface.co/bad', {}), /desviada a evil\.com/);
  assert.equal(visited.includes('https://evil.com/file'), false);
});
