/**
 * electron-builder afterPack hook.
 *
 * All platforms: disables the Electron fuses that would let another local process
 * run its own code as Voku (and so inherit its Accessibility/Microphone grants).
 *
 * macOS: signs with a stable self-signed identity and the hardened runtime. macOS ties
 * permissions to the code signature; ad-hoc signatures change with every build, which
 * silently invalidates granted permissions after an update.
 *
 * The identity lives outside the repo, in VOKU_SIGNING_DIR (default
 * ~/.config/voku-signing): voku-signing.keychain-db + keychain-password.
 * Set VOKU_ALLOW_ADHOC=1 for throwaway local builds only.
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FuseV1Options, FuseVersion } = require('@electron/fuses');

const IDENTITY = 'Voku Code Signing';
// disable-library-validation has to stay: without an Apple Team ID, macOS refuses to load
// even Voku's own frameworks, and the app does not start
const ENTITLEMENTS = path.join(__dirname, '..', 'build', 'entitlements.mac.plist');

exports.default = async function afterPack(context) {
  const isMac = context.electronPlatformName === 'darwin';
  await context.packager.addElectronFuses(context, {
    version: FuseVersion.V1,
    resetAdHocDarwinSignature: isMac,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    // Only on macOS, where it has been tested: refuse a modified or replaced app.asar
    ...(isMac && {
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  });

  if (isMac) signMac(context);
};

function assertPrivate(file) {
  const stat = fs.statSync(file);
  if (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
    throw new Error(`[after-pack] ${file} must be owned by you with mode 0600.`);
  }
}

function signMac(context) {
  if (process.env.VOKU_ALLOW_ADHOC === '1') {
    console.warn('[after-pack] Ad-hoc build: permissions will not survive updates.');
    return;
  }

  const dir =
    process.env.VOKU_SIGNING_DIR || path.join(os.homedir(), '.config', 'voku-signing');
  const keychain = path.join(dir, 'voku-signing.keychain-db');
  const passwordFile = path.join(dir, 'keychain-password');
  if (!fs.existsSync(keychain) || !fs.existsSync(passwordFile)) {
    throw new Error(`[after-pack] Missing signing identity in ${dir}; refusing an ad-hoc release.`);
  }
  assertPrivate(keychain);
  assertPrivate(passwordFile);

  const { id: appId, productFilename } = context.packager.appInfo;
  const app = path.join(context.appOutDir, `${productFilename}.app`);
  const frameworks = path.join(app, 'Contents', 'Frameworks');
  const unpacked = path.join(app, 'Contents', 'Resources', 'app.asar.unpacked');
  const run = (cmd, args) =>
    execFileSync(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'] });
  const sign = (target, ...extra) =>
    run('codesign', [
      '--force', '--timestamp=none', '--options', 'runtime', ...extra,
      '--keychain', keychain, '--sign', IDENTITY, target,
    ]);

  // Password goes through stdin so it never shows up in the process list
  const password = fs.readFileSync(passwordFile, 'utf8').trim();
  execFileSync('security', ['-i'], {
    input: `unlock-keychain -p "${password}" "${keychain}"\n`,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  try {
    // Inside-out: native modules, frameworks (with their own nested code), helper apps, then Voku
    const natives = fs
      .readdirSync(unpacked, { recursive: true })
      .filter((name) => /\.(node|dylib)$/.test(name))
      .map((name) => path.join(unpacked, name))
      .filter((file) => fs.lstatSync(file).isFile());
    for (const file of natives) sign(file);
    const nested = fs.readdirSync(frameworks).map((name) => path.join(frameworks, name));
    for (const item of nested.filter((p) => !p.endsWith('.app'))) sign(item, '--deep');
    for (const item of nested.filter((p) => p.endsWith('.app'))) {
      sign(item, '--entitlements', ENTITLEMENTS);
    }
    sign(app, '--entitlements', ENTITLEMENTS);
  } finally {
    execFileSync('security', ['lock-keychain', keychain], { stdio: 'ignore' });
  }

  run('codesign', [
    '--verify', '--deep', '--strict',
    `-R=identifier "${appId}" and certificate leaf[subject.CN] = "${IDENTITY}"`, app,
  ]);
}
