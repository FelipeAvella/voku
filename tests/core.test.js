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

test('ModelManager discovers shared T3 Code models if installed locally', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voku-test-'));
  try {
    const mm = new ModelManager(tmpDir);
    const resolved = mm.resolveModels('Q8_0');
    const t3Asr = path.join(
      os.homedir(),
      '.t3',
      'userdata',
      'speech',
      'models',
      'parakeet-ultra-Q8_0.gguf',
    );
    if (fs.existsSync(t3Asr)) {
      assert.equal(resolved.asr.source, 't3-shared');
      assert.equal(resolved.asr.path, t3Asr);
      assert.equal(resolved.vad.source, 't3-shared');
    } else {
      assert.equal(resolved.asr.source, 'missing');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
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
