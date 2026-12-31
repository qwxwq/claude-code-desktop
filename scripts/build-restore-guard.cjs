'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { withTempRun, identity } = require('./temp-run.cjs');
const { publish, ensureFolder, fingerprint, receiptFile } = require('./artifacts.cjs');

function guard({ env, directory }) {
  if (process.platform !== 'win32') return;
  const root = fs.realpathSync.native(path.join(__dirname, '..'));
  const folder = path.join(root, 'dist-electron');
  const name = 'restore-guard.exe';
  const exe = path.join(folder, name);
  const source = path.join(root, 'electron', 'restoreGuard.cs');
  const receipt = receiptFile(root, 'dist-electron', name);
  const stage = directory('guard');
  const output = path.join(stage, name);
  ensureFolder(folder);

  // csc embeds a new build ID. Keep a verified, current binary byte-for-byte
  // stable across packaging and test:review. An existing pre-receipt build
  // can only be adopted if the packaged ASAR records the same executable.
  if (fs.existsSync(exe)) {
    identity(exe, false);
    if (fs.statSync(exe).mtimeMs >= fs.statSync(source).mtimeMs) {
      if (fs.existsSync(receipt)) {
        identity(receipt, false);
        if (fs.readFileSync(receipt, 'utf8') !== fingerprint(exe)) throw new Error('Edited guard: ' + exe);
        return;
      }
      const asar = path.join(root, 'release', 'win-unpacked', 'resources', 'app.asar');
      if (fs.existsSync(asar)) {
        const info = require('@electron/asar').statFile(asar, 'dist-electron/' + name);
        if (info?.integrity?.hash === createHash('sha256').update(fs.readFileSync(exe)).digest('hex')) {
          fs.copyFileSync(exe, output, fs.constants.COPYFILE_EXCL);
        }
      }
    }
  }
  if (!fs.existsSync(output)) {
    const compiler = path.join(env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    execFileSync(compiler, ['/nologo', '/optimize+', '/platform:x64', '/target:exe', '/out:' + output, source],
      { env, windowsHide: true, stdio: 'inherit' });
  }
  publish(root, stage, 'dist-electron', [name]);
}

if (require.main === module) withTempRun(guard).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = { guard };
