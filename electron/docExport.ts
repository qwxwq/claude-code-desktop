import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as XLSX from 'xlsx';
import JSZip from 'jszip';
import { marked, type Token, type Tokens } from 'marked';

export function cleanPath(raw: string): string {
  return raw.trim().replace(/^["']|["']$/g, '');
}

export function getDesktopDir(): string {
  const desktop = path.join(os.homedir(), 'Desktop');
  if (fs.existsSync(desktop)) return desktop;
  return os.homedir();
}

const WIN_RESERVED_BASENAME_RE = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i;

export function sanitizeFileName(name: string): string {
  let cleaned = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
    .replace(/[. ]+$/g, '')
    .trim();
  if (!cleaned) return `export-${Date.now()}`;
  if (WIN_RESERVED_BASENAME_RE.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  return cleaned;
}

export function getUniqueFilePath(desiredPath: string): string {
  if (!fs.existsSync(desiredPath)) return desiredPath;
  const dir = path.dirname(desiredPath);
  const ext = path.extname(desiredPath);
  const base = path.basename(desiredPath, ext);
  for (let i = 2; i < 1000; i++) {
    const candidate = path.join(dir, `${base}_${i}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `${base}_${Date.now()}${ext}`);
}

export function normalizeExportTargetPath(
  title: string,
  extWithDot: string,
  outputPath?: string
): string {
  const lowerExt = extWithDot.toLowerCase();
  if (outputPath && outputPath.trim()) {
    const cleaned = cleanPath(outputPath);
    const withExt = cleaned.toLowerCase().endsWith(lowerExt) ? cleaned : `${cleaned}${extWithDot}`;
    if (path.isAbsolute(withExt)) {
      return path.resolve(withExt);
    }
    return path.resolve(path.join(getDesktopDir(), withExt));
  }
  return path.resolve(path.join(getDesktopDir(), `${sanitizeFileName(title)}${extWithDot}`));
}

export function resolveExportDestPath(title: string, extWithDot: string, outputPath?: string): string {
  const normalized = normalizeExportTargetPath(title, extWithDot, outputPath);
  fs.mkdirSync(path.dirname(normalized), { recursive: true });
  return getUniqueFilePath(normalized);
}

function buildCandidatePaths(desiredPath: string): string[] {
  const dir = path.dirname(desiredPath);
  const ext = path.extname(desiredPath);
  const base = path.basename(desiredPath, ext);
  const list = [desiredPath];
  for (let i = 2; i < 200; i++) {
    list.push(path.join(dir, `${base}_${i}${ext}`));
  }
  return list;
}

export function publishExclusiveFile(desiredPath: string, tmpFilePath: string): string {
  const dir = path.dirname(desiredPath);
  const ext = path.extname(desiredPath);
  const base = path.basename(desiredPath, ext);
  fs.mkdirSync(dir, { recursive: true });

  const candidates = [
    ...buildCandidatePaths(desiredPath),
    path.join(dir, `${base}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`),
  ];

  // Attempt OS-level atomic exclusive link (fails with EEXIST if target already exists — never overwrites!)
  for (const candidate of candidates) {
    try {
      fs.linkSync(tmpFilePath, candidate);
      try {
        fs.unlinkSync(tmpFilePath);
      } catch {
        // ignore temp unlink error
      }
      return candidate;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') continue;
      // Fallback for filesystems without hard links (e.g. FAT32/network drives): exclusive O_EXCL ('wx') write
      const buf = fs.readFileSync(tmpFilePath);
      return publishAtomicBuffer(desiredPath, buf);
    }
  }
  throw new Error(`无法为 ${desiredPath} 分配唯一目标文件名`);
}

export function publishAtomicBuffer(destPath: string, buf: Buffer): string {
  if (!buf || buf.length === 0) {
    throw new Error('生成的文件内容为空');
  }
  const dir = path.dirname(destPath);
  const ext = path.extname(destPath);
  const base = path.basename(destPath, ext);
  fs.mkdirSync(dir, { recursive: true });

  const tmpPath = path.join(
    dir,
    `.${base}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  try {
    fs.writeFileSync(tmpPath, buf);
    const candidates = [
      ...buildCandidatePaths(destPath),
      path.join(dir, `${base}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`),
    ];
    for (const candidate of candidates) {
      try {
        fs.linkSync(tmpPath, candidate);
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
        return candidate;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST') continue;
        // Fallback when hard-linking is unsupported: atomic O_CREAT|O_EXCL ('wx')
        try {
          const fd = fs.openSync(candidate, 'wx');
          try {
            try {
              fs.writeFileSync(fd, buf);
            } finally {
              fs.closeSync(fd);
            }
          } catch (writeError) {
            // Only remove the new file acquired through this call's exclusive open.
            try { fs.unlinkSync(candidate); } catch { /* preserve the original error */ }
            throw writeError;
          }
          try {
            fs.unlinkSync(tmpPath);
          } catch {
            // ignore
          }
          return candidate;
        } catch (wxErr) {
          if ((wxErr as NodeJS.ErrnoException)?.code === 'EEXIST') continue;
          throw wxErr;
        }
      }
    }
    throw new Error(`无法为 ${destPath} 分配唯一目标文件名`);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function terminateToolProcess(child: ChildProcess): void {
  let attempted = false;
  const fallbackKill = () => {
    if (attempted || child.exitCode != null || child.signalCode != null) return;
    attempted = true;
    try { child.kill(); } catch { /* the process may already be gone */ }
  };
  if (child.pid && process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 1500,
      });
      killer.once('error', fallbackKill);
      killer.once('close', (code) => { if (code !== 0) fallbackKill(); });
      return;
    } catch {
      // fall through
    }
  }
  fallbackKill();
}

function runBrowserPdfAsync(
  browser: string,
  args: string[],
  timeoutMs = 30000
): Promise<{ status: number | null; stderr: string; stdout: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(browser, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const finish = (status: number | null, error?: Error) => {
      clearTimeout(timer);
      if (deadline) clearTimeout(deadline);
      resolve({ status, stderr: error?.message || stderr, stdout, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      // A descendant can retain the stdout handle even after the browser exits.
      deadline = setTimeout(() => finish(null), 2000);
      terminateToolProcess(child);
    }, timeoutMs);

    child.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString('utf-8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString('utf-8');
    });
    child.on('error', (err) => finish(-1, err));
    child.on('close', (code) => finish(code));
  });
}

export function findChromiumBrowser(): string | null {
  const candidates = [
    path.join(
      process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
      'Microsoft',
      'Edge',
      'Application',
      'msedge.exe'
    ),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(
      process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
      'Google',
      'Chrome',
      'Application',
      'chrome.exe'
    ),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

const XML_ENTITIES: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
export function decodeXmlEntities(xmlText: string): string {
  return xmlText.replace(/&(lt|gt|quot|apos|amp|#x[0-9a-fA-F]+|#\d+);/g, (original, key: string) => {
    if (key[0] !== '#') return XML_ENTITIES[key];
    const cp = key[1] === 'x' ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
    const valid = cp === 9 || cp === 10 || cp === 13 || (cp >= 32 && cp < 0xd800) ||
      (cp >= 0xe000 && cp <= 0xfffd) || (cp >= 0x10000 && cp <= 0x10ffff);
    return valid ? String.fromCodePoint(cp) : original;
  });
}

export function escapeXml(raw: string): string {
  return raw
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export interface ExportResult {
  ok: boolean;
  path?: string;
  sizeKb?: number;
  message: string;
}

export async function exportPdfFile(
  title: string,
  markdownContent: string,
  outputPath?: string
): Promise<ExportResult> {
  const browser = findChromiumBrowser();
  if (!browser) {
    return { ok: false, message: '错误：未在本机找到 Microsoft Edge 或 Chrome，无法导出 PDF。' };
  }

  const destPath = resolveExportDestPath(title, '.pdf', outputPath);
  const renderedHtml = await marked.parse(markdownContent, { gfm: true, breaks: false });
  const safeTitle = title.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const fullHtml = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;" />
<title>${safeTitle}</title>
<style>
  @page { size: A4; margin: 18mm 16mm; }
  body {
    font-family: "Microsoft YaHei UI", "PingFang SC", "Segoe UI", system-ui, sans-serif;
    color: #26241F;
    font-size: 13.5px;
    line-height: 1.75;
    margin: 0;
  }
  h1, h2, h3, h4 { color: #1E1C18; margin-top: 1.3em; margin-bottom: 0.5em; line-height: 1.35; }
  h1 { font-size: 22px; border-bottom: 1.5px solid #E5E2DA; padding-bottom: 6px; margin-top: 0; }
  h2 { font-size: 17px; }
  h3 { font-size: 14.5px; }
  p { margin: 0 0 10px; }
  ul, ol { margin: 6px 0 12px 22px; }
  li { margin-bottom: 4px; }
  blockquote {
    margin: 10px 0; padding: 8px 12px;
    border-left: 3px solid #B5573A; background: #FAF9F6; color: #55514A;
  }
  code {
    font-family: "Cascadia Code", Consolas, monospace;
    background: #F3F1EC; padding: 1px 5px; border-radius: 4px; font-size: 12.5px;
  }
  pre {
    background: #F5F3EE; border: 1px solid #E5E2DA; border-radius: 8px;
    padding: 11px 13px; overflow-x: auto; white-space: pre-wrap; word-break: break-word;
  }
  pre code { background: none; padding: 0; }
  table { border-collapse: collapse; width: 100%; margin: 12px 0; font-size: 12.5px; }
  th, td { border: 1px solid #D9D5CC; padding: 6px 9px; text-align: left; }
  th { background: #F1EFEA; font-weight: 600; }
</style>
</head>
<body>${renderedHtml}</body>
</html>`;

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const tmpHtml = path.join(os.tmpdir(), `claude-export-${stamp}.html`);
  const tmpProfileDir = path.join(os.tmpdir(), `claude-pdf-profile-${stamp}`);
  const tmpPdf = `${destPath}.tmp-${stamp}.pdf`;
  try {
    fs.mkdirSync(tmpProfileDir, { recursive: true });
    fs.writeFileSync(tmpHtml, fullHtml, 'utf-8');
    const fileUrl = pathToFileURL(tmpHtml).href;
    const proc = await runBrowserPdfAsync(
      browser,
      [
        '--headless=new',
        `--user-data-dir=${tmpProfileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--disable-extensions',
        '--no-pdf-header-footer',
        `--print-to-pdf=${tmpPdf}`,
        fileUrl,
      ],
      30000
    );

    const hasValidPdf = (() => {
      if (proc.timedOut || proc.status !== 0 || !fs.existsSync(tmpPdf)) return false;
      const st = fs.statSync(tmpPdf);
      if (st.size < 100) return false;
      const fd = fs.openSync(tmpPdf, 'r');
      try {
        const hdr = Buffer.alloc(5);
        fs.readSync(fd, hdr, 0, 5, 0);
        return hdr.toString('ascii') === '%PDF-';
      } finally {
        fs.closeSync(fd);
      }
    })();

    if (!hasValidPdf) {
      return {
        ok: false,
        message: `导出 PDF 失败：${
          proc.timedOut
            ? '渲染超时 (30s)'
            : (proc.stderr || proc.stdout || `exit code ${proc.status}`).trim()
        }`,
      };
    }

    const finalPath = publishExclusiveFile(destPath, tmpPdf);
    const sizeKb = Math.max(1, Math.round(fs.statSync(finalPath).size / 1024));
    return {
      ok: true,
      path: finalPath,
      sizeKb,
      message: `PDF 已导出成功：\n路径：${finalPath}\n大小：${sizeKb} KB`,
    };
  } catch (err) {
    return {
      ok: false,
      message: `导出 PDF 失败：${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    try {
      if (fs.existsSync(tmpHtml)) fs.unlinkSync(tmpHtml);
    } catch {
      // ignore cleanup error
    }
    try {
      if (fs.existsSync(tmpPdf)) fs.unlinkSync(tmpPdf);
    } catch {
      // ignore cleanup error
    }
    try {
      if (fs.existsSync(tmpProfileDir)) {
        fs.rmSync(tmpProfileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 });
      }
    } catch {
      // ignore cleanup error
    }
  }
}

interface DocxRunStyle {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
  color?: string;
  sizeHalfPt?: number;
}

function makeWordRun(text: string, style: DocxRunStyle = {}): string {
  if (!text) return '';
  const rPr: string[] = [];
  if (style.code) {
    rPr.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="Microsoft YaHei"/>');
    rPr.push('<w:shd w:val="clear" w:color="auto" w:fill="F3F1EC"/>');
    rPr.push(`<w:sz w:val="${style.sizeHalfPt || 20}"/>`);
    rPr.push('<w:color w:val="9E4229"/>');
  } else {
    rPr.push('<w:rFonts w:ascii="Segoe UI" w:hAnsi="Segoe UI" w:eastAsia="Microsoft YaHei"/>');
    if (style.sizeHalfPt) {
      rPr.push(`<w:sz w:val="${style.sizeHalfPt}"/>`);
      rPr.push(`<w:szCs w:val="${style.sizeHalfPt}"/>`);
    }
    if (style.color) {
      rPr.push(`<w:color w:val="${style.color}"/>`);
    }
  }
  if (style.bold) rPr.push('<w:b/>');
  if (style.italic) rPr.push('<w:i/>');
  if (style.strike) rPr.push('<w:strike/>');

  const lines = text.split(/\r?\n/);
  const inner = lines
    .map((part, idx) => {
      const escaped = escapeXml(part);
      const tNode = `<w:t xml:space="preserve">${escaped}</w:t>`;
      return idx === 0 ? tNode : `<w:br/>${tNode}`;
    })
    .join('');

  return `<w:r><w:rPr>${rPr.join('')}</w:rPr>${inner}</w:r>`;
}

function inlineTokensToWordRuns(tokens: Token[] | undefined, inherited: DocxRunStyle = {}): string {
  if (!tokens || tokens.length === 0) return '';
  const out: string[] = [];
  for (const tok of tokens) {
    switch (tok.type) {
      case 'strong': {
        const t = tok as Tokens.Strong;
        out.push(inlineTokensToWordRuns(t.tokens, { ...inherited, bold: true }));
        break;
      }
      case 'em': {
        const t = tok as Tokens.Em;
        out.push(inlineTokensToWordRuns(t.tokens, { ...inherited, italic: true }));
        break;
      }
      case 'del': {
        const t = tok as Tokens.Del;
        out.push(inlineTokensToWordRuns(t.tokens, { ...inherited, strike: true }));
        break;
      }
      case 'codespan': {
        const t = tok as Tokens.Codespan;
        out.push(makeWordRun(t.text, { ...inherited, code: true }));
        break;
      }
      case 'link': {
        const t = tok as Tokens.Link;
        const label = inlineTokensToWordRuns(t.tokens, { ...inherited, color: 'B5573A' });
        const urlNote =
          t.href && t.text !== t.href
            ? makeWordRun(` (${t.href})`, { ...inherited, color: '7F7B72', sizeHalfPt: 19 })
            : '';
        out.push(label + urlNote);
        break;
      }
      case 'br': {
        out.push('<w:r><w:br/></w:r>');
        break;
      }
      default: {
        const raw =
          'tokens' in tok && Array.isArray(tok.tokens) && tok.tokens.length > 0
            ? inlineTokensToWordRuns(tok.tokens, inherited)
            : makeWordRun(
                decodeXmlEntities('text' in tok && typeof tok.text === 'string' ? tok.text : ''),
                inherited
              );
        out.push(raw);
        break;
      }
    }
  }
  return out.join('');
}

function blockTokensToWordXml(tokens: Token[], listLevel = 0): string {
  const xml: string[] = [];

  for (const tok of tokens) {
    if (tok.type === 'space') continue;

    if (tok.type === 'heading') {
      const h = tok as Tokens.Heading;
      const sizes: Record<number, number> = { 1: 36, 2: 29, 3: 25, 4: 23 };
      const sz = sizes[h.depth] || 22;
      const before = h.depth === 1 ? 240 : 200;
      const bottomBorder =
        h.depth === 1
          ? '<w:pBdr><w:bottom w:val="single" w:sz="8" w:space="6" w:color="E0DDD5"/></w:pBdr>'
          : '';
      const runs = inlineTokensToWordRuns(h.tokens, {
        bold: true,
        sizeHalfPt: sz,
        color: '1E1C18',
      });
      xml.push(
        `<w:p><w:pPr><w:keepNext/><w:spacing w:before="${before}" w:after="110" w:line="320" w:lineRule="auto"/>${bottomBorder}</w:pPr>${runs}</w:p>`
      );
      continue;
    }

    if (tok.type === 'paragraph') {
      const p = tok as Tokens.Paragraph;
      const runs = inlineTokensToWordRuns(p.tokens, { sizeHalfPt: 21, color: '26241F' });
      xml.push(
        `<w:p><w:pPr><w:spacing w:before="0" w:after="130" w:line="340" w:lineRule="auto"/></w:pPr>${runs}</w:p>`
      );
      continue;
    }

    if (tok.type === 'blockquote') {
      const bq = tok as Tokens.Blockquote;
      const textRuns = bq.tokens
        .map((sub) => {
          if ('tokens' in sub && Array.isArray(sub.tokens)) {
            return inlineTokensToWordRuns(sub.tokens, {
              italic: true,
              sizeHalfPt: 21,
              color: '55514A',
            });
          }
          return makeWordRun('text' in sub && typeof sub.text === 'string' ? sub.text : '', {
            italic: true,
            sizeHalfPt: 21,
            color: '55514A',
          });
        })
        .join('<w:r><w:br/></w:r>');
      xml.push(
        `<w:p><w:pPr><w:ind w:left="240" w:right="120"/><w:spacing w:before="80" w:after="140" w:line="330" w:lineRule="auto"/><w:pBdr><w:left w:val="single" w:sz="18" w:space="10" w:color="C15F3C"/></w:pBdr><w:shd w:val="clear" w:color="auto" w:fill="FAF9F6"/></w:pPr>${textRuns}</w:p>`
      );
      continue;
    }

    if (tok.type === 'code') {
      const c = tok as Tokens.Code;
      const codeLines = c.text.replace(/\r\n/g, '\n').split('\n');
      const codeRuns = codeLines
        .map((line, i) => {
          const run = `<w:r><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="Microsoft YaHei"/><w:sz w:val="19"/><w:color w:val="2B2925"/></w:rPr><w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r>`;
          return i === 0 ? run : `<w:r><w:br/></w:r>${run}`;
        })
        .join('');
      xml.push(
        `<w:p><w:pPr><w:spacing w:before="80" w:after="140" w:line="290" w:lineRule="auto"/><w:ind w:left="140" w:right="140"/><w:pBdr><w:top w:val="single" w:sz="4" w:space="6" w:color="E5E2DA"/><w:left w:val="single" w:sz="4" w:space="8" w:color="E5E2DA"/><w:bottom w:val="single" w:sz="4" w:space="6" w:color="E5E2DA"/><w:right w:val="single" w:sz="4" w:space="8" w:color="E5E2DA"/></w:pBdr><w:shd w:val="clear" w:color="auto" w:fill="F5F3EE"/></w:pPr>${codeRuns}</w:p>`
      );
      continue;
    }

    if (tok.type === 'list') {
      const list = tok as Tokens.List;
      const startNum = typeof list.start === 'number' ? list.start : 1;
      list.items.forEach((item, idx) => {
        const prefix = list.ordered ? `${startNum + idx}. ` : listLevel === 0 ? '• ' : '◦ ';
        const leftIndent = 320 + listLevel * 280;
        const inlineParts: Token[] = [];
        const nestedLists: Token[] = [];
        for (const sub of item.tokens) {
          if (sub.type === 'list') {
            nestedLists.push(sub);
          } else if ('tokens' in sub && Array.isArray(sub.tokens)) {
            inlineParts.push(...sub.tokens);
          } else {
            inlineParts.push(sub);
          }
        }
        const checkboxPrefix = item.task ? (item.checked ? '☑ ' : '☐ ') : '';
        const bulletRun = makeWordRun(prefix + checkboxPrefix, {
          bold: list.ordered,
          sizeHalfPt: 21,
          color: 'B5573A',
        });
        const bodyRuns = inlineTokensToWordRuns(inlineParts, { sizeHalfPt: 21, color: '26241F' });
        xml.push(
          `<w:p><w:pPr><w:ind w:left="${leftIndent}" w:hanging="220"/><w:spacing w:before="20" w:after="70" w:line="320" w:lineRule="auto"/></w:pPr>${bulletRun}${bodyRuns}</w:p>`
        );
        if (nestedLists.length > 0) {
          xml.push(blockTokensToWordXml(nestedLists, listLevel + 1));
        }
      });
      continue;
    }

    if (tok.type === 'table') {
      const tbl = tok as Tokens.Table;
      const makeRow = (cells: Tokens.TableCell[], isHeader: boolean) => {
        const tcXml = cells
          .map((cell) => {
            const runs = inlineTokensToWordRuns(cell.tokens, {
              bold: isHeader,
              sizeHalfPt: 20,
              color: isHeader ? '1E1C18' : '26241F',
            });
            const shd = isHeader
              ? '<w:shd w:val="clear" w:color="auto" w:fill="F1EFEA"/>'
              : '';
            return `<w:tc><w:tcPr>${shd}<w:tcMar><w:top w:w="90" w:type="dxa"/><w:bottom w:w="90" w:type="dxa"/><w:left w:w="130" w:type="dxa"/><w:right w:w="130" w:type="dxa"/></w:tcMar></w:tcPr><w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="280" w:lineRule="auto"/></w:pPr>${runs}</w:p></w:tc>`;
          })
          .join('');
        return `<w:tr>${isHeader ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}${tcXml}</w:tr>`;
      };

      const headerRow = makeRow(tbl.header, true);
      const bodyRows = tbl.rows.map((r) => makeRow(r, false)).join('');
      xml.push(
        `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders><w:top w:val="single" w:sz="6" w:space="0" w:color="D9D5CC"/><w:left w:val="single" w:sz="6" w:space="0" w:color="D9D5CC"/><w:bottom w:val="single" w:sz="6" w:space="0" w:color="D9D5CC"/><w:right w:val="single" w:sz="6" w:space="0" w:color="D9D5CC"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="E5E2DA"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="E5E2DA"/></w:tblBorders></w:tblPr>${headerRow}${bodyRows}</w:tbl><w:p><w:pPr><w:spacing w:before="0" w:after="100"/></w:pPr></w:p>`
      );
      continue;
    }

    if (tok.type === 'hr') {
      xml.push(
        '<w:p><w:pPr><w:spacing w:before="120" w:after="120"/><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="D9D5CC"/></w:pBdr></w:pPr></w:p>'
      );
      continue;
    }

    if ('text' in tok && typeof tok.text === 'string' && tok.text.trim()) {
      xml.push(
        `<w:p><w:pPr><w:spacing w:before="0" w:after="120"/></w:pPr>${makeWordRun(tok.text, { sizeHalfPt: 21 })}</w:p>`
      );
    }
  }

  return xml.join('');
}

export async function exportDocxFile(
  title: string,
  markdownContent: string,
  outputPath?: string
): Promise<ExportResult> {
  try {
    const destPath = resolveExportDestPath(title, '.docx', outputPath);
    const trimmed = markdownContent.trim();
    const hasTopH1 = /^#\s+/.test(trimmed);
    const fullMd = hasTopH1 ? trimmed : `# ${title}\n\n${trimmed}`;
    const tokens = marked.lexer(fullMd, { gfm: true });
    const bodyContent = blockTokensToWordXml(tokens);

    const zip = new JSZip();

    zip.file(
      '[Content_Types].xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>`
    );

    zip.file(
      '_rels/.rels',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>`
    );

    zip.file(
      'docProps/core.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${escapeXml(title)}</dc:title>
  <dc:creator>Claude Code Desktop</dc:creator>
  <dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString()}</dcterms:created>
</cp:coreProperties>`
    );

    zip.file(
      'word/_rels/document.xml.rels',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`
    );

    zip.file(
      'word/styles.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Segoe UI" w:hAnsi="Segoe UI" w:eastAsia="Microsoft YaHei" w:cs="Segoe UI"/>
        <w:sz w:val="21"/>
        <w:szCs w:val="21"/>
        <w:color w:val="26241F"/>
        <w:lang w:val="en-US" w:eastAsia="zh-CN"/>
      </w:rPr>
    </w:rPrDefault>
  </w:docDefaults>
</w:styles>`
    );

    zip.file(
      'word/document.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${bodyContent}
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1247" w:right="1134" w:bottom="1247" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`
    );

    const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const finalPath = publishAtomicBuffer(destPath, buf);
    const sizeKb = Math.max(1, Math.round(buf.length / 1024));
    return {
      ok: true,
      path: finalPath,
      sizeKb,
      message: `Word 文档 (.docx) 已导出成功：\n路径：${finalPath}\n大小：${sizeKb} KB`,
    };
  } catch (err) {
    return {
      ok: false,
      message: `导出 Word 文档失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export interface ExcelSheetInput {
  name?: string;
  headers?: string[];
  rows: Array<Array<string | number | boolean | null>>;
}

function displayWidth(val: unknown): number {
  if (val === null || val === undefined) return 4;
  const str = String(val);
  let w = 0;
  for (const ch of str) {
    w += ch.charCodeAt(0) > 255 ? 2.1 : 1.05;
  }
  return Math.ceil(w);
}

export function exportExcelFile(
  title: string,
  sheets: ExcelSheetInput[],
  outputPath?: string
): ExportResult {
  try {
    if (!Array.isArray(sheets) || sheets.length === 0) {
      return { ok: false, message: '错误：sheets 不能为空，请至少提供一个工作表的数据。' };
    }
    const destPath = resolveExportDestPath(title, '.xlsx', outputPath);
    const wb = XLSX.utils.book_new();
    const usedNamesLower = new Set<string>();
    const sheetDisplayNames: string[] = [];

    sheets.forEach((sheet, idx) => {
      const rawName = (sheet.name || '')
        .replace(/[:\\/?*[\]\x00-\x1F]/g, '_')
        .replace(/^[\s']+|[\s']+$/g, '') || `Sheet${idx + 1}`;
      const nameWithSuffix = (tail: string) => {
        const stem = rawName.slice(0, 31 - tail.length).replace(/[\uD800-\uDBFF]$/, '').replace(/[\s']+$/, '');
        return stem + tail;
      };
      let finalName = nameWithSuffix('');
      let suffix = 2;
      while (usedNamesLower.has(finalName.toLowerCase())) {
        finalName = nameWithSuffix('_' + suffix++);
      }
      usedNamesLower.add(finalName.toLowerCase());
      sheetDisplayNames.push(finalName);

      const matrix: unknown[][] = [];
      if (Array.isArray(sheet.headers) && sheet.headers.length > 0) {
        matrix.push(sheet.headers);
      }
      for (const r of sheet.rows || []) {
        if (Array.isArray(r)) {
          matrix.push(r);
        }
      }

      const ws = XLSX.utils.aoa_to_sheet(matrix);
      const colCount = matrix.reduce((max, r) => Math.max(max, r.length), 0);
      const cols: Array<{ wch: number }> = [];
      for (let c = 0; c < colCount; c++) {
        let maxW = 10;
        for (const row of matrix.slice(0, 300)) {
          maxW = Math.max(maxW, displayWidth(row[c]));
        }
        cols.push({ wch: Math.min(56, maxW + 3) });
      }
      if (cols.length > 0) {
        ws['!cols'] = cols;
      }

      XLSX.utils.book_append_sheet(wb, ws, finalName);
    });

    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const finalPath = publishAtomicBuffer(destPath, buf);
    const sizeKb = Math.max(1, Math.round(fs.statSync(finalPath).size / 1024));
    return {
      ok: true,
      path: finalPath,
      sizeKb,
      message: `Excel 表格 (.xlsx) 已导出成功：\n路径：${finalPath}\n工作表数：${sheets.length}（${sheetDisplayNames.join(', ')}）\n大小：${sizeKb} KB`,
    };
  } catch (err) {
    return {
      ok: false,
      message: `导出 Excel 失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export interface PptxSlideInput {
  title: string;
  bullets: string[];
  note?: string;
}

function makePptxTextShape(opts: {
  id: number;
  name: string;
  x: number;
  y: number;
  cx: number;
  cy: number;
  paragraphsXml: string;
  fillHex?: string;
}): string {
  const fillXml = opts.fillHex
    ? `<a:solidFill><a:srgbClr val="${opts.fillHex}"/></a:solidFill>`
    : '<a:noFill/>';
  return `<p:sp>
  <p:nvSpPr>
    <p:cNvPr id="${opts.id}" name="${escapeXml(opts.name)}"/>
    <p:cNvSpPr txBox="1"/>
    <p:nvPr/>
  </p:nvSpPr>
  <p:spPr>
    <a:xfrm><a:off x="${opts.x}" y="${opts.y}"/><a:ext cx="${opts.cx}" cy="${opts.cy}"/></a:xfrm>
    <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
    ${fillXml}
    <a:ln><a:noFill/></a:ln>
  </p:spPr>
  <p:txBody>
    <a:bodyPr wrap="square" lIns="91440" tIns="45720" rIns="91440" bIns="45720" anchor="t"/>
    <a:lstStyle/>
    ${opts.paragraphsXml}
  </p:txBody>
</p:sp>`;
}

function makePptxRectShape(opts: {
  id: number;
  name: string;
  x: number;
  y: number;
  cx: number;
  cy: number;
  fillHex: string;
}): string {
  return `<p:sp>
  <p:nvSpPr>
    <p:cNvPr id="${opts.id}" name="${escapeXml(opts.name)}"/>
    <p:cNvSpPr/>
    <p:nvPr/>
  </p:nvSpPr>
  <p:spPr>
    <a:xfrm><a:off x="${opts.x}" y="${opts.y}"/><a:ext cx="${opts.cx}" cy="${opts.cy}"/></a:xfrm>
    <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
    <a:solidFill><a:srgbClr val="${opts.fillHex}"/></a:solidFill>
    <a:ln><a:noFill/></a:ln>
  </p:spPr>
  <p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody>
</p:sp>`;
}

function makePptxPara(
  text: string,
  opts: { sizePt: number; colorHex: string; bold?: boolean; spaceAfterPt?: number; bullet?: boolean }
): string {
  const sz = Math.round(opts.sizePt * 100);
  const spcAft = opts.spaceAfterPt ? `<a:spcAft><a:spcPts val="${opts.spaceAfterPt * 100}"/></a:spcAft>` : '';
  const indentAttrs = opts.bullet ? ' marL="342900" indent="-228600"' : '';
  const bulletXml = opts.bullet
    ? '<a:buClr><a:srgbClr val="D97757"/></a:buClr><a:buChar char="•"/>'
    : '<a:buNone/>';
  return `<a:p>
    <a:pPr${indentAttrs}><a:lnSpc><a:spcPct val="130000"/></a:lnSpc>${spcAft}${bulletXml}</a:pPr>
    <a:r>
      <a:rPr lang="zh-CN" sz="${sz}"${opts.bold ? ' b="1"' : ''} dirty="0">
        <a:solidFill><a:srgbClr val="${opts.colorHex}"/></a:solidFill>
        <a:latin typeface="Segoe UI"/>
        <a:ea typeface="Microsoft YaHei"/>
      </a:rPr>
      <a:t>${escapeXml(text)}</a:t>
    </a:r>
  </a:p>`;
}

function buildCoverSlideXml(title: string, subtitle?: string): string {
  const accentBar = makePptxRectShape({
    id: 2,
    name: 'AccentBar',
    x: 0,
    y: 0,
    cx: 12192000,
    cy: 110000,
    fillHex: 'D97757',
  });
  const leftStripe = makePptxRectShape({
    id: 3,
    name: 'LeftStripe',
    x: 820000,
    y: 2050000,
    cx: 95000,
    cy: 2350000,
    fillHex: 'D97757',
  });
  const titleShape = makePptxTextShape({
    id: 4,
    name: 'CoverTitle',
    x: 1120000,
    y: 2020000,
    cx: 10000000,
    cy: 1650000,
    paragraphsXml: makePptxPara(title, { sizePt: 40, colorHex: 'FAF9F6', bold: true }),
  });
  const subText = subtitle?.trim() || `Generated by Claude Code Desktop · ${new Date().toLocaleDateString('zh-CN')}`;
  const subShape = makePptxTextShape({
    id: 5,
    name: 'CoverSubtitle',
    x: 1120000,
    y: 3780000,
    cx: 9800000,
    cy: 900000,
    paragraphsXml: makePptxPara(subText, { sizePt: 20, colorHex: 'B5AFA3' }),
  });

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:bg><p:bgPr><a:solidFill><a:srgbClr val="1F1E1C"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      ${accentBar}
      ${leftStripe}
      ${titleShape}
      ${subShape}
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sld>`;
}

function buildContentSlideXml(slide: PptxSlideInput, pageIndex: number, totalPages: number): string {
  const topLine = makePptxRectShape({
    id: 2,
    name: 'TopAccent',
    x: 0,
    y: 0,
    cx: 12192000,
    cy: 75000,
    fillHex: 'D97757',
  });
  const divider = makePptxRectShape({
    id: 3,
    name: 'HeaderDivider',
    x: 720000,
    y: 1320000,
    cx: 10750000,
    cy: 18000,
    fillHex: 'E5E2DA',
  });
  const titleShape = makePptxTextShape({
    id: 4,
    name: 'SlideTitle',
    x: 720000,
    y: 440000,
    cx: 9600000,
    cy: 800000,
    paragraphsXml: makePptxPara(slide.title || `第 ${pageIndex} 页`, {
      sizePt: 28,
      colorHex: '1E1C18',
      bold: true,
    }),
  });
  const pageNumShape = makePptxTextShape({
    id: 5,
    name: 'PageNumber',
    x: 10550000,
    y: 520000,
    cx: 950000,
    cy: 450000,
    paragraphsXml: makePptxPara(`${pageIndex} / ${totalPages}`, {
      sizePt: 13,
      colorHex: '8A857C',
    }),
  });

  const bullets = (slide.bullets || []).filter((b) => typeof b === 'string' && b.trim());
  const fontSize = bullets.length > 6 ? 17 : bullets.length > 4 ? 19 : 21;
  const bulletsXml =
    bullets.length > 0
      ? bullets
          .map((b) =>
            makePptxPara(b.trim(), {
              sizePt: fontSize,
              colorHex: '2E2B26',
              spaceAfterPt: 12,
              bullet: true,
            })
          )
          .join('')
      : makePptxPara('（本页无要点文本）', { sizePt: 18, colorHex: '7F7B72' });

  const bodyShape = makePptxTextShape({
    id: 6,
    name: 'SlideBody',
    x: 760000,
    y: 1620000,
    cx: 10680000,
    cy: 4650000,
    paragraphsXml: bulletsXml,
  });

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:bg><p:bgPr><a:solidFill><a:srgbClr val="FAF9F6"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      ${topLine}
      ${divider}
      ${titleShape}
      ${pageNumShape}
      ${bodyShape}
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sld>`;
}

export async function exportPptxFile(
  title: string,
  slides: PptxSlideInput[],
  subtitle?: string,
  outputPath?: string
): Promise<ExportResult> {
  try {
    if (!Array.isArray(slides) || slides.length === 0) {
      return { ok: false, message: '错误：slides 不能为空，请至少提供一页幻灯片内容。' };
    }
    const destPath = resolveExportDestPath(title, '.pptx', outputPath);
    const totalSlides = slides.length + 1; // Cover + content slides

    const zip = new JSZip();

    const slideOverrides = Array.from({ length: totalSlides }, (_, idx) => {
      const n = idx + 1;
      return `  <Override PartName="/ppt/slides/slide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`;
    }).join('\n');

    zip.file(
      '[Content_Types].xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
  <Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
  <Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
${slideOverrides}
</Types>`
    );

    zip.file(
      '_rels/.rels',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`
    );

    const sldIdLst = Array.from({ length: totalSlides }, (_, idx) => {
      const n = idx + 1;
      return `    <p:sldId id="${255 + n}" r:id="rId${n + 1}"/>`;
    }).join('\n');

    const presRels = Array.from({ length: totalSlides }, (_, idx) => {
      const n = idx + 1;
      return `  <Relationship Id="rId${n + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${n}.xml"/>`;
    }).join('\n');

    zip.file(
      'ppt/presentation.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
  <p:sldIdLst>
${sldIdLst}
  </p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`
    );

    zip.file(
      'ppt/_rels/presentation.xml.rels',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>
${presRels}
</Relationships>`
    );

    zip.file(
      'ppt/slideMasters/slideMaster1.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
    </p:spTree>
  </p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
</p:sldMaster>`
    );

    zip.file(
      'ppt/slideMasters/_rels/slideMaster1.xml.rels',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`
    );

    zip.file(
      'ppt/slideLayouts/slideLayout1.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1">
  <p:cSld name="Blank">
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sldLayout>`
    );

    zip.file(
      'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`
    );

    zip.file(
      'ppt/theme/theme1.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="ClaudeEditorial">
  <a:themeElements>
    <a:clrScheme name="ClaudeEditorial">
      <a:dk1><a:srgbClr val="1F1E1C"/></a:dk1>
      <a:lt1><a:srgbClr val="FAF9F6"/></a:lt1>
      <a:dk2><a:srgbClr val="2E2B26"/></a:dk2>
      <a:lt2><a:srgbClr val="F1EFEA"/></a:lt2>
      <a:accent1><a:srgbClr val="D97757"/></a:accent1>
      <a:accent2><a:srgbClr val="58B884"/></a:accent2>
      <a:accent3><a:srgbClr val="D9A054"/></a:accent3>
      <a:accent4><a:srgbClr val="82A9C9"/></a:accent4>
      <a:accent5><a:srgbClr val="B5573A"/></a:accent5>
      <a:accent6><a:srgbClr val="66625A"/></a:accent6>
      <a:hlink><a:srgbClr val="B5573A"/></a:hlink>
      <a:folHlink><a:srgbClr val="7F7B72"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="ClaudeEditorial">
      <a:majorFont><a:latin typeface="Segoe UI"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:majorFont>
      <a:minorFont><a:latin typeface="Segoe UI"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="ClaudeEditorial">
      <a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
      <a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="28575"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
      <a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
      <a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
    </a:fmtScheme>
  </a:themeElements>
</a:theme>`
    );

    const slideRelXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>`;

    // Slide 1: Cover
    zip.file('ppt/slides/slide1.xml', buildCoverSlideXml(title, subtitle));
    zip.file('ppt/slides/_rels/slide1.xml.rels', slideRelXml);

    // Content slides 2..N
    slides.forEach((slide, idx) => {
      const n = idx + 2;
      zip.file(`ppt/slides/slide${n}.xml`, buildContentSlideXml(slide, n, totalSlides));
      zip.file(`ppt/slides/_rels/slide${n}.xml.rels`, slideRelXml);
    });

    const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const finalPath = publishAtomicBuffer(destPath, buf);
    const sizeKb = Math.max(1, Math.round(buf.length / 1024));
    return {
      ok: true,
      path: finalPath,
      sizeKb,
      message: `PPT 演示文稿 (.pptx) 已导出成功：\n路径：${finalPath}\n总页数：${totalSlides} 页（含封面页）\n大小：${sizeKb} KB`,
    };
  } catch (err) {
    return {
      ok: false,
      message: `导出 PPT 失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
