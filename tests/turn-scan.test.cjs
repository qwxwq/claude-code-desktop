'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const ts = require('typescript');
const source = require('node:fs').readFileSync(path.join(__dirname, '../electron/turnScan.ts'), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: {
  esModuleInterop: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
}}).outputText;

function scanner(fileApi = fs) {
  const functions = {};
  new Function('require', 'exports', compiled)(
    id => id === 'node:fs/promises' ? fileApi : require(id), functions
  );
  return functions;
}

const { scanWorkspace, safeWorkspaceFile, scanMayProveAbsence, verifyRootIdentity } = scanner();
async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'turn-scan-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'work');
  await fs.mkdir(root);
  return { dir, root };
}

test('工作区快照保留原始字节、空文件、中文和大小写，支持未跟踪的本地文件', async t => {
  const { root } = await setup(t);
  const data = Buffer.from([0, 13, 10, 254, 255]);
  await fs.mkdir(path.join(root, '中文 directory'));
  const name = '中文 directory/Case.bin';
  await fs.writeFile(path.join(root, name), data);
  await fs.writeFile(path.join(root, 'empty.md'), '');
  const scan = await scanWorkspace(root);
  assert.equal(scan.complete, true);
  assert.deepEqual(scan.files.get(name), data);
  assert.deepEqual(scan.files.get('empty.md'), Buffer.alloc(0));
  assert.equal(scanMayProveAbsence(scan, 'new.txt'), true);
  assert.equal(scanMayProveAbsence(scan, '中文 directory'), false);
  assert.equal(scanMayProveAbsence(scan, 'empty.md/sub.md'), false);
  if (process.platform === 'win32') assert.equal(scanMayProveAbsence(scan, name.toLowerCase()), false);
});

test('排除私密目录、快照缓存和指定生成目录，保留 release 中的项目代码', async t => {
  const { root } = await setup(t);
  const excludeRoots = [path.join(root, 'userdata')];
  const names = ['.env.local', 'key.pem', '.git/config', '.codex/x', '.gemini/x', '.claude-restore-123/x',
    'node_modules/pkg/a.js', 'dist/app.js', 'dist-electron/app.cjs', 'release/win-unpacked/resources/x', 'userdata/secret'];
  for (const name of [...names, 'release/src.ts', 'docs/dist/readme']) {
    const f = path.join(root, name);
    await fs.mkdir(path.dirname(f), { recursive: true });
    await fs.writeFile(f, 'fixture');
  }
  const scan = await scanWorkspace(root, { excludeRoots });
  assert.deepEqual([...scan.files.keys()].sort(), ['docs/dist/readme', 'release/src.ts']);
  for (const name of names) {
    assert.equal(scanMayProveAbsence(scan, name), false);
    await assert.rejects(safeWorkspaceFile(root, name, excludeRoots));
  }
});

test('拒绝路径穿越、盘符、设备、ADS、目录及链接，允许尚未创建的父目录', async t => {
  const { dir, root } = await setup(t);
  await fs.mkdir(path.join(root, 'folder'));
  await fs.writeFile(path.join(dir, 'outside'), 'original');
  await fs.link(path.join(dir, 'outside'), path.join(root, 'hard.txt'));
  await fs.symlink(dir, path.join(root, 'jump'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const name of ['', '/outside', '../outside', 'x/../outside', 'x//y', 'x\\..\\outside', 'C:/x',
    'CON.doc', 'file.md:stream', 'folder', 'jump/outside', 'hard.txt']) {
    await assert.rejects(safeWorkspaceFile(root, name));
  }
  assert.equal(await safeWorkspaceFile(root, 'nested/file.txt'), path.join(root, 'nested', 'file.txt'));
  const scan = await scanWorkspace(root);
  assert.equal(scan.files.size, 0);
  assert.equal(scanMayProveAbsence(scan, 'jump/outside'), false);
  assert.equal(scanMayProveAbsence(scan, 'hard.txt'), false);
  assert.equal((await scanWorkspace(path.join(root, 'jump'))).complete, false);
});

test('已选项目可以在 .gemini 的工作目录下，扫描不主动进入 .gemini', async t => {
  const { root } = await setup(t);
  const project = path.join(root, '.gemini', 'scratch', 'project');
  await fs.mkdir(project, { recursive: true });
  await fs.writeFile(path.join(project, 'source.ts'), 'source');
  assert.equal((await scanWorkspace(root)).files.size, 0);
  assert.equal((await scanWorkspace(project)).files.size, 1);
});

test('工作目录内容可更新，移走后同名重建须阻止把历史文件还原到另一个项目', async t => {
  const { dir, root } = await setup(t);
  const { rootIdentity } = await scanWorkspace(root);
  assert(rootIdentity);
  await fs.writeFile(path.join(root, 'new.txt'), 'text');
  await verifyRootIdentity(root, rootIdentity);
  await assert.rejects(verifyRootIdentity(root, ''));
  await fs.rename(root, path.join(dir, 'moved'));
  await assert.rejects(verifyRootIdentity(root, rootIdentity));
  await fs.mkdir(root);
  assert.notEqual((await scanWorkspace(root)).rootIdentity, rootIdentity);
  await assert.rejects(verifyRootIdentity(root, rootIdentity));
});

test('大文件和读错不妨碍正常小文件，也不会误判为已删除', async t => {
  const { root } = await setup(t);
  await fs.writeFile(path.join(root, 'a.bin'), '');
  await fs.truncate(path.join(root, 'a.bin'), 4 * 1024 * 1024 + 1);
  await fs.writeFile(path.join(root, 'b.txt'), 'normal');
  await fs.mkdir(path.join(root, 'locked'));
  const mock = scanner({ ...fs, opendir: async name => {
    if (path.basename(name) === 'locked') throw Error('busy');
    return fs.opendir(name);
  }});
  const scan = await mock.scanWorkspace(root);
  assert.equal(scan.files.get('b.txt').toString(), 'normal');
  assert.equal(mock.scanMayProveAbsence(scan, 'locked/sub.txt'), false);
  assert.equal(mock.scanMayProveAbsence(scan, 'a.bin'), false);
  assert.equal(mock.scanMayProveAbsence(scan, 'missing.md'), true);
  assert(scan.warnings.length >= 2);
});

test('达到总容量时优先已跟踪路径和文本，未收录文件不判为缺失', async t => {
  const { root } = await setup(t);
  for (let i = 0; i < 9; i++) {
    const file = path.join(root, i + '.bin');
    await fs.writeFile(file, '');
    await fs.truncate(file, 4 * 1024 * 1024);
  }
  await fs.writeFile(path.join(root, 'z.ts'), 'prefer me');
  const scan = await scanWorkspace(root, { focus: ['8.bin'] });
  assert(scan.files.has('8.bin') && scan.files.has('z.ts'));
  assert.equal(scan.files.size, 8);
  assert.equal(scan.skipped.size, 2);
  for (const name of scan.skipped) assert.equal(scanMayProveAbsence(scan, name), false);
});

test('取消、越过遍历数量上限或拒绝宽泛根目录时都不能推断文件不存在', async t => {
  const { root } = await setup(t);
  const controller = new AbortController();
  controller.abort();
  let touched = false;
  const noAccess = scanner({ lstat: async () => { touched = true; throw Error('unexpected access'); } });
  const bounded = scanner({ ...fs, opendir: async () => (async function* () {
    for (let i = 0; i < 5001; i++) yield { name: '.env.' + i };
  })() });
  for (const scan of [await noAccess.scanWorkspace(root, { signal: controller.signal }),
    await noAccess.scanWorkspace(path.parse(root).root), await noAccess.scanWorkspace(os.homedir()),
    await noAccess.scanWorkspace('//server/share'), await bounded.scanWorkspace(root)]) {
    assert.equal(scan.complete, false);
    assert(scan.warnings.length);
    assert.equal(scanMayProveAbsence(scan, 'x.md'), false);
  }
  assert.equal(touched, false);
});

test('阻塞的文件读取可被取消，迟到的结果不能改变已返回快照', async t => {
  const { root } = await setup(t);
  await fs.writeFile(path.join(root, 'slow.txt'), 'slow');
  const controller = new AbortController();
  let release;
  const mock = scanner({ ...fs, open: async (...args) => {
    const handle = await fs.open(...args);
    controller.abort();
    return new Promise(resolve => { release = () => resolve(handle); });
  }});
  const scan = await mock.scanWorkspace(root, { signal: controller.signal });
  assert.equal(scan.complete, false);
  assert.equal(typeof release, 'function');
  release();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(scan.files.size, 0);
});
