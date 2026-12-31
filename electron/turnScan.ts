import fs from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface WorkspaceScan {
  root: string;
  rootIdentity: string;
  files: Map<string, Buffer>;
  stamps: Map<string, FileStamp>;
  folders: Map<string, string>;
  // A skipped directory excludes the entire subtree. Never infer a change from a missing entry alone.
  skipped: Set<string>;
  // True if traversal finished; individual unreadable or excluded paths are still recorded in skipped.
  complete: boolean;
  warnings: string[];
}

export interface FileStamp {
  identity: string;
  mtime: string;
  ctime: string;
}

// Use fstat for both snapshots and restore. Electron on Windows sometimes reports
// dev=0 for lstat, and NTFS can reuse the birth timestamp of a deleted name.
export function fileStamp(stat: BigIntStats): FileStamp {
  if (!stat.ino) throw new Error('无法核实文件身份。');
  return {
    identity: [stat.dev, stat.ino, stat.birthtimeNs].join(':'),
    mtime: String(stat.mtimeNs),
    ctime: String(stat.ctimeNs),
  };
}

interface ScanOptions {
  signal?: AbortSignal;
  focus?: string[];
  excludeRoots?: string[];
}

const MAX_ENTRIES = 5000;
const MAX_FILE = 4 * 1024 * 1024;
const MAX_TOTAL = 32 * 1024 * 1024;
const TIME_LIMIT_MS = 2000;
const READERS = 12;
const ignored = new Set([
  '.git', '.hg', '.svn', 'node_modules', '__pycache__', '.venv', '.cache',
  '.next', '.nuxt', '.parcel-cache', '.turbo', '.gradle', '$recycle.bin',
  'system volume information', '.ssh', '.aws', '.gnupg', '.azure', '.kube',
  '.claude', '.claude.json', '.npmrc', '.netrc', '.git-credentials',
  'claude-desktop-private', 'claude-desktop-captures',
]);
const privateName = /^(?:\.env.*|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|.*\.(?:key|pem|pfx|p12|ppk))$/i;
const deviceName = /^(?:con|prn|nul|aux|clock\$|conin\$|conout\$|(?:com|lpt)[\d¹²³])(?:\s*\.|$)/i;
const key = (name: string) => process.platform === 'win32' ? name.toLowerCase() : name;

function allowedPart(part: string, ancestor = false): boolean {
  // A deliberately selected project can live under e.g. ~/.gemini/antigravity/scratch.
  // Never descend into assistant config or our own recovery staging folders while scanning.
  if ((!ancestor && /^(?:\.codex|\.gemini)$/i.test(part)) || /^\.claude-restore-/i.test(part)) return false;
  return !!part && !/[\\/:*?"<>|\x00-\x1f\u202a-\u202e\u2066-\u2069]|[. ]$/.test(part) &&
    !deviceName.test(part) && !ignored.has(part.toLowerCase()) && !privateName.test(part);
}

function excludedOutput(relative: string): boolean {
  return /^(?:dist|dist-electron|release\/win-unpacked)(?:\/|$)/i.test(relative);
}

const binaryExtension = /\.(?:png|jpe?g|webp|tiff?|bmp|gif|ico|psd|raw|mp[34]|webm|wav|avi|mov|flac|zip|rar|7z|tar|gz|exe|msi|dll|pdb|obj|bin|wasm|sqlite3?|db|ttf|woff2?|otf|pdf|docx?|pptx?|xlsx?)$/i;

function contained(parent: string, candidate: string): boolean {
  const rel = path.relative(parent, candidate);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

function localPath(raw: string): boolean {
  return path.isAbsolute(raw) && !/^[\\/]{2}/.test(raw) &&
    (process.platform !== 'win32' || /^[a-z]:[\\/][^:]*$/i.test(raw));
}

function privateRoots(extra: string[]): string[] {
  const roaming = process.env.APPDATA;
  return [
    ...(roaming ? [path.join(roaming, 'claude-code-desktop'), path.join(roaming, 'Claude Code')] : []),
    ...extra,
  ].filter(localPath).map(p => path.resolve(p));
}

async function checkPathPart(full: string, isDir: boolean): Promise<void> {
  const stat = await fs.lstat(full);
  if (stat.isSymbolicLink() || (isDir ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
    throw new Error('遇到链接、非常规文件或路径类型已改变。');
  }
  if (key(await fs.realpath(full)) !== key(full)) {
    throw new Error('路径已重定向，无法安全访问。');
  }
}

async function checkRoot(cwd: string, excluded: string[]): Promise<string> {
  if (!localPath(cwd)) throw new Error('仅支持本机绝对路径工作区。');
  const root = path.resolve(cwd);
  const base = path.parse(root).root;
  const broad = [os.homedir(), os.tmpdir(), process.env.APPDATA, process.env.LOCALAPPDATA,
    process.env.PROGRAMDATA, path.join(os.homedir(), 'AppData')];
  const system = [process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)']];
  if (root === base || broad.some(dir => dir && contained(root, dir)) ||
      system.some(dir => dir && contained(dir, root)) || excluded.some(dir => contained(dir, root))) {
    throw new Error('请切换到具体项目目录。根目录、用户主目录及系统数据目录不建立快照。');
  }
  let current = base;
  for (const part of root.slice(base.length).split(path.sep)) {
    if (!allowedPart(part, part !== path.basename(root))) throw new Error('工作目录包含受保护或不支持的路径。');
    current = path.join(current, part);
    const stat = await fs.lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('工作目录缺失或包含链接。');
  }
  if (key(await fs.realpath(root)) !== key(root)) throw new Error('工作目录已被重定向。');
  return root;
}

export async function readRootIdentity(root: string): Promise<string> {
  const stat = await fs.lstat(root, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || !stat.ino) {
    throw new Error('工作目录已变更或无法确定目录身份。');
  }
  // The NTFS file index is independent of the name. A directory's mtime changes on normal edits.
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

export async function verifyRootIdentity(root: string, expected: string): Promise<void> {
  try {
    if (expected && await readRootIdentity(await checkRoot(root, privateRoots([]))) === expected) return;
  } catch {
    // Normalize missing, unreadable and replaced roots to one user-facing explanation.
  }
  throw new Error('原工作目录已移动、替换或无法核实，已阻止恢复。');
}

/** Verify every existing ancestor immediately before restore, including recreation of missing parents. */
export async function safeWorkspaceFile(root: string, relative: string, excludeRoots: string[] = []): Promise<string> {
  const parts = relative.split('/');
  if (!parts.every(part => allowedPart(part)) || excludedOutput(relative)) {
    throw new Error('文件路径无效或位于排除范围。');
  }
  const excluded = privateRoots(excludeRoots);
  const base = await checkRoot(root, excluded);
  const target = path.join(base, ...parts);
  if (!contained(base, target) || excluded.some(dir => contained(dir, target))) {
    throw new Error('文件不属于可恢复的工作区。');
  }
  let current = base;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      await checkPathPart(current, current !== target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      break;
    }
  }
  return target;
}

const scanPaths = new WeakMap<WorkspaceScan, Set<string>>();
const scanDirectories = new WeakMap<WorkspaceScan, Set<string>>();

/** Only a complete traversal with no inaccessible ancestors establishes nonexistence. */
export function scanMayProveAbsence(scan: WorkspaceScan, relative: string): boolean {
  if (!scan.complete || !relative.split('/').every(part => allowedPart(part)) || excludedOutput(relative) ||
      scanDirectories.get(scan)?.has(key(relative))) return false;
  let occupied = scanPaths.get(scan);
  if (!occupied) {
    occupied = new Set([...scan.files.keys(), ...scan.skipped].map(key));
    scanPaths.set(scan, occupied);
  }
  let part = key(relative);
  for (;;) {
    if (occupied.has(part)) return false;
    const slash = part.lastIndexOf('/');
    if (slash < 0) return true;
    part = part.slice(0, slash);
  }
}

export async function scanWorkspace(cwd: string, options: ScanOptions = {}): Promise<WorkspaceScan> {
  const { signal, focus = [], excludeRoots = [] } = options;
  const excluded = privateRoots(excludeRoots);
  let root = cwd;
  let rootIdentity = '';
  const files = new Map<string, Buffer>();
  const stamps = new Map<string, FileStamp>();
  const folders = new Map<string, string>();
  const skipped = new Set<string>();
  const directories = new Set<string>();
  const warnings: string[] = [];
  let stopped = false;
  let complete = false;
  let oversized = 0, overBudget = 0, unreadable = 0, linked = 0, used = 0;
  const preferred = new Set(focus.map(key));

  async function capture(relative: string): Promise<void> {
    const full = path.join(root, relative);
    const stat = await fs.lstat(full, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) {
      skipped.add(relative);
      linked++;
      return;
    }
    const size = Number(stat.size);
    if (size > MAX_FILE || size + used > MAX_TOTAL) {
      skipped.add(relative);
      if (size > MAX_FILE) oversized++;
      else overBudget++;
      return;
    }
    if (stopped) return;
    used += size;
    if (key(await fs.realpath(full)) !== key(full)) throw new Error('路径已重定向');
    if (stopped) return;
    const handle = await fs.open(full, 'r');
    try {
      const stable = async () => {
        const actual = await handle.stat({ bigint: true });
        // On Windows Electron's lstat can report dev=0 while fstat reports the volume serial.
        const sameVolume = actual.dev === stat.dev || (process.platform === 'win32' && stat.dev === 0n);
        const same = actual.isFile() && actual.nlink === 1n && sameVolume && actual.ino === stat.ino &&
          actual.birthtimeNs === stat.birthtimeNs &&
          actual.size === stat.size && actual.mtimeNs === stat.mtimeNs && actual.ctimeNs === stat.ctimeNs;
        return same ? actual : undefined;
      };
      if (!(await stable())) throw new Error('文件在打开过程中发生变化');
      // A growing file must not bypass the size budget after the initial stat.
      const bytes = Buffer.alloc(size);
      let offset = 0;
      while (offset < size && !stopped) {
        const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
        if (!bytesRead) throw new Error('文件被截短');
        offset += bytesRead;
      }
      if (stopped) return;
      const end = await stable();
      if (!end) throw new Error('文件在读取过程中发生变化');
      stamps.set(relative, fileStamp(end));
      files.set(relative, bytes);
    } finally {
      await handle.close();
    }
  }

  async function traverse(): Promise<void> {
    root = await checkRoot(cwd, excluded);
    rootIdentity = await readRootIdentity(root);
    const queue = [''];
    const candidates: string[] = [];
    let truncated = false;
    let entries = 0;
    for (let i = 0; i < queue.length && !stopped && !truncated; i++) {
      const parent = queue[i];
      const full = path.join(root, parent);
      try {
        await checkPathPart(full, true);
        if (parent) folders.set(parent, await readRootIdentity(full));
        if (stopped) return;
        const directory = await fs.opendir(full);
        for await (const entry of directory) {
          if (stopped) return;
          if (++entries > MAX_ENTRIES) {
            truncated = true;
            break;
          }
          const relative = parent ? parent + '/' + entry.name : entry.name;
          if (!allowedPart(entry.name) || excludedOutput(relative) ||
              excluded.some(dir => contained(dir, path.join(root, relative)))) {
            skipped.add(relative);
          } else if (entry.isSymbolicLink()) {
            skipped.add(relative);
            linked++;
          } else if (entry.isDirectory()) {
            queue.push(relative);
            directories.add(key(relative));
          } else if (entry.isFile()) {
            candidates.push(relative);
          } else {
            skipped.add(relative);
            unreadable++;
          }
        }
      } catch {
        if (!parent) throw new Error('无法遍历当前工作目录。');
        unreadable++;
        skipped.add(parent);
      }
    }
    if (truncated) warnings.push('工作区超过 5000 项，未完整遍历。');
    if (stopped) return;
    // Give previously captured paths priority over new files in the second scan.
    const priority = (name: string) =>
      (preferred.has(key(name)) ? 0 : 2) + Number(binaryExtension.test(name));
    candidates.sort((a, b) => priority(a) - priority(b) || (a < b ? -1 : a > b ? 1 : 0));
    let next = 0;
    async function readBatch(end: number): Promise<void> {
      while (next < end && !stopped) {
        const name = candidates[next++];
        try {
          await capture(name);
        } catch {
          files.delete(name);
          unreadable++;
          skipped.add(name);
        }
      }
    }
    const runUntil = (end: number) =>
      Promise.all(Array.from({ length: Math.min(READERS, end - next) }, () => readBatch(end)));
    while (next < candidates.length && !stopped) {
      const tier = priority(candidates[next]);
      let end = next + 1;
      while (end < candidates.length && priority(candidates[end]) === tier) end++;
      await runUntil(end);
    }
    if (stopped) return;
    await verifyRootIdentity(root, rootIdentity);
    complete = !truncated;
  }

  let interrupt!: () => void;
  const interrupted = new Promise<void>(resolve => { interrupt = resolve; });
  function stop(reason: string): void {
    if (stopped) return;
    stopped = true;
    warnings.push(reason);
    interrupt();
  }
  const onAbort = () => stop('已取消工作区扫描。');
  const deadline = setTimeout(() => stop('扫描超过 2 秒，未能核对全部文件。'), TIME_LIMIT_MS);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal?.aborted) onAbort();
    else await Promise.race([traverse(), interrupted]);
  } catch (err) {
    rootIdentity = '';
    files.clear();
    warnings.push(err instanceof Error && !('code' in err) ? err.message : '工作目录无法读取。');
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener('abort', onAbort);
  }
  if (oversized) warnings.push(oversized + ' 个文件超过单文件 4 MiB 限制。');
  if (overBudget) warnings.push(overBudget + ' 个文件超过本轮 32 MiB 快照预算。');
  if (unreadable) warnings.push(unreadable + ' 项无法读取或扫描期间发生变化。');
  if (linked) warnings.push('跳过 ' + linked + ' 个链接或非常规文件。');
  // In-flight OS reads can resolve after the deadline. Only publish an isolated snapshot.
  const result = { root, rootIdentity, files: new Map(files), stamps: new Map(stamps),
    folders: new Map(folders), skipped: new Set(skipped), complete, warnings: [...warnings] };
  scanDirectories.set(result, directories);
  return result;
}
