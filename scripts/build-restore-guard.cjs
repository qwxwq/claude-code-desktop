'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
if (process.platform === 'win32') {
  const root = path.join(__dirname, '..');
  const compiler = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const folder = path.join(root, 'dist-electron');
  const exe = path.join(folder, 'restore-guard.exe');
  const source = path.join(root, 'electron', 'restoreGuard.cs');
  // csc embeds a fresh build ID. Running tests after packaging must not
  // invalidate the executable that was just verified against the ASAR.
  if (process.argv.includes('--ensure') && fs.existsSync(exe) &&
      fs.statSync(exe).mtimeMs >= Math.max(fs.statSync(source).mtimeMs, fs.statSync(__filename).mtimeMs)) process.exit(0);
  fs.mkdirSync(folder, { recursive: true });
  execFileSync(compiler, ['/nologo', '/optimize+', '/platform:x64', '/target:exe',
    '/out:' + exe, source],
  { windowsHide: true, stdio: 'inherit' });
}
