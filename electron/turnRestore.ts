import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { TurnFileChange } from '../src/types';
import type { SavedChange, TurnRecord } from './turnArchive';
import { fileStamp, readRootIdentity, safeWorkspaceFile, verifyRootIdentity, type FileStamp } from './turnScan';

const missing = (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOENT';
const conflict = '文件已在本轮结束后改变，已阻止覆盖。';
const blocked = '文件、目录或权限已改变，无法安全恢复。';

export function savedBytes(data: string | null): Buffer | null {
  return data === null ? null : Buffer.from(data, 'base64');
}

async function matches(file: string, bytes: Buffer, expected?: FileStamp, moved = false) {
  const stat = await fs.lstat(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(bytes.length)) return false;
  // A bounded read avoids following a growing log file into an unbounded allocation.
  const fd = await fs.open(file, 'r');
  try {
    const actual = await fd.stat({ bigint: true });
    if (expected) {
      if (!(actual.mode & 0o222n)) return false;
      const now = fileStamp(actual);
      // A rename changes ctime, but must preserve file ID, birth time and last write.
      if (now.identity !== expected.identity || now.mtime !== expected.mtime ||
          (!moved && now.ctime !== expected.ctime)) return false;
    }
    const sameVolume = actual.dev === stat.dev || (process.platform === 'win32' && stat.dev === 0n);
    if (!actual.isFile() || actual.ino !== stat.ino || actual.birthtimeNs !== stat.birthtimeNs ||
        actual.nlink !== 1n || !sameVolume) return false;
    const data = Buffer.alloc(bytes.length + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await fd.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const end = await fd.stat({ bigint: true });
    return end.nlink === 1n && end.size === actual.size && end.mtimeNs === actual.mtimeNs &&
      end.ctimeNs === actual.ctimeNs && offset === bytes.length && bytes.equals(data.subarray(0, offset));
  } finally {
    await fd.close();
  }
}

export function backupRoot(record: TurnRecord, userData: string) {
  // Keep the real file on its original volume. An editor that still has an open
  // handle can write after the last guard, so a copied byte buffer is insufficient.
  return path.parse(userData).root.toLowerCase() === path.parse(record.root).root.toLowerCase()
    ? path.join(userData, 'claude-code-desktop', 'restore-backups', record.id)
    : path.join(record.root, '.claude-restore-' + record.id);
}

async function checkFolder(dir: string) {
  const stat = await fs.lstat(dir);
  const normalize = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      normalize(await fs.realpath(dir)) !== normalize(dir)) throw new Error(blocked);
}

export async function findBackups(record: TurnRecord, userData: string): Promise<string[]> {
  const dir = backupRoot(record, userData);
  try {
    await checkFolder(dir);
    return (await fs.readdir(dir)).some(name => name !== '.gitignore') ? [dir] : [];
  } catch { return []; }
}

async function prepareBackup(record: TurnRecord, userData: string) {
  const dir = backupRoot(record, userData);
  if (path.dirname(dir) === record.root) {
    // A project on a different drive needs a local directory. Refuse preexisting
    // redirects, and keep the originals out of ordinary Git additions.
    await fs.mkdir(dir, { mode: 0o700 }).catch(err => { if (err.code !== 'EEXIST') throw err; });
    await checkFolder(dir);
    const ignore = path.join(dir, '.gitignore');
    await fs.writeFile(ignore, '*\n', { flag: 'wx' }).catch(err => { if (err.code !== 'EEXIST') throw err; });
    if (!await matches(ignore, Buffer.from('*\n'))) throw new Error(blocked);
  } else {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await checkFolder(dir);
  }
  return dir;
}

// Missing parents may only be recreated when the ending scan also saw them
// missing. Do not silently follow a directory that appeared after that scan.
async function validatePath(record: TurnRecord, item: SavedChange, excluded: string[],
  created = new Map<string, string>(), makeParents = false): Promise<string> {
  if (!item.parents || (item.after !== null && !item.stamp)) {
    throw new Error('快照缺少文件身份或路径有歧义，本项仅可审阅。');
  }
  await verifyRootIdentity(record.root, record.rootIdentity);
  const dest = await safeWorkspaceFile(record.root, item.path, excluded);
  const parts = item.path.split('/');
  if (item.parents.length !== parts.length - 1) throw new Error(blocked);
  let current = record.root;
  for (const [i, parent] of item.parents.entries()) {
    current = path.join(current, parts[i]);
    const expected = parent || created.get(current);
    if (expected) {
      if (await readRootIdentity(current) !== expected) throw new Error(blocked);
    } else {
      if (item.after !== null) throw new Error(blocked);
      if (makeParents) {
        await fs.mkdir(current);
        created.set(current, await readRootIdentity(current));
      } else {
        const found = await fs.lstat(current).catch(err => { if (!missing(err)) throw err; });
        if (found) throw new Error(blocked);
      }
    }
  }
  return dest;
}

export async function inspectFile(record: TurnRecord, item: SavedChange, excluded: string[],
  locked?: string): Promise<TurnFileChange> {
  const { before, after, stamp, parents, recreated, ...visible } = item;
  if (locked) return { ...visible, state: 'blocked', reason: locked };
  if (!parents || (after !== null && !stamp)) {
    return { ...visible, state: 'blocked', reason: '快照缺少身份信息或路径有歧义，本项仅可审阅。' };
  }
  try {
    const dest = await validatePath(record, item, excluded);
    try {
      const stat = await fs.lstat(dest);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error(blocked);
      if (before !== null && stat.size === item.beforeBytes && await matches(dest, savedBytes(before)!)) {
        return { ...visible, state: 'restored' };
      }
      if (!(stat.mode & 0o222)) return { ...visible, state: 'blocked', reason: '文件只读，已阻止移动和替换。' };
      if (after !== null && stat.size === item.afterBytes && await matches(dest, savedBytes(after)!, stamp)) {
        return { ...visible, state: 'ready' };
      }
    } catch (err) {
      if (!missing(err)) throw err;
      if (before === null) return { ...visible, state: 'restored' };
      if (after === null && !recreated) return { ...visible, state: 'ready' };
    }
    return { ...visible, state: 'conflict', reason: conflict };
  } catch {
    return { ...visible, state: 'blocked', reason: blocked };
  }
}

// Move aside the *actual* current file and recheck its bytes. Publish with link(),
// which fails if another editor created the destination during the operation.
// Never use an overwriting rename or a checkout against the repository index.
export async function restoreFile(record: TurnRecord, item: SavedChange, excluded: string[]) {
  const check = await inspectFile(record, item, excluded);
  if (check.state !== 'ready') throw new Error(check.reason || '文件状态已变化，请刷新。');
  const created = new Map<string, string>();
  const validate = () => validatePath(record, item, excluded, created);
  const dest = await validatePath(record, item, excluded, created, item.after === null);
  const folder = path.dirname(dest);
  const backup = item.after !== null ? await prepareBackup(record, excluded[0]) : undefined;
  // Electron's Win32 mkdtemp fails at 248 characters. An exclusive mkdir uses
  // libuv's long-path support and still refuses a pre-existing staging folder.
  const staging = path.join(backup || folder, '.claude-restore-' + randomUUID());
  await fs.mkdir(staging, { mode: 0o700 });
  const copy = path.join(staging, 'before');
  const probe = path.join(staging, 'probe');
  const held = path.join(staging, 'current');
  let moved = false;
  let published = false;
  try {
    if (item.before !== null) await fs.writeFile(copy, savedBytes(item.before)!, { flag: 'wx' });
    // On volumes without hard links, fail before moving a file that needs replacement.
    if (backup) {
      if (item.before === null) await fs.writeFile(copy, '', { flag: 'wx' });
      await fs.link(copy, probe);
      await fs.unlink(probe);
    }
    if (item.after !== null) {
      await validate();
      if (!await matches(dest, savedBytes(item.after)!, item.stamp)) throw new Error(conflict);
      await fs.rename(dest, held);
      moved = true;
      if (!await matches(held, savedBytes(item.after)!, item.stamp, true)) throw new Error(conflict);
    }
    await validate();
    if (item.before !== null) {
      await fs.link(copy, dest);
      published = true;
      if (item.after === null) {
        item.recreated = true;
        // Other deleted files may share the same removed folder. Accept only
        // directories created by this restore, never an external replacement.
        for (const sibling of record.files) {
          if (!sibling.parents || sibling.after !== null) continue;
          const parts = sibling.path.split('/');
          sibling.parents = sibling.parents.map((id, i) =>
            id ?? created.get(path.join(record.root, ...parts.slice(0, i + 1))) ?? null);
        }
      }
    } else {
      const replacement = await fs.lstat(dest).catch(err => { if (!missing(err)) throw err; });
      if (replacement) throw new Error(conflict);
    }
    if (moved && backup) {
      // Writers holding an open handle can still change the moved file.
      if (!await matches(held, savedBytes(item.after)!, item.stamp, true)) throw new Error(conflict);
      // Keep the very same file alive even when an open handle writes during unlink.
      // The random suffix also prevents a retry from ever overwriting a backup.
      const suffix = path.basename(staging).slice(-6);
      const label = item.path.replace(/\//g, '__').slice(-135);
      await fs.link(held, path.join(backup, suffix + '-' + label));
      await fs.unlink(held);
      moved = false;
    }
  } catch (err) {
    if (moved && !published) {
      try {
        await validate();
        await fs.link(held, dest);
        await fs.unlink(held);
        moved = false;
      } catch { /* Leave both versions intact if a third party won the race. */ }
    }
    if (moved) throw new Error('已有其他写入或文件占用，保留了操作前的文件：' + held);
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ENOENT') throw new Error(conflict);
    if (code) throw new Error('未能安全恢复，请检查占用、权限和硬链接支持。(' + code + ')');
    throw err;
  } finally {
    await fs.unlink(probe).catch(() => {});
    await fs.unlink(copy).catch(() => {});
    await fs.rmdir(staging).catch(() => {});
  }
}
