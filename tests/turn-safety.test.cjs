'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { buildSync } = require('esbuild');
const compiled = buildSync({
  entryPoints: [path.resolve(__dirname, '../electron/turnReviews.ts')],
  platform: 'node', bundle: true, write: false, format: 'cjs', target: 'node20',
}).outputFiles[0].text;

// The real Electron smoke test covers safeStorage. Here we can inspect and
// damage a synthetic archive without needing an OS keychain or a real session.
async function setup(t, overrides = {}) {
  const api = { ...fs, ...overrides };
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', compiled)(mod, mod.exports,
    id => id === 'node:fs/promises' ? api : require(id));
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'restore-safety-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'project');
  const user = path.join(base, 'user');
  const saved = id => path.join(user, 'claude-code-desktop', 'turns', id + '.bin');
  await fs.mkdir(root);
  const restart = () => new mod.exports.TurnReviews(user, {
    isEncryptionAvailable: () => true,
    encryptString: text => Buffer.from(text),
    decryptString: bytes => bytes.toString('utf8'),
  });
  const service = restart();
  const file = name => path.join(root, name);
  const put = (name, text) => fs.writeFile(file(name), text);
  const read = name => fs.readFile(file(name), 'utf8');
  const start = async (params = {}) => {
    const cap = service.begin({ sessionId: 'a', cwd: root, ...params });
    await service.capture(cap);
    return cap;
  };
  const agent = async (cap, name, content) => {
    const meta = { sessionId: cap.sessionId, messageId: 'm', runId: 'r' };
    cap.evidence.observe({ ...meta, kind: 'assistant_snapshot', blocks: [
      { type: 'tool_use', name: 'Write', toolUseId: name, input: { file_path: file(name), content } },
    ] });
    await put(name, content);
    cap.evidence.observe({ ...meta, kind: 'tool_result', toolUseId: name, isError: false });
  };
  const end = async cap => {
    const summary = await service.finish(cap);
    await service.archive.prune();
    const files = summary?.id ? (await service.detail(summary.id)).files : [];
    return { ...summary, files, ids: files.map(f => f.id) };
  };
  return { root, user, base, saved, service, restart, file, put, read, start, agent, end };
}

for (const kind of ['新增空文件', '修改文件']) {
  test(kind + '同名同内容重建，旧轮次即使已打开审阅窗口也不能恢复', async t => {
    const f = await setup(t);
    const text = kind === '修改文件' ? 'after' : '';
    if (text) await f.put('sample', 'before');
    const c = await f.start();
    await f.agent(c, 'sample', text);
    const { id, ids, files } = await f.end(c);
    assert(files[0].verified && files[0].state === 'ready');
    await fs.rename(f.file('sample'), f.file('old'));
    await f.put('sample', text);
    const owner = await fs.stat(f.file('sample'), { bigint: true });
    assert.notEqual(owner.ino, (await fs.stat(f.file('old'), { bigint: true })).ino);
    const result = await f.restart().restore(id, ids);
    assert.equal(result.failures.length, 1);
    assert.equal((await f.service.detail(id)).files[0].state, 'conflict');
    assert.equal((await fs.stat(f.file('sample'), { bigint: true })).ino, owner.ino);
    assert.equal(await f.read('sample'), text);
  });
}

test('同一文件被原地重新保存为相同内容也不能被旧轮次移除', async t => {
  const f = await setup(t);
  const c = await f.start();
  await f.agent(c, 'sample', 'agent');
  const { id, ids } = await f.end(c);
  await f.put('sample', 'owner');
  await f.put('sample', 'agent');
  const changedTime = new Date(Date.now() + 4000);
  await fs.utimes(f.file('sample'), changedTime, changedTime);
  assert.equal((await f.service.restore(id, ids)).restored.length, 0);
  assert.equal(await f.read('sample'), 'agent');
});

test('用户同期创建和修改的文件不混入批量，伪造路径或缺少确认均不写入', async t => {
  const f = await setup(t);
  await f.put('shared', 'baseline');
  const c = await f.start();
  await f.agent(c, 'agent', 'generated');
  await f.agent(c, 'shared', 'edit');
  await f.put('shared', 'edit + user additions');
  await f.put('mine', 'manual');
  const { id, files, ids } = await f.end(c);
  assert.deepEqual(files.filter(e => e.verified).map(e => e.path), ['agent']);
  const mine = files.find(e => e.path === 'mine');
  for (const value of [undefined, '', 'Mine', 'wrong', '../mine']) {
    await assert.rejects(f.service.restore(id, [mine.id], value), /来源未核实/);
  }
  await assert.rejects(f.service.restore(id, ids, 'mine'), /来源未核实/);
  assert.equal(await f.read('agent'), 'generated');
  assert.equal(await f.read('mine'), 'manual');
  assert.equal(await f.read('shared'), 'edit + user additions');
});

test('用户重命名后旧路径被占用，不能只移除新路径的唯一副本', async t => {
  const f = await setup(t);
  await f.put('old', 'only copy');
  const c = await f.start();
  await fs.rename(f.file('old'), f.file('new'));
  const { id, files } = await f.end(c);
  await f.put('old', 'replacement');
  const current = (await f.service.detail(id)).files;
  assert.equal(current.find(e => e.path === 'old').state, 'conflict');
  assert(files.every(e => !e.verified));
  await assert.rejects(f.service.restore(id, current.filter(e => e.state === 'ready').map(e => e.id)));
  assert.equal(await f.read('old'), 'replacement');
  assert.equal(await f.read('new'), 'only copy');
});

test('同名子目录被替换，已删除的旧文件不能写回新目录', async t => {
  const f = await setup(t);
  await fs.mkdir(f.file('dir'));
  await f.put('dir/gone', 'sensitive');
  const c = await f.start();
  await fs.unlink(f.file('dir/gone'));
  const { id, ids } = await f.end(c);
  await fs.rename(f.file('dir'), f.file('moved'));
  await fs.mkdir(f.file('dir'));
  assert.equal((await f.service.restore(id, ids, 'dir/gone')).failures.length, 1);
  assert.deepEqual(await fs.readdir(f.file('dir')), []);
});

test('程序重建的子目录允许逐个找回同批文件，用户再次删除后禁止重复恢复', async t => {
  const f = await setup(t);
  await fs.mkdir(f.file('dir'));
  for (const name of ['a', 'b']) await f.put('dir/' + name, name);
  const c = await f.start();
  for (const name of ['a', 'b']) await fs.unlink(f.file('dir/' + name));
  await fs.rmdir(f.file('dir'));
  const { id, files } = await f.end(c);
  for (const entry of files) {
    assert.deepEqual((await f.restart().restore(id, [entry.id], entry.path)).restored, [entry.path]);
  }
  assert.equal(await f.read('dir/b'), 'b');
  await fs.unlink(f.file('dir/a'));
  assert.equal((await f.restart().restore(id, [files[0].id], 'dir/a')).failures.length, 1);
  assert.deepEqual(await fs.readdir(f.file('dir')), ['b']);
});

test('确认后到移走文件的间隙发生同内容原子保存，回退保留用户新文件身份', async t => {
  let owner;
  const f = await setup(t, { rename: async (from, to) => {
    if (path.basename(to) === 'current') {
      await fs.rename(from, from + '-prev');
      await fs.writeFile(from, 'after');
      owner = (await fs.stat(from, { bigint: true })).ino;
    }
    return fs.rename(from, to);
  }});
  await f.put('sample', 'before');
  const c = await f.start();
  await f.agent(c, 'sample', 'after');
  const { id, ids } = await f.end(c);
  assert.equal((await f.service.restore(id, ids)).failures.length, 1);
  assert.equal((await fs.stat(f.file('sample'), { bigint: true })).ino, owner);
  assert.equal(await f.read('sample'), 'after');
});

test('最后一次检查之后原句柄仍在写入，用户最后保存的字节在独立备份中', async t => {
  let editor;
  const f = await setup(t, { unlink: async file => {
    if (path.basename(file) === 'current' && editor) {
      await editor.writeFile('saved by user');
      await editor.sync();
      await editor.close();
      editor = undefined;
    }
    return fs.unlink(file);
  }});
  await f.put('sample', 'baseline');
  const c = await f.start();
  await f.agent(c, 'sample', 'agent');
  const { id, ids } = await f.end(c);
  editor = await fs.open(f.file('sample'), 'r+');
  t.after(async () => { await editor?.close(); });
  const report = await f.service.restore(id, ids);
  assert.equal(editor, undefined);
  assert.deepEqual(report.restored, ['sample']);
  assert.equal(await f.read('sample'), 'baseline');
  const dirs = (await f.restart().detail(id)).backupDirs;
  assert.deepEqual(dirs, report.backupDirs);
  const [original] = await fs.readdir(dirs[0]);
  assert.equal(await fs.readFile(path.join(dirs[0], original), 'utf8'), 'saved by user');
});

test('备份位置不可用时不移除文件，备份成功后也不能删除用户再次建立的同名文件', async t => {
  const f = await setup(t);
  const c = await f.start();
  await f.agent(c, 'new.txt', 'agent');
  const { id, ids } = await f.end(c);
  const folder = path.join(f.user, 'claude-code-desktop', 'restore-backups');
  await fs.writeFile(folder, 'unavailable');
  assert.equal((await f.service.restore(id, ids)).failures.length, 1);
  assert.equal(await f.read('new.txt'), 'agent');
  await fs.unlink(folder);
  const { backupDirs } = await f.service.restore(id, ids);
  await assert.rejects(f.read('new.txt'), { code: 'ENOENT' });
  const [name] = await fs.readdir(backupDirs[0]);
  assert.equal(await fs.readFile(path.join(backupDirs[0], name), 'utf8'), 'agent');
  await f.put('new.txt', 'agent');
  assert.equal((await f.service.restore(id, ids)).failures.length, 1);
  assert.equal(await f.read('new.txt'), 'agent');
});

test('应用没有重启，快照被截断后也不能用内存中的旧副本执行恢复', async t => {
  const f = await setup(t);
  const c = await f.start();
  await f.agent(c, 'sample', 'agent');
  const { id, ids } = await f.end(c);
  await fs.writeFile(f.saved(id), 'broken');
  await assert.rejects(f.service.restore(id, ids), /无法安全恢复/);
  assert.equal(await f.read('sample'), 'agent');
});

test('旧版本快照缺少文件身份证据时只能查看差异，输入正确路径也不例外', async t => {
  const f = await setup(t);
  const c = await f.start();
  await f.agent(c, 'sample', 'agent');
  const { id, ids } = await f.end(c);
  const record = JSON.parse(await fs.readFile(f.saved(id), 'utf8'));
  for (const key of ['stamp', 'parents', 'verified']) delete record.files[0][key];
  await fs.writeFile(f.saved(id), JSON.stringify(record));
  const restarted = f.restart();
  assert.equal((await restarted.detail(id)).files[0].state, 'blocked');
  assert((await restarted.diff(id, ids[0])).lines.length);
  assert.equal((await restarted.restore(id, ids, 'sample')).failures.length, 1);
  assert.equal(await f.read('sample'), 'agent');
});

test('超过 Windows 248 字符临时目录限制仍能保留原件并安全还原', async t => {
  const f = await setup(t);
  const long = 'long-workspace/'.repeat(14);
  await fs.mkdir(f.file(long), { recursive: true });
  const deep = long + 'deleted.txt';
  await f.put(deep, 'baseline');
  const c = await f.start();
  await fs.unlink(f.file(deep));
  const { id, ids } = await f.end(c);
  assert(f.file(deep).length > 248);
  assert.deepEqual((await f.service.restore(id, ids, deep)).restored, [deep]);
  assert.equal(await f.read(deep), 'baseline');
  assert.deepEqual(await fs.readdir(f.file(long)), ['deleted.txt']);
});

test('只读文件即使与工具回执完全一致也不允许移除', async t => {
  const f = await setup(t);
  const c = await f.start();
  await f.agent(c, 'readme', 'protected');
  await fs.chmod(f.file('readme'), 0o444);
  try {
    const { id, ids, files } = await f.end(c);
    assert.equal(files[0].state, 'blocked');
    assert.equal((await f.service.restore(id, ids)).failures.length, 1);
    assert.equal(await f.read('readme'), 'protected');
  } finally {
    await fs.chmod(f.file('readme'), 0o644).catch(() => {});
  }
});

test('私密会话通过联接目录进入同一项目，普通会话也不存档', async t => {
  const f = await setup(t);
  const alias = path.join(f.base, 'alias');
  await fs.symlink(f.root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const normal = await f.start();
  const secret = await f.start({ cwd: alias, sessionId: 'private', ephemeral: true });
  await f.put('user', 'private');
  assert.equal((await f.end(secret)).id, '');
  const result = await f.end(normal);
  assert.equal(result.id, '');
  assert.match(result.warning, /私密/);
});
