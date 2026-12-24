const { spawn } = require('node:child_process');
const path = require('node:path');

// Always clear ELECTRON_RUN_AS_NODE so launching from inside Electron-based terminals
// (such as T3 Code or VS Code) starts the real Electron GUI runtime.
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const electronBinary = require('electron');
const appRoot = path.resolve(__dirname, '..');
const args = [appRoot, ...process.argv.slice(2)];

const child = spawn(electronBinary, args, {
  stdio: 'inherit',
  env,
});

child.on('exit', (code) => {
  process.exit(code ?? 0);
});
