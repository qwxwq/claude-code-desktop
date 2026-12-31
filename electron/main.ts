import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  safeStorage,
  screen,
  shell,
  Tray,
} from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { marked } from 'marked';
import { TurnReviews, type TurnCapture } from './turnReviews';
import { prepareReviewSmoke } from './turnSmoke';
import type {
  AppSettings,
  AttachmentItem,
  ClaudeStreamEvent,
  SendMessageParams,
  Session,
} from '../src/types';
import {
  abortAllRuns,
  abortAllRunsSync,
  abortClaudeRun,
  detectClaudeBinaryAsync,
  startClaudeRun,
} from './claudeBridge';
import {
  autoPruneOldTempCaptures,
  cleanupUnusedMediaCache,
  flushPendingSessions,
  flushPendingSessionsSync,
  getStorageStats,
  loadSessions,
  loadSettings,
  loadWindowState,
  saveSessions,
  saveSettings,
  saveWindowState,
  setSaveErrorHandler,
  setSessionsCommittedHandler,
} from './store';
import {
  exportDocxFile,
  exportPdfFile,
  publishAtomicBuffer,
  resolveExportDestPath,
  sanitizeFileName,
} from './docExport';
import {
  captureRegionSnip,
  destroyWarmSnipperOverlays,
  isSnippingActive,
  prewarmSnipper,
} from './snipper';

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let quitPending = false;
let snapshotToken = 0;
let currentSettings: AppSettings;
let activeSessionContext: { sessionId: string; ephemeral: boolean } = {
  sessionId: '',
  ephemeral: false,
};
// Only retain cleanup markers for live private processes. Closing an idle session
// will never produce a process-close callback.
const privateRuns = new Map<string, { deleted: boolean }>();
// The bridge only knows about spawned processes. Track requests still waiting for CLI detection too.
const pendingLaunches = new Map<string, SendMessageParams>();
let turnReviews: TurnReviews | undefined;
let reviewSmoke: Awaited<ReturnType<typeof prepareReviewSmoke>> | undefined;
const pendingScans = new Map<string, TurnCapture>();

function cancelPendingLaunch(sessionId: string): void {
  const pending = pendingLaunches.get(sessionId);
  if (!pending) return;
  pendingLaunches.delete(sessionId);
  const scan = pendingScans.get(sessionId);
  if (scan) {
    turnReviews?.discard(scan);
    pendingScans.delete(sessionId);
  }
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    const event: ClaudeStreamEvent = {
      kind: 'exit', sessionId, messageId: pending.messageId, runId: pending.runId,
      code: null, aborted: true, turnSucceeded: false,
    };
    mainWindow.webContents.send('claude:event', event);
  }
}

function cancelAllPendingLaunches(): void {
  for (const id of pendingLaunches.keys()) cancelPendingLaunch(id);
}

function isAllowedRendererUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  const devUrl = process.env.VITE_DEV_SERVER_URL;
  try {
    const parsed = new URL(rawUrl);
    if (devUrl && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
      return parsed.origin === new URL(devUrl).origin;
    }
    if (parsed.protocol !== 'file:') return false;
    const actualPath = path.normalize(fileURLToPath(parsed)).toLowerCase();
    const expectedPath = path.normalize(path.join(__dirname, '../dist/index.html')).toLowerCase();
    return actualPath === expectedPath;
  } catch {
    return false;
  }
}

function isTrustedIpcSender(ev: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (ev.sender !== mainWindow.webContents) return false;
  return ev.senderFrame === ev.sender.mainFrame && isAllowedRendererUrl(ev.senderFrame?.url || '');
}

function getPrivateMediaRoot(): string {
  return path.join(os.tmpdir(), 'claude-desktop-private');
}

function getPrivateSessionMediaDir(sessionId: string): string {
  const safe = (sessionId || 'private').replace(/[^a-zA-Z0-9_-]/g, '_');
  const dir = path.join(getPrivateMediaRoot(), safe);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function cleanupPrivateMediaPath(sessionId?: string): void {
  try {
    const target = sessionId
      ? path.join(getPrivateMediaRoot(), sessionId.replace(/[^a-zA-Z0-9_-]/g, '_'))
      : getPrivateMediaRoot();
    if (fs.existsSync(target)) {
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 });
    }
  } catch {
    // ignore cleanup failures
  }
}

if (process.platform === 'win32') {
  app.setAppUserModelId('com.local.claudecodedesktop');
}

const isAutomatedRun =
  process.argv.includes('--smoke-test') ||
  process.argv.some((a) => a.startsWith('--capture-dir='));

let hasSingleInstanceLock = true;
if (!isAutomatedRun) {
  hasSingleInstanceLock = app.requestSingleInstanceLock();
  if (!hasSingleInstanceLock) {
    app.quit();
  } else {
    app.on('second-instance', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) {
          mainWindow.restore();
        }
        mainWindow.show();
        mainWindow.focus();
      }
    });
  }
}

function isPointVisibleOnAnyDisplay(x: number, y: number, width: number, height: number): boolean {
  const displays = screen.getAllDisplays();
  const titleBarHeight = Math.min(48, height);
  return displays.some((d) => {
    const area = d.workArea;
    const overlapX = Math.min(x + width, area.x + area.width) - Math.max(x, area.x);
    const titleOverlapY =
      Math.min(y + titleBarHeight, area.y + area.height) - Math.max(y, area.y);
    return overlapX >= 120 && titleOverlapY >= 24;
  });
}

function getAppIconPath(): string {
  const baseDir = app.isPackaged
    ? path.join(process.resourcesPath, 'app.asar.unpacked', 'assets')
    : path.join(__dirname, '../assets');
  const v2Path = path.join(baseDir, 'claude-agent-v2.ico');
  if (fs.existsSync(v2Path)) return v2Path;
  return path.join(baseDir, 'claude-flat-icon.ico');
}

function createMainWindow(): void {
  const isDark = currentSettings.theme !== 'light';
  const isSmokeTest = process.argv.includes('--smoke-test');
  const captureArg = process.argv.find((a) => a.startsWith('--capture-dir='));
  const captureDir = captureArg ? captureArg.slice('--capture-dir='.length) : '';
  const savedBounds = isAutomatedRun ? { width: 1180, height: 780 } : loadWindowState();
  const hasValidPos =
    !isAutomatedRun &&
    savedBounds.x !== undefined &&
    savedBounds.y !== undefined &&
    isPointVisibleOnAnyDisplay(savedBounds.x, savedBounds.y, savedBounds.width, savedBounds.height);

  mainWindow = new BrowserWindow({
    width: savedBounds.width,
    height: savedBounds.height,
    ...(hasValidPos ? { x: savedBounds.x, y: savedBounds.y } : {}),
    minWidth: 780,
    minHeight: 540,
    show: false,
    paintWhenInitiallyHidden: true,
    icon: getAppIconPath(),
    backgroundColor: isDark ? '#1F1E1C' : '#FAF9F6',
    title: 'Claude Code Desktop',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: isDark ? '#1F1E1C' : '#FAF9F6',
      symbolColor: isDark ? '#A8A49B' : '#66625A',
      height: 48,
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  if (!isAutomatedRun) {
    let boundsTimer: ReturnType<typeof setTimeout> | null = null;
    const persistBounds = () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      const isMaximized = mainWindow.isMaximized();
      const b = isMaximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();
      saveWindowState({
        width: b.width,
        height: b.height,
        x: b.x,
        y: b.y,
        isMaximized,
      });
    };
    const schedulePersistBounds = () => {
      if (boundsTimer) clearTimeout(boundsTimer);
      boundsTimer = setTimeout(persistBounds, 300);
    };
    mainWindow.on('resize', schedulePersistBounds);
    mainWindow.on('move', schedulePersistBounds);
    mainWindow.on('close', (ev) => {
      persistBounds();
      if (isQuitting) return;
      ev.preventDefault();
      if (quitPending) return;
      if (currentSettings.minimizeToTray !== false) mainWindow?.hide();
      else void finishAndQuit();
    });
  }

  mainWindow.once('ready-to-show', () => {
    if (!isSmokeTest && !captureDir && mainWindow && !mainWindow.isDestroyed()) {
      if (savedBounds.isMaximized) {
        mainWindow.maximize();
      }
      mainWindow.show();
      mainWindow.focus();
      setTimeout(() => {
        void prewarmSnipper();
      }, 600);
    }
  });

  mainWindow.webContents.on('did-fail-load', (_ev, code, desc) => {
    console.error(`[renderer] did-fail-load: ${code} ${desc}`);
  });

  mainWindow.webContents.on('console-message', (_ev, level, message) => {
    if (level >= 2) {
      console.error(`[renderer-console] ${message}`);
    }
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    mainWindow.loadURL(devUrl);
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  if (isSmokeTest) {
    mainWindow.webContents.once('did-finish-load', async () => {
      setTimeout(async () => {
        try {
          const result = await mainWindow!.webContents.executeJavaScript(`
            (async () => {
              const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
              const hasAppShell = Boolean(document.querySelector('.app-shell'));
              const hasWorkspaceBtn = Boolean(document.querySelector('.workspace-pill'));
              const hasSettingsBtn = Boolean(document.querySelector('.settings-trigger-btn'));
              const hasDesktopAPI = Boolean(window.desktopAPI);

              // 1. Verify Settings modal ignores backdrop click and closes only on explicit button
              document.querySelector('.settings-trigger-btn')?.click();
              await sleep(80);
              const modalOpened = Boolean(document.querySelector('.modal-card'));
              document.querySelector('.modal-backdrop')?.click();
              await sleep(80);
              const stillOpenAfterBackdrop = Boolean(document.querySelector('.modal-card'));
              document.querySelector('.modal-header .icon-btn')?.click();
              await sleep(80);
              const closedAfterX = !document.querySelector('.modal-card');

              // 2. Verify repeated New Session clicks do not create duplicate blank sessions
              const initialCount = document.querySelectorAll('.session-item').length;
              document.querySelector('.new-chat-btn')?.click();
              await sleep(80);
              const countAfterFirstNew = document.querySelectorAll('.session-item').length;
              document.querySelector('.new-chat-btn')?.click();
              await sleep(80);
              document.querySelector('.new-chat-btn')?.click();
              await sleep(80);
              const countAfterTripleNew = document.querySelectorAll('.session-item').length;

              // 3. Verify switching away from a blank session removes it
              let countAfterSwitchAway = countAfterTripleNew;
              const items = document.querySelectorAll('.session-item');
              const other = document.querySelector('.session-item:not(.active)');
              if (other) {
                other.click();
                await sleep(80);
                countAfterSwitchAway = document.querySelectorAll('.session-item').length;
              }

              // Exercise the exit handshake before either draft debounce can fire.
              const input = document.querySelector('textarea.composer-input');
              Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'smoke-draft-check');
              input.dispatchEvent(new Event('input', { bubbles: true }));
              await sleep(15);
              return {
                hasAppShell,
                hasWorkspaceBtn,
                hasSettingsBtn,
                hasDesktopAPI,
                modalOpened,
                stillOpenAfterBackdrop,
                closedAfterX,
                initialCount,
                countAfterFirstNew,
                countAfterTripleNew,
                countAfterSwitchAway,
                noDuplicateBlanks: countAfterTripleNew === countAfterFirstNew,
                blankCleanedOnSwitch: !!other && countAfterSwitchAway === countAfterFirstNew - 1,
              };
            })()
          `);
          const snapshot = await requestFinalSnapshot(mainWindow!);
          result.finalDraftIncluded = snapshot?.some(s => s.draftText === 'smoke-draft-check') === true;
          if (reviewSmoke) result.reviewRestore = await reviewSmoke.check(mainWindow!);
          console.log('SMOKE_TEST_RESULT=' + JSON.stringify(result));
          const ok =
            (!reviewSmoke || result.reviewRestore) &&
            result.finalDraftIncluded &&
            result.hasAppShell &&
            result.hasWorkspaceBtn &&
            result.hasSettingsBtn &&
            result.hasDesktopAPI &&
            result.modalOpened &&
            result.stillOpenAfterBackdrop &&
            result.closedAfterX &&
            result.noDuplicateBlanks &&
            result.blankCleanedOnSwitch;
          app.exit(ok ? 0 : 1);
        } catch (err) {
          console.error('SMOKE_TEST_ERROR=' + String(err));
          app.exit(1);
        }
      }, 1000);
    });
  }

  if (captureDir) {
    mainWindow.webContents.once('did-finish-load', async () => {
      const fsMod = await import('node:fs');
      fsMod.mkdirSync(captureDir, { recursive: true });
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const forceRepaint = async (theme: 'light' | 'dark') => {
        await mainWindow!.webContents.executeJavaScript(`
          (() => {
            const style = document.getElementById('capture-no-anim') || document.createElement('style');
            style.id = 'capture-no-anim';
            style.textContent = '*, *::before, *::after { transition: none !important; animation: none !important; }';
            document.head.appendChild(style);
            document.documentElement.setAttribute('data-theme', '${theme}');
            const btn = document.querySelector('.theme-toggle-btn span');
            if (btn) btn.textContent = '${theme === 'dark' ? '浅色' : '深色'}';
            void document.body.offsetHeight;
          })()
        `);
        updateWindowOverlayTheme(theme);
        const [w, h] = mainWindow!.getSize();
        mainWindow!.setSize(w + 1, h);
        await wait(120);
        mainWindow!.setSize(w, h);
        await wait(350);
      };

      try {
        await wait(900);
        await mainWindow!.webContents.executeJavaScript(`
          document.querySelector('.new-chat-btn')?.click();
        `);
        await wait(250);
        await mainWindow!.webContents.executeJavaScript(`
          document.activeElement?.blur?.();
        `);
        await wait(120);

        // 1. Welcome Light @ 1180x780
        await forceRepaint('light');
        const lightImg = await mainWindow!.webContents.capturePage();
        fsMod.writeFileSync(path.join(captureDir, 'v2-welcome-light.png'), lightImg.toPNG());

        // 2. Welcome Dark @ 1180x780
        await forceRepaint('dark');
        const darkImg = await mainWindow!.webContents.capturePage();
        fsMod.writeFileSync(path.join(captureDir, 'v2-welcome-dark.png'), darkImg.toPNG());

        // 3. Settings Modal Dark @ 1180x780
        await mainWindow!.webContents.executeJavaScript(`
          document.querySelector('.settings-trigger-btn')?.click();
        `);
        await wait(250);
        const settingsImg = await mainWindow!.webContents.capturePage();
        fsMod.writeFileSync(path.join(captureDir, 'v2-settings-dark.png'), settingsImg.toPNG());
        await mainWindow!.webContents.executeJavaScript(`
          document.querySelector('.modal-header .icon-btn')?.click();
        `);
        await wait(180);

        // 4. Switch to sample conversation state @ 1180x780 (Light & Dark)
        await mainWindow!.webContents.executeJavaScript(`
          (() => {
            const items = document.querySelectorAll('.session-item');
            if (items.length > 0) items[0].click();
          })()
        `);
        await wait(250);
        await mainWindow!.webContents.executeJavaScript(`
          document.querySelector('.tool-card-header')?.click();
          document.activeElement?.blur?.();
        `);
        await wait(150);

        await forceRepaint('light');
        const chatLight = await mainWindow!.webContents.capturePage();
        fsMod.writeFileSync(path.join(captureDir, 'v2-chat-light.png'), chatLight.toPNG());

        await forceRepaint('dark');
        const chatDark = await mainWindow!.webContents.capturePage();
        fsMod.writeFileSync(path.join(captureDir, 'v2-chat-dark.png'), chatDark.toPNG());

        app.exit(0);
      } catch (err) {
        console.error('CAPTURE_ERROR=' + String(err));
        app.exit(1);
      }
    });
  }

  mainWindow.webContents.on('will-navigate', (ev, url) => {
    if (!isAllowedRendererUrl(url)) {
      ev.preventDefault();
      try {
        const parsed = new URL(url);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          void shell.openExternal(parsed.href);
        }
      } catch {
        // ignore invalid URL
      }
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        void shell.openExternal(parsed.href);
      }
    } catch {
      // ignore invalid URL
    }
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    destroyWarmSnipperOverlays();
  });
}

function updateWindowOverlayTheme(theme: 'dark' | 'light'): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const isDark = theme === 'dark';
  mainWindow.setBackgroundColor(isDark ? '#1F1E1C' : '#FAF9F6');
  if (process.platform === 'win32' && typeof mainWindow.setTitleBarOverlay === 'function') {
    mainWindow.setTitleBarOverlay({
      color: isDark ? '#1F1E1C' : '#FAF9F6',
      symbolColor: isDark ? '#A8A49B' : '#66625A',
      height: 48,
    });
  }
}

function sanitizeExportName(raw: string): string {
  return sanitizeFileName(raw || `会话记录-${Date.now()}`);
}

async function exportPdfWithBuiltinElectron(
  title: string,
  markdownContent: string
): Promise<{ ok: boolean; path?: string; message: string }> {
  let pdfWin: BrowserWindow | null = null;
  let tmpHtml = '';
  try {
    const destPath = resolveExportDestPath(title, '.pdf');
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
    tmpHtml = path.join(os.tmpdir(), `claude-builtin-pdf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.html`);
    fs.writeFileSync(tmpHtml, fullHtml, 'utf-8');
    pdfWin = new BrowserWindow({
      show: false,
      width: 900,
      height: 1200,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        javascript: false,
      },
    });
    await pdfWin.loadURL(pathToFileURL(tmpHtml).href);
    const pdfBuf = await pdfWin.webContents.printToPDF({
      pageSize: 'A4',
      printBackground: true,
      displayHeaderFooter: false,
    });
    const finalPath = publishAtomicBuffer(destPath, pdfBuf);
    return { ok: true, path: finalPath, message: 'OK' };
  } catch (err) {
    return {
      ok: false,
      message: `导出 PDF 失败：${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (pdfWin && !pdfWin.isDestroyed()) {
      pdfWin.destroy();
    }
    if (tmpHtml) {
      try {
        if (fs.existsSync(tmpHtml)) fs.unlinkSync(tmpHtml);
      } catch {
        // ignore
      }
    }
  }
}

function registerIpcHandlers(): void {
  const handleIpc = <TArgs extends unknown[], TResult>(
    channel: string,
    handler: (ev: Electron.IpcMainInvokeEvent, ...args: TArgs) => TResult | Promise<TResult>
  ) => {
    ipcMain.handle(channel, (ev, ...args) => {
      if (!isTrustedIpcSender(ev)) {
        throw new Error(`Blocked untrusted IPC invocation on ${channel}`);
      }
      return handler(ev, ...(args as TArgs));
    });
  };

  handleIpc('review:detail', (_ev, id: string) => turnReviews!.detail(id));
  handleIpc('review:storage', () => turnReviews!.storage());
  handleIpc('review:cleanup', (_ev, token: string) => {
    if (quitPending || isQuitting) throw new Error('正在退出，未执行清理。');
    if (typeof token !== 'string' || !token) throw new Error('请刷新并确认备份列表。');
    return turnReviews!.cleanupBackups(false, token);
  });
  handleIpc('review:savePrivateCopy', (ev, id: string, fileId: string) => {
    if (quitPending || isQuitting) return false;
    return turnReviews!.savePrivateCopy(id, fileId, async name => {
      if (!mainWindow) return;
      const result = await dialog.showSaveDialog(mainWindow, {
        title: '主动另存私密会话的本轮结束版（仅新文件）',
        defaultPath: '副本-' + name,
        properties: ['dontAddToRecent'],
      });
      if (result.canceled || quitPending || isQuitting || !isTrustedIpcSender(ev)) return;
      return result.filePath;
    });
  });
  handleIpc('review:diff', (_ev, id: string, fileId: string) => turnReviews!.diff(id, fileId));
  handleIpc('review:restore', (_ev, id: string, fileIds: string[], manualPath?: string) => {
    if (quitPending || isQuitting) throw new Error('正在退出，未执行恢复。');
    return turnReviews!.restore(id, fileIds, manualPath);
  });

  handleIpc('app:getInfo', async () => {
    currentSettings = loadSettings();
    const binary = isAutomatedRun
      ? { found: false, path: '', version: '' }
      : await detectClaudeBinaryAsync(currentSettings.claudePath);
    const sessions = isAutomatedRun
      ? [
          {
            id: 'preview-chat-demo',
            claudeSessionId: 'demo-session',
            title: '优化接口重试与导出报告',
            cwd: os.homedir(),
            createdAt: Date.now() - 420_000,
            updatedAt: Date.now() - 420_000,
            permissionMode: 'bypassPermissions' as const,
            model: '',
            effort: 'high' as const,
            totalCostUsd: 0.0142,
            pinned: true,
            messages: [
              {
                id: 'demo-u1',
                role: 'user' as const,
                createdAt: Date.now() - 420_000,
                text: '帮我检查 electron/claudeBridge.ts 里的流式输出去重逻辑，并导出整理后的架构摘要报告。',
              },
              {
                id: 'demo-a1',
                turnReview: reviewSmoke?.summary,
                role: 'assistant' as const,
                createdAt: Date.now() - 418_000,
                status: 'done' as const,
                meta: {
                  model: 'claude-sonnet-4-6',
                  durationMs: 3800,
                  costUsd: 0.0142,
                  inputTokens: 3240,
                  outputTokens: 618,
                },
                blocks: [
                  {
                    key: 'demo-think',
                    type: 'thinking' as const,
                    text: '先读取 electron/claudeBridge.ts 定位 stream_event 与 assistant 事件的对齐方式，确认按 message.id 去重后导出文档。',
                    done: true,
                  },
                  {
                    key: 'demo-tool-1',
                    type: 'tool_use' as const,
                    toolUseId: 'toolu_demo_1',
                    name: 'Edit',
                    input: {
                      file_path: 'electron/claudeBridge.ts',
                      old_string: 'const hasStreamedText = false;',
                      new_string: 'const hasStreamedText = (streamedTextByMsg.get(msgKey) || 0) > 0;',
                    },
                    rawInputJson: '',
                    status: 'done' as const,
                    result: 'File updated successfully.',
                    isError: false,
                  },
                  {
                    key: 'demo-tool-2',
                    type: 'tool_use' as const,
                    toolUseId: 'toolu_demo_2',
                    name: 'mcp__desktop-toolkit__export_docx',
                    input: {
                      title: '流式架构优化摘要',
                    },
                    rawInputJson: '',
                    status: 'done' as const,
                    result: 'Word 文档 (.docx) 已导出成功：\n路径：C:\\Users\\Demo\\Desktop\\流式架构优化摘要.docx\n大小：14 KB',
                    isError: false,
                  },
                  {
                    key: 'demo-text-1',
                    type: 'text' as const,
                    text: '已经定位并修复了重复渲染问题，同时将完整的架构说明导出到了桌面：\n\n1. 在 `claudeBridge.ts` 中使用真实 `message.id` 记录流式推送状态；\n2. 已调用内置 `export_docx` 生成桌面 Word 报告，可直接点击工具卡片右侧按钮在资源管理器中定位。',
                  },
                ],
              },
              ...(reviewSmoke?.privateSummary ? [{
                id: 'demo-private', role: 'assistant' as const, status: 'done' as const,
                createdAt: Date.now(), turnReview: reviewSmoke.privateSummary,
                blocks: [{ type: 'text' as const, key: 'private', text: '私密恢复测试' }],
              }] : []),
            ],
          },
        ]
      : loadSessions();
    if (!isAutomatedRun) turnReviews?.archive.sync(sessions as Session[]);
    return {
      defaultCwd: os.homedir(),
      binary,
      settings: currentSettings,
      sessions,
      alwaysOnTop: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isAlwaysOnTop()),
    };
  });

  handleIpc('claude:detectBinary', (_ev, customPath?: string) => {
    return detectClaudeBinaryAsync(customPath, true);
  });

  handleIpc('settings:save', (_ev, settings: AppSettings) => {
    currentSettings = saveSettings(settings);
    updateWindowOverlayTheme(currentSettings.theme);
    syncGlobalShortcuts();
    return currentSettings;
  });

  handleIpc('sessions:save', (_ev, sessions: Session[]) => {
    if (isAutomatedRun || quitPending || isQuitting) return;
    saveSessions(sessions);
  });

  handleIpc('dialog:pickFolder', async (_ev, defaultPath?: string) => {
    if (!mainWindow) return null;
    const startDir =
      defaultPath && fs.existsSync(defaultPath) ? defaultPath : os.homedir();
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择当前会话的工作目录 (Workspace)',
      defaultPath: startDir,
      properties: ['openDirectory'],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });

  handleIpc('dialog:pickFiles', async () => {
    if (!mainWindow) return [];
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择文件或图片',
      properties: ['openFile', 'multiSelections'],
    });
    if (res.canceled || res.filePaths.length === 0) return [];
    return res.filePaths;
  });

  const isUncOrAdsPath = (p: string): boolean => {
    const trimmed = (p || '').trim();
    if (!trimmed) return false;
    if (/^[\\/]{2}/.test(trimmed)) return true;
    const norm = path.win32.normalize(trimmed);
    if (/^[\\/]{2}/.test(norm)) return true;
    return norm.replace(/^[A-Za-z]:/, '').includes(':');
  };

  handleIpc('attachments:inspectPaths', (_ev, filePaths: string[]) => {
    const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico']);
    const results: AttachmentItem[] = [];

    for (const rawPath of filePaths || []) {
      const target = (rawPath || '').trim();
      if (!target || isUncOrAdsPath(target) || !fs.existsSync(target)) continue;
      try {
        const stat = fs.statSync(target);
        const name = path.basename(target) || target;
        if (stat.isDirectory()) {
          results.push({
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            name,
            path: target,
            kind: 'folder',
          });
          continue;
        }

        const ext = path.extname(target).toLowerCase();
        const isImage = IMAGE_EXTS.has(ext);
        let thumbnailDataUrl: string | undefined;

        if (isImage) {
          try {
            const img = nativeImage.createFromPath(target);
            if (!img.isEmpty()) {
              const sz = img.getSize();
              const maxSide = 220;
              const resized =
                sz.width > maxSide || sz.height > maxSide
                  ? img.resize(sz.width >= sz.height ? { width: maxSide } : { height: maxSide })
                  : img;
              thumbnailDataUrl = `data:image/jpeg;base64,${resized.toJPEG(82).toString('base64')}`;
            }
          } catch {
            // fallback without thumbnail
          }
        }

        results.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          name,
          path: target,
          kind: isImage ? 'image' : 'file',
          size: stat.size,
          thumbnailDataUrl,
        });
      } catch {
        // skip unreadable path
      }
    }

    return results;
  });

  ipcMain.on(
    'session:setActiveContext',
    (ev, ctx: { sessionId?: string; ephemeral?: boolean }) => {
      if (!isTrustedIpcSender(ev)) return;
      activeSessionContext = {
        sessionId: typeof ctx?.sessionId === 'string' ? ctx.sessionId : '',
        ephemeral: Boolean(ctx?.ephemeral),
      };
    }
  );

  handleIpc(
    'attachments:savePastedImage',
    (
      _ev,
      payload: { base64: string; mimeType: string; name?: string; ephemeralSessionId?: string }
    ) => {
      const dir = payload.ephemeralSessionId
        ? getPrivateSessionMediaDir(payload.ephemeralSessionId)
        : path.join(app.getPath('userData'), 'claude-code-desktop', 'pasted-images');
      fs.mkdirSync(dir, { recursive: true });

      const extMap: Record<string, string> = {
        'image/png': '.png',
        'image/jpeg': '.jpg',
        'image/webp': '.webp',
        'image/gif': '.gif',
        'image/bmp': '.bmp',
      };
      const ext = extMap[payload.mimeType] || '.png';
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const rand = Math.random().toString(36).slice(2, 6);
      const fileName = `screenshot-${stamp}-${rand}${ext}`;
      const fullPath = path.join(dir, fileName);

      const buf = Buffer.from(payload.base64, 'base64');
      fs.writeFileSync(fullPath, buf);

      let thumbnailDataUrl: string | undefined;
      try {
        const img = nativeImage.createFromBuffer(buf);
        if (!img.isEmpty()) {
          const sz = img.getSize();
          const maxSide = 220;
          const resized =
            sz.width > maxSide || sz.height > maxSide
              ? img.resize(sz.width >= sz.height ? { width: maxSide } : { height: maxSide })
              : img;
          thumbnailDataUrl = `data:image/jpeg;base64,${resized.toJPEG(82).toString('base64')}`;
        }
      } catch {
        // ignore
      }

      const item: AttachmentItem = {
        id: `${Date.now()}-${rand}`,
        name: payload.name && payload.name !== 'image.png' ? payload.name : fileName,
        path: fullPath,
        kind: 'image',
        size: buf.length,
        thumbnailDataUrl,
      };
      return item;
    }
  );

  handleIpc(
    'attachments:captureScreen',
    async (_ev, _hideWindow?: boolean, ephemeralSessionId?: string) => {
      // Write private screenshots directly into isolated temp dir (never touch pasted-images/)
      const targetDir = ephemeralSessionId
        ? getPrivateSessionMediaDir(ephemeralSessionId)
        : undefined;
      return captureRegionSnip(mainWindow, targetDir);
    }
  );

  handleIpc('attachments:cleanupPrivateMedia', (_ev, sessionId?: string) => {
    if (sessionId) {
      cancelPendingLaunch(sessionId);
      turnReviews?.forgetPrivate(sessionId);
      const active = privateRuns.get(sessionId);
      if (active) active.deleted = true;
      abortClaudeRun(sessionId);
    }
    cleanupPrivateMediaPath(sessionId);
  });

  handleIpc('attachments:readImageDataUrl', (_ev, imagePath: string) => {
    try {
      const target = (imagePath || '').trim();
      if (!target || isUncOrAdsPath(target) || !fs.existsSync(target) || !fs.statSync(target).isFile()) return null;
      const ext = path.extname(target).toLowerCase();
      const mimeMap: Record<string, string> = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.gif': 'image/gif',
        '.bmp': 'image/bmp',
      };
      const mime = mimeMap[ext];
      if (!mime) return null;
      const stat = fs.statSync(target);
      if (stat.size <= 8 * 1024 * 1024) {
        return `data:${mime};base64,${fs.readFileSync(target).toString('base64')}`;
      }
      const img = nativeImage.createFromPath(target);
      if (img.isEmpty()) return null;
      const sz = img.getSize();
      const resized = sz.width > 2400 ? img.resize({ width: 2400 }) : img;
      return `data:image/jpeg;base64,${resized.toJPEG(90).toString('base64')}`;
    } catch {
      return null;
    }
  });

  const DANGEROUS_OPEN_EXTS = new Set([
    '.exe', '.msi', '.msp', '.msix', '.appx', '.bat', '.cmd', '.ps1', '.psm1', '.ps2',
    '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.msh', '.scr', '.com', '.pif',
    '.hta', '.chm', '.lnk', '.url', '.reg', '.cpl', '.msc', '.jar', '.py', '.pyw',
    '.inf', '.scf', '.appref-ms', '.application', '.settingcontent-ms', '.library-ms',
    '.searchconnector-ms',
  ]);

  const resolveSafeLocalPath = (rawTarget: string, baseCwd?: string): string | null => {
    const raw = (rawTarget || '').trim();
    if (!raw || isUncOrAdsPath(raw)) return null;
    let candidate = raw;
    if (!path.isAbsolute(raw)) {
      if (!baseCwd || !path.isAbsolute(baseCwd.trim()) || isUncOrAdsPath(baseCwd)) return null;
      candidate = path.join(baseCwd.trim(), raw);
    }
    if (isUncOrAdsPath(candidate)) return null;
    return path.normalize(candidate);
  };

  const hasDangerousTargetExt = (normalizedPath: string): boolean => {
    const ext = path.extname(normalizedPath).toLowerCase();
    if (DANGEROUS_OPEN_EXTS.has(ext)) return true;
    try {
      const real = fs.realpathSync.native(normalizedPath);
      if (isUncOrAdsPath(real)) return true;
      return DANGEROUS_OPEN_EXTS.has(path.extname(real).toLowerCase());
    } catch {
      return false;
    }
  };

  handleIpc('shell:resolveRealPaths', (_ev, paths: string[]) => {
    const out: Record<string, string> = {};
    for (const raw of paths || []) {
      const trimmed = (raw || '').trim();
      if (!trimmed || isUncOrAdsPath(trimmed)) continue;
      try {
        out[trimmed] = fs.realpathSync.native(trimmed);
      } catch {
        out[trimmed] = path.resolve(trimmed);
      }
    }
    return out;
  });

  handleIpc('shell:openPath', async (_ev, targetPath: string, baseCwd?: string) => {
    const normalized = resolveSafeLocalPath(targetPath, baseCwd);
    if (!normalized || !fs.existsSync(normalized)) return;
    // Never execute scripts, shortcuts, symlinks to scripts, or binaries from chat clicks — reveal in Explorer instead
    if (hasDangerousTargetExt(normalized)) {
      shell.showItemInFolder(normalized);
      return;
    }
    await shell.openPath(normalized);
  });

  handleIpc('shell:showItemInFolder', (_ev, targetPath: string, baseCwd?: string) => {
    const normalized = resolveSafeLocalPath(targetPath, baseCwd);
    if (!normalized) return;
    if (fs.existsSync(normalized)) {
      shell.showItemInFolder(normalized);
    } else {
      const parent = path.dirname(normalized);
      if (!isUncOrAdsPath(parent) && fs.existsSync(parent) && fs.statSync(parent).isDirectory()) {
        void shell.openPath(parent);
      }
    }
  });

  handleIpc('shell:openFolder', async (_ev, folderPath: string) => {
    const raw = (folderPath || '').trim();
    if (!raw || isUncOrAdsPath(raw)) return;
    const normalized = path.normalize(raw);
    try {
      if (fs.existsSync(normalized) && fs.statSync(normalized).isDirectory()) {
        await shell.openPath(normalized);
      }
    } catch {
      // ignore unreadable path
    }
  });

  handleIpc('shell:openExternal', async (_ev, url: string) => {
    if (typeof url !== 'string' || !url.trim()) return;
    try {
      const parsed = new URL(url.trim());
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        await shell.openExternal(parsed.href);
      }
    } catch {
      // ignore malformed URL
    }
  });

  handleIpc('window:getAlwaysOnTop', () => {
    return Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isAlwaysOnTop());
  });

  handleIpc('window:toggleAlwaysOnTop', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    const next = !mainWindow.isAlwaysOnTop();
    mainWindow.setAlwaysOnTop(next, 'floating');
    return next;
  });

  handleIpc(
    'session:exportMarkdown',
    async (_ev, payload: { title: string; markdown: string }) => {
      if (!mainWindow) return { ok: false, error: '主窗口未就绪' };
      const desktop = path.join(os.homedir(), 'Desktop');
      const defaultDir = fs.existsSync(desktop) ? desktop : os.homedir();
      const defaultFile = path.join(defaultDir, `${sanitizeExportName(payload.title)}.md`);

      const res = await dialog.showSaveDialog(mainWindow, {
        title: '导出当前会话为 Markdown',
        defaultPath: defaultFile,
        filters: [{ name: 'Markdown 文档', extensions: ['md'] }],
      });

      if (res.canceled || !res.filePath) {
        return { ok: false };
      }

      try {
        fs.writeFileSync(res.filePath, payload.markdown, 'utf-8');
        return { ok: true, path: res.filePath };
      } catch (err) {
        return {
          ok: false,
          error: `保存 Markdown 文件失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  );

  handleIpc(
    'reply:exportDocx',
    async (_ev, payload: { title: string; markdown: string }) => {
      const res = await exportDocxFile(payload.title || 'AI 回复导出', payload.markdown);
      if (res.ok && res.path) {
        shell.showItemInFolder(res.path);
      }
      return { ok: res.ok, path: res.path, error: res.ok ? undefined : res.message };
    }
  );

  handleIpc(
    'reply:exportPdf',
    async (_ev, payload: { title: string; markdown: string }) => {
      const docTitle = payload.title || 'AI 回复导出';
      let res = await exportPdfFile(docTitle, payload.markdown);
      if (!res.ok && /未在本机找到 Microsoft Edge 或 Chrome/.test(res.message)) {
        res = await exportPdfWithBuiltinElectron(docTitle, payload.markdown);
      }
      if (res.ok && res.path) {
        shell.showItemInFolder(res.path);
      }
      return { ok: res.ok, path: res.path, error: res.ok ? undefined : res.message };
    }
  );

  handleIpc('storage:getStats', () => {
    return getStorageStats();
  });

  handleIpc('storage:cleanupCache', (_ev, extraReferencedPaths?: string[]) => {
    return cleanupUnusedMediaCache(undefined, extraReferencedPaths);
  });

  handleIpc('claude:sendMessage', async (_ev, params: SendMessageParams) => {
    if (quitPending || isQuitting) return { ok: false, error: '正在保存并退出，未启动任务。' };
    const { sessionId } = params;
    if (pendingLaunches.has(sessionId)) return { ok: false, error: '本会话已有任务正在启动。' };
    pendingLaunches.set(sessionId, params);
    let binary;
    let capture: TurnCapture | undefined;
    try {
      binary = await detectClaudeBinaryAsync(currentSettings.claudePath);
      if (binary.found && turnReviews && pendingLaunches.get(sessionId) === params && !quitPending && !isQuitting) {
        capture = turnReviews.begin(params);
        pendingScans.set(sessionId, capture);
        await turnReviews.capture(capture);
      }
    } catch (err) {
      if (capture) turnReviews?.discard(capture);
      if (pendingLaunches.get(sessionId) !== params) return { ok: true };
      pendingLaunches.delete(sessionId);
      throw err;
    } finally {
      if (pendingScans.get(sessionId) === capture) pendingScans.delete(sessionId);
    }
    // A cancelled request already received a tagged exit. Never disturb a newer request.
    if (pendingLaunches.get(sessionId) !== params) return { ok: true };
    pendingLaunches.delete(sessionId);
    if (quitPending || isQuitting || !isTrustedIpcSender(_ev)) {
      if (capture) turnReviews?.discard(capture);
      return { ok: false, error: '窗口正在退出或已切换，未启动任务。' };
    }
    if (!binary.found) {
      return {
        ok: false,
        error: '未检测到本地 Claude Code，请在左下角「设置」中填写 claude.exe 路径。',
      };
    }

    // Main-process authoritative workspace trust verification (resolving symlinks/junctions)
    const normalizeReal = (p: string): string => {
      if (!p) return '';
      try {
        return fs.realpathSync.native(p).replace(/[\\/]+$/, '').toLowerCase();
      } catch {
        return path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
      }
    };
    const cwdKey = normalizeReal(params.cwd || '');
    const mainTrusted =
      Boolean(cwdKey) &&
      (currentSettings.trustedWorkspaces || []).some((t) => normalizeReal(t) === cwdKey);

    const startedAt = Date.now();
    const mergedParams: SendMessageParams = {
      ...params,
      trustedWorkspace: mainTrusted,
      customSystemPrompt: params.customSystemPrompt ?? currentSettings.customSystemPrompt,
    };

    let latestResultText = '';
    const privateRun = params.ephemeral ? { deleted: false } : undefined;
    const emit = (event: ClaudeStreamEvent) => {
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send('claude:event', event);
      }
    };
    const launch = () => startClaudeRun(
      mergedParams,
      binary.path,
      (event: ClaudeStreamEvent) => {
        capture?.evidence.observe(event);
        // Hold the tagged exit until the after-snapshot is complete. The renderer
        // dispatches queued tasks from this event, so they cannot enter this diff.
        if (event.kind === 'exit' && capture && turnReviews) {
          void turnReviews.finish(capture).then(
            summary => emit({ ...event, turnReview: summary }),
            () => emit({ ...event, turnReview: {
              id: '', added: 0, modified: 0, deleted: 0, warning: '无法完成本轮文件对比，未建立可恢复快照。',
            } })
          );
        } else emit(event);

        if (event.kind === 'result' && event.resultText) {
          latestResultText = event.resultText;
        }

        // Send background completion notification ONLY on final 'exit' so late abnormal exit never contradicts a toast
        if (
          event.kind === 'exit' &&
          !event.aborted &&
          !isAutomatedRun &&
          currentSettings.notifyOnComplete !== false &&
          Date.now() - startedAt >= 8000 &&
          mainWindow &&
          !mainWindow.isDestroyed() &&
          (!mainWindow.isFocused() || mainWindow.isMinimized())
        ) {
          try {
            if (Notification.isSupported()) {
              const ok = event.turnSucceeded === true;
              const notif = new Notification({
                title: ok ? 'Claude Code 任务已完成' : 'Claude Code 执行遇到错误',
                body: params.ephemeral
                  ? ok
                    ? '私密临时会话任务已完成，点击返回窗口查看'
                    : '私密临时会话执行遇到错误，点击查看'
                  : (
                      latestResultText ||
                      event.failureReason ||
                      '点击返回窗口查看完整执行结果'
                    ).slice(0, 110),
                icon: getAppIconPath(),
              });
              notif.on('click', () => {
                if (mainWindow && !mainWindow.isDestroyed()) {
                  if (mainWindow.isMinimized()) mainWindow.restore();
                  mainWindow.show();
                  mainWindow.focus();
                }
              });
              notif.show();
            }
          } catch {
            // ignore notification failures
          }
        }
      },
      () => {
        if (!privateRun) return;
        if (privateRuns.get(sessionId) === privateRun) privateRuns.delete(sessionId);
        if (privateRun.deleted) cleanupPrivateMediaPath(sessionId);
      }
    );
    try {
      const started = launch();
      if (!started.ok && capture) turnReviews?.discard(capture);
      if (started.ok && privateRun) privateRuns.set(sessionId, privateRun);
      return started;
    } catch (error) {
      if (capture) turnReviews?.discard(capture);
      throw error;
    }
  });

  handleIpc('claude:abort', (_ev, sessionId: string) => {
    cancelPendingLaunch(sessionId);
    abortClaudeRun(sessionId);
  });
}

function showAndFocusMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  mainWindow.setOpacity(1);
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

async function triggerGlobalRegionSnip(): Promise<void> {
  // Capture origin session & private status BEFORE snipping starts so global hotkey respects private isolation
  const originCtx = { ...activeSessionContext };
  const targetDir =
    originCtx.ephemeral && originCtx.sessionId
      ? getPrivateSessionMediaDir(originCtx.sessionId)
      : undefined;
  const item = await captureRegionSnip(mainWindow, targetDir);
  if (item) {
    showAndFocusMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('app:mainAction', {
        kind: 'attach_image',
        item,
        targetSessionId: originCtx.sessionId || undefined,
        isPrivate: originCtx.ephemeral,
      });
    }
  }
}

function syncGlobalShortcuts(): void {
  if (isAutomatedRun) return;
  try {
    globalShortcut.unregisterAll();
  } catch {
    // ignore
  }
  if (currentSettings?.enableGlobalShortcuts === false) {
    return;
  }
  try {
    globalShortcut.register('CommandOrControl+Shift+Space', () => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        createMainWindow();
        return;
      }
      if (mainWindow.isMinimized() || !mainWindow.isVisible()) {
        showAndFocusMainWindow();
      } else if (mainWindow.isFocused()) {
        if (currentSettings.minimizeToTray !== false) {
          mainWindow.hide();
        } else {
          mainWindow.minimize();
        }
      } else {
        showAndFocusMainWindow();
      }
    });
  } catch {
    // ignore shortcut conflict
  }

  try {
    globalShortcut.register('CommandOrControl+Shift+A', () => {
      void triggerGlobalRegionSnip();
    });
  } catch {
    // ignore shortcut conflict
  }
}

function createSystemTray(): void {
  if (isAutomatedRun || tray) return;
  try {
    const icon = nativeImage.createFromPath(getAppIconPath());
    tray = new Tray(icon.isEmpty() ? getAppIconPath() : icon);
    tray.setToolTip('Claude Code Desktop · Ctrl+Shift+Space 呼出 · Ctrl+Shift+A 截屏');

    const menu = Menu.buildFromTemplate([
      {
        label: '显示主窗口 (Ctrl+Shift+Space)',
        click: () => showAndFocusMainWindow(),
      },
      {
        label: '区域框选截屏 (Ctrl+Shift+A)',
        click: () => void triggerGlobalRegionSnip(),
      },
      {
        label: '新建会话',
        click: () => {
          showAndFocusMainWindow();
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('app:mainAction', { kind: 'new_session' });
          }
        },
      },
      {
        label: '紧急停止全部任务并冻结队列',
        click: () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('app:mainAction', { kind: 'emergency_stop_all' });
          }
          cancelAllPendingLaunches();
          abortAllRuns();
        },
      },
      { type: 'separator' },
      {
        label: '退出 Claude Code',
        click: () => {
          app.quit();
        },
      },
    ]);
    tray.setContextMenu(menu);
    tray.on('click', () => showAndFocusMainWindow());
    tray.on('double-click', () => showAndFocusMainWindow());
  } catch {
    // ignore tray initialization failure
  }
}

app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) return;
  turnReviews = new TurnReviews(app.getPath('userData'), safeStorage);
  if (process.argv.includes('--smoke-test') && process.argv.includes('--review-smoke')) {
    reviewSmoke = await prepareReviewSmoke(safeStorage);
    turnReviews = reviewSmoke.reviews;
  }
  if (!isAutomatedRun) {
    setSessionsCommittedHandler(snapshot => turnReviews?.archive.sync(snapshot));
    const maintainReviews = () => {
      if (quitPending || isQuitting || !turnReviews) return;
      void turnReviews.archive.prune();
      void turnReviews.cleanupBackups(true).catch(() => { /* retry next maintenance pass */ });
    };
    maintainReviews();
    setInterval(maintainReviews, 24 * 60 * 60 * 1000).unref();
  }
  currentSettings = loadSettings();
  if (!isAutomatedRun) {
    autoPruneOldTempCaptures(3);
    // Clean up any orphaned private session temp media from a prior crash
    cleanupPrivateMediaPath();
  }
  setSaveErrorHandler((msg) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('app:mainAction', { kind: 'save_error', message: msg || '' });
    }
  });
  registerIpcHandlers();
  createMainWindow();
  createSystemTray();
  syncGlobalShortcuts();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    } else {
      showAndFocusMainWindow();
    }
  });
});

function requestFinalSnapshot(win: BrowserWindow): Promise<Session[] | null> {
  const token = ++snapshotToken;
  const sender = win.webContents;
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      ipcMain.removeListener('sessions:final', receive);
    };
    const receive = (ev: Electron.IpcMainEvent, id: number, snapshot: Session[] | null) => {
      if (ev.sender !== sender || id !== token || !isTrustedIpcSender(ev)) return;
      cleanup();
      if (snapshot === null || Array.isArray(snapshot)) resolve(snapshot);
      else reject(new Error('未能读取最后的会话状态。'));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('窗口没有响应，尚未确认最新草稿。'));
    }, 5000);
    ipcMain.on('sessions:final', receive);
    try {
      sender.send('sessions:requestFinal', token);
    } catch (err) {
      cleanup();
      reject(err);
    }
  });
}

// Keep the renderer alive until the final snapshot and the existing write queue are durable.
async function finishAndQuit(): Promise<void> {
  if (quitPending || isQuitting) return;
  quitPending = true;
  cancelAllPendingLaunches();
  const win = mainWindow;
  const wasVisible = Boolean(win && !win.isDestroyed() && win.isVisible());
  try {
    await turnReviews?.settle();
    for (;;) {
      let snapFailure: string | null = null;
      if (win && !win.isDestroyed() && !win.webContents.isLoadingMainFrame()) {
        try {
          win.setEnabled(false);
          const final = await requestFinalSnapshot(win);
          if (final) {
            saveSessions(final);
          }
        } catch (err) {
          snapFailure = err instanceof Error ? err.message : String(err);
        }
      }
      let flushFailure: string | null = null;
      try {
        flushFailure = await flushPendingSessions();
      } catch (err) {
        flushFailure = err instanceof Error ? err.message : String(err);
      }
      const failure = flushFailure || snapFailure;
      if (!failure) break;
      const { response } = await dialog.showMessageBox({
        type: 'error', title: '会话保存失败',
        message: '最新会话或草稿可能尚未保存。', detail: failure,
        buttons: ['重试保存', '取消退出', '放弃未保存内容并退出'],
        defaultId: 0, cancelId: 1, noLink: true,
      });
      if (response === 2) break;
      if (response !== 0) return;
    }
    isQuitting = true;
    app.quit();
  } finally {
    quitPending = false;
    if (!isQuitting && win && !win.isDestroyed()) {
      win.setEnabled(true);
      if (wasVisible) {
        win.setOpacity(1);
        win.show();
        win.focus();
      }
    }
  }
}

app.on('before-quit', (ev) => {
  if (!hasSingleInstanceLock || isAutomatedRun) return;
  if (!isQuitting) {
    ev.preventDefault();
    void finishAndQuit();
    return;
  }
  if (tray) {
    try {
      tray.destroy();
    } catch {
      // ignore
    }
    tray = null;
  }
  destroyWarmSnipperOverlays();
  flushPendingSessionsSync();
  abortAllRunsSync();
  cleanupPrivateMediaPath();
});

app.on('will-quit', () => {
  try {
    globalShortcut.unregisterAll();
  } catch {
    // ignore
  }
});

app.on('window-all-closed', () => {
  if (isSnippingActive() || isQuitting || quitPending) return;
  if (!isAutomatedRun && !isQuitting && currentSettings?.minimizeToTray !== false) return;
  destroyWarmSnipperOverlays();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
