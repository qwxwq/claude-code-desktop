import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Session, TurnFileChange } from '../src/types';
import type { FileStamp } from './turnScan';

export type SavedChange = Omit<TurnFileChange, 'state' | 'reason'> & {
  before: string | null;
  after: string | null;
  stamp?: FileStamp;
  parents?: (string | null)[];
  recreated?: boolean;
};

export interface TurnRecord {
  privateMode: boolean;
  id: string;
  sessionId: string;
  root: string;
  rootIdentity: string;
  files: SavedChange[];
  warnings: string[];
  shared: boolean;
}

export interface SnapshotProtection {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}

const validId = (value: string) => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);
const RETENTION = 14 * 24 * 60 * 60 * 1000;
const MAX_DISK = 256 * 1024 * 1024;
const MAX_RAM = 64 * 1024 * 1024;
const expired = () => new Error('本轮快照已过期、已清理或不可读取，无法安全恢复。');

// Only changed files go into the cache. Private turns and encryption failures stay in RAM.
export class TurnArchive {
  private memory = new Map<string, TurnRecord>();
  private seen = new Set<string>();
  private last?: TurnRecord;
  private pruning: Promise<void> = Promise.resolve();

  constructor(private dir: string, private protection?: SnapshotProtection) {}

  private file(id: string) {
    if (!validId(id)) throw expired();
    return path.join(this.dir, id + '.bin');
  }

  private keepInMemory(record: TurnRecord) {
    this.memory.set(record.id, record);
    let size = 0, count = 0;
    for (const [id, value] of Array.from(this.memory).reverse()) {
      for (const f of value.files) size += (f.before?.length || 0) + (f.after?.length || 0);
      if (size > MAX_RAM || ++count > 32) this.memory.delete(id);
    }
  }

  async save(record: TurnRecord) {
    if (record.privateMode) {
      this.keepInMemory(record);
      return;
    }
    const pending = path.join(this.dir, randomUUID() + '.pending');
    try {
      if (!this.protection?.isEncryptionAvailable()) throw new Error('无本机加密');
      const bytes = this.protection.encryptString(JSON.stringify(record));
      await fs.mkdir(this.dir, { recursive: true });
      await fs.writeFile(pending, bytes, { flag: 'wx', mode: 0o600 });
      await fs.rename(pending, this.file(record.id));
      this.last = record;
      this.prune();
    } catch {
      await fs.unlink(pending).catch(() => {});
      record.warnings.push('无法加密或写入本地快照，仅在本次运行内可用。');
      this.keepInMemory(record);
    }
  }

  async get(id: string, fresh = false): Promise<TurnRecord> {
    const file = this.file(id);
    const memory = this.memory.get(id);
    if (memory) return memory;
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.size > 40 * 1024 * 1024 || Date.now() - stat.mtimeMs > RETENTION) throw expired();
      if (!fresh && this.last?.id === id) return this.last;
      const bytes = await fs.readFile(file);
      if (!this.protection?.isEncryptionAvailable()) throw expired();
      const value = JSON.parse(this.protection.decryptString(bytes)) as TurnRecord;
      if (value.privateMode || value.id !== id || !Array.isArray(value.files) || !path.isAbsolute(value.root)) throw expired();
      this.last = value;
      return value;
    } catch {
      throw expired();
    }
  }

  // A deleted path has no inode to invalidate a second restore. Record that
  // it was recreated, along with the identity of parents we had to recreate.
  // Keep private records memory-only and do not extend the archive lifetime.
  async noteRecreated(record: TurnRecord) {
    if (record.privateMode || this.memory.has(record.id) || !this.protection?.isEncryptionAvailable()) return;
    const file = this.file(record.id);
    const pending = path.join(this.dir, randomUUID() + '.pending');
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile()) return;
      const bytes = this.protection.encryptString(JSON.stringify(record));
      await fs.writeFile(pending, bytes, { flag: 'wx', mode: 0o600 });
      await fs.utimes(pending, stat.atime, stat.mtime);
      // Don't resurrect a session deleted while a restore was in progress.
      if ((await fs.lstat(file)).ino !== stat.ino) return;
      await fs.rename(pending, file);
      this.last = record;
    } catch {
      // Keep the confirmation guard for this process even if storage is full.
      if (await fs.lstat(file).catch(() => null)) this.keepInMemory(record);
    } finally {
      await fs.unlink(pending).catch(() => {});
    }
  }

  stillLive(record: TurnRecord) {
    return !record.privateMode || this.memory.get(record.id) === record;
  }

  forgetPrivate(sessionId: string) {
    for (const [id, record] of this.memory) {
      if (record.privateMode && record.sessionId === sessionId) this.memory.delete(id);
    }
  }

  // Only forget IDs that appeared in an earlier renderer snapshot. A newly completed
  // turn may still be in transit when a debounced save from another session arrives.
  sync(sessions: Session[]) {
    const live = new Set<string>();
    for (const s of sessions) {
      if (s.ephemeral) continue;
      for (const m of s.messages) if (m.turnReview?.id && validId(m.turnReview.id)) live.add(m.turnReview.id);
    }
    for (const id of this.seen) {
      if (live.has(id)) continue;
      if (this.last?.id === id) this.last = undefined;
      this.memory.delete(id);
      void fs.unlink(this.file(id)).catch(() => {});
    }
    this.seen = live;
  }

  prune() {
    this.pruning = this.pruning.then(async () => {
      const list: Array<{ name: string; bytes: number; time: number }> = [];
      for (const entry of await fs.readdir(this.dir, { withFileTypes: true })) {
        if (!entry.isFile() || !/^[a-f0-9-]{36}\.(bin|pending)$/.test(entry.name)) continue;
        const name = path.join(this.dir, entry.name);
        const stat = await fs.lstat(name).catch(() => null);
        if (!stat?.isFile()) continue;
        if (name.endsWith('.pending')) {
          if (Date.now() - stat.mtimeMs > 3600000) await fs.unlink(name).catch(() => {});
        } else list.push({ name, bytes: stat.size, time: stat.mtimeMs });
      }
      let total = 0;
      list.sort((a, b) => b.time - a.time);
      for (const [index, entry] of list.entries()) {
        total += entry.bytes;
        if (index >= 60 || total > MAX_DISK || Date.now() - entry.time > RETENTION) {
          await fs.unlink(entry.name).catch(() => {});
        }
      }
    }).catch(() => {});
    return this.pruning;
  }
}
