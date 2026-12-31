'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, '../electron/turnDiff.ts'), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
});
const hooks = {};
new Function('exports', outputText)(hooks);
const { createTurnDiff } = hooks;
const b = v => v === null ? null : Buffer.from(v);
const compare = (before, after) => createTurnDiff(b(before), b(after));
const changed = diff => diff.lines.filter(l => l.kind === 'add' || l.kind === 'remove');

test('新增、删除及空文件分别显示对应方向的行号和操作', () => {
  assert.deepEqual(compare(null, '甲\n乙\n').lines, [
    { kind: 'add', newLine: 1, text: '甲' }, { kind: 'add', newLine: 2, text: '乙' },
  ]);
  assert.deepEqual(compare('\n丙', null).lines, [
    { kind: 'remove', oldLine: 1, text: '' }, { kind: 'remove', oldLine: 2, text: '丙' },
  ]);
  assert.match(compare('', null).note, /删除空文件/);
  assert.match(compare(null, '').note, /新增空文件/);
  assert.match(compare(null, '\ufeff').note, /编码标记/);
  assert.match(compare('一样', '一样').note, /内容相同/);
});

test('首行插入后仍显示上下文，多处修改后保留原始行号与三行上下文', () => {
  const before = Array.from({ length: 60 }, (_, i) => '行' + (i + 1));
  const after = before.slice();
  after[40] = '更正';
  after.splice(19, 2);
  after.unshift('新增');
  const diff = compare(before.join('\n'), after.join('\n'));
  assert.deepEqual(changed(diff), [
    { kind:'add', text:'新增', newLine:1 },
    { kind:'remove', text:'行20', oldLine:20 },
    { kind:'remove', text:'行21', oldLine:21 },
    { kind:'remove', text:'行41', oldLine:41 },
    { kind:'add', text:'更正', newLine:40 },
  ]);
  assert.deepEqual(diff.lines[1], { kind:'same', text:'行1', oldLine:1, newLine:2 });
  assert.equal(diff.lines.filter(l => l.kind === 'gap').length, 3);
  assert.equal(diff.lines.filter(l => l.kind === 'same').length, 15);
});

test('UTF-8 BOM、统一换行、混合换行及末尾空行变化不能被误报为相同', () => {
  const format = compare('\ufeff甲\r\n乙\r\n', '甲\n乙\n');
  assert.match(format.note, /BOM/);
  assert.match(format.note, /CRLF → LF/);
  assert.equal(format.lines.length, 0);
  assert.match(compare('甲', '甲\n').note, /末尾增加/);
  assert.match(compare('甲\r\n', '甲').note, /末尾移除/);
  const mixed = compare('a\nb\r\n', 'a\r\nb\n');
  assert.equal(changed(mixed).length, 4);
  assert.match(mixed.lines[0].text, /LF/);
  assert.deepEqual(changed(compare('a\n', 'a\n\n')), [{ kind:'add', text:'', newLine:2 }]);
});

test('UTF-16 LE/BE 带 BOM 可读，二进制和非法 UTF-8 字节不产生虚假文字', () => {
  const left = Buffer.from('\ufeff甲\n', 'utf16le');
  const right = Buffer.from('\ufeff乙\n', 'utf16le').swap16();
  const diff = createTurnDiff(left, right);
  assert.deepEqual(diff.lines.map(l => l.text), ['甲', '乙']);
  assert.match(diff.note, /UTF-16LE.*UTF-16BE/);
  for (const binary of [Buffer.from([0, 1, 2]), Buffer.from([0x81, 0x93])]) {
    const result = createTurnDiff(binary, Buffer.from('text'));
    assert.match(result.note, /二进制|编码/);
    assert.deepEqual(result.lines, []);
  }
});

test('大文件、长行和大规模替换受到展示上限保护，截断不破坏 Unicode 代理对', () => {
  assert.match(createTurnDiff(Buffer.alloc(1024 * 1024 + 1), null).note, /MiB/);
  assert.match(compare(null, '\n'.repeat(20_001)).note, /20,000/);
  const long = compare(null, 'a'.repeat(599) + '😀' + 'b'.repeat(2000) + '😀' + 'a'.repeat(599));
  assert.match(long.note, /超长/);
  assert.equal(long.lines[0].text, Buffer.from(long.lines[0].text).toString('utf8'));
  const wide = compare('旧\n'.repeat(5000), '新\n'.repeat(5000));
  assert.equal(wide.lines.length, 601);
  assert.equal(wide.lines[0].oldLine, 1);
  assert.equal(wide.lines[300].kind, 'gap');
  assert.equal(wide.lines.at(-1).newLine, 5000);
  assert.match(wide.note, /整段替换/);
});

test('固定种子短行序列与独立最短编辑距离一致，行号和输出正文均可回放', () => {
  let seed = 95;
  function random(n) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return Math.floor(seed / 4294967296 * n);
  }
  function sample() {
    return Array.from({ length: random(20) }, () => ['a', '', '中', '😀'][random(4)]);
  }
  for (let trial = 0; trial < 350; ++trial) {
    const a = sample(), b = sample();
    const diff = compare(a.map(x => x + '\n').join(''), b.map(x => x + '\n').join(''));
    const d = Array.from({length:a.length + 1}, (_, i) =>
      Array.from({length:b.length + 1}, (_, j) => i + j));
    for (let i = 1; i <= a.length; ++i) {
      for (let j = 1; j <= b.length; ++j) {
        d[i][j] = a[i-1] === b[j-1] ? d[i-1][j-1] : 1 + Math.min(d[i-1][j], d[i][j-1]);
      }
    }
    const edits = changed(diff);
    assert.equal(edits.length, d[a.length][b.length]);
    const replay = a.slice();
    let offset = 0;
    for (const edit of edits) {
      if (edit.kind === 'remove') {
        assert.equal(replay.splice(edit.oldLine - 1 + offset--, 1)[0], edit.text);
      } else {
        replay.splice(edit.newLine - 1, 0, edit.text);
        offset++;
      }
    }
    assert.deepEqual(replay, b);
  }
});
