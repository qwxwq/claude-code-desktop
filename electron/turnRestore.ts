import fs from 'node:fs/promises';
import path from 'node:path';
import type { TurnFileChange } from '../src/types';
import type { SavedChange, TurnRecord } from './turnArchive';
import { safeWorkspaceFile, verifyRootIdentity } from './turnScan';

const missing = (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOENT';
const conflict = '文件已在本轮结束后改变，已阻止覆盖。';
const blocked = '文件、目录或权限已改变，无法安全恢复。';

export function savedBytes(data: string | null): Buffer | null {
  return data === null ? null : Buffer.from(data, 'base64');
}

async function matches(file: string, bytes: Buffer) {
  const stat = await fs.lstat(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(bytes.length)) return false;
  // A bounded read avoids following a growing log file into an unbounded allocation.
  const fd = await fs.open(file, 'r');
  try {
    const actual = await fd.stat({ bigint: true });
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

export async function inspectFile(record: TurnRecord, item: SavedChange, excluded: string[],
  locked?: string): Promise<TurnFileChange> {
  const { before, after, ...visible } = item;
  if (locked) return { ...visible, state: 'blocked', reason: locked };
  try {
    await verifyRootIdentity(record.root, record.rootIdentity);
    const dest = await safeWorkspaceFile(record.root, item.path, excluded);
    try {
      const stat = await fs.lstat(dest);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error(blocked);
      if (before !== null && stat.size === item.beforeBytes && await matches(dest, savedBytes(before)!)) {
        return { ...visible, state: 'restored' };
      }
      if (after !== null && stat.size === item.afterBytes && await matches(dest, savedBytes(after)!)) {
        return { ...visible, state: 'ready' };
      }
    } catch (err) {
      if (!missing(err)) throw err;
      if (before === null) return { ...visible, state: 'restored' };
      if (after === null) return { ...visible, state: 'ready' };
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
  const validate = async () => {
    await verifyRootIdentity(record.root, record.rootIdentity);
    return safeWorkspaceFile(record.root, item.path, excluded);
  };
  const dest = await validate();
  const folder = path.dirname(dest);
  if (item.after === null) {
    await fs.mkdir(folder, { recursive: true });
    await validate();
  }
  const staging = await fs.mkdtemp(path.join(folder, '.claude-restore-'));
  const copy = path.join(staging, 'before');
  const probe = path.join(staging, 'probe');
  const held = path.join(staging, 'current');
  let moved = false;
  let published = false;
  try {
    if (item.before !== null) await fs.writeFile(copy, savedBytes(item.before)!, { flag: 'wx' });
    // On volumes without hard links, fail before moving a file that needs replacement.
    if (item.before !== null && item.after !== null) {
      await fs.link(copy, probe);
      await fs.unlink(probe);
    }
    const check = await inspectFile(record, item, excluded);
    if (check.state !== 'ready') throw new Error(check.reason || '文件状态已变化，请刷新。');
    if (item.after !== null) {
      await validate();
      await fs.rename(dest, held);
      moved = true;
      if (!await matches(held, savedBytes(item.after)!)) throw new Error(conflict);
    }
    await validate();
    if (item.before !== null) {
      await fs.link(copy, dest);
      published = true;
    } else {
      const replacement = await fs.lstat(dest).catch(err => { if (!missing(err)) throw err; });
      if (replacement) throw new Error(conflict);
    }
    if (moved) {
      // Writers holding an open handle can still change the moved file.
      if (!await matches(held, savedBytes(item.after)!)) throw new Error(conflict);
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
