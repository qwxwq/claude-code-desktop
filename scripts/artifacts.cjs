'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { identity, protectedName } = require('./temp-run.cjs');

function ensureFolder(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir);
  identity(dir, true);
}

// Include the relative names and empty folders. Adding even one unrelated
// file to a managed directory must stop replacement of that directory.
function fingerprint(target) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  function visit(file) {
    const s = fs.lstatSync(file);
    identity(file, s.isDirectory());
    // The root can be our own release-backup-* during a swap. Its contents
    // must pass the same validation as the original generated directory.
    if (file !== target && protectedName.test(path.basename(file))) throw new Error('Protected artifact: ' + file);
    hash.update(JSON.stringify([path.relative(target, file), s.isDirectory() ? null : s.size]));
    if (s.isDirectory()) {
      for (const name of fs.readdirSync(file).sort()) visit(path.join(file, name));
    } else {
      const fd = fs.openSync(file, 'r');
      try {
        let bytes;
        while ((bytes = fs.readSync(fd, buffer))) hash.update(buffer.subarray(0, bytes));
      } finally {
        fs.closeSync(fd);
      }
    }
  }
  visit(target);
  return hash.digest('hex');
}

// Only accept fixed output names supplied by the build, never paths from a
// previous receipt. In particular, release/ itself is never a swap target.
function receiptFile(root, folder, name) {
  return path.join(root, '.desktop-build', (folder || 'renderer') + '-' + name + '.sha256');
}

function publish(root, stage, folder, names) {
  identity(root, true);
  identity(stage, true);
  if (!['', 'dist-electron', 'release'].includes(folder)) throw new Error('Invalid output folder');
  const dest = path.join(root, folder);
  const receipts = path.join(root, '.desktop-build');
  ensureFolder(dest);
  ensureFolder(receipts);

  const entries = names.map(name => {
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name) || protectedName.test(name) || (!folder && name !== 'dist')) {
      throw new Error('Invalid output name: ' + name);
    }
    const source = path.join(stage, name);
    const target = path.join(dest, name);
    const receipt = receiptFile(root, folder, name);
    const next = fingerprint(source);
    const before = fs.existsSync(target) ? fingerprint(target) : null;
    let last = null;
    if (fs.existsSync(receipt)) {
      identity(receipt, false);
      last = fs.readFileSync(receipt, 'utf8');
      if (!/^[a-f0-9]{64}$/.test(last)) throw new Error('Invalid build receipt: ' + receipt);
    }
    if (before && before !== next && before !== last) {
      throw new Error('Refusing to overwrite unrecognised or edited output: ' + target);
    }
    return { source, target, receipt, last, next, before, backup: path.join(stage, 'release-backup-' + name) };
  });

  const moved = [];
  try {
    for (const item of entries) {
      const { source, target, before, next, backup } = item;
      if (next === before) continue;
      identity(dest, true);
      if (before) fs.renameSync(target, backup);
      moved.push(item);
      if (before && fingerprint(backup) !== before) throw new Error('Output changed: ' + target);
      if (fs.existsSync(target)) throw new Error('Output appeared: ' + target);
      fs.renameSync(source, target);
      item.installed = true;
      if (fingerprint(target) !== next) throw new Error('Output verification failed: ' + target);
    }
  } catch (error) {
    for (const { source, target, next, installed, before, backup } of moved.reverse()) {
      try {
        if (installed) {
          if (fingerprint(target) !== next) throw new Error('Output changed: ' + target);
          fs.renameSync(target, source);
        }
        if (before) {
          if (fs.existsSync(target)) throw new Error('Target occupied: ' + target);
          fs.renameSync(backup, target);
        }
      } catch (failure) {
        // The protected backup name prevents the outer cleanup from deleting it.
        console.error('Rollback incomplete:', failure.message, backup);
      }
    }
    throw error;
  }

  for (const { source, receipt, next, last } of entries) {
    if (last === next) continue;
    identity(receipts, true);
    const pending = source + '.sha256';
    fs.writeFileSync(pending, next, { flag: 'wx' });
    fs.renameSync(pending, receipt);
  }
  for (const { backup, before } of moved) {
    if (!before) continue;
    if (fingerprint(backup) !== before) throw new Error('Retaining changed backup: ' + backup);
    // Only a verified, superseded generated output is disposable.
    fs.renameSync(backup, path.join(stage, 'superseded-' + path.basename(backup)));
  }
}

module.exports = { publish, ensureFolder, fingerprint, receiptFile };
