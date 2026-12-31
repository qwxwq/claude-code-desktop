import fs from 'node:fs';
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import type { AppSettings, Session, StorageStats } from '../src/types';

export const DEFAULT_SETTINGS: AppSettings = {
  claudePath: '',
  defaultPermissionMode: 'bypassPermissions',
  defaultModel: '',
  defaultEffort: '',
  theme: 'dark',
  customSystemPrompt: '',
  notifyOnComplete: true,
  minimizeToTray: true,
  enableGlobalShortcuts: true,
  recentWorkspaces: [],
  favoriteWorkspaces: [],
  trustedWorkspaces: [],
  customSlashCommands: [],
};

const MAX_PERSISTED_TOOL_RESULT_CHARS = 32000;

function getStoreDir(): string {
  const dir = path.join(app.getPath('userData'), 'claude-code-desktop');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getSettingsPath(): string {
  return path.join(getStoreDir(), 'settings.json');
}

function getLegacySessionsPath(): string {
  return path.join(getStoreDir(), 'sessions.json');
}

function getSessionsDir(): string {
  const dir = path.join(getStoreDir(), 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getSessionsIndexPath(): string {
  return path.join(getStoreDir(), 'sessions-index.json');
}

function getSessionsTombstonesPath(): string {
  return path.join(getStoreDir(), 'sessions-tombstones.json');
}

let diskMetaRev = Date.now();
function nextMetaRev(): number {
  diskMetaRev = Math.max(Date.now(), diskMetaRev + 1);
  return diskMetaRev;
}

function loadTombstonesMetaFromDisk(): { ids: Set<string>; updatedAt: number } {
  const ids = new Set<string>();
  let updatedAt = 0;
  try {
    const p = getSessionsTombstonesPath();
    if (!fs.existsSync(p)) return { ids, updatedAt };
    const raw = JSON.parse(fs.readFileSync(p, 'utf-8')) as {
      deletedIds?: string[];
      updatedAt?: number;
    };
    if (Array.isArray(raw?.deletedIds)) {
      for (const id of raw.deletedIds) {
        if (typeof id === 'string' && id) ids.add(id);
      }
    }
    if (typeof raw?.updatedAt === 'number' && Number.isFinite(raw.updatedAt)) {
      updatedAt = raw.updatedAt;
    } else {
      updatedAt = fs.statSync(p).mtimeMs || 0;
    }
  } catch {
    // ignore corrupt tombstones sidecar
  }
  return { ids, updatedAt };
}

function loadTombstonesFromDisk(): Set<string> {
  return loadTombstonesMetaFromDisk().ids;
}

function writeTombstonesSync(ids: Iterable<string>, tag: string): void {
  const arr = Array.from(new Set(ids));
  const p = getSessionsTombstonesPath();
  if (arr.length === 0) {
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {
      // fallback: write empty list if unlink blocked
      try {
        const tmpP = `${p}.sync-${tag}`;
        writeJsonFileAtomicSync(
          p,
          JSON.stringify({ version: 1, updatedAt: nextMetaRev(), deletedIds: [] }),
          tmpP
        );
      } catch {
        // ignore
      }
    }
    return;
  }
  const tmpP = `${p}.sync-${tag}`;
  writeJsonFileAtomicSync(
    p,
    JSON.stringify({ version: 1, updatedAt: nextMetaRev(), deletedIds: arr }),
    tmpP
  );
}

async function writeTombstonesAsync(ids: Iterable<string>, tag: string): Promise<void> {
  const arr = Array.from(new Set(ids));
  const p = getSessionsTombstonesPath();
  if (arr.length === 0) {
    try {
      await fsp.unlink(p);
    } catch (err) {
      if (!isNotFoundErr(err)) {
        try {
          const tmpP = `${p}.tmp-${tag}`;
          await writeJsonFileAtomic(
            p,
            JSON.stringify({ version: 1, updatedAt: nextMetaRev(), deletedIds: [] }),
            tmpP
          );
        } catch {
          // ignore
        }
      }
    }
    return;
  }
  const tmpP = `${p}.tmp-${tag}`;
  await writeJsonFileAtomic(
    p,
    JSON.stringify({ version: 1, updatedAt: nextMetaRev(), deletedIds: arr }),
    tmpP
  );
}

function getPastedImagesDir(): string {
  return path.join(getStoreDir(), 'pasted-images');
}

function getTempCapturesDir(): string {
  return path.join(os.tmpdir(), 'claude-desktop-captures');
}

function getTrashDir(): string {
  const dir = path.join(getStoreDir(), '.trash');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function moveToInternalTrash(filePath: string): boolean {
  try {
    const trashDir = getTrashDir();
    const dest = path.join(
      trashDir,
      `${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${path.basename(filePath)}`
    );
    try {
      fs.renameSync(filePath, dest);
    } catch {
      fs.copyFileSync(filePath, dest);
      fs.unlinkSync(filePath);
    }
    return true;
  } catch {
    return false;
  }
}

function getWindowStatePath(): string {
  return path.join(getStoreDir(), 'window-state.json');
}

function safeSessionFileName(id: string): string {
  return `${id.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`;
}

function compactSessionForDisk(session: Session): Session {
  return {
    ...session,
    messages: (session.messages || []).map((msg) => ({
      ...msg,
      blocks: msg.blocks?.map((b) => {
        if (
          b.type === 'tool_use' &&
          typeof b.result === 'string' &&
          b.result.length > MAX_PERSISTED_TOOL_RESULT_CHARS
        ) {
          return {
            ...b,
            result: `${b.result.slice(0, MAX_PERSISTED_TOOL_RESULT_CHARS)}\n\n... [历史存储已自动精简，原长度 ${b.result.length} 字符]`,
          };
        }
        return b;
      }),
    })),
  };
}

function writeJsonFileAtomicSync(
  targetPath: string,
  json: string,
  tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
): void {
  try {
    fs.writeFileSync(tmpPath, json, 'utf-8');
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Preserve the original write error.
    }
    // Never truncate the previous settings or session after a failed replacement.
    throw err;
  }
}

async function writeJsonFileAtomic(
  targetPath: string,
  json: string,
  tmpPath: string,
  superseded?: () => boolean
): Promise<boolean> {
  let committed = false;
  try {
    await fsp.writeFile(tmpPath, json, 'utf-8');
    if (superseded?.()) return false;
    await fsp.rename(tmpPath, targetPath);
    committed = true;
    return true;
  } finally {
    if (!committed) await fsp.unlink(tmpPath).catch(() => {});
  }
}

// Time, message lengths and attachment counts do not establish snapshot equality.
// Digest the exact payload once and keep only its fixed-size fingerprint in memory.
function sessionFingerprint(payload: string): string {
  return createHash('sha256').update(payload).digest('hex');
}

export interface WindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  isMaximized?: boolean;
}

export function loadWindowState(): WindowState {
  try {
    const raw = fs.readFileSync(getWindowStatePath(), 'utf-8');
    const parsed = JSON.parse(raw) as Partial<WindowState>;
    const width =
      typeof parsed.width === 'number' && parsed.width >= 780 ? Math.round(parsed.width) : 1180;
    const height =
      typeof parsed.height === 'number' && parsed.height >= 540 ? Math.round(parsed.height) : 780;
    return {
      width,
      height,
      x: typeof parsed.x === 'number' ? Math.round(parsed.x) : undefined,
      y: typeof parsed.y === 'number' ? Math.round(parsed.y) : undefined,
      isMaximized: Boolean(parsed.isMaximized),
    };
  } catch {
    return { width: 1180, height: 780 };
  }
}

export function saveWindowState(state: WindowState): void {
  try {
    writeJsonFileAtomicSync(getWindowStatePath(), JSON.stringify(state, null, 2));
  } catch {
    // ignore non-critical window state write errors
  }
}

export function loadSettings(): AppSettings {
  try {
    const raw = fs.readFileSync(getSettingsPath(), 'utf-8');
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      recentWorkspaces: Array.isArray(parsed.recentWorkspaces) ? parsed.recentWorkspaces : [],
      favoriteWorkspaces: Array.isArray(parsed.favoriteWorkspaces) ? parsed.favoriteWorkspaces : [],
      trustedWorkspaces: Array.isArray(parsed.trustedWorkspaces) ? parsed.trustedWorkspaces : [],
      customSlashCommands: Array.isArray(parsed.customSlashCommands)
        ? parsed.customSlashCommands
        : [],
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: AppSettings): AppSettings {
  const merged: AppSettings = {
    ...DEFAULT_SETTINGS,
    ...settings,
    recentWorkspaces: Array.isArray(settings.recentWorkspaces)
      ? settings.recentWorkspaces.slice(0, 12)
      : [],
    favoriteWorkspaces: Array.isArray(settings.favoriteWorkspaces)
      ? settings.favoriteWorkspaces.slice(0, 20)
      : [],
    trustedWorkspaces: Array.isArray(settings.trustedWorkspaces)
      ? settings.trustedWorkspaces.slice(0, 50)
      : [],
    customSlashCommands: Array.isArray(settings.customSlashCommands)
      ? settings.customSlashCommands
      : [],
  };
  writeJsonFileAtomicSync(getSettingsPath(), JSON.stringify(merged, null, 2));
  return merged;
}

const persistedFingerprints = new Map<string, string>();
const pendingDeletedIds = new Set<string>();
let lastKnownIndexOrder = '';

function isNotFoundErr(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as NodeJS.ErrnoException).code === 'ENOENT');
}

function buildIndexJson(orderedIds: string[], deletedIds: Iterable<string>): string {
  const del = Array.from(new Set(deletedIds)).filter((id) => !orderedIds.includes(id));
  return JSON.stringify({ version: 2, updatedAt: nextMetaRev(), ids: orderedIds, deletedIds: del });
}

function makeIndexOrderKey(orderedIds: string[], deletedIds: Iterable<string>): string {
  const del = Array.from(new Set(deletedIds))
    .filter((id) => !orderedIds.includes(id))
    .sort();
  return `${orderedIds.join(',')}::${del.join(',')}`;
}

function sanitizeLoadedSession(session: Session): Session {
  return {
    ...session,
    messages: (session.messages || []).map((msg) =>
      msg.status === 'streaming' ? { ...msg, status: 'aborted' } : msg
    ),
  };
}

function migrateLegacySessionsIfNeeded(): Session[] | null {
  const legacyPath = getLegacySessionsPath();
  const indexPath = getSessionsIndexPath();
  if (fs.existsSync(indexPath) || !fs.existsSync(legacyPath)) {
    return null;
  }
  let cleaned: Session[] | null = null;
  try {
    if (fs.existsSync(getSessionsTombstonesPath())) return null;
    const sessionsDir = getSessionsDir();
    const marker = `${legacyPath}.migrating`;
    const hasSplitFiles = fs.readdirSync(sessionsDir).some(name => name.endsWith('.json'));
    // A leftover monolith is not authoritative. Only resume an interrupted migration
    // if its source still matches and none of the existing records have changed.
    if (hasSplitFiles && !fs.existsSync(marker)) return null;
    const raw = fs.readFileSync(legacyPath, 'utf-8');
    const sourceFingerprint = sessionFingerprint(raw);
    if (hasSplitFiles && fs.readFileSync(marker, 'utf-8') !== sourceFingerprint) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const records = parsed.map((s: Session) => sanitizeLoadedSession(s));
    const byName = new Map(records.map(s => [safeSessionFileName(s.id), s]));
    if (hasSplitFiles) {
      for (const file of fs.readdirSync(sessionsDir)) {
        if (!file.endsWith('.json')) continue;
        const record = byName.get(file);
        if (!record || fs.readFileSync(path.join(sessionsDir, file), 'utf-8') !==
            JSON.stringify(compactSessionForDisk(record))) return null;
      }
    }
    cleaned = records;
    if (!hasSplitFiles) writeJsonFileAtomicSync(marker, sourceFingerprint);
    for (const [file, s] of byName) {
      const filePath = path.join(sessionsDir, file);
      if (fs.existsSync(filePath)) continue;
      const payload = JSON.stringify(compactSessionForDisk(s));
      writeJsonFileAtomicSync(filePath, payload);
      persistedFingerprints.set(s.id, sessionFingerprint(payload));
    }
    const ids = records.map(s => s.id);
    const indexPayload = JSON.stringify({ version: 2, ids });
    writeJsonFileAtomicSync(indexPath, indexPayload);
    lastKnownIndexOrder = makeIndexOrderKey(ids, []);
    try { fs.unlinkSync(marker); } catch { /* An intact index already marks completion. */ }

    // Rename legacy monolithic file to backup so it doesn't duplicate space on disk forever
    const bakPath = `${legacyPath}.migrated.bak`;
    try {
      if (fs.existsSync(bakPath)) fs.unlinkSync(bakPath);
      fs.renameSync(legacyPath, bakPath);
    } catch {
      // keep legacy file if locked
    }
  } catch {
    // Keep the complete legacy snapshot available on write failure. A later save can retry.
  }
  return cleaned;
}

function rebuildSessionsFromDir(sessionsDir: string, indexPath: string): Session[] {
  if (!fs.existsSync(sessionsDir)) return [];
  const tombstoneSet = loadTombstonesFromDisk();
  for (const id of pendingDeletedIds) tombstoneSet.add(id);

  // Opportunistically retry unlinking tombstoned files; keep any still-locked IDs excluded from rebuild!
  for (const delId of [...tombstoneSet]) {
    pendingDeletedIds.add(delId);
    const delFile = path.join(sessionsDir, safeSessionFileName(delId));
    try {
      if (fs.existsSync(delFile)) {
        fs.unlinkSync(delFile);
      }
      tombstoneSet.delete(delId);
      pendingDeletedIds.delete(delId);
    } catch (err) {
      if (isNotFoundErr(err)) {
        tombstoneSet.delete(delId);
        pendingDeletedIds.delete(delId);
      }
    }
  }

  const recovered: Session[] = [];
  for (const name of fs.readdirSync(sessionsDir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(sessionsDir, name), 'utf-8')) as Session;
      if (parsed && typeof parsed.id === 'string' && Array.isArray(parsed.messages)) {
        if (tombstoneSet.has(parsed.id) || pendingDeletedIds.has(parsed.id)) {
          continue;
        }
        const clean = sanitizeLoadedSession(parsed);
        recovered.push(clean);
        persistedFingerprints.set(clean.id, sessionFingerprint(JSON.stringify(clean)));
      }
    } catch {
      // skip corrupted individual file
    }
  }
  recovered.sort((a, b) => {
    const pa = a.pinned ? 1 : 0;
    const pb = b.pinned ? 1 : 0;
    if (pa !== pb) return pb - pa;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });
  const ids = recovered.map((s) => s.id);
  try {
    const tag = `${process.pid}-${Date.now()}`;
    const tmpIndex = `${indexPath}.tmp-${tag}`;
    writeJsonFileAtomicSync(indexPath, buildIndexJson(ids, pendingDeletedIds), tmpIndex);
    writeTombstonesSync(pendingDeletedIds, tag);
    lastKnownIndexOrder = makeIndexOrderKey(ids, pendingDeletedIds);
  } catch {
    // ignore index write error
  }
  return recovered;
}

export function loadSessions(): Session[] {
  const migrated = migrateLegacySessionsIfNeeded();
  if (migrated) return migrated;

  const indexPath = getSessionsIndexPath();
  const sessionsDir = getSessionsDir();

  if (fs.existsSync(indexPath)) {
    try {
      const idx = JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as {
        ids?: string[];
        deletedIds?: string[];
        updatedAt?: number;
      };
      if (!idx || !Array.isArray(idx.ids)) {
        throw new Error('Invalid sessions index');
      }
      const ids = idx.ids;
      const idxUpdatedAt = typeof idx.updatedAt === 'number' ? idx.updatedAt : 0;
      const sidecarMeta = loadTombstonesMetaFromDisk();
      // If crash occurred AFTER writing tombstones sidecar and BEFORE updating sessions-index.json,
      // the newer sidecar tombstone takes precedence over stale index ids!
      const sidecarOverridesIndex = sidecarMeta.ids.size > 0 && sidecarMeta.updatedAt >= idxUpdatedAt;
      const tombstoneSet = new Set<string>(sidecarMeta.ids);
      if (Array.isArray(idx.deletedIds)) {
        for (const id of idx.deletedIds) {
          if (typeof id === 'string' && id) tombstoneSet.add(id);
        }
      }
      const loaded: Session[] = [];
      const seenFiles = new Set<string>();
      let needsIndexReconcile = false;
      for (const id of ids) {
        if (sidecarOverridesIndex && sidecarMeta.ids.has(id)) {
          needsIndexReconcile = true;
          continue;
        }
        tombstoneSet.delete(id);
        const fname = safeSessionFileName(id);
        const filePath = path.join(sessionsDir, fname);
        if (!fs.existsSync(filePath)) continue;
        seenFiles.add(fname.toLowerCase());
        try {
          const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Session;
          const clean = sanitizeLoadedSession(parsed);
          loaded.push(clean);
          persistedFingerprints.set(clean.id, sessionFingerprint(JSON.stringify(clean)));
        } catch {
          // skip corrupted individual session without losing others
        }
      }

      // Opportunistically finish removing tombstoned files left over from prior EBUSY lock or mid-delete crash
      let clearedTombstone = false;
      for (const delId of [...tombstoneSet]) {
        pendingDeletedIds.add(delId);
        const delFile = path.join(sessionsDir, safeSessionFileName(delId));
        try {
          if (fs.existsSync(delFile)) {
            fs.unlinkSync(delFile);
          }
          tombstoneSet.delete(delId);
          pendingDeletedIds.delete(delId);
          clearedTombstone = true;
        } catch (err) {
          if (isNotFoundErr(err)) {
            tombstoneSet.delete(delId);
            pendingDeletedIds.delete(delId);
            clearedTombstone = true;
          }
          // keep tombstone if still locked so orphan recovery will NEVER resurrect it!
        }
      }

      // Recover any valid session files on disk that were missing from sessions-index.json (EXCLUDING tombstoned deleted IDs)
      let recoveredOrphan = false;
      if (fs.existsSync(sessionsDir)) {
        for (const name of fs.readdirSync(sessionsDir)) {
          if (!name.endsWith('.json') || seenFiles.has(name.toLowerCase())) continue;
          try {
            const parsed = JSON.parse(fs.readFileSync(path.join(sessionsDir, name), 'utf-8')) as Session;
            if (parsed && typeof parsed.id === 'string' && Array.isArray(parsed.messages)) {
              if (tombstoneSet.has(parsed.id) || pendingDeletedIds.has(parsed.id)) {
                continue;
              }
              const clean = sanitizeLoadedSession(parsed);
              if (!loaded.some((s) => s.id === clean.id)) {
                loaded.push(clean);
                persistedFingerprints.set(clean.id, sessionFingerprint(JSON.stringify(clean)));
                recoveredOrphan = true;
              }
            }
          } catch {
            // ignore unreadable orphan
          }
        }
      }
      const mergedIds = loaded.map((s) => s.id);
      if (recoveredOrphan || needsIndexReconcile || clearedTombstone) {
        try {
          const tag = `${process.pid}-${Date.now()}`;
          const tmpIndex = `${indexPath}.tmp-${tag}`;
          writeJsonFileAtomicSync(indexPath, buildIndexJson(mergedIds, pendingDeletedIds), tmpIndex);
          writeTombstonesSync(pendingDeletedIds, tag);
        } catch {
          // ignore
        }
      }
      lastKnownIndexOrder = makeIndexOrderKey(mergedIds, pendingDeletedIds);
      return loaded;
    } catch {
      // Index corrupted: self-heal by rebuilding from sessions/ directory
      return rebuildSessionsFromDir(sessionsDir, indexPath);
    }
  } else {
    // Missing index: rebuild if split session files already exist on disk
    return rebuildSessionsFromDir(sessionsDir, indexPath);
  }
}

let pendingSessionsSnapshot: Session[] | null = null;
let latestDesiredSnapshot: Session[] | null = null;
let lastCommittedSnapshot: Session[] | null = null;
let desiredVersion = 0;
let committedVersion = 0;
let sessionsCommitted: ((snapshot: Session[]) => void) | undefined;
export function setSessionsCommittedHandler(handler: (snapshot: Session[]) => void) {
  sessionsCommitted = handler;
}

function notifySessionCommit(snapshot: Session[], version: number) {
  // Never purge associated recovery data for an intermediate or failed save.
  if (version !== desiredVersion) return;
  try { sessionsCommitted?.(snapshot); } catch { /* cache cleanup must not invalidate a saved session */ }
}
let writeInFlight = false;
const flushWaiters = new Set<(failure: string | null) => void>();
let writeSeq = 0;
let syncCommittedGen = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let saveErrorCallback: ((message: string | null) => void) | null = null;

export function setSaveErrorHandler(cb: (message: string | null) => void): void {
  saveErrorCallback = cb;
}

interface SessionsWritePlan {
  sessionsDir: string;
  indexPath: string;
  orderedIds: string[];
  dirtyFiles: Array<{ id: string; fp: string; targetFile: string; payload: string }>;
  deleteIds: string[];
}

function buildSessionsWritePlan(snapshot: Session[]): SessionsWritePlan {
  const sessionsDir = getSessionsDir();
  const indexPath = getSessionsIndexPath();
  const activeIds = new Set<string>();
  const orderedIds: string[] = [];
  const dirtyFiles: SessionsWritePlan['dirtyFiles'] = [];

  for (const session of snapshot) {
    activeIds.add(session.id);
    orderedIds.push(session.id);
    pendingDeletedIds.delete(session.id);
    const payload = JSON.stringify(compactSessionForDisk(session));
    const fp = sessionFingerprint(payload);
    if (persistedFingerprints.get(session.id) !== fp) {
      dirtyFiles.push({
        id: session.id,
        fp,
        targetFile: path.join(sessionsDir, safeSessionFileName(session.id)),
        payload,
      });
    }
  }

  for (const existingId of persistedFingerprints.keys()) {
    if (!activeIds.has(existingId)) {
      pendingDeletedIds.add(existingId);
    }
  }

  const deleteIds = [...pendingDeletedIds].filter((id) => !activeIds.has(id));
  return { sessionsDir, indexPath, orderedIds, dirtyFiles, deleteIds };
}

async function commitSessionsAsync(
  snapshot: Session[],
  writeGen: number,
  snapshotVersion: number
): Promise<'ok' | 'superseded' | 'clobbered'> {
  if (snapshotVersion < committedVersion || writeGen < syncCommittedGen) {
    return 'superseded';
  }
  const plan = buildSessionsWritePlan(snapshot);
  const tag = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const superseded = () => writeGen < syncCommittedGen || snapshotVersion < committedVersion;
  const repairMetadata = (): 'clobbered' => {
    lastKnownIndexOrder = '';
    pendingSessionsSnapshot ??= latestDesiredSnapshot || lastCommittedSnapshot;
    return 'clobbered';
  };

  // Persist independent tombstones sidecar BEFORE unlinking so even a corrupted index cannot resurrect deleted IDs
  if (pendingDeletedIds.size > 0) {
    await writeTombstonesAsync(pendingDeletedIds, tag);
    if (superseded()) {
      writeTombstonesSync(pendingDeletedIds, `repair-${tag}`);
      return repairMetadata();
    }
  }

  for (const item of plan.dirtyFiles) {
    const tmpFile = `${item.targetFile}.tmp-${tag}`;
    if (!(await writeJsonFileAtomic(item.targetFile, item.payload, tmpFile, superseded))) {
      return 'superseded';
    }
    // If a newer snapshot was sync-flushed WHILE our rename was in flight, our rename just wrote stale/deleted data!
    if (writeGen < syncCommittedGen || snapshotVersion < committedVersion) {
      const newest = pendingSessionsSnapshot || latestDesiredSnapshot || lastCommittedSnapshot || [];
      persistedFingerprints.delete(item.id);
      // If item.id was DELETED in the newer snapshot, register it for immediate deletion so it NEVER resurrects!
      if (!newest.some((s) => s.id === item.id)) {
        pendingDeletedIds.add(item.id);
      }
      if (!pendingSessionsSnapshot) {
        pendingSessionsSnapshot = newest;
      }
      return 'clobbered';
    }
    persistedFingerprints.set(item.id, item.fp);
  }

  // Persist index WITH pending deleted tombstones BEFORE unlinking so EBUSY/crash can never resurrect deleted sessions
  const preDeleteOrderKey = makeIndexOrderKey(plan.orderedIds, pendingDeletedIds);
  if (preDeleteOrderKey !== lastKnownIndexOrder || !fs.existsSync(plan.indexPath)) {
    const tmpIndex = `${plan.indexPath}.tmp-${tag}`;
    if (!(await writeJsonFileAtomic(plan.indexPath, buildIndexJson(plan.orderedIds, pendingDeletedIds), tmpIndex, superseded))) {
      return 'superseded';
    }
    if (superseded()) return repairMetadata();
    lastKnownIndexOrder = preDeleteOrderKey;
  }

  // Unlink tombstoned files: only ignore ENOENT; surface EBUSY/EPERM and keep tombstones intact!
  const deleteErrors: string[] = [];
  let clearedAny = false;
  for (const delId of plan.deleteIds) {
    if (superseded()) return 'superseded';
    const oldFile = path.join(plan.sessionsDir, safeSessionFileName(delId));
    try {
      await fsp.unlink(oldFile);
    } catch (err) {
      if (!isNotFoundErr(err)) {
        deleteErrors.push(
          `删除会话 ${delId} 文件失败：${err instanceof Error ? err.message : String(err)}`
        );
        continue;
      }
    }
    persistedFingerprints.delete(delId);
    // A synchronous flush may have restored this ID while the old unlink was blocked.
    if (superseded()) return repairMetadata();
    pendingDeletedIds.delete(delId);
    clearedAny = true;
  }

  if (clearedAny && writeGen >= syncCommittedGen) {
    await writeTombstonesAsync(pendingDeletedIds, `post-${tag}`);
    if (superseded()) {
      writeTombstonesSync(pendingDeletedIds, `repair-post-${tag}`);
      return repairMetadata();
    }
    const postDeleteOrderKey = makeIndexOrderKey(plan.orderedIds, pendingDeletedIds);
    if (postDeleteOrderKey !== lastKnownIndexOrder) {
      const tmpIndex = `${plan.indexPath}.tmp-post-${tag}`;
      if (!(await writeJsonFileAtomic(plan.indexPath, buildIndexJson(plan.orderedIds, pendingDeletedIds), tmpIndex, superseded))) {
        return 'superseded';
      }
      if (superseded()) return repairMetadata();
      lastKnownIndexOrder = postDeleteOrderKey;
    }
  }

  if (deleteErrors.length > 0) {
    throw new Error(deleteErrors.join('；'));
  }
  return 'ok';
}

async function drainSessionsWriteQueue(): Promise<void> {
  if (writeInFlight || !pendingSessionsSnapshot) return;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  writeInFlight = true;
  let failure: string | null = null;
  while (pendingSessionsSnapshot) {
    const snapshot = pendingSessionsSnapshot;
    const snapshotVersion = desiredVersion;
    pendingSessionsSnapshot = null;
    const writeGen = ++writeSeq;
    try {
      const outcome = await commitSessionsAsync(snapshot, writeGen, snapshotVersion);
      if (outcome === 'ok') {
        if (snapshotVersion >= committedVersion) {
          committedVersion = snapshotVersion;
          lastCommittedSnapshot = snapshot;
          notifySessionCommit(snapshot, snapshotVersion);
        }
      } else if (outcome === 'clobbered') {
        // Loop immediately re-commits newest snapshot (and deletes resurrected IDs) before callback resolves
        continue;
      }
    } catch (firstErr) {
      if (writeGen < syncCommittedGen || snapshotVersion < desiredVersion || snapshotVersion < committedVersion) {
        continue;
      }
      await new Promise((r) => setTimeout(r, 600));
      // CRITICAL: re-check version AFTER 600ms sleep so an obsolete retry NEVER overwrites a newer committed snapshot!
      if (writeGen < syncCommittedGen || snapshotVersion < desiredVersion || snapshotVersion < committedVersion) {
        continue;
      }
      try {
        const retryGen = ++writeSeq;
        const outcome = await commitSessionsAsync(snapshot, retryGen, snapshotVersion);
        if (outcome === 'ok') {
          if (snapshotVersion >= committedVersion) {
            committedVersion = snapshotVersion;
            lastCommittedSnapshot = snapshot;
            notifySessionCommit(snapshot, snapshotVersion);
          }
        } else if (outcome === 'clobbered') {
          continue;
        }
      } catch (retryErr) {
        if (writeGen < syncCommittedGen || snapshotVersion < desiredVersion) continue;
        const msg =
          retryErr instanceof Error
            ? retryErr.message
            : firstErr instanceof Error
              ? firstErr.message
              : String(retryErr);
        if (!pendingSessionsSnapshot) {
          pendingSessionsSnapshot = latestDesiredSnapshot || snapshot;
        }
        failure = `会话保存失败（将在 3 秒后自动重试）：${msg}`;
        if (!retryTimer) {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            void drainSessionsWriteQueue();
          }, 3000);
          retryTimer.unref?.();
        }
        break;
      }
    }
  }
  writeInFlight = false;
  for (const resolve of flushWaiters) resolve(failure);
  flushWaiters.clear();
  saveErrorCallback?.(failure);
}

export function saveSessions(sessions: Session[]): void {
  // Never persist ephemeral private sessions to disk
  const clean = sessions.filter((s) => !s.ephemeral);
  latestDesiredSnapshot = clean;
  desiredVersion += 1;
  pendingSessionsSnapshot = clean;
  void drainSessionsWriteQueue();
}

/** Join the current writer, including any snapshots queued while it is busy. */
export function flushPendingSessions(): Promise<string | null> {
  if (!writeInFlight && !pendingSessionsSnapshot) return Promise.resolve(null);
  return new Promise((resolve) => {
    flushWaiters.add(resolve);
    void drainSessionsWriteQueue();
  });
}

export function flushPendingSessionsSync(): string | null {
  // Flush the newest desired snapshot if not yet committed; repeated calls after success are a safe no-op!
  if (!latestDesiredSnapshot) return null;
  if (
    committedVersion >= desiredVersion &&
    !pendingSessionsSnapshot &&
    pendingDeletedIds.size === 0
  ) {
    return null;
  }

  const snapshot = pendingSessionsSnapshot || latestDesiredSnapshot;
  const targetVersion = desiredVersion;

  try {
    const plan = buildSessionsWritePlan(snapshot);
    const tag = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    if (pendingDeletedIds.size > 0) {
      writeTombstonesSync(pendingDeletedIds, tag);
    }

    for (const item of plan.dirtyFiles) {
      const tmpFile = `${item.targetFile}.sync-${tag}`;
      writeJsonFileAtomicSync(item.targetFile, item.payload, tmpFile);
      persistedFingerprints.set(item.id, item.fp);
    }

    const tmpIndex = `${plan.indexPath}.sync-${tag}`;
    writeJsonFileAtomicSync(plan.indexPath, buildIndexJson(plan.orderedIds, pendingDeletedIds), tmpIndex);
    lastKnownIndexOrder = makeIndexOrderKey(plan.orderedIds, pendingDeletedIds);

    let clearedAny = false;
    let deleteFailure: string | null = null;
    for (const delId of plan.deleteIds) {
      const oldFile = path.join(plan.sessionsDir, safeSessionFileName(delId));
      try {
        if (fs.existsSync(oldFile)) fs.unlinkSync(oldFile);
        pendingDeletedIds.delete(delId);
        persistedFingerprints.delete(delId);
        clearedAny = true;
      } catch (err) {
        if (isNotFoundErr(err)) {
          pendingDeletedIds.delete(delId);
          persistedFingerprints.delete(delId);
          clearedAny = true;
        } else {
          deleteFailure = `删除会话 ${delId} 失败：${err instanceof Error ? err.message : String(err)}`;
        }
        // Keep tombstone on disk if locked (e.g. EBUSY) so next load skips & retries deletion
      }
    }

    if (clearedAny) {
      writeTombstonesSync(pendingDeletedIds, `post-${tag}`);
      const tmpPost = `${plan.indexPath}.sync-post-${tag}`;
      writeJsonFileAtomicSync(plan.indexPath, buildIndexJson(plan.orderedIds, pendingDeletedIds), tmpPost);
      lastKnownIndexOrder = makeIndexOrderKey(plan.orderedIds, pendingDeletedIds);
    }

    // ONLY mark committed AFTER every sync write actually succeeded (preserves retryability after ENOSPC!)
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    committedVersion = Math.max(committedVersion, targetVersion);
    lastCommittedSnapshot = snapshot;
    syncCommittedGen = ++writeSeq;
    if (desiredVersion === targetVersion && pendingDeletedIds.size === 0) {
      pendingSessionsSnapshot = null;
    }
    if (deleteFailure) pendingSessionsSnapshot = latestDesiredSnapshot;
    else notifySessionCommit(snapshot, targetVersion);
    return deleteFailure;
  } catch (err) {
    // Preserve latest snapshot on failure (e.g. ENOSPC) so subsequent retry or flush can recover!
    pendingSessionsSnapshot = latestDesiredSnapshot;
    return `会话保存失败：${err instanceof Error ? err.message : String(err)}`;
  }
}

function collectReferencedAttachmentPaths(sessions: Session[]): Set<string> {
  const refs = new Set<string>();
  const add = (p?: string) => {
    if (!p) return;
    refs.add(path.resolve(p).toLowerCase());
  };
  for (const s of sessions) {
    for (const att of s.draftAttachments || []) add(att.path);
    for (const m of s.messages || []) {
      for (const att of m.attachments || []) add(att.path);
    }
  }
  return refs;
}

export function getStorageStats(liveSessions?: Session[]): StorageStats {
  const sessions = liveSessions || latestDesiredSnapshot || loadSessions();
  const refs = collectReferencedAttachmentPaths(sessions);

  let sessionsBytes = 0;
  const sessionsDir = getSessionsDir();
  if (fs.existsSync(sessionsDir)) {
    for (const f of fs.readdirSync(sessionsDir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const st = fs.statSync(path.join(sessionsDir, f));
        if (st.isFile()) sessionsBytes += st.size;
      } catch {
        // ignore
      }
    }
  }
  const indexPath = getSessionsIndexPath();
  if (fs.existsSync(indexPath)) {
    try {
      sessionsBytes += fs.statSync(indexPath).size;
    } catch {
      // ignore
    }
  }

  let pastedCount = 0;
  let pastedBytes = 0;
  let orphanPastedCount = 0;
  let orphanPastedBytes = 0;
  const pastedDir = getPastedImagesDir();
  if (fs.existsSync(pastedDir)) {
    for (const f of fs.readdirSync(pastedDir)) {
      const full = path.join(pastedDir, f);
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        pastedCount += 1;
        pastedBytes += st.size;
        if (!refs.has(path.resolve(full).toLowerCase())) {
          orphanPastedCount += 1;
          orphanPastedBytes += st.size;
        }
      } catch {
        // ignore
      }
    }
  }

  let tempCapturesCount = 0;
  let tempCapturesBytes = 0;
  const tempDir = getTempCapturesDir();
  if (fs.existsSync(tempDir)) {
    for (const f of fs.readdirSync(tempDir)) {
      const full = path.join(tempDir, f);
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        tempCapturesCount += 1;
        tempCapturesBytes += st.size;
      } catch {
        // ignore
      }
    }
  }

  return {
    sessionCount: sessions.length,
    sessionsBytes,
    pastedCount,
    pastedBytes,
    orphanPastedCount,
    orphanPastedBytes,
    tempCapturesCount,
    tempCapturesBytes,
  };
}

function collectAllReferencedAttachmentPaths(
  liveSessions?: Session[],
  extraReferencedPaths?: string[]
): Set<string> | null {
  const refs = new Set<string>();
  const addFromList = (list?: Session[] | null) => {
    if (!list) return;
    for (const p of collectReferencedAttachmentPaths(list)) {
      refs.add(p);
    }
  };
  addFromList(liveSessions);
  // Inspect actual disk records without triggering index recovery or mutating the writer.
  // A partially written or unreadable session cannot establish that an image is unused.
  try {
    const dir = getSessionsDir();
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.json')) continue;
      const record = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf-8')) as Session;
      if (!record || typeof record.id !== 'string' || !Array.isArray(record.messages)) return null;
      addFromList([record]);
    }
    if (!fs.existsSync(getSessionsIndexPath()) && fs.existsSync(getLegacySessionsPath())) {
      const legacy = JSON.parse(fs.readFileSync(getLegacySessionsPath(), 'utf-8'));
      if (!Array.isArray(legacy)) return null;
      addFromList(legacy);
    }
  } catch {
    return null;
  }
  addFromList(latestDesiredSnapshot);
  addFromList(pendingSessionsSnapshot);
  for (const extra of extraReferencedPaths || []) {
    if (extra) refs.add(path.resolve(extra).toLowerCase());
  }
  return refs;
}

export function cleanupUnusedMediaCache(
  liveSessions?: Session[],
  extraReferencedPaths?: string[]
): {
  removedFiles: number;
  freedBytes: number;
  blockedReason?: string;
  stats: StorageStats;
} {
  const refs = collectAllReferencedAttachmentPaths(liveSessions, extraReferencedPaths);
  const sessions = liveSessions || latestDesiredSnapshot || loadSessions();
  if (!refs) {
    return {
      removedFiles: 0,
      freedBytes: 0,
      blockedReason: '部分会话文件异常或被占用，已暂停清理以防误删关联图片。请先重启或检查数据目录。',
      stats: getStorageStats(sessions),
    };
  }

  let removedFiles = 0;
  let freedBytes = 0;

  // 1. Move unreferenced orphan images in pasted-images/ to 7-day recoverable .trash/
  const pastedDir = getPastedImagesDir();
  if (fs.existsSync(pastedDir)) {
    for (const f of fs.readdirSync(pastedDir)) {
      const full = path.join(pastedDir, f);
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        if (!refs.has(path.resolve(full).toLowerCase())) {
          if (moveToInternalTrash(full)) {
            removedFiles += 1;
            freedBytes += st.size;
          }
        }
      } catch {
        // ignore
      }
    }
  }

  // 2. Remove unreferenced temp captures in %TEMP%/claude-desktop-captures/
  const tempDir = getTempCapturesDir();
  if (fs.existsSync(tempDir)) {
    for (const f of fs.readdirSync(tempDir)) {
      const full = path.join(tempDir, f);
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        if (!refs.has(path.resolve(full).toLowerCase())) {
          fs.unlinkSync(full);
          removedFiles += 1;
          freedBytes += st.size;
        }
      } catch {
        // ignore
      }
    }
  }

  // 3. Move legacy sessions.json.migrated.bak into trash if split storage is healthy
  const bakPath = `${getLegacySessionsPath()}.migrated.bak`;
  if (fs.existsSync(bakPath) && fs.existsSync(getSessionsIndexPath())) {
    try {
      const sz = fs.statSync(bakPath).size;
      if (moveToInternalTrash(bakPath)) {
        removedFiles += 1;
        freedBytes += sz;
      }
    } catch {
      // ignore
    }
  }

  return {
    removedFiles,
    freedBytes,
    stats: getStorageStats(sessions),
  };
}

export function autoPruneOldTempCaptures(maxAgeDays = 3): void {
  const cutoff = Date.now() - maxAgeDays * 86_400_000;
  const tempDir = getTempCapturesDir();
  if (fs.existsSync(tempDir)) {
    try {
      const refs = collectAllReferencedAttachmentPaths();
      if (!refs) return;
      for (const f of fs.readdirSync(tempDir)) {
        const full = path.join(tempDir, f);
        const st = fs.statSync(full);
        if (st.isFile() && st.mtimeMs < cutoff && !refs.has(path.resolve(full).toLowerCase())) {
          fs.unlinkSync(full);
        }
      }
    } catch {
      // ignore
    }
  }
  // Auto-purge internal .trash/ files older than 7 days SINCE TRASHED TIME (parsed from filename prefix, never original mtime)
  const trashCutoff = Date.now() - 7 * 86_400_000;
  const trashDir = getTrashDir();
  if (fs.existsSync(trashDir)) {
    try {
      for (const f of fs.readdirSync(trashDir)) {
        const full = path.join(trashDir, f);
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        const tsMatch = f.match(/^(\d{13})-/);
        const trashedAt = tsMatch ? Number(tsMatch[1]) : Math.max(st.ctimeMs || 0, st.mtimeMs || 0);
        if (trashedAt > 0 && trashedAt < trashCutoff) {
          fs.unlinkSync(full);
        }
      }
    } catch {
      // ignore
    }
  }
}
