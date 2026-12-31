'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { buildSync } = require('esbuild');
const compile = file => buildSync({
  entryPoints: [path.resolve(__dirname, '..', file)], platform: 'node', bundle: true,
  write: false, format: 'cjs', target: 'node20',
}).outputFiles[0].text;
const serviceCode = compile('electron/turnReviews.ts');
const reducerCode = compile('src/utils/streamReducer.ts');
function load(code, fileApi = fs) {
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id =>
    id === 'node:fs/promises' ? fileApi : require(id));
  return mod.exports;
}
const protection = {
  isEncryptionAvailable: () => true,
  encryptString: value => Buffer.from('test.' + value),
  decryptString: bytes => {
    if (!bytes.toString().startsWith('test.')) throw Error('fixture unreadable');
    return bytes.toString().slice(5);
  },
};
async function fixture(t, fileApi = fs, protector = protection) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'turn-review-'));
  t.after(async () => { await fs.rm(base, { force: true, recursive: true }); });
  const root = path.join(base, 'project');
  const user = path.join(base, 'profile');
  const cache = path.join(user, 'claude-code-desktop', 'turns');
  await fs.mkdir(root);
  const { TurnReviews } = load(serviceCode, fileApi);
  const restart = () => new TurnReviews(user, protector);
  const service = restart();
  const file = name => path.join(root, name);
  const write = (name, text) => fs.writeFile(file(name), text);
  const read = name => fs.readFile(file(name), 'utf8');
  const start = async (opts = {}) => {
    const c = service.begin({ sessionId: 's', cwd: root, ...opts });
    await service.capture(c);
    return c;
  };
  const end = async c => {
    const summary = await service.finish(c);
    await service.archive.prune();
    return summary;
  };
  return { root, cache, base, restart, service, file, read, write, start, end };
}

// A verified batch requires successful native tool receipts. Unattributed changes
// instead need one exact path per confirmation, just as they do in the dialog.
function recordWrite(c, name, text) {
  const meta = { sessionId: c.sessionId, messageId: 'test', runId: 'run' };
  c.evidence.observe({ ...meta, kind: 'assistant_snapshot', blocks: [
    { type: 'tool_use', name: 'Write', toolUseId: name, input: { file_path: path.join(c.root, name), content: text } },
  ] });
  c.evidence.observe({ ...meta, kind: 'tool_result', toolUseId: name, isError: false });
}

// Run the real main-process handlers with a fake renderer and a controllable CLI.
function desktop(f) {
  const main = require('node:fs').readFileSync(path.join(__dirname, '../electron/main.ts'), 'utf8');
  const source = main.slice(0, main.indexOf('app.whenReady().then(')) + `
    export function mount(win:any, service:any) {
      mainWindow = win;
      currentSettings = {} as AppSettings;
      turnReviews = service;
      registerIpcHandlers();
    }`;
  const { code } = require('esbuild').transformSync(source, { loader: 'ts', format: 'cjs', platform: 'node' });
  const handlers = {}, events = [], runs = [];
  const sender = {
    mainFrame: { url: require('node:url').pathToFileURL(path.join(f.base, '../dist/index.html')).href },
    send: (channel, event) => { if (channel === 'claude:event') events.push(event); },
    isDestroyed: () => false,
  };
  const mocks = {
    electron: {
      app: { setAppUserModelId() {}, on() {}, requestSingleInstanceLock: () => true },
      ipcMain: { on() {}, handle: (channel, fn) => { handlers[channel] = fn; } },
    },
    './claudeBridge': {
      abortClaudeRun() {},
      detectClaudeBinaryAsync: async () => ({ found: true, path: 'fake' }),
      startClaudeRun: (params, _exe, emit) => {
        runs.push(data => emit({ runId: params.runId, messageId: params.messageId, sessionId: params.sessionId, ...data }));
        return { ok: true };
      },
    },
    './docExport': {}, './store': {}, './snipper': {},
  };
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', '__dirname', code)(
    mod, mod.exports, id => mocks[id] ?? require(id), f.base);
  mod.exports.mount({ webContents: sender, isDestroyed: () => false, isFocused: () => true }, f.service);
  const invoke = (key, ...args) => handlers[key]({ sender, senderFrame: sender.mainFrame }, ...args);
  const send = runId => invoke('claude:sendMessage', { cwd: f.root, sessionId: 's', messageId: 'm' + runId, runId });
  return { events, runs, invoke, send };
}

test('主进程在本轮比对完成后才派发退出，后续任务有独立基线，IPC 恢复到上一轮', async t => {
  const f = await fixture(t);
  const h = desktop(f);
  await f.write('page', 'draft');
  for (const [i, text] of ['v1', 'v2'].entries()) {
    const id = String(i + 1);
    assert.equal((await h.send(id)).ok, true);
    await f.write('page', text);
    h.runs[i]({ kind: 'exit', turnSucceeded: !i, aborted: !!i });
    assert.equal(h.events.length, i);
    await f.service.settle();
    assert.equal(h.events[i].runId, id);
    assert.equal(h.events[i].turnReview.modified, 1);
  }
  const [first, second] = h.events.map(event => event.turnReview.id);
  assert.notEqual(first, second);
  const old = await h.invoke('review:detail', first);
  assert.equal(old.files[0].state, 'conflict');
  const item = (await h.invoke('review:detail', second)).files[0];
  const diff = await h.invoke('review:diff', second, item.id);
  assert(diff.lines.some(line => line.text === 'v1'));
  await assert.rejects(h.invoke('review:restore', second, [item.id]), /来源未核实/);
  const result = await h.invoke('review:restore', second, [item.id], 'page');
  assert.deepEqual(result.restored, ['page']);
  assert.equal(await f.read('page'), 'v1');
  await f.service.archive.prune();
});

test('主进程只允许批量恢复收到成功回执且内容精确匹配的文件', async t => {
  const f = await fixture(t);
  const h = desktop(f);
  await f.write('old', 'old line');
  await h.send('1');
  h.runs[0]({ kind: 'assistant_snapshot', stepIndex: 1, blocks: [
    { type: 'tool_use', toolUseId: 'edit', name: 'Edit',
      input: { file_path: f.file('old'), old_string: 'old', new_string: 'new' } },
  ] });
  await f.write('old', 'new line');
  h.runs[0]({ kind: 'tool_result', toolUseId: 'edit', isError: false });
  await f.write('mine', 'user');
  h.runs[0]({ kind: 'exit', turnSucceeded: true });
  await f.service.settle();
  const id = h.events.at(-1).turnReview.id;
  const { files } = await h.invoke('review:detail', id);
  assert.deepEqual(files.filter(e => e.verified).map(e => e.path), ['old']);
  await assert.rejects(h.invoke('review:restore', id, files.map(f => f.id), 'mine'), /来源未核实/);
  const result = await h.invoke('review:restore', id, [files.find(e => e.verified).id]);
  assert.deepEqual(result.restored, ['old']);
  assert.equal(await f.read('old'), 'old line');
  assert.equal(await f.read('mine'), 'user');
  await f.service.archive.prune();
});

test('扫描中按停止不会启动 CLI，迟到扫描也不能干扰下一轮', async t => {
  const f = await fixture(t);
  const h = desktop(f);
  let began, release;
  const scanning = new Promise(resolve => { began = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const capture = f.service.capture.bind(f.service);
  f.service.capture = async c => { began(); await gate; return capture(c); };
  const send1 = h.send('1');
  await scanning;
  await h.invoke('claude:abort', 's');
  f.service.capture = capture;
  assert.equal((await h.send('2')).ok, true);
  release();
  await send1;
  assert.equal(h.runs.length, 1);
  assert.equal(h.events.length, 1);
  assert(h.events[0].aborted && h.events[0].runId === '1');
  await f.write('new', 'text');
  h.runs[0]({ kind: 'exit', turnSucceeded: true });
  await f.service.settle();
  assert.equal(h.events[1].runId, '2');
  assert.equal(h.events[1].turnReview.added, 1);
  await f.service.archive.prune();
});

test('非 Git 项目按本轮起点恢复，未提交的中文、换行和空文件保持原样', async t => {
  const { service, start, end, read, write, file } = await fixture(t);
  const previous = '\uFEFF未提交内容\r\n';
  await write('中文.txt', previous);
  await write('empty', '');
  const c = await start();
  await write('中文.txt', 'new\n');
  await fs.unlink(file('empty'));
  await write('new.bin', Buffer.from([0, 1, 0, 255]));
  const summary = await end(c);
  const id = summary.id;
  assert.deepEqual([summary.added, summary.modified, summary.deleted], [1, 1, 1]);
  const { files } = await service.detail(id);
  assert(files.every(f => f.state === 'ready' && !('before' in f) && !('after' in f)));
  const item = files.find(f => f.kind === 'modified');
  const diff = await service.diff(id, item.id);
  assert(diff.lines.some(line => line.kind === 'add' && line.text === 'new'));
  assert.deepEqual((await service.restore(id, [item.id], '中文.txt')).restored, [item.path]);
  assert.equal(await read('中文.txt'), previous);
  await assert.rejects(read('empty'), { code: 'ENOENT' });
  assert.equal((await fs.stat(file('new.bin'))).size, 4);
  const rest = files.filter(f => f.id !== item.id);
  await assert.rejects(service.restore(id, rest.map(f => f.id)), /来源未核实/);
  for (const entry of rest) {
    assert.deepEqual((await service.restore(id, [entry.id], entry.path)).restored, [entry.path]);
  }
  assert.deepEqual((await fs.readdir(file(''))).sort(), ['empty', '中文.txt']);
  assert.equal((await read('empty')).length, 0);
  assert((await service.detail(id)).files.every(f => f.state === 'restored'));
});

test('确认前磁盘又变化，新增、修改、删除均拒绝覆盖，其余仍能恢复', async t => {
  const { start, end, service, file, write, read } = await fixture(t);
  for (const p of ['one', 'two', 'three']) await write(p, 'old');
  const c = await start();
  await write('one', '111'); await write('two', '222');
  await fs.unlink(file('three')); await write('four', '444');
  for (const [name, text] of [['one', '111'], ['two', '222'], ['four', '444']]) recordWrite(c, name, text);
  const { id } = await end(c);
  const selected = (await service.detail(id)).files;
  for (const p of ['one', 'three', 'four']) await write(p, 'new');
  const report = await service.restore(id, selected.filter(f => f.kind !== 'deleted').map(f => f.id));
  const deleted = selected.find(f => f.kind === 'deleted');
  const manual = await service.restore(id, [deleted.id], 'three');
  assert.equal(manual.restored.length, 0);
  report.failures.push(...manual.failures);
  assert.deepEqual(report.restored, ['two']);
  assert.equal(report.failures.length, 3);
  assert.equal(await read('two'), 'old');
  for (const p of ['one', 'three', 'four']) assert.equal(await read(p), 'new');
  const historical = await service.diff(id, selected.find(f => f.path === 'one').id);
  assert(historical.lines.some(l => l.text === '111'));
  assert.equal((await service.detail(id)).files.filter(f => f.state === 'conflict').length, 3);
});

test('恢复 30 个变更中的两项，不改其他 28 项', async t => {
  const { start, end, service, write, read } = await fixture(t);
  const names = Array.from({ length: 30 }, (_, i) => 'src-' + i + '.js');
  for (const name of names) await write(name, 'baseline');
  const c = await start();
  for (const name of names) { await write(name, 'changed'); recordWrite(c, name, 'changed'); }
  const { id, modified } = await end(c);
  assert.equal(modified, 30);
  const selected = (await service.detail(id)).files.filter(f => ['src-2.js', 'src-29.js'].includes(f.path));
  const result = await service.restore(id, selected.map(f => f.id));
  assert.equal(result.restored.length, 2);
  for (const name of names) assert.equal(await read(name), result.restored.includes(name) ? 'baseline' : 'changed');
});

test('文件名、越界路径和其他轮的文件 ID 不能直接当作恢复指令', async t => {
  const { start, end, service, write, read } = await fixture(t);
  const first = await start(); await write('first', 'new');
  const one = await end(first);
  const second = await start(); await write('second', 'two');
  const two = await end(second);
  const a = (await service.detail(one.id)).files[0];
  const b = (await service.detail(two.id)).files[0];
  await assert.rejects(service.restore(one.id, [a.id, b.id]));
  await assert.rejects(service.restore(one.id, ['../first']));
  await assert.rejects(service.diff('../profile', a.id));
  assert.equal(await read('first'), 'new');
});

test('同名项目已被替换，原项目中删除的文件也不能写回新目录', async t => {
  const f = await fixture(t);
  await f.write('gone', 'prior');
  const c = await f.start();
  await fs.unlink(f.file('gone'));
  const { id } = await f.end(c);
  await fs.rename(f.root, f.root + '-old');
  await fs.mkdir(f.root);
  const item = (await f.service.detail(id)).files[0];
  assert.equal(item.state, 'blocked');
  assert.equal((await f.service.restore(id, [item.id], 'gone')).failures.length, 1);
  assert.deepEqual(await fs.readdir(f.root), []);
});

test('同一工作区运行中拒绝恢复，重叠轮次仅供审阅', async t => {
  const f = await fixture(t);
  const first = await f.start(); await f.write('a', 'new');
  const { id } = await f.end(first);
  const b = await f.start();
  const item = (await f.service.detail(id)).files[0];
  assert.equal(item.state, 'blocked');
  await assert.rejects(f.service.restore(id, [item.id], item.path), /正在进行/);
  const c = await f.start({ sessionId: 'other' });
  await f.write('b', 'new');
  for (const cap of [b, c]) {
    const current = await f.end(cap);
    assert.equal((await f.service.detail(current.id)).files[0].state, 'blocked');
  }
  assert.equal((await f.service.detail(id)).files[0].state, 'ready');
});

test('未选择本机绝对目录时不会回退到应用自身的运行目录', async t => {
  const f = await fixture(t);
  for (const cwd of ['', 'subfolder']) {
    const c = await f.start({ cwd });
    assert.equal(c.before.files.size, 0);
    assert.match((await f.end(c)).warning, /绝对路径/);
  }
});

test('私密与普通会话在嵌套工作区并发时，两边都不留混合快照', async t => {
  const f = await fixture(t);
  await fs.mkdir(f.file('sub'));
  const normal = await f.start();
  const secret = await f.start({ sessionId: 'private', ephemeral: true, cwd: f.file('sub') });
  await f.write('sub/note', 'private text');
  for (const c of [secret, normal]) {
    const summary = await f.end(c);
    assert.equal(summary.id, '');
    assert.match(summary.warning, /私密/);
  }
  await assert.rejects(fs.stat(f.cache), { code: 'ENOENT' });
});

test('磁盘不支持硬链接时恢复失败也不会移走原文件', async t => {
  const f = await fixture(t, { ...fs, link: async () => { throw Object.assign(Error(), { code: 'ENOTSUP' }); } });
  await f.write('sample', 'before');
  const c = await f.start();
  await f.write('sample', 'latest');
  const { id } = await f.end(c);
  const item = (await f.service.detail(id)).files[0];
  const result = await f.service.restore(id, [item.id], 'sample');
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0].reason, /ENOTSUP/);
  assert.equal(await f.read('sample'), 'latest');
  assert.deepEqual(await fs.readdir(f.root), ['sample']);
});

test('目标刚被移开时编辑器重新创建文件，保留编辑器版本，原文件另存可找回', async t => {
  let stored;
  const f = await fixture(t, { ...fs, rename: async (from, to) => {
    await fs.rename(from, to);
    if (path.basename(to) === 'current') {
      stored = to;
      await fs.writeFile(from, 'from-editor');
    }
  }});
  await f.write('sample', 'old'); const c = await f.start(); await f.write('sample', 'agent');
  const { id } = await f.end(c);
  const item = (await f.service.detail(id)).files[0];
  const result = await f.service.restore(id, [item.id], 'sample');
  assert.equal(result.failures.length, 1);
  assert.equal(await f.read('sample'), 'from-editor');
  assert.equal(await fs.readFile(stored, 'utf8'), 'agent');
  assert(result.failures[0].reason.includes(stored));
});

test('外部程序沿用打开的句柄写入时保留最后修改的副本并报告路径', async t => {
  let held;
  const f = await fixture(t, { ...fs, link: async (from, to) => {
    await fs.link(from, to);
    if (path.basename(to) === 'sample') {
      held = path.join(path.dirname(from), 'current');
      await fs.writeFile(held, 'late write');
    }
  }});
  await f.write('sample', 'before');
  const c = await f.start();
  await f.write('sample', 'latest');
  const { id } = await f.end(c);
  const item = (await f.service.detail(id)).files[0];
  const result = await f.service.restore(id, [item.id], 'sample');
  assert.equal(result.failures.length, 1);
  assert(result.failures[0].reason.includes(held));
  assert.equal(await fs.readFile(held, 'utf8'), 'late write');
  assert.equal(await f.read('sample'), 'before');
});

test('原快照在应用重启后可用，损坏记录拒绝写盘', async t => {
  const f = await fixture(t);
  await f.write('sample', 'old'); const c = await f.start(); await f.write('sample', 'agent');
  const { id } = await f.end(c);
  const other = f.restart();
  const entry = (await other.detail(id)).files[0];
  assert.equal(entry.state, 'ready');
  await fs.writeFile(path.join(f.cache, id + '.bin'), 'broken');
  await assert.rejects(f.restart().restore(id, [entry.id]));
  assert.equal(await f.read('sample'), 'agent');
});

test('私密会话仅保留内存快照，删除、重启或扫描中关闭均不可找回', async t => {
  const f = await fixture(t);
  const c = await f.start({ephemeral: true}); await f.write('a', 'secret');
  const { id } = await f.end(c);
  assert.equal((await f.service.detail(id)).files.length, 1);
  await assert.rejects(f.restart().detail(id));
  f.service.forgetPrivate('s');
  await assert.rejects(f.service.detail(id));
  const pending = await f.start({ephemeral:true});
  f.service.forgetPrivate('s'); await f.write('b', 'secret');
  assert.equal(await f.end(pending), undefined);
  await assert.rejects(fs.stat(f.cache), {code:'ENOENT'});
});

test('无法加密时不写入明文，明确提醒仅当次运行有效', async t => {
  const f = await fixture(t, fs, { isEncryptionAvailable: () => false });
  const c = await f.start(); await f.write('a','secret');
  const {id, warning} = await f.end(c);
  assert.match(warning, /本次运行/);
  assert.equal((await f.service.detail(id)).files.length, 1);
  await assert.rejects(fs.stat(f.cache), {code:'ENOENT'});
});

test('清理过期快照，保留用户工作区文件', async t => {
  const f = await fixture(t);
  const c = await f.start(); await f.write('a','now');
  const { id } = await f.end(c);
  const past = new Date(Date.now() - 16 * 86400000);
  await fs.utimes(path.join(f.cache, id + '.bin'), past, past);
  await f.service.archive.prune();
  await assert.rejects(f.service.detail(id));
  assert.equal(await f.read('a'), 'now');
});

test('重建被删除的文件及父目录，二进制内容逐字节还原',async t=>{
  const f=await fixture(t);
  const bytes=Buffer.from([0,255,13,10,0,14]);
  await fs.mkdir(f.file('sub')); await f.write('sub/data.bin',bytes);
  const c=await f.start(); await fs.unlink(f.file('sub/data.bin')); await fs.rmdir(f.file('sub'));
  const {id}=await f.end(c);
  const item=(await f.service.detail(id)).files[0];
  assert((await f.service.diff(id,item.id)).note);
  assert.equal((await f.service.restore(id,[item.id],'sub/data.bin')).restored.length,1);
  assert((await fs.readFile(f.file('sub/data.bin'))).equals(bytes));
});

test('本轮无改动不留快照，失败或中止的轮次仍保留可审阅入口',async t=>{
  const f=await fixture(t);
  const same=await f.start(); assert.equal(await f.end(same),undefined);
  const c=await f.start();await f.write('new','x');const review=await f.end(c);
  const {applyClaudeEvent}=load(reducerCode);
  for(const [aborted,turnSucceeded,status] of [[true,false,'aborted'],[false,false,'error'],[false,true,'done']]){
    const session={id:'s',messages:[{role:'assistant',id:'a',status:'streaming',blocks:[]}]};
    const updated=applyClaudeEvent([session],{kind:'exit',sessionId:'s',messageId:'a',aborted,turnSucceeded,turnReview:review});
    assert.equal(updated[0].messages[0].status,status);
    assert.deepEqual(updated[0].messages[0].turnReview,review);
  }
});
