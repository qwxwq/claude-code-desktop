'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { withTempRun } = require('../scripts/temp-run.cjs');
const { execute } = require('../scripts/run.cjs');
const { publish } = require('../scripts/artifacts.cjs');

const write = (file, text = 'fixture') => fs.writeFileSync(file, text, { flag: 'wx' });
const read = file => fs.readFileSync(file, 'utf8');

// Nest fault injection runs so their intentionally retained fixtures are
// themselves bounded by the outer test run, also under direct node --test.
function fixture(fn) {
  return withTempRun(async ({ env }) => {
    const keys = ['TMP', 'TEMP', 'TMPDIR'];
    const previous = keys.map(key => process.env[key]);
    for (const key of keys) process.env[key] = env.TEMP;
    try {
      await fn(env.TEMP);
    } finally {
      keys.forEach((key, i) => {
        if (previous[i] === undefined) delete process.env[key];
        else process.env[key] = previous[i];
      });
    }
  });
}

test('only the current temporary root is removed, including Electron profiles', () => fixture(async parent => {
  const sibling = path.join(parent, 'ccd-old123');
  fs.mkdirSync(sibling);
  write(path.join(sibling, 'mine.txt'));
  let root;
  await withTempRun(({ env, directory }) => {
    root = path.dirname(env.TEMP);
    assert.equal(env.TMP, env.TEMP);
    assert.equal(env.TMPDIR, env.TEMP);
    assert.equal(env.NODE_COMPILE_CACHE, undefined);
    for (const name of ['roaming', 'local', 'profile', 'package']) write(path.join(directory(name), 'data'));
    assert.throws(() => directory('../escape'));
  });
  assert(!fs.existsSync(root));
  assert.equal(read(path.join(sibling, 'mine.txt')), 'fixture');
}));

test('a failing child keeps its exit code and its temporary files are removed', async () => {
  let root;
  await assert.rejects(withTempRun(({ env }) => {
    root = path.dirname(env.TEMP);
    return execute(process.execPath, ['-e',
      "require('fs').writeFileSync(require('path').join(require('os').tmpdir(),'output'),'test');process.exit(23)"], env);
  }), { exitCode: 23 });
  assert(!fs.existsSync(root));
});

test('a failed spawn still cleans the workspace', async () => {
  let root;
  await assert.rejects(withTempRun(({ env }) => {
    root = path.dirname(env.TEMP);
    return execute(path.join(env.TEMP, 'missing.exe'), [], env);
  }), { code: 'ENOENT' });
  assert(!fs.existsSync(root));
});

test('one run cannot clean up a concurrent run', () => withTempRun(async ({ env }) => {
  const first = path.join(env.TEMP, 'first');
  write(first);
  await withTempRun(second => assert.notEqual(second.env.TEMP, env.TEMP));
  assert.equal(read(first), 'fixture');
}));

for (const kind of ['marker', 'replaced directory', 'foreign entry', 'junction', 'hard link', 'backup', 'project']) {
  test('stop before deleting files on ' + kind, () => fixture(async parent => {
    let root, file, link, special;
    const external = path.join(parent, 'external');
    fs.mkdirSync(external);
    const mine = path.join(external, 'mine');
    write(mine);
    try {
      await assert.rejects(withTempRun(({ env }) => {
        root = path.dirname(env.TEMP);
        file = path.join(env.TEMP, 'first');
        write(file);
        if (kind === 'marker') fs.writeFileSync(path.join(root, '.owner'), 'changed');
        if (kind === 'foreign entry') write(path.join(root, 'unknown'));
        if (kind === 'replaced directory') {
          fs.renameSync(env.TEMP, path.join(parent, 'moved'));
          fs.mkdirSync(env.TEMP);
          write(file);
        }
        if (kind === 'junction' || kind === 'hard link') {
          link = path.join(env.TEMP, 'jump');
          if (kind === 'junction') fs.symlinkSync(external, link, process.platform === 'win32' ? 'junction' : 'dir');
          else fs.linkSync(mine, link);
        }
        if (kind === 'backup' || kind === 'project') {
          special = path.join(env.TEMP, kind === 'backup' ? 'restore-backups' : '.git');
          fs.mkdirSync(special);
          write(path.join(special, 'keep'));
        }
      }), /Check retained directory/);
      assert.equal(read(file), 'fixture');
      assert.equal(read(mine), 'fixture');
      if (special) assert.equal(read(path.join(special, 'keep')), 'fixture');
    } finally {
      if (link) fs.unlinkSync(link);
      if (special) fs.renameSync(special, path.join(parent, 'mock'));
    }
  }));
}

test('transient file lock is retried', async t => {
  const unlink = fs.unlinkSync;
  let attempts = 0;
  t.mock.method(fs, 'unlinkSync', file => {
    if (path.basename(file) === 'locked' && ++attempts === 1) {
      throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    }
    return unlink(file);
  });
  await withTempRun(({ env }) => write(path.join(env.TEMP, 'locked')));
  assert.equal(attempts, 2);
});

function packaging(fn) {
  return fixture(async root => {
    const release = path.join(root, 'release');
    fs.mkdirSync(release);
    const live = path.join(release, 'win-unpacked');
    const fresh = (text, extra = false) => {
      const stage = fs.mkdtempSync(path.join(root, 'stage-'));
      fs.mkdirSync(path.join(stage, 'win-unpacked'));
      write(path.join(stage, 'win-unpacked', 'app'), text);
      if (extra) write(path.join(stage, 'setup.exe'), text);
      return () => publish(root, stage, 'release', extra ? ['win-unpacked', 'setup.exe'] : ['win-unpacked']);
    };
    await fn({ live, release, fresh });
  });
}

test('repeated packaging replaces only unchanged generated outputs', () => packaging(({ live, release, fresh }) => {
  const mine = path.join(release, 'my-release.zip');
  write(mine);
  fresh('one', true)();
  const id = fs.statSync(live, { bigint: true }).ino;
  fresh('one', true)();
  assert.equal(fs.statSync(live, { bigint: true }).ino, id);
  fresh('two', true)();
  assert.equal(read(path.join(live, 'app')), 'two');
  assert.equal(read(path.join(release, 'setup.exe')), 'two');
  assert.equal(read(mine), 'fixture');
}));

for (const scenario of ['extra file', 'edited output', 'unowned output']) {
  test('packaging preserves ' + scenario, () => packaging(({ fresh, live }) => {
    if (scenario !== 'unowned output') fresh('one')();
    else fs.mkdirSync(live);
    const file = path.join(live, scenario === 'extra file' ? 'mine.txt' : 'app');
    fs.writeFileSync(file, 'manual');
    assert.throws(fresh('two'), /Refusing to overwrite/);
    assert.equal(read(file), 'manual');
  }));
}

test('failed second install rolls back the first and preserves both originals', t => packaging(({ live, fresh, release }) => {
  fresh('one', true)();
  const move = fs.renameSync;
  const setup = path.join(release, 'setup.exe');
  t.mock.method(fs, 'renameSync', (src, dest) => {
    if (dest === setup && path.basename(src) === 'setup.exe') throw new Error('locked');
    move(src, dest);
  });
  assert.throws(fresh('two', true), /locked/);
  assert.equal(read(path.join(live, 'app')), 'one');
  assert.equal(read(setup), 'one');
}));

test('a competing edit blocks rollback and protects the recovery copy from cleanup', t => packaging(async ({ fresh, release }) => {
  fresh('one', true)();
  const move = fs.renameSync;
  const setup = path.join(release, 'setup.exe');
  const warnings = [];
  t.mock.method(console, 'error', (...args) => warnings.push(args.join(' ')));
  t.mock.method(fs, 'renameSync', (src, dest) => {
    if (dest === setup && path.basename(src) === 'setup.exe') {
      write(setup, 'manual');
      throw new Error('concurrent change');
    }
    move(src, dest);
  });
  let recovery;
  try {
    await assert.rejects(withTempRun(({ directory }) => {
      const stage = directory('package');
      recovery = path.join(stage, 'release-backup-setup.exe');
      write(path.join(stage, 'setup.exe'), 'two');
      publish(path.dirname(release), stage, 'release', ['setup.exe']);
    }), /concurrent change/);
    assert.equal(read(setup), 'manual');
    assert.equal(read(recovery), 'one');
    assert(warnings.some(line => line.includes('Rollback incomplete')));
    assert(warnings.some(line => line.includes('Check retained directory')));
  } finally {
    // Only this synthetic fixture is returned to the outer test for disposal.
    if (recovery && fs.existsSync(recovery)) move(recovery, path.join(release, 'fixture'));
  }
}));

test('a changed file encountered while retrying a lock survives', t => fixture(async parent => {
  const unlink = fs.unlinkSync;
  let first = true, replaced;
  t.mock.method(fs, 'unlinkSync', file => {
    if (file === replaced && first) {
      first = false;
      fs.renameSync(file, path.join(parent, 'old'));
      write(file, 'user file');
      throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    }
    return unlink(file);
  });
  await assert.rejects(withTempRun(({ env }) => {
    replaced = path.join(env.TEMP, 'locked');
    write(replaced);
  }), /Path replaced/);
  assert.equal(read(replaced), 'user file');
}));

test('a clean Windows guard build is reusable and rejects local edits', { skip: process.platform !== 'win32' }, () =>
  fixture(async root => {
    for (const folder of ['scripts', 'electron']) fs.mkdirSync(path.join(root, folder));
    for (const name of ['scripts/build-restore-guard.cjs', 'scripts/temp-run.cjs', 'scripts/artifacts.cjs', 'electron/restoreGuard.cs']) {
      fs.copyFileSync(path.resolve(__dirname, '..', name), path.join(root, name), fs.constants.COPYFILE_EXCL);
    }
    const { guard } = require(path.join(root, 'scripts/build-restore-guard.cjs'));
    const file = path.join(root, 'dist-electron', 'restore-guard.exe');
    await withTempRun(guard);
    const original = fs.readFileSync(file);
    assert.equal(original.subarray(0, 2).toString(), 'MZ');
    await withTempRun(guard);
    assert.deepEqual(fs.readFileSync(file), original);
    fs.writeFileSync(file, 'user change');
    await assert.rejects(withTempRun(guard), /Edited guard/);
    assert.equal(read(file), 'user change');
  }));
