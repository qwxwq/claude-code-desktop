import type { TurnDiff, TurnDiffLine } from '../src/types';

// Bounds apply to the preview only. The restore path always uses the original bytes.
const MAX_BYTES = 1024 * 1024;
const MAX_LINES = 20_000;
const MAX_ROWS = 600;
const MAX_CHARS = 1_200;
const CONTEXT = 3;
const MAX_EDITS = 384;

type TextFile = { lines: string[]; endings: string[]; format: string; style: string };
type Match = [number, number];

function decode(data: Buffer | null): TextFile {
  const bytes = data ?? Buffer.alloc(0);
  let format = 'UTF-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) format = 'UTF-16LE';
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) format = 'UTF-16BE';
  const text = new TextDecoder(format, { fatal: true }).decode(bytes);
  if (/[\x00-\x08\x0b\x0e-\x1f]/.test(text)) throw new Error('binary');
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) format = 'UTF-8 BOM';

  const lines: string[] = [];
  const endings: string[] = [];
  let cursor = 0;
  for (const m of text.matchAll(/\r\n?|\n/g)) {
    if (lines.length >= MAX_LINES) throw new Error('lines');
    lines.push(text.slice(cursor, m.index));
    endings.push(m[0]);
    cursor = m.index + m[0].length;
  }
  const style = new Set(endings).size > 1 ? 'mixed' : endings[0] || '';
  if (cursor < text.length) {
    if (lines.length >= MAX_LINES) throw new Error('lines');
    lines.push(text.slice(cursor));
    endings.push('');
  }
  return { lines, endings, format, style };
}

function endingName(end: string): string {
  return end === '\r\n' ? 'CRLF' : end === '\n' ? 'LF' : end === '\r' ? 'CR' : '无换行';
}

// Search only the changed middle, with explicit bounds on Myers' trace and work.
// If the budget runs out the caller presents that middle as one replacement.
function align(a: number[], b: number[]): Match[] | null {
  if (!a.length || !b.length) return [];
  if (Math.abs(a.length - b.length) > MAX_EDITS) return null;
  const offset = MAX_EDITS + 1;
  const frontier = new Int32Array(2 * MAX_EDITS + 3);
  const trace: Int32Array[] = [];
  const down = (v: Int32Array, k: number, d: number) =>
    k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]);
  let work = 400_000;
  for (let d = 0; d <= MAX_EDITS; d++) {
    trace.push(frontier.slice());
    for (let k = -d; k <= d; k += 2) {
      const i = offset + k;
      let x = down(frontier, k, d) ? frontier[i + 1] : frontier[i - 1] + 1;
      let y = x - k;
      while (x < a.length && y < b.length && a[x] === b[y]) {
        if (--work < 0) return null;
        x++;
        y++;
      }
      frontier[i] = x;
      if (x < a.length || y < b.length) continue;
      const pairs: Match[] = [];
      for (let step = d; step >= 0; step--) {
        const prev = trace[step];
        const diag = x - y;
        const prior = diag + (down(prev, diag, step) ? 1 : -1);
        const px = prev[offset + prior];
        const py = px - prior;
        while (x > px && y > py) pairs.push([--x, --y]);
        x = px;
        y = py;
      }
      return pairs.reverse();
    }
  }
  return null;
}

export function createTurnDiff(before: Buffer | null, after: Buffer | null): TurnDiff {
  if (Math.max(before?.length ?? 0, after?.length ?? 0) > MAX_BYTES) {
    return { lines: [], note: '文件超过 1 MiB，省略差异预览。' };
  }
  let left: TextFile, right: TextFile;
  try {
    left = decode(before);
    right = decode(after);
  } catch (err) {
    return { lines: [], note: err instanceof Error && err.message === 'lines'
      ? '文件超过 20,000 行，省略差异预览。'
      : '二进制文件或编码不受支持，无法按行预览。' };
  }
  const notes: string[] = [];
  if (before && after && left.format !== right.format) {
    notes.push('编码变化：' + left.format + ' → ' + right.format + '。');
  }
  const convert = left.style && right.style && left.style !== right.style &&
    left.style !== 'mixed' && right.style !== 'mixed';
  if (convert) notes.push('统一换行格式变化：' + endingName(left.style) + ' → ' + endingName(right.style) + '。');
  if (before && after && left.lines.length && right.lines.length &&
      Boolean(left.endings.at(-1)) !== Boolean(right.endings.at(-1))) {
    notes.push(right.endings.at(-1) ? '文件末尾增加了换行。' : '文件末尾移除了换行。');
  }

  // Intern lines so each comparison in the search is constant-time.
  const ids = new Map<string, number>();
  const tokens = (file: TextFile) => file.lines.map((text, i) => {
    const ending = file.endings[i];
    const key = text + (convert && ending ? '\n' : ending);
    if (!ids.has(key)) ids.set(key, ids.size);
    return ids.get(key)!;
  });
  const a = tokens(left), b = tokens(right);
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const matches = align(a.slice(start, endA), b.slice(start, endB));
  if (!matches) notes.push('改动较大，中间部分按整段替换展示。');

  const rows: TurnDiffLine[] = [];
  let x = 0, y = 0, clipped = false;
  function context(count: number) {
    const head = x || y ? Math.min(count, CONTEXT) : 0;
    const tail = x + count === a.length && y + count === b.length ? 0 : Math.min(CONTEXT, count - head);
    function same() {
      rows.push({ kind: 'same', text: left.lines[x], oldLine: ++x, newLine: ++y });
    }
    for (let i = 0; i < head; i++) same();
    const gap = count - head - tail;
    if (gap) {
      rows.push({ kind: 'gap', text: '省略 ' + gap + ' 行相同内容' });
      x += gap;
      y += gap;
    }
    for (let i = 0; i < tail; i++) same();
  }

  const markEnds = left.style === 'mixed' || right.style === 'mixed';
  const changedText = (file: TextFile, i: number) => {
    const eol = file.endings[i];
    return file.lines[i] + (markEnds ? '  ⟨' + endingName(eol) + '⟩' : '');
  };
  function changeTo(oldEnd: number, newEnd: number) {
    while (x < oldEnd) rows.push({ kind: 'remove', text: changedText(left, x), oldLine: ++x });
    while (y < newEnd) rows.push({ kind: 'add', text: changedText(right, y), newLine: ++y });
  }

  if (start < endA || start < endB) {
    context(start);
    if (matches) {
      for (let i = 0; i < matches.length;) {
        const [u, v] = matches[i];
        changeTo(start + u, start + v);
        let count = 1;
        while (i + count < matches.length && matches[i + count][0] === u + count &&
          matches[i + count][1] === v + count) count++;
        context(count);
        i += count;
      }
    }
    changeTo(endA, endB);
    context(a.length - endA);
  } else if (!before && after) {
    notes.push(after.length ? '新增文件仅包含 ' + right.format + ' 编码标记。' : '新增空文件。');
  } else if (before && !after) {
    notes.push(before.length ? '已删除的文件仅包含 ' + left.format + ' 编码标记。' : '删除空文件。');
  }

  if (rows.length > MAX_ROWS) {
    const half = MAX_ROWS / 2;
    rows.splice(half, rows.length - MAX_ROWS, { kind: 'gap', text: '中间部分未展示' });
    notes.push('仅展示差异的前后各 300 行。');
  }
  for (const row of rows) {
    if (row.text.length <= MAX_CHARS) continue;
    // Avoid materializing a million code points for a single minified line.
    let head = MAX_CHARS / 2, tail = row.text.length - head;
    if (/[\uD800-\uDBFF]/.test(row.text[head - 1])) head--;
    if (/[\uDC00-\uDFFF]/.test(row.text[tail])) tail++;
    row.text = row.text.slice(0, head) + ' … ' + row.text.slice(tail);
    clipped = true;
  }
  if (clipped) notes.push('超长行已折叠，中间可能含有改动。');
  if (!rows.length && !notes.length) notes.push('内容相同。');
  return { lines: rows, note: notes.join(' ') || undefined };
}
