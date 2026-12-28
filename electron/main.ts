import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  screen,
  shell,
  Tray,
} from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AppSettings,
  AttachmentItem,
  ClaudeStreamEvent,
  SendMessageParams,
  Session,
} from '../src/types';
import {
  abortAllRuns,
  abortClaudeRun,
  detectClaudeBinary,
  startClaudeRun,
} from './claudeBridge';
import {
  autoPruneOldTempCaptures,
  cleanupUnusedMediaCache,
  flushPendingSessions,
  getStorageStats,
  loadSessions,
  loadSettings,
  loadWindowState,
  saveSessions,
  saveSettings,
  saveWindowState,
  setSaveErrorHandler,
} from './store';
import { exportDocxFile, exportPdfFile } from './docExport';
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
      fs.rmSync(target, { recursive: true, force: true });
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
  return displays.some((d) => {
    const area = d.workArea;
    const overlapX = Math.min(x + width, area.x + area.width) - Math.max(x, area.x);
    const overlapY = Math.min(y + height, area.y + area.height) - Math.max(y, area.y);
    return overlapX >= 120 && overlapY >= 80;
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
      sandbox: false,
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
          console.log('SMOKE_TEST_RESULT=' + JSON.stringify(result));
          const ok =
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

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url);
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
  const cleaned = raw
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || `会话记录-${Date.now()}`;
}

function registerIpcHandlers(): void {
  ipcMain.handle('app:getInfo', () => {
    currentSettings = loadSettings();
    const binary = detectClaudeBinary(currentSettings.claudePath);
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
            ],
          },
        ]
      : loadSessions();
    return {
      defaultCwd: os.homedir(),
      binary,
      settings: currentSettings,
      sessions,
      alwaysOnTop: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isAlwaysOnTop()),
    };
  });

  ipcMain.handle('claude:detectBinary', (_ev, customPath?: string) => {
    return detectClaudeBinary(customPath, true);
  });

  ipcMain.handle('settings:save', (_ev, settings: AppSettings) => {
    currentSettings = saveSettings(settings);
    updateWindowOverlayTheme(currentSettings.theme);
    return currentSettings;
  });

  ipcMain.handle('sessions:save', (_ev, sessions: Session[]) => {
    if (isAutomatedRun || quitPending || isQuitting) return;
    saveSessions(sessions);
  });

  ipcMain.handle('dialog:pickFolder', async (_ev, defaultPath?: string) => {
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

  ipcMain.handle('dialog:pickFiles', async () => {
    if (!mainWindow) return [];
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择文件或图片',
      properties: ['openFile', 'multiSelections'],
    });
    if (res.canceled || res.filePaths.length === 0) return [];
    return res.filePaths;
  });

  ipcMain.handle('attachments:inspectPaths', (_ev, filePaths: string[]) => {
    const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico']);
    const results: AttachmentItem[] = [];

    for (const rawPath of filePaths || []) {
      const target = (rawPath || '').trim();
      if (!target || !fs.existsSync(target)) continue;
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
    (_ev, ctx: { sessionId?: string; ephemeral?: boolean }) => {
      activeSessionContext = {
        sessionId: typeof ctx?.sessionId === 'string' ? ctx.sessionId : '',
        ephemeral: Boolean(ctx?.ephemeral),
      };
    }
  );

  ipcMain.handle(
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

  ipcMain.handle(
    'attachments:captureScreen',
    async (_ev, _hideWindow?: boolean, ephemeralSessionId?: string) => {
      // Write private screenshots directly into isolated temp dir (never touch pasted-images/)
      const targetDir = ephemeralSessionId
        ? getPrivateSessionMediaDir(ephemeralSessionId)
        : undefined;
      return captureRegionSnip(mainWindow, targetDir);
    }
  );

  ipcMain.handle('attachments:cleanupPrivateMedia', (_ev, sessionId?: string) => {
    cleanupPrivateMediaPath(sessionId);
  });

  ipcMain.handle('attachments:readImageDataUrl', (_ev, imagePath: string) => {
    try {
      const target = (imagePath || '').trim();
      if (!target || !fs.existsSync(target) || !fs.statSync(target).isFile()) return null;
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
    '.exe', '.msi', '.bat', '.cmd', '.ps1', '.psm1', '.vbs', '.vbe',
    '.js', '.jse', '.wsf', '.wsh', '.scr', '.com', '.pif', '.hta',
    '.lnk', '.url', '.reg', '.cpl', '.msc', '.jar',
  ]);
  const isUncPath = (p: string) => /^(\\\\|\/\/)/.test(p.trim());

  ipcMain.handle('shell:resolveRealPaths', (_ev, paths: string[]) => {
    const out: Record<string, string> = {};
    for (const raw of paths || []) {
      const trimmed = (raw || '').trim();
      if (!trimmed || isUncPath(trimmed)) continue;
      try {
        out[trimmed] = fs.realpathSync.native(trimmed);
      } catch {
        out[trimmed] = path.resolve(trimmed);
      }
    }
    return out;
  });

  ipcMain.handle('shell:openPath', async (_ev, targetPath: string) => {
    const raw = (targetPath || '').trim();
    if (!raw || isUncPath(raw)) return;
    const normalized = path.normalize(raw);
    if (!fs.existsSync(normalized)) return;
    const ext = path.extname(normalized).toLowerCase();
    // Never execute scripts, shortcuts, or binaries from chat clicks — reveal in Explorer instead
    if (DANGEROUS_OPEN_EXTS.has(ext)) {
      shell.showItemInFolder(normalized);
      return;
    }
    await shell.openPath(normalized);
  });

  ipcMain.handle('shell:showItemInFolder', (_ev, targetPath: string) => {
    const raw = (targetPath || '').trim();
    if (!raw || isUncPath(raw)) return;
    const normalized = path.normalize(raw);
    if (fs.existsSync(normalized)) {
      shell.showItemInFolder(normalized);
    } else {
      const parent = path.dirname(normalized);
      if (fs.existsSync(parent)) {
        void shell.openPath(parent);
      }
    }
  });

  ipcMain.handle('shell:openFolder', async (_ev, folderPath: string) => {
    if (folderPath && fs.existsSync(folderPath)) {
      await shell.openPath(path.normalize(folderPath));
    }
  });

  ipcMain.handle('shell:openExternal', async (_ev, url: string) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      await shell.openExternal(url);
    }
  });

  ipcMain.handle('window:getAlwaysOnTop', () => {
    return Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isAlwaysOnTop());
  });

  ipcMain.handle('window:toggleAlwaysOnTop', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    const next = !mainWindow.isAlwaysOnTop();
    mainWindow.setAlwaysOnTop(next, 'floating');
    return next;
  });

  ipcMain.handle(
    'session:exportMarkdown',
    async (_ev, payload: { title: string; markdown: string }) => {
      if (!mainWindow) return { ok: false };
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

      fs.writeFileSync(res.filePath, payload.markdown, 'utf-8');
      return { ok: true, path: res.filePath };
    }
  );

  ipcMain.handle(
    'reply:exportDocx',
    async (_ev, payload: { title: string; markdown: string }) => {
      const res = await exportDocxFile(payload.title || 'AI 回复导出', payload.markdown);
      if (res.ok && res.path) {
        shell.showItemInFolder(res.path);
      }
      return { ok: res.ok, path: res.path, error: res.ok ? undefined : res.message };
    }
  );

  ipcMain.handle(
    'reply:exportPdf',
    async (_ev, payload: { title: string; markdown: string }) => {
      const res = await exportPdfFile(payload.title || 'AI 回复导出', payload.markdown);
      if (res.ok && res.path) {
        shell.showItemInFolder(res.path);
      }
      return { ok: res.ok, path: res.path, error: res.ok ? undefined : res.message };
    }
  );

  ipcMain.handle('storage:getStats', () => {
    return getStorageStats();
  });

  ipcMain.handle('storage:cleanupCache', (_ev, extraReferencedPaths?: string[]) => {
    return cleanupUnusedMediaCache(undefined, extraReferencedPaths);
  });

  ipcMain.handle('claude:sendMessage', (_ev, params: SendMessageParams) => {
    if (quitPending || isQuitting) return { ok: false, error: '正在保存并退出，未启动任务。' };
    const binary = detectClaudeBinary(currentSettings.claudePath);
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
    return startClaudeRun(mergedParams, binary.path, (event: ClaudeStreamEvent) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('claude:event', event);
      }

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
                : (latestResultText || event.failureReason || '点击返回窗口查看完整执行结果').slice(0, 110),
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
    });
  });

  ipcMain.handle('claude:abort', (_ev, sessionId: string) => {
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

app.whenReady().then(() => {
  if (!hasSingleInstanceLock) return;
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

  if (!isAutomatedRun) {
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
      if (ev.sender !== sender || id !== token) return;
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
  const win = mainWindow;
  try {
    for (;;) {
      let failure: string | null;
      try {
        if (win && !win.isDestroyed() && !win.webContents.isLoadingMainFrame()) {
          win.setEnabled(false);
          const final = await requestFinalSnapshot(win);
          if (final) saveSessions(final);
        }
        failure = await flushPendingSessions();
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
      }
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
      win.show();
      win.focus();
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
  abortAllRuns();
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
