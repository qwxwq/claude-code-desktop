'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { buildSync } = require('esbuild');

const compiled = buildSync({
  entryPoints: [path.resolve(__dirname, '../electron/turnReviews.ts')],
  platform: 'node', bundle: true, write: false, format: 'cjs', target: 'node20',
}).outputFiles[0].text;
const day = 24 * 60 * 60 * 1000;
const text = file => fs.readFile(file, 'utf8');

// Exercise the real scan, archive, restore and pruning logic entirely in disposable
// workspaces. The Electron smoke test separately covers the OS encryption service.
async function fixture(t, limits = {}, overrides = {}, separateVolume = false) {
  const mod = { exports: {} };
  const api = { ...fs, ...overrides };
  // Simulate a profile on another volume without creating folders on a user's
  // second drive. Only the root comparison is simulated. All file I/O is real.
  const paths = separateVolume ? { ...path, parse(input) {
    const result = path.parse(input);
    return input === user ? { ...result, root: 'other-volume' } : result;
  } } : path;
  new Function('module', 'exports', 'require', compiled)(mod, mod.exports,
    id => id === 'node:fs/promises' ? api : id === 'node:path' ? paths : require(id));
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'turn-backups-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const user = path.join(base, 'profile');
  const data = path.join(user, 'claude-code-desktop');
  const root = path.join(base, 'workspace');
  const backups = path.join(data, 'restore-backups');
  const archive = id => path.join(data, 'turns', id + '.bin');
  await fs.mkdir(root);
  let now = Date.now();
  const advance = n => { now += n * day; };
  const protection = {
    isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(value),
    decryptString: value => value.toString('utf8'),
  };
  const restart = () => new mod.exports.TurnReviews(user, protection, { ...limits, now: () => now });
  const service = restart();
  const turn = async (name, before, after, cwd = root, oldMtime = false) => {
    const dest = path.join(cwd, name);
    if (before !== null) await fs.writeFile(dest, before);
    const cap = service.begin({ cwd, sessionId: randomUUID() });
    await service.capture(cap);
    if (after === null) await fs.unlink(dest);
    else {
      await fs.writeFile(dest, after);
      if (oldMtime) {
        const past = new Date(now - 365 * day);
        await fs.utimes(dest, past, past);
      }
    }
    const { id } = await service.finish(cap);
    await service.archive.prune();
    const { files } = await service.detail(id);
    assert.equal(files.length, 1);
    assert.equal(files[0].state, 'ready');
    const restore = (host = service) => host.restore(id, [files[0].id], name);
    return { dest, name, id, restore };
  };
  const backup = async (name = 'notes.txt', before = 'before', after = 'after', oldMtime = false) => {
    const item = await turn(name, before, after, root, oldMtime);
    const report = await item.restore();
    assert.deepEqual(report.failures, []);
    assert.deepEqual(report.restored, [name]);
    const dir = path.join(backups, item.id);
    assert(report.backupDirs.includes(dir));
    const files = await fs.readdir(dir);
    const original = files.find(file => file.endsWith('-' + name));
    assert(original, 'Missing original in ' + dir);
    return { ...item, dir, file: path.join(dir, original) };
  };
  return { base, root, service, restart, backups, archive, turn, backup, advance };
}

test('普通备份按原件字节计量，重启后仍受管理，手动清理不影响项目和审阅快照', async t => {
  const f = await fixture(t, { maxBytes: 1024, maxFiles: 5, retentionDays: 3 });
  const value = '用户的原件\r\n';
  const { id, dest, file } = await f.backup('文档.txt', 'draft', value);
  const host = f.restart();
  const stats = await host.storage();
  assert.equal(stats.backupCount, 1);
  assert.equal(stats.backupBytes, Buffer.byteLength(value));
  assert.equal(stats.managedCount, 1);
  assert.equal(stats.managedBytes, stats.backupBytes);
  assert.equal(stats.protectedCount, 0);
  assert.equal(stats.protectedBytes, 0);
  assert.equal(stats.snapshotCount, 1);
  assert.equal(stats.snapshotBytes, (await fs.stat(f.archive(id))).size);
  assert.equal(stats.maxBytes, 1024);
  assert.equal(stats.maxFiles, 5);
  assert.equal(stats.retentionDays, 3);
  assert.equal(stats.incomplete, false);
  assert.equal(await text(file), value);
  const result = await host.cleanupBackups();
  assert.equal(result.removed, 1);
  assert.equal(result.freedBytes, Buffer.byteLength(value));
  assert.equal(result.stats.backupCount, 0);
  assert.equal(result.stats.snapshotCount, 1);
  assert.equal(result.stats.snapshotBytes, stats.snapshotBytes);
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  assert.equal(await text(dest), 'draft');
  assert.equal((await f.restart().detail(id)).files[0].state, 'restored');
  assert.equal((await host.cleanupBackups()).removed, 0);
});

test('确认窗口打开后产生新备份，旧确认不能清除任一份原件', async t => {
  const f = await fixture(t);
  const a = await f.backup('a');
  const old = await f.service.storage();
  const b = await f.backup('b');
  await assert.rejects(f.service.cleanupBackups(false, old.cleanupToken), /列表已变化/);
  for (const file of [a.file, b.file]) assert.equal(await text(file), 'after');
  assert.equal((await f.service.cleanupBackups(false, (await f.service.storage()).cleanupToken)).removed, 2);
});

test('模拟异盘项目，登记和清理包含工作区备份，私密恢复不创建项目备份目录', async t => {
  const f = await fixture(t, {}, {}, true);
  const a = await f.turn('file', 'first', 'last');
  const result = await a.restore();
  const dir = path.join(f.root, '.claude-restore-' + a.id);
  assert.deepEqual(result.backupDirs, [dir]);
  assert.equal(await text(path.join(dir, '.gitignore')), '*\n');
  const host = f.restart();
  const stats = await host.storage();
  assert.equal(stats.managedCount, 1);
  assert.deepEqual(stats.directories, [dir]);
  assert.equal((await host.cleanupBackups(false, stats.cleanupToken)).removed, 1);
  assert.deepEqual(await fs.readdir(f.root), ['file']);
  const cap = await host.begin({ cwd: f.root, sessionId: 'secret', ephemeral: true });
  await host.capture(cap);
  await fs.writeFile(a.dest, 'private');
  const { id } = await host.finish(cap);
  const entry = (await host.detail(id)).files[0];
  assert.deepEqual((await host.restore(id, [entry.id], 'file')).restored, ['file']);
  assert.deepEqual(await fs.readdir(f.root), ['file']);
  assert.equal(await text(a.dest), 'first');
  assert.equal((await host.storage()).backupCount, 0);
});

test('已登记备份在用户编辑器中仍有打开的文件句柄，清理不会删除', async t => {
  const f = await fixture(t, { retentionDays: 1 });
  const item = await f.backup();
  const fd = await fs.open(item.file, 'r+');
  try {
    f.advance(2);
    assert.equal((await f.service.cleanupBackups(true)).removed, 0);
    assert.equal((await f.service.cleanupBackups()).removed, 0);
    await fd.writeFile('owner');
  } finally { await fd.close(); }
  assert.equal((await f.service.cleanupBackups()).removed, 0);
  assert.equal(await text(item.file), 'owner');
});

test('备份登记遇到磁盘满，移动前拒绝恢复，用户内容留在原路径', async t => {
  const f = await fixture(t, {}, {
    writeFile: async (file, ...args) => {
      if (file.includes('restore-receipts')) throw Object.assign(Error('out of disk space'), { code: 'ENOSPC' });
      return fs.writeFile(file, ...args);
    },
  });
  const item = await f.turn('full', 'old', 'new');
  const report = await item.restore();
  assert.equal(report.restored.length, 0);
  assert.equal(report.failures.length, 1);
  assert.equal(await text(item.dest), 'new');
  assert.equal((await f.service.storage()).backupCount, 0);
});

test('原件时间戳早于保留期仍按恢复时间计龄，过期清理仅移除到期项', async t => {
  const f = await fixture(t, { retentionDays: 3 });
  const a = await f.backup('first.txt', null, 'older', true);
  assert.equal((await f.service.cleanupBackups(true)).removed, 0);
  assert.equal(await text(a.file), 'older');
  f.advance(2);
  const b = await f.backup('second.txt', null, 'newer', true);
  f.advance(2);
  const result = await f.service.cleanupBackups(true);
  assert.equal(result.removed, 1);
  assert.equal(result.freedBytes, 5);
  assert.equal(result.stats.managedCount, 1);
  await assert.rejects(fs.stat(a.file), { code: 'ENOENT' });
  assert.equal(await text(b.file), 'newer');
});

test('审阅快照已清理，仍可在重启后独立统计和清理已登记备份', async t => {
  const f = await fixture(t);
  const { id, file, dest } = await f.backup();
  await fs.unlink(f.archive(id));
  const host = f.restart();
  assert.equal((await host.storage()).snapshotCount, 0);
  assert.equal((await host.storage()).managedCount, 1);
  assert.equal((await host.cleanupBackups()).removed, 1);
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  assert.equal(await text(dest), 'before');
});

test('旧版明文原件、用户手放的同名格式文件与中断恢复的 current 均不自动认领', async t => {
  const f = await fixture(t, { retentionDays: 1 });
  const { dir, file } = await f.backup();
  const legacy = path.join(f.backups, randomUUID());
  const staging = path.join(legacy, '.claude-restore-' + randomUUID());
  await fs.mkdir(staging, { recursive: true });
  const preserved = [path.join(legacy, 'abc123-report.txt'), path.join(dir, 'a1b2c3-other.txt'), path.join(staging, 'current')];
  for (const entry of preserved) await fs.writeFile(entry, 'unique');
  f.advance(10);
  const host = f.restart();
  const previous = await host.storage();
  assert(previous.protectedCount >= 2);
  assert(previous.protectedBytes >= 12);
  assert(previous.directories.length > 0);
  await host.cleanupBackups(true);
  await host.cleanupBackups(false);
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  for (const entry of preserved) assert.equal(await text(entry), 'unique');
});

for (const scenario of ['手动修改', '同名同内容替换', '额外的硬链接']) {
  test('备份发生' + scenario + '时，即使超过期限并手动清理也保留', async t => {
    const f = await fixture(t, { retentionDays: 1 });
    const { file } = await f.backup();
    const sibling = path.join(f.base, 'mine');
    if (scenario === '手动修改') await fs.writeFile(file, 'owner');
    if (scenario === '同名同内容替换') {
      await fs.rename(file, sibling);
      await fs.writeFile(file, 'after');
      const stat = await fs.stat(sibling);
      await fs.utimes(file, stat.atime, stat.mtime);
    }
    if (scenario === '额外的硬链接') await fs.link(file, sibling);
    const owner = (await fs.stat(file, { bigint: true })).ino;
    f.advance(10);
    const host = f.restart();
    for (const onlyExpired of [true, false]) {
      const result = await host.cleanupBackups(onlyExpired);
      assert.equal(result.removed, 0);
      assert.equal(result.freedBytes, 0);
      assert.equal((await fs.stat(file, { bigint: true })).ino, owner);
      assert.equal(await text(file), scenario === '手动修改' ? 'owner' : 'after');
    }
    if (scenario !== '手动修改') assert.equal(await text(sibling), 'after');
  });
}

test('已登记的轮次目录被换成指向同一原件的联接时，不沿联接清理', async t => {
  const f = await fixture(t);
  const { dir, file } = await f.backup();
  const external = path.join(f.base, 'outside');
  await fs.rename(dir, external);
  await fs.symlink(external, dir, process.platform === 'win32' ? 'junction' : 'dir');
  const result = await f.restart().cleanupBackups();
  assert.equal(result.removed, 0);
  assert.equal(await text(path.join(external, path.basename(file))), 'after');
  assert((await fs.lstat(dir)).isSymbolicLink());
});

async function attempt(item) {
  try {
    const report = await item.restore();
    if (report.restored.length) return true;
    assert.equal(report.failures.length, 1);
    assert.match(report.failures[0].reason, /备份|上限|容量|空间|限制|超限/);
  } catch (err) {
    if (err instanceof assert.AssertionError) throw err;
    assert.match(err.message, /备份|上限|容量|空间|限制|超限/);
  }
  return false;
}

test('单项大于总预算，在移动原件之前拒绝操作，文件标识和内容均不变', async t => {
  let moved = false;
  const f = await fixture(t, { maxBytes: 4 }, {
    rename: async (from, to) => {
      if (path.basename(from) === 'huge') moved = true;
      return fs.rename(from, to);
    },
  });
  const item = await f.turn('huge', 'draft', '12345');
  const identity = (await fs.stat(item.dest, { bigint: true })).ino;
  assert.equal(await attempt(item), false);
  assert.equal(moved, false);
  assert.equal((await fs.stat(item.dest, { bigint: true })).ino, identity);
  assert.equal(await text(item.dest), '12345');
  assert.equal((await f.service.storage()).backupCount, 0);
});

test('容量用尽不会淘汰新备份或改动目标，重建已删除文件无需增加备份', async t => {
  const f = await fixture(t, { maxBytes: 5, maxFiles: 4 });
  const first = await f.backup('first', null, '12345');
  const next = await f.turn('next', 'draft', 'x');
  assert.equal(await attempt(next), false);
  assert.equal(await text(next.dest), 'x');
  assert.equal(await text(first.file), '12345');
  const deleted = await f.turn('gone', 'original', null);
  assert.deepEqual((await deleted.restore()).restored, ['gone']);
  assert.equal(await text(deleted.dest), 'original');
  assert.equal((await f.service.storage()).managedBytes, 5);
  const cleanup = await f.service.cleanupBackups();
  assert.equal(cleanup.removed, 1);
  assert.equal(await attempt(next), true);
  assert.equal(await text(next.dest), 'draft');
});

test('字节数为零的备份也受文件数量限制', async t => {
  const f = await fixture(t, { maxFiles: 1, maxBytes: 256 });
  const first = await f.backup('empty', null, '');
  const next = await f.turn('another', null, '');
  assert.equal(await attempt(next), false);
  assert.equal(await text(first.file), '');
  assert.equal(await text(next.dest), '');
  const stats = await f.service.storage();
  assert.equal(stats.managedCount, 1);
  assert.equal(stats.managedBytes, 0);
});

test('独立工作区并发恢复，共用最后一份容量时只能有一项成功', async t => {
  const f = await fixture(t, { maxBytes: 5, maxFiles: 10 });
  const other = path.join(f.base, 'second-workspace');
  await fs.mkdir(other);
  const turns = [await f.turn('a', 'first', 'agent'), await f.turn('b', 'second', 'agent', other)];
  const wins = await Promise.all(turns.map(attempt));
  assert.equal(wins.filter(Boolean).length, 1);
  assert.equal(await text(turns[0].dest), wins[0] ? 'first' : 'agent');
  assert.equal(await text(turns[1].dest), wins[1] ? 'second' : 'agent');
  const stats = await f.restart().storage();
  assert.equal(stats.managedBytes, 5);
  assert.equal(stats.managedCount, 1);
});

test('编辑器在最后核对后才写入的内容，不能被登记为可自动清除的普通备份', async t => {
  let editor;
  const f = await fixture(t, { retentionDays: 1 }, {
    unlink: async file => {
      if (editor && path.basename(file) === 'current') {
        await editor.writeFile('owner');
        await editor.sync();
        await editor.close();
        editor = undefined;
      }
      return fs.unlink(file);
    },
  });
  const item = await f.turn('edited', 'draft', 'agent');
  editor = await fs.open(item.dest, 'r+');
  t.after(async () => { await editor?.close(); });
  const result = await item.restore();
  assert.equal(editor, undefined);
  assert.equal(await text(item.dest), 'draft');
  const [dir] = result.backupDirs;
  const files = await fs.readdir(dir);
  const name = files.find(name => name.endsWith('-edited'));
  assert(name);
  const saved = path.join(dir, name);
  assert.equal(await text(saved), 'owner');
  f.advance(10);
  const host = f.restart();
  assert.equal((await host.cleanupBackups(true)).removed, 0);
  assert.equal((await host.cleanupBackups(false)).removed, 0);
  assert.equal(await text(saved), 'owner');
});
