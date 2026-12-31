import path from 'node:path';
import { realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { SendMessageParams, TurnReviewDetail, TurnReviewSummary, TurnRestoreReport } from '../src/types';
import { backupRoot, TurnBackups, type BackupOptions, type ReserveBackup } from './turnBackups';
import { writePrivate } from './turnGuard';
import { TurnArchive, type SavedChange, type SnapshotProtection, type TurnRecord } from './turnArchive';
import { createTurnDiff } from './turnDiff';
import { TurnEvidence } from './turnEvidence';
import { inspectFile, restoreFile, savedBytes, findBackups } from './turnRestore';
import { scanMayProveAbsence, scanWorkspace, type WorkspaceScan } from './turnScan';

const MAX_CHANGED_BYTES = 24 * 1024 * 1024;
const MAX_CHANGES = 300;
const shared = '有其他会话同时操作这个工作区，不能区分修改来源。本轮仅可审阅。';
const busy = '工作区内有任务或恢复操作正在进行，请等待结束后刷新。';
const key = (s: string) => process.platform === 'win32' ? s.toLowerCase() : s;

function overlaps(a: string, b: string) {
  const relative = path.relative(key(a), key(b));
  return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}
const intersects = (a: string, b: string) => overlaps(a, b) || overlaps(b, a);

function physical(root: string) {
  if (!root || !path.isAbsolute(root)) return root;
  try { return realpathSync.native(root); } catch { return root; }
}

export interface TurnCapture {
  root: string;
  physicalRoot: string;
  evidence: TurnEvidence;
  sessionId: string;
  privateMode: boolean;
  shared: boolean;
  privateOverlap?: boolean;
  cancelled: boolean;
  before?: WorkspaceScan;
  abort: AbortController;
}

function compare(before: WorkspaceScan, after: WorkspaceScan, record: TurnRecord, evidence: TurnEvidence) {
  const older = new Map([...before.files.keys()].map(name => [key(name), name]));
  const newer = new Map([...after.files.keys()].map(name => [key(name), name]));
  const names = new Set([...older.keys(), ...newer.keys()]);
  let skipped = 0, bytes = 0;
  for (const name of [...names].sort()) {
    const prev = older.get(name);
    const next = newer.get(name);
    const relative = next || prev!;
    const a = prev ? before.files.get(prev)! : null;
    const b = next ? after.files.get(next)! : null;
    if (a && b && a.equals(b)) continue;
    if ((!a && !scanMayProveAbsence(before, relative)) || (!b && !scanMayProveAbsence(after, relative))) {
      skipped++;
      continue;
    }
    const size = (a?.length || 0) + (b?.length || 0);
    if (record.files.length >= MAX_CHANGES || bytes + size > MAX_CHANGED_BYTES) {
      skipped++;
      continue;
    }
    bytes += size;
    const parts = relative.split('/');
    const parents = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
    const caseChanged = !!(prev && next && prev !== next);
    const replaced = parents.some(p => before.folders.has(p) && after.folders.has(p) &&
      before.folders.get(p) !== after.folders.get(p));
    // A case-sensitive Windows directory can contain two names that collide
    // under a case-insensitive key. Never treat either as automatically safe.
    const ambiguous = older.size !== before.files.size || newer.size !== after.files.size;
    record.files.push({
      id: randomUUID(), path: relative,
      verified: evidence.verified(relative, a, b),
      stamp: after.stamps.get(relative),
      parents: caseChanged || replaced || ambiguous ? undefined : parents.map(p => after.folders.get(p) ?? null),
      kind: !a ? 'added' : !b ? 'deleted' : 'modified',
      beforeBytes: a?.length ?? null, afterBytes: b?.length ?? null,
      before: a?.toString('base64') ?? null, after: b?.toString('base64') ?? null,
    });
  }
  if (skipped) record.warnings.push(skipped + ' 项无法确认完整内容或超出本轮存档上限，未列入可恢复清单。');
}

export function unavailable(message: string): TurnReviewSummary {
  return { id: '', added: 0, deleted: 0, modified: 0, warning: message };
}

export class TurnReviews {
  private active = new Set<TurnCapture>();
  private restoring = new Set<string>();
  private pending = new Set<Promise<unknown>>();
  readonly archive: TurnArchive;
  private backups: TurnBackups;
  private excluded: string[];

  constructor(userData: string, protection?: SnapshotProtection, options?: BackupOptions) {
    this.excluded = [userData];
    this.archive = new TurnArchive(path.join(userData, 'claude-code-desktop', 'turns'), protection);
    this.backups = new TurnBackups(userData, protection, options);
  }

  storage() {
    return this.backups.serial(() => this.backups.storage());
  }

  cleanupBackups(expiredOnly = false, token?: string) {
    return this.track(this.backups.serial(() => this.backups.cleanup(expiredOnly, token)));
  }

  async savePrivateCopy(id: string, fileId: string, choose: (name: string) => Promise<string | undefined>) {
    const record = await this.archive.get(id);
    const item = record.files.find(f => f.id === fileId);
    if (!record.privateMode || !item || item.after === null) throw new Error('没有可另存的私密版本。');
    const target = await choose(path.basename(item.path));
    if (!target) return false;
    await this.track(writePrivate(target, savedBytes(item.after), null, undefined, () => this.archive.stillLive(record)));
    return true;
  }

  // Take the workspace lock synchronously, before the first await.
  begin(params: Pick<SendMessageParams, 'cwd' | 'sessionId' | 'ephemeral'>): TurnCapture {
    const root = path.isAbsolute(params.cwd || '') ? path.resolve(params.cwd) : '';
    const physicalRoot = physical(root);
    if ([...this.restoring].some(active => intersects(active, root) || intersects(active, physicalRoot))) throw new Error(busy);
    const capture: TurnCapture = {
      root, physicalRoot, evidence: new TurnEvidence(root),
      sessionId: params.sessionId, privateMode: !!params.ephemeral, shared: false,
      cancelled: false, abort: new AbortController(),
    };
    for (const other of this.active) {
      if (root && other.root && (intersects(other.root, root) || intersects(other.physicalRoot, physicalRoot))) {
        capture.shared = other.shared = true;
        if (other.privateMode || capture.privateMode) capture.privateOverlap = other.privateOverlap = true;
      }
    }
    this.active.add(capture);
    return capture;
  }

  async capture(capture: TurnCapture) {
    capture.before = await scanWorkspace(capture.root, {
      signal: capture.abort.signal, excludeRoots: this.excluded,
    });
  }

  discard(capture: TurnCapture) {
    capture.cancelled = true;
    capture.abort.abort();
    capture.before = undefined;
    this.active.delete(capture);
  }

  forgetPrivate(sessionId: string) {
    for (const c of this.active) {
      if (c.privateMode && c.sessionId === sessionId) {
        c.cancelled = true;
        c.abort.abort();
        c.before = undefined;
      }
    }
    this.archive.forgetPrivate(sessionId);
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.pending.add(promise);
    const clear = () => { this.pending.delete(promise); };
    promise.then(clear, clear);
    return promise;
  }

  async settle() {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  finish(capture: TurnCapture) {
    return this.track(this.collect(capture).finally(() => this.discard(capture)));
  }

  private async collect(capture: TurnCapture): Promise<TurnReviewSummary | undefined> {
    const before = capture.before;
    if (!before || capture.cancelled) return;
    if (!before.complete && !before.files.size) {
      return unavailable(before.warnings.join(' ') || '没有可用的工作区快照。');
    }
    const after = await scanWorkspace(capture.root, {
      focus: [...before.files.keys()], signal: capture.abort.signal, excludeRoots: this.excluded,
    });
    if (capture.cancelled) return;
    if (capture.privateOverlap) {
      return unavailable('私密会话与其他任务同时操作这个工作区，已跳过本轮文件存档。');
    }
    if (!before.rootIdentity || before.rootIdentity !== after.rootIdentity) {
      return unavailable('工作区已被替换、移走或无法读取，无法安全比较。');
    }
    const warnings = [...new Set([...before.warnings, ...after.warnings])];
    const record: TurnRecord = {
      id: randomUUID(), sessionId: capture.sessionId, root: before.root, rootIdentity: before.rootIdentity,
      shared: capture.shared, privateMode: capture.privateMode, files: [], warnings,
    };
    if (capture.shared) warnings.push(shared);
    compare(before, after, record, capture.evidence);
    capture.before = undefined;
    if (!record.files.length) return warnings.length ? unavailable(warnings.join(' ')) : undefined;
    const summary: TurnReviewSummary = { id: record.id, added: 0, modified: 0, deleted: 0 };
    for (const file of record.files) summary[file.kind]++;
    const scanWarning = warnings.join(' ');
    await this.archive.save(record);
    const warning = capture.privateMode ? scanWarning : warnings.join(' ');
    if (warning) summary.warning = warning;
    return summary;
  }

  private locked(record: TurnRecord) {
    if (record.shared) return shared;
    if ([...this.restoring].some(root => intersects(root, record.root)) ||
        [...this.active].some(c => intersects(c.root, record.root) || intersects(c.physicalRoot, record.root))) return busy;
    return undefined;
  }

  async detail(id: string): Promise<TurnReviewDetail> {
    const record = await this.archive.get(id);
    const locked = this.locked(record);
    const files: TurnReviewDetail['files'] = [];
    for (let i = 0; i < record.files.length; i += 8) {
      const batch = record.files.slice(i, i + 8);
      files.push(...await Promise.all(batch.map(f => inspectFile(record, f, this.excluded, locked))));
    }
    return {
      root: record.root, warnings: record.warnings, files,
      privateMode: !!record.privateMode,
      backupTarget: record.privateMode ? '' : backupRoot(record, this.excluded[0]),
      backupDirs: await findBackups(record, this.excluded[0]),
    };
  }

  async diff(id: string, fileId: string) {
    const record = await this.archive.get(id);
    const item = record.files.find(f => f.id === fileId);
    if (!item) throw new Error('找不到本轮文件。');
    return createTurnDiff(savedBytes(item.before), savedBytes(item.after));
  }

  restore(id: string, ids: string[], manualPath?: string) {
    return this.track(this.restoreSelected(id, ids, manualPath));
  }

  private async restoreSelected(id: string, ids: string[], manualPath?: string): Promise<TurnRestoreReport> {
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_CHANGES) throw new Error('请选择本轮要恢复的文件。');
    const record = await this.archive.get(id, true);
    const selected = new Set(ids);
    const items: SavedChange[] = record.files.filter(f => selected.has(f.id));
    if (items.length !== selected.size || selected.size !== ids.length) throw new Error('选择重复或包含不属于本轮的文件，操作已取消。');
    if (items.some(f => f.verified !== true) && (items.length !== 1 || manualPath !== items[0].path)) {
      throw new Error('来源未核实。请逐个审阅并输入完整相对路径。');
    }
    const reason = this.locked(record);
    if (reason) throw new Error(reason);
    this.restoring.add(record.root);
    const report: TurnRestoreReport = { restored: [], failures: [] };
    const execute = async (reserve?: ReserveBackup) => {
      for (const item of items) {
        try {
          const warning = await restoreFile(record, item, this.excluded, reserve, () => this.archive.stillLive(record));
          if (warning) (report.warnings ??= []).push(item.path + ' · ' + warning);
          if (item.recreated) await this.archive.noteRecreated(record);
          report.restored.push(item.path);
        } catch (error) {
          report.failures.push({ path: item.path, reason: error instanceof Error ? error.message : '恢复失败' });
        }
      }
    };
    try {
      if (!record.privateMode && items.some(item => item.after !== null)) {
        await this.backups.serial(async () => execute(await this.backups.budget(record)));
      } else await execute();
    } finally {
      this.restoring.delete(record.root);
    }
    report.backupDirs = await findBackups(record, this.excluded[0]);
    return report;
  }
}
