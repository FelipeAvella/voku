/**
 * electron-builder afterPack hook: signs Voku.app with a stable self-signed identity.
 *
 * macOS ties Accessibility and Microphone permissions to the code signature. Ad-hoc
 * signatures change with every build, which silently invalidates granted permissions
 * after an update, so releases must always be signed with the same certificate.
 *
 * The identity lives outside the repo, in VOKU_SIGNING_DIR (default
 * ~/.config/voku-signing): voku-signing.keychain-db + keychain-password.
 * Set VOKU_ALLOW_ADHOC=1 for throwaway local builds only.
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const IDENTITY = 'Voku Code Signing';

exports.default = async function signMac(context) {
  if (context.electronPlatformName !== 'darwin') return;
  if (process.env.VOKU_ALLOW_ADHOC === '1') {
    console.warn('[sign-mac] Ad-hoc build: permissions will not survive updates.');
    return;
  }

  const dir =
    process.env.VOKU_SIGNING_DIR || path.join(os.homedir(), '.config', 'voku-signing');
  const keychain = path.join(dir, 'voku-signing.keychain-db');
  const passwordFile = path.join(dir, 'keychain-password');
  if (!fs.existsSync(keychain) || !fs.existsSync(passwordFile)) {
    throw new Error(`[sign-mac] Missing signing identity in ${dir}; refusing an ad-hoc release.`);
  }

  const appId = context.packager.appInfo.id;
  const app = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
  );
  const run = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'] });

  try {
    execFileSync(
      'security',
      ['unlock-keychain', '-p', fs.readFileSync(passwordFile, 'utf8').trim(), keychain],
      { stdio: 'ignore' },
    );
  } catch {
    // Never surface the original error: it contains the command line with the password
    throw new Error('[sign-mac] Could not unlock the signing keychain.');
  }

  run('codesign', [
    '--force', '--deep', '--timestamp=none', '--keychain', keychain, '--sign', IDENTITY, app,
  ]);
  run('codesign', ['--verify', '--deep', '--strict', `-R=identifier "${appId}" and certificate leaf[subject.CN] = "${IDENTITY}"`, app]);
};
