#!/usr/bin/env node
/**
 * Signs latest.json so that installed copies only accept updates published by us.
 * Must match src/shared/update-signature.ts (tests/publish.test.js checks both together).
 *
 * The Ed25519 private key never goes in the repo. It is read from VOKU_UPDATE_KEY (PEM text,
 * used by GitHub Actions) or from update-key.pem in VOKU_SIGNING_DIR (default
 * ~/.config/voku-signing).
 *
 * To create one: node scripts/update-signing.mjs --generate
 * It prints the public key to add to src/shared/update-public-keys.json. Installed copies only
 * know the keys they shipped with: to change it, publish one version signed with the old key
 * that lists both, and drop the old one later.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SIGNING_CONTEXT = 'voku-update-feed-v1\n';
const KEYS_FILE = new URL('../src/shared/update-public-keys.json', import.meta.url);

const signingDir = () =>
  process.env.VOKU_SIGNING_DIR || path.join(os.homedir(), '.config', 'voku-signing');
const messageFor = (signed) => Buffer.from(SIGNING_CONTEXT + signed, 'utf8');
const encodePublicKey = (key) =>
  crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');

export function readTrustedKeys() {
  return JSON.parse(fs.readFileSync(KEYS_FILE, 'utf8'));
}

export function loadSigningKey(trustedKeys = readTrustedKeys()) {
  let pem = process.env.VOKU_UPDATE_KEY;
  if (!pem) {
    const file = path.join(signingDir(), 'update-key.pem');
    if (!fs.existsSync(file)) {
      throw new Error(`Missing the update signing key (${file} or VOKU_UPDATE_KEY).`);
    }
    if (process.platform !== 'win32' && (fs.statSync(file).mode & 0o077) !== 0) {
      throw new Error(`${file} must have mode 0600.`);
    }
    pem = fs.readFileSync(file, 'utf8');
  }
  const key = crypto.createPrivateKey(pem);
  if (!trustedKeys.includes(encodePublicKey(key))) {
    throw new Error('This signing key is not in update-public-keys.json: installed copies would reject it.');
  }
  return key;
}

/** The plain fields stay for versions older than 0.3.13, which do not know about signatures */
export function signManifest(manifest, key) {
  const signed = JSON.stringify(manifest);
  const signature = crypto.sign(null, messageFor(signed), key).toString('base64');
  return { ...manifest, signed, signature };
}

export function openManifest(feed, trustedKeys = readTrustedKeys()) {
  const valid =
    typeof feed?.signed === 'string' &&
    typeof feed.signature === 'string' &&
    trustedKeys.some((key) =>
      crypto.verify(
        null,
        messageFor(feed.signed),
        { key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' },
        Buffer.from(feed.signature, 'base64'),
      ),
    );
  if (!valid) throw new Error('latest.json does not carry a trusted signature.');
  return JSON.parse(feed.signed);
}

function generateKey() {
  const file = path.join(signingDir(), 'update-key.pem');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  // wx: never replaces an existing key
  fs.writeFileSync(file, privateKey.export({ format: 'pem', type: 'pkcs8' }), {
    mode: 0o600,
    flag: 'wx',
  });
  console.error(`Private key saved in ${file}. Public key:`);
  console.log(encodePublicKey(privateKey));
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain && process.argv.includes('--generate')) {
  generateKey();
}
