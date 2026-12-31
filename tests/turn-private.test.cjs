'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { buildSync } = require('esbuild');

const code = buildSync({
  entryPoints: [path.resolve(__dirname, '../electron/turnReviews.ts')], platform: 'node',
  bundle: true, write: false, format: 'cjs', target: 'node20',
}).outputFiles[0].text;

async function fixture(t, noHelper = false) {
  const mod = { exports: {} };
  const calls = [];
  const files = [];
  const fileApi = { ...fs };
  for (const name of ['writeFile', 'mkdir', 'rename', 'link', 'unlink']) {
    fileApi[name] = (...args) => { files.push([name, args[0]]); return fs[name](...args); };
  }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => {
    if (id === 'node:fs/promises') return fileApi;
    if (id === 'node:child_process') return { spawn: (exe, args, opts) => {
      calls.push({ exe, args, opts });
      return require(id).spawn(noHelper ? exe + '.absent' : exe, args, opts);
    }};
    return require(id);
  });
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'private-turn-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'project');
  await fs.mkdir(root);
  const profile = path.join(base, 'profile');
  const service = new mod.exports.TurnReviews(profile, {
    isEncryptionAvailable() { throw Error('must not access persistent storage'); },
  });
  const file = name => path.join(root, name);
  const write = (name, text) => fs.writeFile(file(name), text);
  const read = name => fs.readFile(file(name), 'utf8');
  const start = async () => {
    const c = service.begin({ cwd: root, sessionId: 'secret', ephemeral: true });
    await service.capture(c);
    return c;
  };
  const end = async c => {
    const { id } = await service.finish(c);
    const detail = await service.detail(id);
    assert.equal(detail.privateMode, true);
    assert.equal(detail.backupTarget, '');
    assert.deepEqual(detail.backupDirs, []);
    const entry = name => detail.files.find(f => f.path === name);
    const restore = name => service.restore(id, [entry(name).id], name);
    return { id, detail, entry, restore };
  };
  const check = async () => {
    assert.deepEqual(await fs.readdir(base), ['project']);
    assert(!((await fs.readdir(root, { recursive: true })).some(name => name.includes('.claude-restore-'))));
    assert(!files.some(([op]) => op !== 'mkdir'), 'no Node writes, stages or fallback backups');
    for (const call of calls) {
      assert.deepEqual(call.args, []);
      assert.equal(call.opts.windowsHide, true);
      assert(!JSON.stringify(call).includes(root));
    }
  };
  return { root, profile, file, write, read, service, start, end, check, calls };
}

test('私密新增、替换、重建使用真实 Windows 句柄，项目和应用目录均无明文备份', async t => {
  const f = await fixture(t);
  const data = Buffer.from([0, 255, 254, 13, 10, 99]);
  await f.write('改.bin', data);
  await f.write('删除.txt', '');
  const c = await f.start();
  await f.write('改.bin', 'highly confidential');
  await f.write('new.txt', 'new');
  await fs.unlink(f.file('删除.txt'));
  const { id, detail, restore } = await f.end(c);
  for (const file of detail.files) {
    const result = await restore(file.path);
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.restored, [file.path]);
    assert.deepEqual(result.backupDirs, []);
  }
  assert.deepEqual(await fs.readFile(f.file('改.bin')), data);
  assert.equal(await f.read('删除.txt'), '');
  await assert.rejects(f.read('new.txt'), { code: 'ENOENT' });
  assert((await f.service.detail(id)).files.every(e => e.state === 'restored'));
  assert.equal(f.calls.length, 3);
  await f.check();
  f.service.forgetPrivate('secret');
  await assert.rejects(f.service.detail(id));
});

for (const kind of ['修改', '新增']) {
  test('私密' + kind + '遇到编辑器持有写句柄时不移动、不清除，保留后续保存', async t => {
    const f = await fixture(t);
    if (kind === '修改') await f.write('held', 'before');
    const c = await f.start();
    await f.write('held', 'after');
    const { restore } = await f.end(c);
    const h = await fs.open(f.file('held'), 'r+');
    try {
      const result = await restore('held');
      assert.equal(result.failures.length, 1);
      assert.equal(await f.read('held'), 'after');
      await h.writeFile('editor save');
    } finally { await h.close(); }
    assert.equal(await f.read('held'), 'editor save');
    await f.check();
  });
}

test('私密恢复组件缺失时拒绝，不能降级为普通备份或先移动原件', async t => {
  const f = await fixture(t, true);
  await f.write('held', 'before');
  const c = await f.start();
  await f.write('held', 'after');
  const { restore } = await f.end(c);
  assert.equal((await restore('held')).failures.length, 1);
  assert.equal(await f.read('held'), 'after');
  await f.check();
});

test('私密版本显式另存只允许新建，取消、同名、关闭后均不覆盖', async t => {
  const f = await fixture(t);
  const c = await f.start();
  await f.write('made', 'secret');
  const { id, entry, restore } = await f.end(c);
  assert.deepEqual((await restore('made')).restored, ['made']);
  const save = cb => f.service.savePrivateCopy(id, entry('made').id, cb);
  assert.equal(await save(async () => undefined), false);
  await f.write('occupied', 'owner');
  await assert.rejects(save(async () => f.file('occupied')));
  assert.equal(await f.read('occupied'), 'owner');
  assert.equal(await save(async () => f.file('explicit')), true);
  assert.equal(await f.read('explicit'), 'secret');
  await assert.rejects(save(async () => {
    f.service.forgetPrivate('secret');
    return f.file('later');
  }), /失效/);
  await assert.rejects(f.read('later'), { code: 'ENOENT' });
  await f.check();
});

test('私密事务恢复大文件可以逐字节还原，不在参数中暴露内容', async t => {
  const f = await fixture(t);
  const data = Buffer.alloc(1024 * 1024 + 13, 111);
  await f.write('large', data);
  const c = await f.start();
  await f.write('large', 'after');
  const { restore } = await f.end(c);
  assert.deepEqual((await restore('large')).failures, []);
  assert.deepEqual(await fs.readFile(f.file('large')), data);
  await f.check();
});

test('私密新增文件含另一个 NTFS 数据流时保留完整文件', async t => {
  const f = await fixture(t);
  const c = await f.start();
  await f.write('streams', 'body');
  await f.write('streams:notes', 'owner');
  const { restore } = await f.end(c);
  assert.equal((await restore('streams')).failures.length, 1);
  assert.equal(await f.read('streams:notes'), 'owner');
  await f.check();
});
