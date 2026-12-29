// CRITICAL: StdioServerTransport reserves process.stdout exclusively for JSON-RPC 2.0 frames.
// Redirect all console output (e.g. pdf.js font/xref warnings) to stderr before loading dependencies.
const redirectConsoleToStderr = (...args: unknown[]) => {
  try {
    process.stderr.write(`${args.map((a) => (typeof a === 'string' ? a : String(a))).join(' ')}\n`);
  } catch {
    // ignore stderr write failures
  }
};
console.log = redirectConsoleToStderr;
console.info = redirectConsoleToStderr;
console.warn = redirectConsoleToStderr;
console.debug = redirectConsoleToStderr;

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import mammoth from 'mammoth';
import * as XLSX from 'xlsx';
import JSZip from 'jszip';
import {
  cleanPath,
  decodeXmlEntities,
  escapeXml,
  exportDocxFile,
  exportExcelFile,
  exportPdfFile,
  exportPptxFile,
  getDesktopDir,
  getUniqueFilePath,
  publishExclusiveFile,
  resolveExportDestPath,
  terminateToolProcess,
} from './docExport';
// Require pdf.js v2.0.550 directly: avoids Node 22+/Electron 35 global PDFJS crash in v1.10.100
// AND avoids bundling 4 redundant pdf.js/worker copies (~13 MB saved in mcp-server.cjs).
interface PdfJsPage {
  getTextContent(): Promise<{ items: Array<{ str: string; transform: number[] }> }>;
}
interface PdfJsDocument {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfJsPage>;
  destroy?: () => Promise<void> | void;
}
interface PdfJsModule {
  disableWorker: boolean;
  getDocument(src: { data: Uint8Array; disableFontFace?: boolean }): {
    promise?: Promise<PdfJsDocument>;
  } & PromiseLike<PdfJsDocument>;
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PDFJS: PdfJsModule = require('pdf-parse/lib/pdf.js/v2.0.550/build/pdf.js');
PDFJS.disableWorker = true;

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.tif', '.tiff']);

let pyMuPdfAvailable: boolean | null = null;
let cachedPythonBin: string | null = null;

interface McpRichResult {
  text: string;
  image?: { data: string; mimeType: string };
  isError?: boolean;
}

interface AsyncProcResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
  timedOut?: boolean;
}

function runProcessAsync(
  command: string,
  args: string[],
  opts: {
    timeoutMs: number;
    env?: NodeJS.ProcessEnv;
    input?: string;
    maxBufferBytes?: number;
  }
): Promise<AsyncProcResult> {
  const maxBytes = opts.maxBufferBytes ?? 32 * 1024 * 1024;
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let outBytes = 0;
    let errBytes = 0;
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];

    const child = spawn(command, args, {
      windowsHide: true,
      env: opts.env || process.env,
      stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    let failure: Error | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const finish = (status: number | null, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (deadline) clearTimeout(deadline);
      failure ??= error;
      resolve({
        status: failure ? null : status,
        stdout: Buffer.concat(outChunks).toString('utf-8'),
        stderr: Buffer.concat(errChunks).toString('utf-8'),
        error: failure,
        timedOut,
      });
    };

    const stop = (err: Error) => {
      if (failure || settled) return;
      failure = err;
      clearTimeout(timer);
      // Prefer close so temporary files have been released. Bound the wait if
      // a descendant holds open a pipe after the tool exits.
      deadline = setTimeout(() => finish(null), 2000);
      terminateToolProcess(child);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop(new Error('子进程执行超时'));
    }, opts.timeoutMs);
    child.on('error', (err) => finish(null, err));
    child.on('close', (code) => finish(code));
    child.stdout?.on('error', stop);
    child.stderr?.on('error', stop);
    if (opts.input !== undefined && child.stdin) {
      child.stdin.on('error', stop);
      try {
        child.stdin.end(opts.input, 'utf-8');
      } catch (err) {
        stop(err instanceof Error ? err : new Error(String(err)));
      }
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled || failure) return;
      if (chunk.length > maxBytes - outBytes) return stop(new Error('子进程输出超过缓冲区上限'));
      outChunks.push(chunk);
      outBytes += chunk.length;
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (errBytes < maxBytes) {
        const take = chunk.length <= maxBytes - errBytes ? chunk : chunk.subarray(0, maxBytes - errBytes);
        errChunks.push(take);
        errBytes += take.length;
      }
    });

  });
}

function getPythonBinary(): string {
  if (cachedPythonBin) return cachedPythonBin;
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    path.join(localAppData, 'Programs', 'Python', 'Python312', 'python.exe'),
    path.join(localAppData, 'Programs', 'Python', 'Python311', 'python.exe'),
    path.join(localAppData, 'Programs', 'Python', 'Python313', 'python.exe'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      cachedPythonBin = c;
      return c;
    }
  }
  cachedPythonBin = 'python';
  return 'python';
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const sliced = text
    .slice(0, maxChars)
    .replace(
      /完整度:\s*完整读取/g,
      `完整度: 部分截断（已达到字符上限 ${maxChars} / 原总长 ${text.length} 字符）`
    );
  return `${sliced}\n\n... [读取回执：部分截断 · 已返回 ${maxChars} / ${text.length} 字符，可调大 max_chars 或分页继续读取]`;
}

function mcpError(message: string): McpRichResult {
  return { text: message, isError: true };
}

function isPrivateMcpSession(): boolean {
  return Boolean(process.env.CLAUDE_DESKTOP_PRIVATE_DIR || process.env.CLAUDE_DESKTOP_PRIVATE_SESSION);
}

function tryErasePrivateTempFile(filePath: string): { deleted: boolean; error?: string } {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
    return { deleted: !fs.existsSync(filePath) };
  } catch (err) {
    return {
      deleted: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

interface TempCleanupSummary {
  allDeleted: boolean;
  failed: Array<{ path: string; error: string }>;
}

function cleanupPrivateTempFiles(paths: string[]): TempCleanupSummary {
  const unique = Array.from(new Set(paths.filter(Boolean)));
  const failed: Array<{ path: string; error: string }> = [];
  for (const p of unique) {
    const res = tryErasePrivateTempFile(p);
    if (!res.deleted) {
      failed.push({ path: p, error: res.error || '文件占用' });
    }
  }
  return { allDeleted: failed.length === 0, failed };
}

function formatTempCleanupFailureNote(cleanup: TempCleanupSummary | null): string {
  if (!cleanup || cleanup.allDeleted) return '';
  const detail = cleanup.failed
    .map((f) => `${path.basename(f.path)}（${f.error}）`)
    .join('、');
  return `注意：以下临时文件暂未清理：${detail}`;
}

function getCapturesDir(): string {
  const privDir = (process.env.CLAUDE_DESKTOP_PRIVATE_DIR || '').trim();
  const dir = privDir || path.join(os.tmpdir(), 'claude-desktop-captures');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readTextSmartEncoding(filePath: string): string {
  const buf = fs.readFileSync(filePath);
  if (buf.length === 0) return '';

  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(buf.subarray(3));
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(buf.subarray(2));
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(buf.subarray(2));
  }

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(buf);
    } catch {
      return buf.toString('utf-8');
    }
  }
}

async function buildMcpImagePayload(
  filePath: string,
  maxWidth = 1600,
  tempTracker?: string[]
): Promise<{ data: string; mimeType: string } | null> {
  let tmpJpg = '';
  try {
    if (!fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    if (!stat.size) return null;
    const ext = path.extname(filePath).toLowerCase();
    const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp'
      : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.gif' ? 'image/gif' : undefined;
    if (stat.size <= 450 * 1024 && mimeType && ext !== '.gif') {
      return { data: fs.readFileSync(filePath).toString('base64'), mimeType };
    }

    tmpJpg = path.join(
      getCapturesDir(),
      `vision-preview-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.jpg`
    );
    if (tempTracker) {
      tempTracker.push(tmpJpg);
    }
    const psResize = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$srcPath = [Environment]::GetEnvironmentVariable('DESKTOP_SRC_IMG')
$dstPath = [Environment]::GetEnvironmentVariable('DESKTOP_DST_IMG')
$img = [System.Drawing.Image]::FromFile($srcPath)
try {
  $w = $img.Width
  $h = $img.Height
  $maxW = ${maxWidth}
  if ($w -gt $maxW) {
    $newW = $maxW
    $newH = [int][math]::Round($h * ($maxW / [double]$w))
  } else {
    $newW = $w
    $newH = $h
  }
  $bmp = New-Object System.Drawing.Bitmap($newW, $newH)
  try {
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.DrawImage($img, 0, 0, $newW, $newH)
    $g.Dispose()
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]86)
    $bmp.Save($dstPath, $codec, $ep)
  } finally {
    $bmp.Dispose()
  }
} finally {
  $img.Dispose()
}
`;
    const proc = await runProcessAsync(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psResize],
      {
        timeoutMs: 12000,
        env: { ...process.env, DESKTOP_SRC_IMG: filePath, DESKTOP_DST_IMG: tmpJpg },
      }
    );
    if (proc.status === 0 && fs.existsSync(tmpJpg) && fs.statSync(tmpJpg).size > 0) {
      return { data: fs.readFileSync(tmpJpg).toString('base64'), mimeType: 'image/jpeg' };
    }
    if (stat.size <= 4 * 1024 * 1024 && mimeType) {
      return { data: fs.readFileSync(filePath).toString('base64'), mimeType };
    }
    return null;
  } catch {
    return null;
  } finally {
    if (!tempTracker && tmpJpg) {
      tryErasePrivateTempFile(tmpJpg);
    }
  }
}

async function captureScreenLocal(options: {
  outputPath?: string;
  saveToDesktop?: boolean;
  allMonitors?: boolean;
  delayMs?: number;
}): Promise<McpRichResult> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  let destPath: string;
  if (options.outputPath && options.outputPath.trim()) {
    destPath = resolveExportDestPath(`屏幕截图-${stamp}`, '.png', options.outputPath);
  } else if (options.saveToDesktop) {
    destPath = getUniqueFilePath(path.join(getDesktopDir(), `屏幕截图-${stamp}.png`));
  } else {
    destPath = path.join(getCapturesDir(), `screen-${stamp}-${randomUUID()}.png`);
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });

  const delayMs = Math.max(0, Math.min(5000, options.delayMs ?? 0));
  const useAll = Boolean(options.allMonitors);

  const psScript = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class DpiHelper {
  [DllImport("user32.dll")]
  public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("user32.dll")]
  public static extern bool SetProcessDPIAware();
  public static void EnablePerMonitorDpi() {
    try {
      if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) {
        SetProcessDPIAware();
      }
    } catch {
      try { SetProcessDPIAware(); } catch {}
    }
  }
}
"@
[DpiHelper]::EnablePerMonitorDpi()
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
if (${delayMs} -gt 0) { Start-Sleep -Milliseconds ${delayMs} }
if ($${useAll ? 'true' : 'false'}) {
  $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
} else {
  $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
}
$bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
$g.Dispose()
$target = [Environment]::GetEnvironmentVariable('DESKTOP_CAPTURE_PATH')
$bmp.Save($target, [System.Drawing.Imaging.ImageFormat]::Png)
Write-Output ("$($bounds.Width)x$($bounds.Height)")
$bmp.Dispose()
`;

  const userRequestedFile = Boolean((options.outputPath && options.outputPath.trim()) || options.saveToDesktop);
  const shouldAutoCleanPrivate = isPrivateMcpSession() && !userRequestedFile;
  // Two async requests may choose the same output name before either tool writes it.
  const capturePath = userRequestedFile
    ? path.join(path.dirname(destPath), `.capture-${randomUUID()}.png`) : destPath;
  const tempTracker: string[] = userRequestedFile || shouldAutoCleanPrivate ? [capturePath] : [];
  let procStatus: number | null = null;
  let procStdout = '';
  let procStderr = '';
  let fileExisted = false;
  let sizeKb = 0;
  let image: { data: string; mimeType: string } | undefined;
  let cleanup: TempCleanupSummary | null = null;

  try {
    const proc = await runProcessAsync(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      {
        timeoutMs: 20000,
        env: { ...process.env, DESKTOP_CAPTURE_PATH: capturePath },
      }
    );
    procStatus = proc.status;
    procStdout = proc.stdout || '';
    procStderr = proc.error?.message || proc.stderr || '';
    fileExisted = fs.existsSync(capturePath) && fs.statSync(capturePath).size > 0;
    if (procStatus === 0 && fileExisted) {
      if (userRequestedFile) destPath = publishExclusiveFile(destPath, capturePath);
      sizeKb = Math.max(1, Math.round(fs.statSync(destPath).size / 1024));
      image = (await buildMcpImagePayload(destPath, 1600, tempTracker)) || undefined;
    }
  } catch (err) {
    procStatus = null;
    procStderr = err instanceof Error ? err.message : String(err);
  } finally {
    if (tempTracker.length) {
      cleanup = cleanupPrivateTempFiles(tempTracker);
    }
  }

  const failNote = formatTempCleanupFailureNote(cleanup);
  if (procStatus !== 0 || !fileExisted) {
    return mcpError(
      `屏幕截图失败：${(procStderr || procStdout || '无法访问桌面图形会话').trim()}${
        failNote ? `；${failNote}` : ''
      }`
    );
  }

  const dims = procStdout.trim();
  if (!image) {
    const cleanNote =
      cleanup === null
        ? ''
        : cleanup.allDeleted
          ? '临时截图文件已清理。'
          : `${failNote}。`;
    return mcpError(
      `屏幕截图图像编码/缩放失败，无法返回画面给模型（分辨率：${dims || '未知'}，${sizeKb} KB）。${cleanNote}` +
        (userRequestedFile ? `\n原始截图已保存到 ${destPath}` : '')
    );
  }

  if (shouldAutoCleanPrivate) {
    if (cleanup?.allDeleted) {
      return {
        text: `已截取当前屏幕（私密临时会话：已随结果返回原生画面并即时擦除临时截图文件）\n分辨率：${dims || '未知'}（${sizeKb} KB）`,
        image,
      };
    }
    return {
      text: `已截取当前屏幕（私密临时会话：已随结果返回原生画面；${failNote}）\n分辨率：${dims || '未知'}（${sizeKb} KB）`,
      image,
    };
  }
  return {
    text: `已截取当前屏幕（已随结果返回原生画面供直接视觉查看）：\n路径：${destPath}\n分辨率：${dims || '未知'}（${sizeKb} KB）${failNote ? `\n${failNote}` : ''}`,
    image,
  };
}

async function readPdfWithPyMuPdf(
  filePath: string,
  startPage = 1,
  endPage = 20
): Promise<string | null> {
  if (pyMuPdfAvailable === false) return null;

  const pyScript = `
import io, os, re, sys
import pymupdf

target = sys.argv[1]
start_p = int(sys.argv[2])
end_p = int(sys.argv[3])

doc = pymupdf.open(target)
total = len(doc)
sp = max(1, start_p)
ep = min(total, max(sp, end_p))
if sp > total:
    doc.close()
    print(f"PDF 文件：{os.path.basename(target)}（共 {total} 页）\\n[读取回执] 请求第 {sp} 页超出总页数，无内容返回。")
    sys.exit(0)

parts = [f"PDF 文件：{os.path.basename(target)}（共 {total} 页，当前读取第 {sp}–{ep} 页）"]
text_pages = 0
ocr_pages = 0
empty_pages = []
ocr_failed_pages = []
toc = doc.get_toc(simple=True)
if toc and sp == 1:
    toc_lines = [f"{'  ' * (lvl - 1)}- {title} (p.{pg})" for lvl, title, pg in toc[:30]]
    parts.append("### 目录\\n" + "\\n".join(toc_lines))

ocr_engine = None
def get_ocr():
    global ocr_engine
    if ocr_engine is None:
        from rapidocr_onnxruntime import RapidOCR
        ocr_engine = RapidOCR()
    return ocr_engine

for page_num in range(sp, ep + 1):
    page = doc[page_num - 1]
    text = page.get_text("text").strip()
    used_ocr = False
    if len(re.sub(r"\\s+", "", text)) < 20 and len(page.get_images()) > 0:
        try:
            import numpy as np
            from PIL import Image
            pix = page.get_pixmap(dpi=180)
            img = Image.open(io.BytesIO(pix.tobytes("png"))).convert("RGB")
            arr = np.array(img)[:, :, ::-1]
            res, _ = get_ocr()(arr)
            lines = [r[1].strip() for r in (res or []) if len(r) >= 2 and r[1].strip()]
            if lines:
                text = "\\n".join(lines)
                used_ocr = True
            elif not text:
                ocr_failed_pages.append(page_num)
        except Exception:
            ocr_failed_pages.append(page_num)
    if used_ocr:
        ocr_pages += 1
    elif text:
        text_pages += 1
    elif page_num not in ocr_failed_pages:
        empty_pages.append(page_num)
    tag = " · 自动 OCR" if used_ocr else (" · OCR 失败" if page_num in ocr_failed_pages else "")
    parts.append(f"\\n--- 第 {page_num} 页{tag} ---\\n{text or '(空白页/未识别)'}")

doc.close()
is_complete = (sp == 1 and ep == total and len(ocr_failed_pages) == 0)
if len(ocr_failed_pages) > 0:
    status_label = f"部分失败（第 {ocr_failed_pages[:15]} 页 OCR 异常；已遍历第 {sp}–{ep}/{total} 页）"
elif is_complete:
    status_label = "完整读取"
else:
    status_label = f"部分读取（仅读第 {sp}–{ep} 页，共 {total} 页，需传 start_page/end_page 续读其余页）"
empty_note = f" | 空白页: {empty_pages[:15]}" if empty_pages else ""
fail_note = f" | OCR 失败页: {ocr_failed_pages[:15]}" if ocr_failed_pages else ""
receipt = f"[读取回执] 总页数: {total} | 已读: 第 {sp}–{ep} 页 | 文本页: {text_pages} | 扫描 OCR 页: {ocr_pages}{empty_note}{fail_note} | 完整度: {status_label}"
parts.insert(1, receipt)
print("\\n".join(parts))
`;

  const proc = await runProcessAsync(
    getPythonBinary(),
    ['-c', pyScript, filePath, String(startPage), String(endPage)],
    {
      timeoutMs: 45000,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    }
  );

  if (proc.status === 0 && proc.stdout && proc.stdout.trim()) {
    pyMuPdfAvailable = true;
    return proc.stdout.replace(/\r\n/g, '\n').trim();
  }

  // A slow scan, malformed PDF or output-buffer limit must not disable OCR for later files.
  const missingPython = (proc.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
  if (missingPython || /No module named ['"]pymupdf['"]/i.test(proc.stderr || '')) {
    pyMuPdfAvailable = false;
  }
  return null;
}

function stripHtmlTags(html: string): string {
  return decodeXmlEntities(html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<(br|p|div|li|tr|h[1-6])[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' '))
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

function htmlDocxToReadableText(html: string): {
  text: string;
  tableCount: number;
  truncatedTables: string[];
} {
  const MAX_WORD_TABLE_ROWS = 2000;
  let tableCount = 0;
  const truncatedTables: string[] = [];

  // Assign numbers in reading order. Finish nested tables before their parent,
  // escaping the rendered text so the next pass cannot parse cell text as HTML.
  const stack = [{ id: 0, html: '' }];
  let offset = 0;
  for (const tag of html.matchAll(/<\/?table\b[^>]*>/gi)) {
    const frame = stack[stack.length - 1];
    frame.html += html.slice(offset, tag.index);
    offset = tag.index + tag[0].length;
    if (tag[0][1] !== '/') {
      stack.push({ id: ++tableCount, html: '' });
    } else if (stack.length > 1) {
      stack.pop();
      const rows = [...frame.html.matchAll(/<tr\b[\s\S]*?<\/tr>/gi)];
      const lines: string[] = [`\n[表格 ${frame.id} · 共 ${rows.length} 行]`];
      for (const rowMatch of rows.slice(0, MAX_WORD_TABLE_ROWS)) {
        const cells = [...rowMatch[0].matchAll(/<(?:td|th)[^>]*>([\s\S]*?)<\/(?:td|th)>/gi)].map((c) =>
          stripHtmlTags(c[1]).replace(/\n+/g, ' ').trim()
        );
        if (cells.some(Boolean)) {
          lines.push(cells.join(' | '));
        }
      }
      if (rows.length > MAX_WORD_TABLE_ROWS) {
        truncatedTables.push(`表格${frame.id}(仅读前${MAX_WORD_TABLE_ROWS}/${rows.length}行)`);
        lines.push(`... [表格截断：本表共 ${rows.length} 行，仅展示前 ${MAX_WORD_TABLE_ROWS} 行]`);
      }
      stack[stack.length - 1].html += escapeXml(`\n${lines.join('\n')}\n`);
    }
  }
  const withTables = stack.map(frame => frame.html).join('') + html.slice(offset);

  const withHeadings = withTables.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl, inner) => {
    const hashes = '#'.repeat(Math.min(4, Number(lvl) || 2));
    return `\n${hashes} ${escapeXml(stripHtmlTags(inner).replace(/\n+/g, ' ').trim())}\n`;
  });

  return { text: stripHtmlTags(withHeadings).trim(), tableCount, truncatedTables };
}

function resolveZipRelTarget(baseDirPosix: string, target: string): string {
  const cleaned = target.replace(/\\/g, '/').trim();
  if (!cleaned) return '';
  if (cleaned.startsWith('/')) return cleaned.replace(/^\/+/, '');
  return path.posix.normalize(path.posix.join(baseDirPosix, cleaned)).replace(/^\/+/, '');
}

function parseXmlRelationships(relsXml: string): Array<{ id: string; type: string; target: string }> {
  const rels: Array<{ id: string; type: string; target: string }> = [];
  const tags = relsXml.match(/<Relationship\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const id = tag.match(/\bId="([^"]+)"/i)?.[1] || '';
    const type = tag.match(/\bType="([^"]+)"/i)?.[1] || '';
    const target = tag.match(/\bTarget="([^"]+)"/i)?.[1] || '';
    if (id && target) {
      rels.push({ id, type, target });
    }
  }
  return rels;
}

async function readPptx(filePath: string, startPage = 1, endPage = 30): Promise<string> {
  const data = fs.readFileSync(filePath);
  const zip = await JSZip.loadAsync(data);

  // Resolve TRUE playback order from ppt/presentation.xml (<p:sldIdLst>) + ppt/_rels/presentation.xml.rels
  let slideFiles: string[] = [];
  const presFile = zip.file('ppt/presentation.xml');
  const presRelsFile = zip.file('ppt/_rels/presentation.xml.rels');
  if (presFile && presRelsFile) {
    try {
      const [presXml, relsXml] = await Promise.all([
        presFile.async('string'),
        presRelsFile.async('string'),
      ]);
      const relMap = new Map<string, string>();
      for (const rel of parseXmlRelationships(relsXml)) {
        const resolved = resolveZipRelTarget('ppt', rel.target);
        if (resolved) relMap.set(rel.id, resolved);
      }
      const sldIdTags = presXml.match(/<(?:\w+:)?sldId\b[^>]*>/gi) || [];
      for (const tag of sldIdTags) {
        const rid = tag.match(/\b(?:\w+:)?id="(rId[^"]+)"/i)?.[1] || tag.match(/\br:id="([^"]+)"/i)?.[1];
        if (!rid) continue;
        const target = relMap.get(rid);
        if (target && zip.files[target]) {
          slideFiles.push(target);
        }
      }
    } catch {
      slideFiles = [];
    }
  }

  // Fallback to numeric filename order only when presentation.xml relationships are absent
  if (slideFiles.length === 0) {
    slideFiles = Object.keys(zip.files)
      .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
      .sort((a, b) => {
        const na = Number(a.match(/slide(\d+)\.xml/i)?.[1] || 0);
        const nb = Number(b.match(/slide(\d+)\.xml/i)?.[1] || 0);
        return na - nb;
      });
  }

  const total = slideFiles.length;
  const sp = Math.max(1, Math.floor(startPage));
  const reqEp = Math.max(sp, Math.floor(endPage));
  if (total === 0) {
    return `PPT 文件：${path.basename(filePath)}（共 0 页，无幻灯片内容）`;
  }
  if (sp > total) {
    return `PPT 文件：${path.basename(filePath)}（共 ${total} 页）\n[读取回执] 总页数: ${total} | 请求范围: 第 ${sp}–${reqEp} 页超出总页数（有效页码 1–${total}，无内容返回）`;
  }
  const ep = Math.min(total, reqEp);
  const isComplete = sp === 1 && ep === total;
  const parts: string[] = [
    `PPT 文件：${path.basename(filePath)}（共 ${total} 页，当前读取第 ${sp}–${ep} 页）`,
    `[读取回执] 总页数: ${total} | 已读: 第 ${sp}–${ep} 页 | 完整度: ${isComplete ? '完整读取' : '部分读取（可调整 start_page/end_page 续读）'}`,
  ];

  for (let i = sp - 1; i < ep; i++) {
    const slideKey = slideFiles[i];
    const slideNum = i + 1;
    const xml = await zip.files[slideKey].async('string');
    const paragraphs = xml.split(/<\/a:p>/g);
    const lines: string[] = [];
    for (const para of paragraphs) {
      const matches = [...para.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g)];
      const line = matches.map((m) => decodeXmlEntities(m[1])).join('').trim();
      if (line) lines.push(line);
    }

    // Resolve slide notes STRICTLY through the slide's own .rels file when readable (never guess another slide's note!)
    let noteKey = '';
    let slideRelsLoaded = false;
    const slideBase = path.posix.basename(slideKey);
    const slideDir = path.posix.dirname(slideKey);
    const slideRelsKey = `${slideDir}/_rels/${slideBase}.rels`;
    if (zip.files[slideRelsKey]) {
      try {
        const sRelsXml = await zip.files[slideRelsKey].async('string');
        slideRelsLoaded = true;
        const noteRel = parseXmlRelationships(sRelsXml).find(
          (r) => /notesSlide/i.test(r.type) || /notesSlides\//i.test(r.target)
        );
        if (noteRel) {
          const resolvedNote = resolveZipRelTarget(slideDir, noteRel.target);
          if (resolvedNote && zip.files[resolvedNote]) {
            noteKey = resolvedNote;
          }
        }
      } catch {
        // ignore rels parse error
      }
    }
    if (!noteKey && !slideRelsLoaded) {
      const fileNum = slideKey.match(/slide(\d+)\.xml/i)?.[1];
      const fallbackNote = fileNum ? `ppt/notesSlides/notesSlide${fileNum}.xml` : '';
      if (fallbackNote && zip.files[fallbackNote]) {
        noteKey = fallbackNote;
      }
    }
    if (noteKey && zip.files[noteKey]) {
      try {
        const noteXml = await zip.files[noteKey].async('string');
        const noteTexts = [...noteXml.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g)]
          .map((m) => decodeXmlEntities(m[1]).trim())
          .filter((t) => t && t !== String(slideNum));
        if (noteTexts.length > 0) {
          lines.push(`[备注] ${noteTexts.join(' ')}`);
        }
      } catch {
        // ignore notes read error
      }
    }

    parts.push(`\n--- 幻灯片 ${slideNum} ---\n${lines.join('\n') || '(无文本)'}`);
  }

  return parts.join('\n');
}

function formatExcelCellValue(cell: XLSX.CellObject | undefined): string {
  if (!cell) return '';
  const formulaStr = typeof cell.f === 'string' && cell.f.trim() ? `=${cell.f.trim()}` : '';
  // SheetJS represents uncached formula cells as stub type 'z' with a dummy v:0 — NEVER treat dummy 0 as a calculated result!
  if (cell.t === 'z') {
    return formulaStr ? `[公式 ${formulaStr}（尚无缓存结果）]` : '';
  }
  const hasRaw = cell.v !== undefined && cell.v !== null && cell.v !== '';
  const rawStr = hasRaw ? String(cell.v).replace(/\r?\n/g, ' ').trim() : '';
  const dispStr = typeof cell.w === 'string' ? cell.w.replace(/\r?\n/g, ' ').trim() : '';

  if (!hasRaw && !dispStr && !formulaStr) return '';
  // Hidden custom display format (e.g. `;;;`): preserve true underlying value and warn caller!
  if (hasRaw && !dispStr) {
    return `${rawStr} (格式隐藏)`;
  }
  // Numeric precision preservation: when formatted display differs from raw value, expose BOTH!
  if (hasRaw && dispStr) {
    if (cell.t === 'n' && dispStr !== rawStr) {
      return `${dispStr} (原值: ${rawStr})`;
    }
    return dispStr;
  }
  return formulaStr ? `[公式 ${formulaStr}（尚无缓存结果）]` : dispStr || rawStr;
}

async function readDocumentLocal(
  rawPath: string,
  maxChars = 45000,
  sheetName?: string,
  maxRows = 250,
  startPage = 1,
  endPage = 20,
  startRow = 1,
  startCol = 1,
  maxCols = 60
): Promise<McpRichResult> {
  const target = cleanPath(rawPath);
  if (!target || !fs.existsSync(target)) {
    return { text: `错误：找不到文件：${target}`, isError: true };
  }
  const stat = fs.statSync(target);
  if (stat.isDirectory()) {
    const items = fs.readdirSync(target).slice(0, 150);
    return { text: `路径是文件夹：${target}\n包含 ${items.length} 项：\n${items.join('\n')}` };
  }

  const ext = path.extname(target).toLowerCase();
  if (IMAGE_EXTS.has(ext)) {
    // Only the generated preview is temporary. Never add the source file to the cleanup list.
    const previews = isPrivateMcpSession() ? [] as string[] : undefined;
    const image = await buildMcpImagePayload(target, 1600, previews);
    const cleanupNote = previews?.length ? formatTempCleanupFailureNote(cleanupPrivateTempFiles(previews)) : '';
    const suffix = cleanupNote ? `\n${cleanupNote}` : '';
    if (!image) {
      return mcpError(
        `读取图片失败：无法加载或转码为视觉图像块（文件可能过大、格式异常或转码失败）：${target}${suffix}`
      );
    }
    return {
      text: `图片文件：${path.basename(target)}（已返回原生画面；平时读取图片建议直接调用原生 Read 工具）\n路径：${target}${suffix}`,
      image,
    };
  }

  if (ext === '.pdf') {
    const first = Math.max(1, Math.floor(startPage));
    const last = Math.max(first, Math.floor(endPage));
    const pymupdfText = await readPdfWithPyMuPdf(target, first, last);
    if (pymupdfText) {
      return { text: truncateText(pymupdfText, maxChars) };
    }
    let doc: PdfJsDocument | null = null;
    try {
      // Give PDF.js an owned byte array and verify every requested page explicitly.
      const pages = new Map<number, string>();
      const task = PDFJS.getDocument({
        data: new Uint8Array(fs.readFileSync(target)),
        disableFontFace: true,
      });
      doc = await (task.promise || task);
      const numpages = doc.numPages;
      const heading = `PDF 文件：${path.basename(target)}（共 ${numpages} 页）`;
      if (first > numpages) {
        return mcpError(`${heading}\n[读取回执] 请求第 ${first} 页超出总页数，无内容返回。`);
      }
      const end = Math.min(last, numpages);
      for (let p = first; p <= end; p++) {
        try {
          const page = await doc.getPage(p);
          const { items } = await page.getTextContent();
          let y: number | undefined;
          let text = '';
          for (const item of items) {
            if (y !== undefined && y !== item.transform[5]) text += '\n';
            text += item.str;
            y = item.transform[5];
          }
          pages.set(p, text.trim());
        } catch {
          // leave page missing so fallback receipt flags it explicitly
        }
      }
      const parts = [heading, `[读取回执] 降级读取第 ${first}–${end} 页，仅提取文本，未执行 OCR。`];
      const missing: number[] = [];
      for (let page = first; page <= end; page++) {
        const content = pages.get(page);
        if (content === undefined) missing.push(page);
        parts.push(`\n--- 第 ${page} 页 ---\n${content === undefined ? '(解析失败)' : content || '(未提取到文字，可能为扫描页)'}`);
      }
      if (missing.length) parts.splice(2, 0, `解析失败页：${missing.join('、')}`);
      const text = truncateText(parts.join('\n'), maxChars);
      return missing.length === end - first + 1 ? mcpError(text) : { text };
    } catch (err) {
      return mcpError(`读取 PDF 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      try {
        await doc?.destroy?.();
      } catch {
        // ignore destroy error
      }
    }
  }

  if (ext === '.docx') {
    try {
      const htmlRes = await mammoth.convertToHtml({ path: target });
      const parsed = htmlDocxToReadableText(htmlRes.value || '');
      if (parsed.text) {
        const receipt = `[读取回执] 表格数: ${parsed.tableCount} | 完整度: ${
          parsed.truncatedTables.length > 0
            ? `部分截断（${parsed.truncatedTables.join('；')}）`
            : '完整读取'
        }`;
        return {
          text: truncateText(
            `Word 文档：${path.basename(target)}\n${receipt}\n---\n${parsed.text}`,
            maxChars
          ),
        };
      }
      const rawRes = await mammoth.extractRawText({ path: target });
      return {
        text: truncateText(
          `Word 文档：${path.basename(target)}\n[读取回执] 完整度: 完整读取\n---\n${(rawRes.value || '').trim()}`,
          maxChars
        ),
      };
    } catch (err) {
      return mcpError(`读取 Word 文档失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (ext === '.xlsx' || ext === '.xls' || ext === '.xlsm') {
    try {
      const wb = XLSX.readFile(target, { sheetStubs: true });
      if (sheetName && !wb.SheetNames.includes(sheetName)) {
        return mcpError(
          `错误：Excel 文件「${path.basename(target)}」中找不到工作表「${sheetName}」。可用工作表：${wb.SheetNames.join(', ')}`
        );
      }
      const rowLimit = Math.max(1, Math.min(2000, Math.floor(maxRows)));
      const colLimit = Math.max(1, Math.min(200, Math.floor(maxCols)));
      const reqStartRow = Math.max(1, Math.floor(startRow));
      const reqEndRow = reqStartRow + rowLimit - 1;
      const reqStartCol = Math.max(1, Math.floor(startCol));
      const reqEndCol = reqStartCol + colLimit - 1;
      const targetSheets = sheetName ? [sheetName] : wb.SheetNames.slice(0, 12);

      const parts: string[] = [
        `Excel 文件：${path.basename(target)}（全部工作表：${wb.SheetNames.join(', ')}）`,
      ];
      let truncatedSheets = !sheetName && targetSheets.length < wb.SheetNames.length;
      let truncatedRows = false;
      let truncatedCols = false;
      let maxObservedCols = 0;

      for (const name of targetSheets) {
        const ws = wb.Sheets[name];
        const ref = ws?.['!ref'];
        if (!ws || !ref) {
          parts.push(`\n### Sheet: ${name}（空工作表）`);
          continue;
        }
        const sheetRange = XLSX.utils.decode_range(ref);
        const minRow = sheetRange.s.r + 1;
        const maxRow = sheetRange.e.r + 1;
        const minCol = sheetRange.s.c + 1;
        const maxCol = sheetRange.e.c + 1;
        if (maxCol > maxObservedCols) maxObservedCols = maxCol;

        const interStartRow = Math.max(reqStartRow, minRow);
        const interEndRow = Math.min(reqEndRow, maxRow);
        const interStartCol = Math.max(reqStartCol, minCol);
        const interEndCol = Math.min(reqEndCol, maxCol);

        if (interStartRow > minRow || interEndRow < maxRow) truncatedRows = true;
        if (interStartCol > minCol || interEndCol < maxCol) truncatedCols = true;

        if (interStartRow > interEndRow || interStartCol > interEndCol) {
          parts.push(
            `\n### Sheet: ${name}（有效区域：${ref}，物理第 ${minRow}–${maxRow} 行 × 第 ${minCol}–${maxCol} 列；当前范围：无交集，请求第 ${reqStartRow}–${reqEndRow} 行、第 ${reqStartCol}–${reqEndCol} 列超出有效区域）`
          );
          continue;
        }

        parts.push(
          `\n### Sheet: ${name}（有效区域：${ref}，物理第 ${minRow}–${maxRow} 行 × 第 ${minCol}–${maxCol} 列；当前范围：第 ${interStartRow}–${interEndRow} 行，第 ${interStartCol}–${interEndCol} 列）`
        );

        let emittedNonEmpty = 0;
        for (let r = interStartRow - 1; r <= interEndRow - 1; r++) {
          const rowCells: string[] = [];
          let hasCellValue = false;
          for (let c = interStartCol - 1; c <= interEndCol - 1; c++) {
            const addr = XLSX.utils.encode_cell({ r, c });
            const cell = ws[addr] as XLSX.CellObject | undefined;
            const valStr = formatExcelCellValue(cell);
            if (valStr) hasCellValue = true;
            rowCells.push(valStr);
          }
          if (hasCellValue) {
            emittedNonEmpty += 1;
            parts.push(`R${r + 1}: ${rowCells.join(' | ')}`);
          }
        }
        if (emittedNonEmpty === 0) {
          parts.push('(该范围内全为空白单元格)');
        }
        if (interEndRow < maxRow) {
          parts.push(
            `... (物理最大第 ${maxRow} 行，可传 start_row=${interEndRow + 1} 续读剩余行)`
          );
        }
        if (interEndCol < maxCol) {
          parts.push(
            `... (物理最大第 ${maxCol} 列，可传 start_col=${interEndCol + 1} 续读第 ${interEndCol + 1}–${maxCol} 列)`
          );
        }
      }
      const reasons: string[] = [];
      if (truncatedSheets) reasons.push(`工作表仅读 ${targetSheets.length}/${wb.SheetNames.length}`);
      if (truncatedRows) reasons.push(`行范围受限（start_row=${reqStartRow}, max_rows=${rowLimit}）`);
      if (truncatedCols) reasons.push(`列范围受限（start_col=${reqStartCol}, max_cols=${colLimit}，实际最大第 ${maxObservedCols} 列）`);
      parts.splice(
        1,
        0,
        `[读取回执] 工作表: 已读 ${targetSheets.length}/${wb.SheetNames.length} | 行窗口: ${reqStartRow}+${rowLimit} | 列窗口: ${reqStartCol}+${colLimit}（最大第 ${maxObservedCols} 列） | 完整度: ${
          reasons.length > 0 ? `部分截断（${reasons.join('；')}）` : '完整读取'
        }`
      );
      return { text: truncateText(parts.join('\n'), maxChars) };
    } catch (err) {
      return mcpError(`读取 Excel 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (ext === '.pptx') {
    try {
      return { text: truncateText(await readPptx(target, startPage, endPage), maxChars) };
    } catch (err) {
      return mcpError(`读取 PPT 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  try {
    return { text: truncateText(readTextSmartEncoding(target), maxChars) };
  } catch (err) {
    return mcpError(`读取文件失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function readClipboardLocal(): Promise<McpRichResult> {
  const uniqueTag = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const clipImgPath = path.join(getCapturesDir(), `clipboard-${uniqueTag}.png`);

  const psScript = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
if ([System.Windows.Forms.Clipboard]::ContainsText()) {
  Write-Output "KIND:TEXT"
  Write-Output ([System.Windows.Forms.Clipboard]::GetText())
  exit 0
}
if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {
  Write-Output "KIND:FILES"
  $list = [System.Windows.Forms.Clipboard]::GetFileDropList()
  foreach ($f in $list) { Write-Output $f }
  exit 0
}
if ([System.Windows.Forms.Clipboard]::ContainsImage()) {
  $img = [System.Windows.Forms.Clipboard]::GetImage()
  if ($img -ne $null) {
    $target = [Environment]::GetEnvironmentVariable('DESKTOP_CLIP_IMG')
    $img.Save($target, [System.Drawing.Imaging.ImageFormat]::Png)
    Write-Output "KIND:IMAGE"
    Write-Output ("$($img.Width)x$($img.Height)")
    $img.Dispose()
    exit 0
  }
}
Write-Output "KIND:EMPTY"
`;

  const shouldAutoCleanPrivate = isPrivateMcpSession();
  const tempTracker: string[] = shouldAutoCleanPrivate ? [clipImgPath] : [];
  let procError: Error | undefined;
  let procStatus: number | null = null;
  let procStdout = '';
  let procStderr = '';
  let image: { data: string; mimeType: string } | undefined;
  let isImageClip = false;
  let dims = '';
  let cleanup: TempCleanupSummary | null = null;

  try {
    const proc = await runProcessAsync(
      'powershell',
      ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      {
        timeoutMs: 8000,
        env: { ...process.env, DESKTOP_CLIP_IMG: clipImgPath },
      }
    );
    procError = proc.error;
    procStatus = proc.status;
    procStdout = (proc.stdout || '').replace(/\r\n/g, '\n');
    procStderr = proc.stderr || '';

    if (!procError && procStatus === 0 && procStdout.startsWith('KIND:IMAGE\n') && fs.existsSync(clipImgPath)) {
      isImageClip = true;
      dims = procStdout.slice('KIND:IMAGE\n'.length).trim();
      image =
        (await buildMcpImagePayload(clipImgPath, 1600, shouldAutoCleanPrivate ? tempTracker : undefined)) ||
        undefined;
    }
  } finally {
    if (shouldAutoCleanPrivate) {
      cleanup = cleanupPrivateTempFiles(tempTracker);
    }
  }

  const failNote = formatTempCleanupFailureNote(cleanup);
  if (procError || procStatus !== 0) {
    return mcpError(
      `读取剪贴板失败（退出码 ${procStatus ?? 'null'}）：${(
        procStderr ||
        procError?.message ||
        '无法访问系统剪贴板'
      ).trim()}${failNote ? `；${failNote}` : ''}`
    );
  }

  if (procStdout.startsWith('KIND:TEXT\n')) {
    const text = procStdout.slice('KIND:TEXT\n'.length);
    return { text: text.trim() ? text : '(剪贴板文本为空)' };
  }
  if (procStdout.startsWith('KIND:FILES\n')) {
    const files = procStdout.slice('KIND:FILES\n'.length).trim();
    return { text: `剪贴板中包含已复制的文件/文件夹路径：\n${files}` };
  }
  if (isImageClip) {
    if (!image) {
      const cleanNote =
        cleanup === null
          ? ''
          : cleanup.allDeleted
            ? '临时截图文件已清理。'
            : `${failNote}。`;
      return mcpError(
        `剪贴板图像编码/缩放失败，无法返回画面给模型（${dims || '未知尺寸'}）。${cleanNote}`
      );
    }

    if (shouldAutoCleanPrivate) {
      if (cleanup?.allDeleted) {
        return {
          text: `剪贴板中包含截图/图片（${dims || '未知尺寸'}，私密临时会话：已返回原生画面并即时擦除临时截图文件）`,
          image,
        };
      }
      return {
        text: `剪贴板中包含截图/图片（${dims || '未知尺寸'}，私密临时会话：已返回原生画面；${failNote}）`,
        image,
      };
    }
    return {
      text: `剪贴板中包含截图/图片（${dims || '未知尺寸'}，已随结果返回原生画面供直接视觉查看）：\n路径：${clipImgPath}`,
      image,
    };
  }
  if (procStdout.trim() === 'KIND:EMPTY') return { text: '(剪贴板当前为空)' };
  return mcpError(procStdout.startsWith('KIND:IMAGE') ? '剪贴板图片未能保存，无法返回画面。' : '剪贴板读取未返回有效结果。');
}

async function writeClipboardLocal(text: string): Promise<McpRichResult> {
  const proc = await runProcessAsync(
    'powershell',
    [
      '-NoProfile',
      '-STA',
      '-Command',
      '[Console]::InputEncoding = [System.Text.Encoding]::UTF8; $t = [Console]::In.ReadToEnd(); Set-Clipboard -Value $t -ErrorAction Stop',
    ],
    { input: text, timeoutMs: 5000 }
  );
  if (proc.status !== 0) {
    return mcpError(`写入剪贴板失败：${(proc.error?.message || proc.stderr || '没有成功回执').trim()}`);
  }
  return { text: `已将 ${text.length} 字符写入剪贴板。` };
}

function toMcpContent(res: McpRichResult) {
  const content: Array<
    { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
  > = [{ type: 'text', text: res.text }];
  if (res.image) {
    content.push({ type: 'image', data: res.image.data, mimeType: res.image.mimeType });
  }
  return res.isError ? { content, isError: true } : { content };
}

const server = new McpServer({
  name: 'desktop-toolkit',
  version: '3.0.0',
});

server.registerTool(
  'read_document',
  {
    description:
      '读取本地 PDF（支持目录提取、按页读取及扫描版自动离线 OCR）、Word(.docx 含标题表格)、Excel(.xlsx/.xls/.xlsm)、PPT(.pptx 含备注) 与 GBK/UTF-8 编码 CSV/TXT。',
    inputSchema: {
      file_path: z.string().describe('本地文件的完整路径'),
      start_page: z.number().optional().default(1).describe('读取 PDF 或 PPT 时的起始页码，默认 1'),
      end_page: z.number().optional().default(20).describe('读取 PDF 或 PPT 时的结束页码，默认 20'),
      max_chars: z.number().optional().default(45000).describe('最大返回字符数，默认 45000'),
      sheet_name: z.string().optional().describe('读取 Excel 时可选指定特定工作表名称（名称不存在时明确报错）'),
      start_row: z.number().optional().default(1).describe('读取 Excel 时的起始行号（1-indexed），默认 1'),
      max_rows: z.number().optional().default(250).describe('读取 Excel 时每个工作表返回的最大行数（10-2000）'),
      start_col: z.number().optional().default(1).describe('读取 Excel 时的起始列号（1-indexed），默认 1，用于续读第 61 列以后数据'),
      max_cols: z.number().optional().default(60).describe('读取 Excel 时每个工作表返回的最大列数（5-200），默认 60'),
    },
  },
  async ({ file_path, start_page, end_page, max_chars, sheet_name, start_row, max_rows, start_col, max_cols }) =>
    toMcpContent(
      await readDocumentLocal(
        file_path,
        max_chars ?? 45000,
        sheet_name,
        max_rows ?? 250,
        start_page ?? 1,
        end_page ?? 20,
        start_row ?? 1,
        start_col ?? 1,
        max_cols ?? 60
      )
    )
);

server.registerTool(
  'capture_screen',
  {
    description:
      '截取用户当前 Windows 桌面屏幕并直接返回原生图像画面供视觉模型查看（适合查看当前屏幕、报错弹窗或保存桌面截图）。',
    inputSchema: {
      save_to_desktop: z
        .boolean()
        .optional()
        .default(false)
        .describe('是否直接将截图保存到用户桌面（默认 false 保存在临时目录供查看）'),
      output_path: z.string().optional().describe('可选自定义保存路径'),
      all_monitors: z.boolean().optional().default(false).describe('是否截取所有显示器拼接画面（默认仅主屏幕）'),
      delay_ms: z.number().optional().default(0).describe('截图前等待毫秒数（0-5000）'),
    },
  },
  async ({ save_to_desktop, output_path, all_monitors, delay_ms }) =>
    toMcpContent(
      await captureScreenLocal({
        saveToDesktop: save_to_desktop,
        outputPath: output_path,
        allMonitors: all_monitors,
        delayMs: delay_ms,
      })
    )
);

server.registerTool(
  'export_pdf',
  {
    description:
      '将 Markdown 内容排版并导出为精美的中文 A4 PDF 文件。留空 output_path 时默认保存到桌面（自动防重名覆盖）。',
    inputSchema: {
      title: z.string().describe('PDF 文档标题（也用于默认文件名）'),
      markdown_content: z.string().describe('要导出为 PDF 的完整 Markdown 正文内容'),
      output_path: z.string().optional().describe('可选输出路径；留空默认保存到桌面'),
    },
  },
  async ({ title, markdown_content, output_path }) => {
    const res = await exportPdfFile(title, markdown_content, output_path);
    return res.ok
      ? { content: [{ type: 'text', text: res.message }] }
      : { content: [{ type: 'text', text: res.message }], isError: true };
  }
);

server.registerTool(
  'export_docx',
  {
    description:
      '将 Markdown 内容原生排版导出为标准 Word (.docx) 文档（支持标题、列表、引用、代码块与表格）。留空 output_path 时默认保存到桌面。',
    inputSchema: {
      title: z.string().describe('Word 文档标题（也用于默认文件名）'),
      markdown_content: z.string().describe('要导出为 Word 文档的 Markdown 正文内容'),
      output_path: z.string().optional().describe('可选输出路径；留空默认保存到桌面'),
    },
  },
  async ({ title, markdown_content, output_path }) => {
    const res = await exportDocxFile(title, markdown_content, output_path);
    return res.ok
      ? { content: [{ type: 'text', text: res.message }] }
      : { content: [{ type: 'text', text: res.message }], isError: true };
  }
);

server.registerTool(
  'export_excel',
  {
    description:
      '将结构化表格数据导出为标准 Excel (.xlsx) 文件（支持多工作表与中文列宽自适应）。留空 output_path 时默认保存到桌面。',
    inputSchema: {
      title: z.string().describe('Excel 文件标题（用于默认文件名）'),
      sheets: z
        .array(
          z.object({
            name: z.string().optional().describe('工作表名称'),
            headers: z.array(z.string()).optional().describe('表头列名数组'),
            rows: z
              .array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])))
              .describe('二维数据行数组'),
          })
        )
        .describe('工作表列表，支持单表或多表导出'),
      output_path: z.string().optional().describe('可选输出路径；留空默认保存到桌面'),
    },
  },
  async ({ title, sheets, output_path }) => {
    const res = exportExcelFile(title, sheets, output_path);
    return res.ok
      ? { content: [{ type: 'text', text: res.message }] }
      : { content: [{ type: 'text', text: res.message }], isError: true };
  }
);

server.registerTool(
  'export_pptx',
  {
    description:
      '将结构化幻灯片内容原生生成标准 16:9 宽屏 PowerPoint (.pptx) 演示文稿。留空 output_path 时默认保存到桌面。',
    inputSchema: {
      title: z.string().describe('PPT 演示文稿主标题（也用于封面页和默认文件名）'),
      subtitle: z.string().optional().describe('可选封面副标题或汇报人/日期说明'),
      slides: z
        .array(
          z.object({
            title: z.string().describe('本页幻灯片标题'),
            bullets: z.array(z.string()).describe('本页要点列表（建议每页 3-6 条）'),
          })
        )
        .describe('正文幻灯片列表'),
      output_path: z.string().optional().describe('可选输出路径；留空默认保存到桌面'),
    },
  },
  async ({ title, subtitle, slides, output_path }) => {
    const res = await exportPptxFile(title, slides, subtitle, output_path);
    return res.ok
      ? { content: [{ type: 'text', text: res.message }] }
      : { content: [{ type: 'text', text: res.message }], isError: true };
  }
);

server.registerTool(
  'read_clipboard',
  {
    description:
      '读取当前 Windows 剪贴板：支持文本、复制的文件路径列表，以及剪贴板中的截图/图片（直接返回原生图像画面）。',
    inputSchema: {},
  },
  async () => toMcpContent(await readClipboardLocal())
);

server.registerTool(
  'write_clipboard',
  {
    description: '将文本写入 Windows 剪贴板，方便用户直接粘贴。',
    inputSchema: {
      text: z.string().describe('要复制到剪贴板的文本'),
    },
  },
  async ({ text }) => toMcpContent(await writeClipboardLocal(text))
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('desktop-toolkit fatal:', err);
  process.exit(1);
});
