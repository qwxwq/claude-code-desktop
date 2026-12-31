'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const { buildSync } = require('esbuild');
const source = buildSync({
  entryPoints: [path.resolve(__dirname, '../electron/turnEvidence.ts')],
  platform: 'node', bundle: true, write: false, format: 'cjs', target: 'node20',
}).outputFiles[0].text;
const mod = { exports: {} };
new Function('module', 'exports', 'require', source)(mod, mod.exports, require);
const { TurnEvidence } = mod.exports;
const root = path.resolve(__dirname, 'project');
const buf = value => value === null ? null : Buffer.from(value);

function fixture() {
  const evidence = new TurnEvidence(root);
  const send = data => evidence.observe({ sessionId: 'session', messageId: 'message', runId: 'run', ...data });
  const tool = (id, name, input) => send({
    kind: 'assistant_snapshot', stepIndex: 1,
    blocks: [{ index: 0, type: 'tool_use', toolUseId: id, name, input }],
  });
  const write = (id, file, content) => tool(id, 'Write', { file_path: file, content });
  const edit = (id, file, old, value, all) => tool(id, 'Edit', {
    file_path: file, old_string: old, new_string: value, replace_all: all,
  });
  const result = (id, isError = false, extra = {}) => send({
    kind: 'tool_result', toolUseId: id, isError, content: 'success', ...extra,
  });
  const valid = (file, before, after) => evidence.verified(file, buf(before), buf(after));
  return { send, tool, write, edit, result, valid };
}

test('确认过的 Write 精确匹配新增、修改、空文件，不接受同名文件或额外编辑', () => {
  const f = fixture();
  f.write('a', path.join(root, '目录', '文档.txt'), '\uFEFF写入\r\n');
  assert(!f.valid('目录/文档.txt', null, '\uFEFF写入\r\n'));
  f.result('a');
  assert(f.valid('目录/文档.txt', null, '\uFEFF写入\r\n'));
  assert(f.valid('目录/文档.txt', 'local draft', '\uFEFF写入\r\n'));
  assert(!f.valid('目录/文档.txt', null, '\uFEFF写入\n'));
  assert(!f.valid('目录/文档.txt', 'local draft', '\uFEFF写入\r\nuser'));
  assert(!f.valid('文档.txt', null, '\uFEFF写入\r\n'));
  assert(!f.valid('目录/文档.txt', 'local draft', null));
  f.write('b', './empty', '');
  f.result('b');
  assert(f.valid('empty', null, ''));
});

test('Edit 逐字节重放并保留用户已有修改，拒绝任务期间夹入的修改', () => {
  const f = fixture();
  f.edit('a', 'a', 'first', '$1$&');
  f.result('a');
  assert(f.valid('a', 'user\r\nfirst\r\n', 'user\r\n$1$&\r\n'));
  assert(!f.valid('a', 'user\r\nfirst\r\n', 'other\r\n$1$&\r\n'));
  assert(!f.valid('a', 'user\r\nfirst\r\n', 'user\n$1$&\n'));
  assert(!f.valid('a', 'user\r\nfirst\r\n', 'user\r\n$1$&\r\nuser edits'));
  assert(!f.valid('a', 'nothing here', '$1$&'));
  assert(!f.valid('a', null, '$1$&'));
  assert(!f.valid('unrelated', null, 'user file'));
});

test('多次顺序写入和 replace_all 可重放，存在多个匹配但未指定全部时拒绝', () => {
  const f = fixture();
  f.write('1', 'x', 'start:1:1');
  f.result('1');
  f.edit('2', 'x', '1', '2', true);
  f.result('2');
  f.edit('3', 'x', 'start', 'end');
  f.result('3');
  assert(f.valid('x', null, 'end:2:2'));
  assert(!f.valid('x', null, 'start:2:2'));
  f.edit('4', 'y', 'aa', 'b');
  f.result('4');
  assert(!f.valid('y', 'aaa', 'ba'));
  f.edit('5', 'z', 'first', '');
  f.result('5');
  assert(f.valid('z', 'first', ''));
});

test('失败、缺失、重复、跨轮及乱序回执均不能确认写入', () => {
  for (const mode of ['error', 'pending', 'duplicate', 'ambiguous', 'reverse', 'malformed', 'cross-run']) {
    const f = fixture();
    if (mode === 'reverse') f.result('1');
    f.write('1', 'x', 'agent');
    if (mode === 'ambiguous') f.write('1', 'y', 'agent');
    if (mode === 'duplicate') f.result('1');
    const extra = mode === 'cross-run' ? { runId: 'other' } : mode === 'malformed' ? { isError: undefined } : {};
    if (mode !== 'pending') f.result('1', mode === 'error', extra);
    assert(!f.valid('x', 'old', 'agent'), mode);
    assert(!f.valid('y', 'old', 'agent'), mode);
  }
});

test('同文件并发回执不得猜测顺序，不同文件各自核对', () => {
  const f = fixture();
  f.write('1', 'file', 'first');
  f.write('2', 'file', 'last');
  f.write('3', 'other', 'ok');
  f.result('3'); f.result('1'); f.result('2');
  assert(!f.valid('file', null, 'last'));
  assert(f.valid('other', null, 'ok'));
});

test('命令行、MCP、流式片段、删除与未归属变更无法产生恢复证据', () => {
  for (const name of ['Bash', 'PowerShell', 'mcp__example__Write', 'Remove', 'Read']) {
    const f = fixture();
    f.tool('1', name, { file_path: 'x', content: 'agent' });
    f.result('1');
    assert(!f.valid('x', null, 'agent'), name);
    assert(!f.valid('x', 'agent', null), name);
  }
  const f = fixture();
  f.send({ kind: 'block_start', blockType: 'tool_use', toolName: 'Write', toolUseId: 'id' });
  f.send({ kind: 'block_delta', deltaType: 'input_json_delta', text: '{"file_path":"x","content":"agent"}' });
  f.result('id');
  assert(!f.valid('x', null, 'agent'));
});

test('不接受越界、盘符相对、设备、ADS、网络共享与含糊路径', () => {
  for (const file of ['../project/x', path.join(root + '-other', 'x'), 'dir/../x', 'x.', 'x ', 'x:stream',
    'C:x', '\\\\server\\folder\\x', '\\\\?\\C:\\x', 'aux.txt', 'NUL', 'x\0', '', null]) {
    const f = fixture();
    f.write('1', file, 'agent');
    f.result('1');
    assert(!f.valid('x', null, 'agent'), String(file));
    if (file) assert(!f.valid(file, null, 'agent'), String(file));
  }
});

test('非 UTF-8、错误参数、未完成替换链与超出证据预算的输入均拒绝', () => {
  const f = fixture();
  f.write('1', 'x', 'new'); f.result('1');
  assert(!f.valid('x', [255], 'new'));
  assert(!f.valid('x', 'old', [255]));
  f.edit('2', 'x', 'unknown', 'other'); f.result('2');
  f.write('3', 'x', 'finish'); f.result('3');
  assert(!f.valid('x', 'old', 'finish'));
  f.edit('4', 'y', 'a', 'b', 'false'); f.result('4');
  assert(!f.valid('y', 'a', 'b'));
  f.write('5', 'z', '\uD800'); f.result('5');
  assert(!f.valid('z', null, '\uFFFD'));
  f.write('6', 'limit', 'fine'); f.result('6');
  for (let i = 0; i < 513; i++) f.result('orphan-' + i);
  assert(!f.valid('limit', null, 'fine'));
});
