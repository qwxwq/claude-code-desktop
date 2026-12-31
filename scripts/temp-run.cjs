'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const real = fs.realpathSync.native;
const protectedName = /^(?:\.git|\.claude|\.claude-restore-.*|restore-(?:backups|receipts)|release-backup.*|backups?)$|\.(?:bak|backup)$/i;

function identity(file, directory) {
  const s = fs.lstatSync(file, { bigint: true });
  if ((directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1n) ||
      s.isSymbolicLink() || real(file) !== file) {
    throw new Error('Unexpected link or file type: ' + file);
  }
  return [s.dev, s.ino, s.birthtimeNs].join('/');
}

function check(file, directory, id) {
  if (identity(file, directory) !== id) throw new Error('Path replaced: ' + file);
}

// The disposer closes over the original identities. It never takes a deletion
// path from argv, the environment, a saved manifest or a previous process.
function createRun() {
  const project = real(path.join(__dirname, '..'));
  const temp = real(os.tmpdir());
  // Publishing uses rename, which must stay on one volume.
  const parent = fs.statSync(project).dev === fs.statSync(temp).dev ? temp : project;
  const parentId = identity(parent, true);
  const root = fs.mkdtempSync(path.join(parent, 'ccd-'));
  const rootId = identity(root, true);
  const marker = path.join(root, '.owner');
  const token = randomUUID();
  fs.writeFileSync(marker, token, { flag: 'wx', mode: 0o600 });
  const markerId = identity(marker, false);
  const dirs = new Map();
  function directory(name) {
    if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error('Invalid scratch directory name');
    verify();
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    dirs.set(dir, identity(dir, true));
    return dir;
  }
  function verify() {
    check(parent, true, parentId);
    check(root, true, rootId);
    check(marker, false, markerId);
    if (fs.readFileSync(marker, 'utf8') !== token) throw new Error('Run marker changed');
  }
  function planRemoval() {
    verify();
    const plan = [];
    function visit(dir) {
      for (const name of fs.readdirSync(dir)) {
        const file = path.join(dir, name);
        if (file === marker) continue;
        if (dir === root) {
          if (!dirs.has(file)) throw new Error('Unknown top-level entry: ' + file);
          check(file, true, dirs.get(file));
        }
        if (protectedName.test(name)) throw new Error('Protected entry: ' + file);
        const folder = fs.lstatSync(file).isDirectory();
        const id = identity(file, folder);
        if (folder) visit(file);
        plan.push({ file, folder, id });
      }
    }
    // Preflight the whole tree before deleting anything. Never recursively
    // delete an uninspected directory or follow a junction to its target.
    visit(root);
    plan.push({ file: marker, folder: false, id: markerId }, { file: root, folder: true, id: rootId });
    return plan;
  }
  async function cleanup() {
    try {
      const plan = planRemoval();
      verify();
      for (const { file, folder, id } of plan) {
        for (let attempt = 0; ; attempt++) {
          try {
            if (file === marker || (attempt && file !== root)) verify();
            check(file, folder, id);
            if (folder) fs.rmdirSync(file);
            else fs.unlinkSync(file);
            break;
          } catch (error) {
            // Retry only the original entry. Never adopt new files on retry.
            if (attempt >= 5 || !['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(error.code)) throw error;
            await delay(100 * 2 ** attempt);
          }
        }
      }
      console.log('[cleanup] Removed ' + root);
    } catch (error) {
      throw new Error('[cleanup] Check retained directory ' + root + ' — ' + error.message, { cause: error });
    }
  }
  return { directory, cleanup };
}

async function withTempRun(task) {
  const run = createRun();
  let failure;
  try {
    const tmp = run.directory('tmp');
    const env = { ...process.env };
    // The Windows child environment is case-insensitive, unlike a plain JS object.
    for (const key of Object.keys(env)) {
      if (/^(TEMP|TMP|TMPDIR|NODE_COMPILE_CACHE|NODE_DISABLE_COMPILE_CACHE)$/i.test(key)) delete env[key];
    }
    Object.assign(env, { TMP: tmp, TEMP: tmp, TMPDIR: tmp, NODE_DISABLE_COMPILE_CACHE: '1' });
    return await task({ env, directory: run.directory });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await run.cleanup();
    } catch (error) {
      if (!failure) throw error;
      console.error(error.message);
    }
  }
}

module.exports = { withTempRun, identity, protectedName };
