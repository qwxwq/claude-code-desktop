import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { RestoreCleanup, RestoreStorage } from '../src/types';
import type { SavedChange, SnapshotProtection, TurnRecord } from './turnArchive';
import { fileStamp, readRootIdentity, type FileStamp } from './turnScan';
import { contentHash, runGuard, type GuardRequest } from './turnGuard';

export interface BackupOptions {
  maxBytes?: number;
  maxFiles?: number;
  retentionDays?: number;
  now?: () => number;
}

type Receipt = { name: string; size: number; created: number; stamp: FileStamp; digest: string };
type Catalog = {
  version: 1;
  id: string;
  folder: string;
  identity: string;
  entries: Receipt[];
  ignore?: Receipt;
};
type Candidate = { catalog: Catalog; receipt: Receipt; request: GuardRequest };
type Inventory = { stats: RestoreStorage; candidates: Candidate[]; catalogs: Map<string, Catalog> };
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const missing = (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOENT';
const key = (name: string) => process.platform === 'win32' ? name.toLowerCase() : name;
const DAY = 86400000;

export async function checkFolder(dir: string) {
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || key(await fs.realpath(dir)) !== key(dir)) {
    throw new Error('备份目录发生重定向，操作被阻止。');
  }
}

export function backupRoot(record: TurnRecord, userData: string) {
  if (record.privateMode || !idPattern.test(record.id)) throw new Error('本轮不支持磁盘备份。');
  return key(path.parse(userData).root) === key(path.parse(record.root).root)
    ? path.join(userData, 'claude-code-desktop', 'restore-backups', record.id)
    : path.join(record.root, '.claude-restore-' + record.id);
}

async function readReceipt(file: string, expected: Buffer, now: number, original?: FileStamp): Promise<Receipt> {
  const st = await fs.lstat(file, { bigint: true });
  if (!st.isFile() || st.nlink !== 1n || st.size !== BigInt(expected.length)) throw new Error('备份已改变');
  const handle = await fs.open(file, 'r');
  try {
    const start = await handle.stat({ bigint: true });
    const stamp = fileStamp(start);
    if (start.ino !== st.ino || start.nlink !== 1n || start.size !== st.size ||
        (original && (stamp.identity !== original.identity || stamp.mtime !== original.mtime))) {
      throw new Error('备份身份变化');
    }
    const buf = Buffer.alloc(expected.length + 1);
    const read = await handle.read(buf, 0, buf.length, 0);
    const end = await handle.stat({ bigint: true });
    if (read.bytesRead !== expected.length || !buf.subarray(0, read.bytesRead).equals(expected) ||
        end.ctimeNs !== start.ctimeNs || end.mtimeNs !== start.mtimeNs || end.nlink !== 1n) {
      throw new Error('保留编辑器的后续写入');
    }
    return { name: path.basename(file), size: expected.length, created: now, stamp, digest: contentHash(expected) };
  } finally { await handle.close(); }
}

function removal(catalog: Catalog, entry: Receipt): GuardRequest {
  return { op: 'remove', file: path.join(catalog.folder, entry.name),
    parent: catalog.identity, stamp: entry.stamp, digest: entry.digest };
}

// Backup ownership is independent of the 14-day review cache. Only receipts
// issued after a successful move and exact byte comparison authorize cleanup.
export class TurnBackups {
  private readonly data: string;
  private readonly local: string;
  private readonly metadata: string;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly retentionDays: number;
  private readonly now: () => number;
  private tail: Promise<void> = Promise.resolve();

  constructor(private userData: string, private protection?: SnapshotProtection, options: BackupOptions = {}) {
    this.data = path.join(userData, 'claude-code-desktop');
    this.local = path.join(this.data, 'restore-backups');
    this.metadata = path.join(this.data, 'restore-receipts');
    this.maxBytes = options.maxBytes ?? 256 * 1024 * 1024;
    this.maxFiles = options.maxFiles ?? 1000;
    this.retentionDays = options.retentionDays ?? 14;
    this.now = options.now ?? Date.now;
  }

  // Cleanup and quota reservations share a single lock, even across workspaces.
  serial<T>(run: () => Promise<T>): Promise<T> {
    const task = this.tail.then(run);
    this.tail = task.then(() => {}, () => {});
    return task;
  }

  private async persist(catalog: Catalog) {
    if (!this.protection?.isEncryptionAvailable()) throw new Error('无法加密备份登记，已暂停新增普通备份。');
    await fs.mkdir(this.metadata, { recursive: true, mode: 0o700 });
    await checkFolder(this.metadata);
    const pending = path.join(this.metadata, randomUUID() + '.pending');
    const value = this.protection.encryptString(JSON.stringify(catalog));
    try {
      await fs.writeFile(pending, value, { flag: 'wx', mode: 0o600 });
      await fs.rename(pending, path.join(this.metadata, catalog.id + '.bin'));
    } finally { await fs.unlink(pending).catch(() => {}); }
  }

  private async inventory(): Promise<Inventory> {
    const stats: RestoreStorage = {
      backupBytes: 0, backupCount: 0, protectedBytes: 0, protectedCount: 0, managedBytes: 0, managedCount: 0,
      snapshotBytes: 0, snapshotCount: 0, incomplete: false, directories: [], cleanupToken: '',
      maxBytes: this.maxBytes, maxFiles: this.maxFiles, retentionDays: this.retentionDays,
    };
    const candidates: Candidate[] = [];
    const catalogs = new Map<string, Catalog>();
    const places = new Set<string>();
    let budget = 15000;
    const list = async (dir: string) => {
      const out: string[] = [];
      try {
        await checkFolder(dir);
        const folder = await fs.opendir(dir);
        for await (const entry of folder) {
          if (--budget < 0) { stats.incomplete = true; break; }
          out.push(entry.name);
        }
      } catch (err) { if (!missing(err)) stats.incomplete = true; }
      return out;
    };
    const turns = path.join(this.data, 'turns');
    for (const name of await list(turns)) {
      if (!name.endsWith('.bin') || !idPattern.test(name.slice(0, -4))) continue;
      const s = await fs.lstat(path.join(turns, name)).catch(() => undefined);
      if (s?.isFile()) { stats.snapshotBytes += s.size; stats.snapshotCount++; }
    }
    const roots = new Set([this.local]);
    for (const name of await list(this.metadata)) {
      const id = name.slice(0, -4);
      if (!name.endsWith('.bin') || !idPattern.test(id)) continue;
      try {
        const file = path.join(this.metadata, name);
        const st = await fs.lstat(file);
        if (!st.isFile() || st.nlink !== 1 || st.size > 1024 * 1024 || !this.protection?.isEncryptionAvailable()) {
          throw new Error('登记不可用');
        }
        const c = JSON.parse(this.protection.decryptString(await fs.readFile(file))) as Catalog;
        const local = path.join(this.local, id);
        if (c.version !== 1 || c.id !== id || !Array.isArray(c.entries) || !path.isAbsolute(c.folder) ||
            path.resolve(c.folder) !== c.folder || /^[\\/]{2}/.test(c.folder) ||
            (c.folder !== local && path.basename(c.folder) !== '.claude-restore-' + id)) throw new Error('登记无效');
        if (c.folder !== local) {
          await checkFolder(path.parse(c.folder).root);
          roots.add(c.folder);
        }
        catalogs.set(c.folder, c);
      } catch { stats.incomplete = true; }
    }

    const walk = async (dir: string, root: string, depth: number) => {
      if (depth > 5) { stats.incomplete = true; return; }
      const catalog = catalogs.get(dir);
      const owned = catalog && await readRootIdentity(dir).catch(() => '') === catalog.identity;
      const byName = new Map(owned ? catalog.entries.map(e => [e.name, e]) : []);
      for (const name of await list(dir)) {
        const file = path.join(dir, name);
        const s = await fs.lstat(file, { bigint: true }).catch(() => undefined);
        if (!s || s.isSymbolicLink()) { stats.incomplete = true; continue; }
        if (s.isDirectory()) {
          await walk(file, root, depth + 1);
          continue;
        }
        if (!s.isFile()) { stats.incomplete = true; continue; }
        const size = Number(s.size);
        const matches = (e?: Receipt) => e?.stamp && e.name === name && e.size === size && s.nlink === 1n &&
          (s.mode & 0o222n) !== 0n && Number.isFinite(e.created) && typeof e.digest === 'string' &&
          (e.stamp.identity === fileStamp(s).identity || (s.dev === 0n &&
            e.stamp.identity.split(':').slice(1).join(':') === [s.ino, s.birthtimeNs].join(':'))) &&
          e.stamp.mtime === String(s.mtimeNs) && e.stamp.ctime === String(s.ctimeNs);
        if (owned && name === '.gitignore' && matches(catalog.ignore)) continue;
        stats.backupBytes += size;
        stats.backupCount++;
        places.add(root);
        const entry = byName.get(name);
        if (catalog && entry && matches(entry)) {
          stats.managedCount++;
          stats.managedBytes += size;
          candidates.push({ catalog, receipt: entry, request: removal(catalog, entry) });
        } else {
          stats.protectedBytes += size;
          stats.protectedCount++;
        }
      }
    };
    for (const dir of roots) await walk(dir, dir, 0);
    stats.directories = Array.from(places);
    stats.cleanupToken = contentHash(Buffer.from(JSON.stringify(
      candidates.map(c => JSON.stringify([c.catalog.id, c.receipt])).sort()
    )));
    return { stats, catalogs, candidates };
  }

  async storage() { return (await this.inventory()).stats; }

  async cleanup(expiredOnly: boolean, token?: string): Promise<RestoreCleanup> {
    const { stats, candidates, catalogs } = await this.inventory();
    if (token !== undefined && token !== stats.cleanupToken) throw new Error('备份列表已变化，已取消清理。请刷新后重新确认。');
    const eligible = candidates.filter(c => !expiredOnly || this.now() - c.receipt.created >= this.retentionDays * DAY);
    let removed = 0, freedBytes = 0;
    for (let i = 0; i < eligible.length; i += 32) {
      const batch = eligible.slice(i, i + 32);
      const replies = await runGuard(batch.map(e => e.request));
      for (const [j, c] of batch.entries()) {
        if (replies[j] === 'ok') {
          removed++;
          freedBytes += c.receipt.size;
        }
      }
    }
    // No recursive deletion. Keep catalogs for directories with anything
    // unknown, modified or in use, including a failed restoration's current.
    for (const catalog of catalogs.values()) {
      const dir = catalog.folder;
      try {
        if (await readRootIdentity(dir) === catalog.identity) {
          await checkFolder(dir);
          const remaining = await fs.readdir(dir);
          if (catalog.ignore?.name === '.gitignore' && remaining.length === 1 && remaining[0] === '.gitignore') {
            await runGuard([removal(catalog, catalog.ignore)]);
          }
          await fs.rmdir(dir);
        } else continue;
      } catch (err) {
        if (!missing(err)) continue;
      }
      await fs.unlink(path.join(this.metadata, catalog.id + '.bin')).catch(() => {});
    }
    return { removed, freedBytes, skipped: stats.backupCount - removed, stats: await this.storage() };
  }

  // Called once per batch under serial(). Charge even failed attempts in this
  // batch because a failed operation can still leave a recoverable original.
  async budget(record: TurnRecord) {
    let inventory = await this.inventory();
    if (inventory.candidates.some(c => this.now() - c.receipt.created >= this.retentionDays * DAY)) {
      await this.cleanup(true);
      inventory = await this.inventory();
    }
    const { stats, catalogs } = inventory;
    const folder = backupRoot(record, this.userData);
    let catalog = catalogs.get(folder);
    return async (item: SavedChange) => {
      const size = item.afterBytes!;
      if (stats.incomplete || stats.backupBytes + size > this.maxBytes || stats.backupCount >= this.maxFiles) {
        throw new Error('备份容量已满或统计不完整。请在设置的「存储与清理」中核对备份后再试。');
      }
      if (!catalog) {
        let ignore: Receipt | undefined;
        if (path.dirname(folder) === record.root) {
          await fs.mkdir(folder, { mode: 0o700 });
          await checkFolder(folder);
          const file = path.join(folder, '.gitignore');
          const bytes = Buffer.from('*\n');
          await fs.writeFile(file, bytes, { flag: 'wx' });
          ignore = await readReceipt(file, bytes, this.now());
        } else {
          await fs.mkdir(this.local, { recursive: true, mode: 0o700 });
          await checkFolder(this.local);
          await fs.mkdir(folder, { mode: 0o700 }).catch(err => { if (err.code !== 'EEXIST') throw err; });
          await checkFolder(folder);
        }
        const value: Catalog = { version: 1, id: record.id, folder, entries: [],
          identity: await readRootIdentity(folder), ignore };
        await this.persist(value);
        catalog = value;
      }
      await checkFolder(folder);
      if (await readRootIdentity(folder) !== catalog.identity) throw new Error('备份目录已被替换。');
      stats.backupCount++;
      stats.backupBytes += size;
      const saved = catalog;
      return {
        folder,
        complete: async (file: string, expected: Buffer) => {
          const entry = await readReceipt(file, expected, this.now(), item.stamp);
          saved.entries.push(entry);
          await this.persist(saved);
        },
      };
    };
  }
}

export type ReserveBackup = Awaited<ReturnType<TurnBackups['budget']>>;
