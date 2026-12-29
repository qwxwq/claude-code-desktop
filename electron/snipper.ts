import {
  app,
  BrowserWindow,
  desktopCapturer,
  ipcMain,
  nativeImage,
  screen,
  type Display,
} from 'electron';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AttachmentItem } from '../src/types';
import type { SnipConfirmPayload } from './snipperPreload';

interface WarmOverlayEntry {
  display: Display;
  win: BrowserWindow;
  ready: Promise<void>;
}

let snipInProgress = false;
let overlaysDirty = false;
let warmOverlays = new Map<string, WarmOverlayEntry>();
let displayListenersRegistered = false;
let warmInFlight: Promise<void> | null = null;

export function isSnippingActive(): boolean {
  return snipInProgress;
}

function getFastCapPath(): string {
  const baseDir = app.isPackaged
    ? path.join(process.resourcesPath, 'app.asar.unpacked', 'assets')
    : path.join(__dirname, '../assets');
  return path.join(baseDir, 'fastcap.exe');
}

function buildSnipperHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'self' 'unsafe-inline' data: blob:;" />
<title>区域截屏</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; -webkit-user-select: none; }
  html, body {
    width: 100vw;
    height: 100vh;
    overflow: hidden;
    background: transparent;
    cursor: crosshair;
    font-family: 'Segoe UI', 'Microsoft YaHei UI', system-ui, sans-serif;
  }
  canvas {
    position: fixed;
    inset: 0;
    width: 100vw;
    height: 100vh;
    display: block;
    background: transparent;
  }
  .top-tip {
    position: fixed;
    top: 20px;
    left: 50%;
    transform: translateX(-50%);
    padding: 7px 16px;
    border-radius: 999px;
    background: rgba(24, 22, 20, 0.9);
    border: 1px solid rgba(224, 138, 109, 0.45);
    color: #F4F0E8;
    font-size: 13px;
    letter-spacing: 0.01em;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.42);
    pointer-events: none;
    z-index: 20;
    white-space: nowrap;
  }
  .top-tip kbd {
    display: inline-block;
    padding: 1px 6px;
    margin: 0 2px;
    border-radius: 5px;
    background: rgba(255, 255, 255, 0.12);
    color: #F3A683;
    font-family: Consolas, monospace;
    font-size: 11.5px;
  }
  .size-badge {
    position: fixed;
    display: none;
    padding: 3px 9px;
    border-radius: 6px;
    background: rgba(22, 20, 18, 0.92);
    border: 1px solid rgba(224, 138, 109, 0.55);
    color: #FAF7F2;
    font-family: Consolas, monospace;
    font-size: 12px;
    pointer-events: none;
    z-index: 25;
    white-space: nowrap;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35);
  }
  .action-bar {
    position: fixed;
    display: none;
    align-items: center;
    gap: 6px;
    padding: 5px 7px;
    border-radius: 10px;
    background: rgba(26, 24, 22, 0.96);
    border: 1px solid rgba(255, 255, 255, 0.15);
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.48);
    z-index: 30;
  }
  .act-btn {
    height: 30px;
    padding: 0 12px;
    border-radius: 7px;
    border: 1px solid transparent;
    background: transparent;
    color: #ECE9E2;
    font-size: 12.5px;
    font-weight: 500;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    transition: background 0.12s ease;
  }
  .act-btn:hover {
    background: rgba(255, 255, 255, 0.1);
  }
  .act-btn.confirm {
    background: #D97757;
    color: #FAF9F6;
  }
  .act-btn.confirm:hover {
    background: #E58768;
  }
  .act-btn.cancel:hover {
    color: #F08A80;
    background: rgba(224, 112, 104, 0.16);
  }
</style>
</head>
<body>
  <canvas id="stage"></canvas>
  <div id="topTip" class="top-tip">
    按住鼠标左键拖拽长方形框选截屏区域 · 松开后可微调位置与大小 · <kbd>Enter</kbd> 确认 · <kbd>ESC</kbd> / 右键取消
  </div>
  <div id="sizeBadge" class="size-badge"></div>
  <div id="actionBar" class="action-bar">
    <button id="btnCancel" class="act-btn cancel" type="button">✕ 取消</button>
    <button id="btnReset" class="act-btn" type="button">↺ 重选</button>
    <button id="btnConfirm" class="act-btn confirm" type="button">✓ 确认截屏</button>
  </div>

<script>
(() => {
  const params = new URLSearchParams(window.location.search);
  let displayId = params.get('displayId') || '';
  let scaleFactor = Number(params.get('scale')) || window.devicePixelRatio || 1;

  const canvas = document.getElementById('stage');
  const ctx = canvas.getContext('2d');
  const topTip = document.getElementById('topTip');
  const sizeBadge = document.getElementById('sizeBadge');
  const actionBar = document.getElementById('actionBar');
  const btnConfirm = document.getElementById('btnConfirm');
  const btnReset = document.getElementById('btnReset');
  const btnCancel = document.getElementById('btnCancel');

  let rect = null; // { x, y, w, h } in CSS px
  let mode = 'idle'; // 'idle' | 'drawing' | 'moving' | 'resizing'
  let resizeHandle = '';
  let startX = 0;
  let startY = 0;
  let originRect = null;

  const HANDLE_SIZE = 9;
  const HIT_PAD = 8;

  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

  function resizeCanvas() {
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(window.innerWidth * dpr);
    canvas.height = Math.round(window.innerHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function getHandles(r) {
    const x1 = r.x;
    const x2 = r.x + r.w;
    const xm = r.x + r.w / 2;
    const y1 = r.y;
    const y2 = r.y + r.h;
    const ym = r.y + r.h / 2;
    return [
      { id: 'nw', x: x1, y: y1, cursor: 'nwse-resize' },
      { id: 'n',  x: xm, y: y1, cursor: 'ns-resize' },
      { id: 'ne', x: x2, y: y1, cursor: 'nesw-resize' },
      { id: 'e',  x: x2, y: ym, cursor: 'ew-resize' },
      { id: 'se', x: x2, y: y2, cursor: 'nwse-resize' },
      { id: 's',  x: xm, y: y2, cursor: 'ns-resize' },
      { id: 'sw', x: x1, y: y2, cursor: 'nesw-resize' },
      { id: 'w',  x: x1, y: ym, cursor: 'ew-resize' },
    ];
  }

  function hitTest(mx, my) {
    if (!rect || rect.w < 4 || rect.h < 4) return { kind: 'none', cursor: 'crosshair' };
    const handles = getHandles(rect);
    for (const h of handles) {
      if (Math.abs(mx - h.x) <= HIT_PAD && Math.abs(my - h.y) <= HIT_PAD) {
        return { kind: 'handle', id: h.id, cursor: h.cursor };
      }
    }
    if (mx >= rect.x && mx <= rect.x + rect.w && my >= rect.y && my <= rect.y + rect.h) {
      return { kind: 'inside', cursor: 'move' };
    }
    return { kind: 'outside', cursor: 'crosshair' };
  }

  function render() {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    ctx.clearRect(0, 0, vw, vh);

    // Translucent dark veil over live desktop
    ctx.fillStyle = 'rgba(10, 9, 8, 0.44)';
    ctx.fillRect(0, 0, vw, vh);

    if (rect && rect.w >= 3 && rect.h >= 3) {
      // Punch crystal-clear window to live desktop underneath.
      // Fill with 1/255 alpha (0.004) so Windows transparent hit-testing stays solid inside the box!
      ctx.clearRect(rect.x, rect.y, rect.w, rect.h);
      ctx.fillStyle = 'rgba(0, 0, 0, 0.004)';
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h);

      // Inner bright hairline + outer terracotta selection border
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
      ctx.lineWidth = 1;
      ctx.strokeRect(rect.x + 1.5, rect.y + 1.5, Math.max(0, rect.w - 3), Math.max(0, rect.h - 3));

      ctx.strokeStyle = '#E08A6D';
      ctx.lineWidth = 2;
      ctx.strokeRect(rect.x, rect.y, rect.w, rect.h);

      // 8 resize handles
      const handles = getHandles(rect);
      for (const h of handles) {
        ctx.fillStyle = '#FAF9F6';
        ctx.strokeStyle = '#C86442';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.rect(h.x - HANDLE_SIZE / 2, h.y - HANDLE_SIZE / 2, HANDLE_SIZE, HANDLE_SIZE);
        ctx.fill();
        ctx.stroke();
      }

      // Live physical pixel size badge
      const physW = Math.round(rect.w * scaleFactor);
      const physH = Math.round(rect.h * scaleFactor);
      sizeBadge.textContent = physW + ' × ' + physH + ' px';
      sizeBadge.style.display = 'block';
      const badgeTop = rect.y >= 34 ? rect.y - 30 : rect.y + 8;
      const badgeLeft = clamp(rect.x, 8, vw - 130);
      sizeBadge.style.left = badgeLeft + 'px';
      sizeBadge.style.top = badgeTop + 'px';

      if (mode === 'idle') {
        actionBar.style.display = 'inline-flex';
        const barW = actionBar.offsetWidth || 250;
        const barH = actionBar.offsetHeight || 42;
        const left = clamp(rect.x + rect.w - barW, 10, vw - barW - 10);
        let top = rect.y + rect.h + 10;
        if (top + barH > vh - 10) {
          top = rect.y - barH - 10;
        }
        if (top < 10) {
          top = rect.y + rect.h - barH - 10;
        }
        actionBar.style.left = left + 'px';
        actionBar.style.top = top + 'px';
      } else {
        actionBar.style.display = 'none';
      }
      topTip.style.display = 'none';
    } else {
      sizeBadge.style.display = 'none';
      actionBar.style.display = 'none';
      topTip.style.display = 'block';
    }
  }

  function resetState() {
    rect = null;
    mode = 'idle';
    resizeHandle = '';
    originRect = null;
    document.body.style.cursor = 'crosshair';
    resizeCanvas();
    render();
  }

  function doConfirm() {
    if (!rect || rect.w < 4 || rect.h < 4) return;
    window.snipAPI.confirm({
      displayId,
      x: rect.x,
      y: rect.y,
      width: rect.w,
      height: rect.h,
      viewWidth: window.innerWidth,
      viewHeight: window.innerHeight,
    });
  }

  function doCancel() {
    window.snipAPI.cancel();
  }

  canvas.addEventListener('mousedown', (e) => {
    if (e.button === 2) {
      e.preventDefault();
      doCancel();
      return;
    }
    if (e.button !== 0) return;

    const mx = e.clientX;
    const my = e.clientY;
    const hit = hitTest(mx, my);

    if (hit.kind === 'handle' && rect) {
      mode = 'resizing';
      resizeHandle = hit.id;
      startX = mx;
      startY = my;
      originRect = { ...rect };
    } else if (hit.kind === 'inside' && rect) {
      mode = 'moving';
      startX = mx;
      startY = my;
      originRect = { ...rect };
    } else {
      mode = 'drawing';
      startX = mx;
      startY = my;
      rect = { x: mx, y: my, w: 0, h: 0 };
    }
    render();
  });

  window.addEventListener('mousemove', (e) => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const mx = clamp(e.clientX, 0, vw);
    const my = clamp(e.clientY, 0, vh);

    if (mode === 'drawing') {
      rect = {
        x: Math.min(startX, mx),
        y: Math.min(startY, my),
        w: Math.abs(mx - startX),
        h: Math.abs(my - startY),
      };
      render();
      return;
    }

    if (mode === 'moving' && originRect) {
      const dx = mx - startX;
      const dy = my - startY;
      rect = {
        x: clamp(originRect.x + dx, 0, vw - originRect.w),
        y: clamp(originRect.y + dy, 0, vh - originRect.h),
        w: originRect.w,
        h: originRect.h,
      };
      render();
      return;
    }

    if (mode === 'resizing' && originRect) {
      let x1 = originRect.x;
      let y1 = originRect.y;
      let x2 = originRect.x + originRect.w;
      let y2 = originRect.y + originRect.h;

      if (resizeHandle.includes('w')) x1 = mx;
      if (resizeHandle.includes('e')) x2 = mx;
      if (resizeHandle.includes('n')) y1 = my;
      if (resizeHandle.includes('s')) y2 = my;

      rect = {
        x: Math.min(x1, x2),
        y: Math.min(y1, y2),
        w: Math.max(8, Math.abs(x2 - x1)),
        h: Math.max(8, Math.abs(y2 - y1)),
      };
      render();
      return;
    }

    const hit = hitTest(mx, my);
    document.body.style.cursor = hit.cursor;
  });

  window.addEventListener('mouseup', (e) => {
    if (e.button !== 0 || mode === 'idle') return;
    mode = 'idle';
    if (rect && (rect.w < 6 || rect.h < 6)) {
      rect = null;
    }
    render();
  });

  canvas.addEventListener('dblclick', (e) => {
    const hit = hitTest(e.clientX, e.clientY);
    if (hit.kind === 'inside') {
      doConfirm();
    }
  });

  window.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    doCancel();
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      doCancel();
    } else if (e.key === 'Enter' && rect && rect.w >= 4 && rect.h >= 4) {
      e.preventDefault();
      doConfirm();
    }
  });

  btnConfirm.addEventListener('click', (e) => {
    e.stopPropagation();
    doConfirm();
  });
  btnReset.addEventListener('click', (e) => {
    e.stopPropagation();
    resetState();
  });
  btnCancel.addEventListener('click', (e) => {
    e.stopPropagation();
    doCancel();
  });

  window.addEventListener('resize', () => {
    resizeCanvas();
    render();
  });

  window.snipAPI.onActivate((meta) => {
    if (meta && meta.displayId) displayId = meta.displayId;
    if (meta && meta.scaleFactor) scaleFactor = meta.scaleFactor;
    resetState();
  });

  resetState();
})();
</script>
</body>
</html>`;
}

function ensureSnipperHtmlFile(): string {
  const dir = path.join(app.getPath('userData'), 'claude-code-desktop');
  fs.mkdirSync(dir, { recursive: true });
  const htmlPath = path.join(dir, 'snipper-overlay.html');
  fs.writeFileSync(htmlPath, buildSnipperHtml(), 'utf-8');
  return htmlPath;
}

export function destroyWarmSnipperOverlays(): void {
  for (const [, entry] of warmOverlays) {
    if (!entry.win.isDestroyed()) {
      entry.win.removeAllListeners();
      entry.win.destroy();
    }
  }
  warmOverlays.clear();
  warmInFlight = null;
}

function registerDisplayListenersOnce(): void {
  if (displayListenersRegistered) return;
  displayListenersRegistered = true;
  const invalidate = () => {
    if (snipInProgress) {
      overlaysDirty = true;
      return;
    }
    overlaysDirty = false;
    destroyWarmSnipperOverlays();
    void prewarmSnipper();
  };
  screen.on('display-added', invalidate);
  screen.on('display-removed', invalidate);
  screen.on('display-metrics-changed', invalidate);
}

function sameDisplayMetrics(a: Display, b: Display): boolean {
  return (
    a.scaleFactor === b.scaleFactor &&
    a.bounds.x === b.bounds.x &&
    a.bounds.y === b.bounds.y &&
    a.bounds.width === b.bounds.width &&
    a.bounds.height === b.bounds.height
  );
}

export async function prewarmSnipper(): Promise<void> {
  registerDisplayListenersOnce();
  const displays = screen.getAllDisplays();
  const allWarmAndValid =
    !overlaysDirty &&
    warmOverlays.size === displays.length &&
    displays.every((d) => {
      const e = warmOverlays.get(String(d.id));
      return Boolean(e && !e.win.isDestroyed() && sameDisplayMetrics(e.display, d));
    });
  if (allWarmAndValid) {
    await Promise.all([...warmOverlays.values()].map((e) => e.ready));
    return;
  }

  if (warmInFlight) {
    await warmInFlight;
    return;
  }

  warmInFlight = (async () => {
    overlaysDirty = false;
    destroyWarmSnipperOverlays();
    const htmlPath = ensureSnipperHtmlFile();
    const preloadPath = path.join(__dirname, 'snipper-preload.cjs');

    const readyPromises: Promise<void>[] = [];
    for (const d of displays) {
      const idStr = String(d.id);
      const ov = new BrowserWindow({
        x: d.bounds.x,
        y: d.bounds.y,
        width: d.bounds.width,
        height: d.bounds.height,
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        closable: false,
        fullscreenable: false,
        skipTaskbar: true,
        hasShadow: false,
        show: false,
        alwaysOnTop: true,
        enableLargerThanScreen: true,
        webPreferences: {
          preload: preloadPath,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });
      ov.on('close', (ev) => {
        ev.preventDefault();
        if (snipInProgress) {
          ipcMain.emit('snip:cancel');
        }
      });
      ov.setAlwaysOnTop(true, 'screen-saver');
      ov.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      ov.setBounds(d.bounds);

      const ready = ov
        .loadFile(htmlPath, {
          query: { displayId: idStr, scale: String(d.scaleFactor || 1) },
        })
        .catch(() => {});

      warmOverlays.set(idStr, { display: d, win: ov, ready });
      readyPromises.push(ready);
    }

    await Promise.all(readyPromises);
  })();

  try {
    await warmInFlight;
  } finally {
    warmInFlight = null;
  }
}

function captureRectWithFastCap(
  x: number,
  y: number,
  width: number,
  height: number,
  outPath: string
): Promise<boolean> {
  const exePath = getFastCapPath();
  if (!fs.existsSync(exePath)) return Promise.resolve(false);

  return new Promise((resolve) => {
    execFile(
      exePath,
      [String(x), String(y), String(width), String(height), outPath],
      { windowsHide: true, timeout: 6000 },
      (err) => {
        resolve(!err && fs.existsSync(outPath) && fs.statSync(outPath).size > 0);
      }
    );
  });
}

async function captureRectWithFallback(
  display: Display,
  payload: SnipConfirmPayload,
  outPath: string
): Promise<boolean> {
  try {
    const pw = Math.round(display.size.width * (display.scaleFactor || 1));
    const ph = Math.round(display.size.height * (display.scaleFactor || 1));
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: pw, height: ph },
    });
    const allDisplays = screen.getAllDisplays();
    const dispIdx = allDisplays.findIndex((d) => d.id === display.id);
    const matched =
      sources.find((s) => s.display_id === String(display.id)) ||
      (dispIdx >= 0 ? sources[dispIdx] : undefined) ||
      sources[0];
    if (!matched || matched.thumbnail.isEmpty()) return false;

    const imgSize = matched.thumbnail.getSize();
    const scaleX = imgSize.width / payload.viewWidth;
    const scaleY = imgSize.height / payload.viewHeight;
    const x = Math.max(0, Math.min(imgSize.width - 1, Math.round(payload.x * scaleX)));
    const y = Math.max(0, Math.min(imgSize.height - 1, Math.round(payload.y * scaleY)));
    const width = Math.max(1, Math.min(imgSize.width - x, Math.round(payload.width * scaleX)));
    const height = Math.max(1, Math.min(imgSize.height - y, Math.round(payload.height * scaleY)));

    const cropped = matched.thumbnail.crop({ x, y, width, height });
    fs.writeFileSync(outPath, cropped.toPNG());
    return fs.existsSync(outPath);
  } catch {
    return false;
  }
}

export async function captureRegionSnip(
  mainWindow: BrowserWindow | null,
  customSaveDir?: string
): Promise<AttachmentItem | null> {
  if (snipInProgress) return null;
  snipInProgress = true;

  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  const wasVisible = Boolean(win && win.isVisible());
  const wasMinimized = Boolean(win && win.isMinimized());

  const restoreMainWindow = () => {
    if (win && !win.isDestroyed() && wasVisible) {
      win.setOpacity(1);
      if (wasMinimized) {
        win.restore();
      }
      win.show();
      win.focus();
    }
  };

  const hideAllOverlays = () => {
    for (const [, entry] of warmOverlays) {
      if (!entry.win.isDestroyed()) {
        entry.win.hide();
      }
    }
  };

  try {
    // 1. Ensure pre-warmed transparent overlays are ready (0ms once prewarmed!)
    await prewarmSnipper();
    if (warmOverlays.size === 0) {
      snipInProgress = false;
      return null;
    }

    // 2. Instantly hide Agent window (no 230ms sleep needed!)
    if (win && wasVisible) {
      win.setOpacity(0);
      win.hide();
    }

    // 3. Immediately activate & show warm transparent overlays (~15ms!)
    const cursorDisplay = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const cursorDisplayId = String(cursorDisplay.id);

    for (const [idStr, entry] of warmOverlays) {
      if (entry.win.isDestroyed()) continue;
      entry.win.setBounds(entry.display.bounds);
      entry.win.setAlwaysOnTop(true, 'screen-saver');
      entry.win.webContents.send('snip:activate', {
        displayId: idStr,
        scaleFactor: entry.display.scaleFactor || 1,
      });
      entry.win.show();
      // Re-apply bounds after show() so Windows mixed-DPI secondary monitors scale accurately
      entry.win.setBounds(entry.display.bounds);
      if (idStr === cursorDisplayId) {
        entry.win.focus();
      }
    }

    // 4. Wait for user rectangular confirmation, cancellation, or unexpected overlay loss
    const picked = await new Promise<SnipConfirmPayload | null>((resolve) => {
      let settled = false;
      const cleanups: Array<() => void> = [];
      const done = (payload: SnipConfirmPayload | null) => {
        if (settled) return;
        settled = true;
        ipcMain.removeListener('snip:confirm', onConfirm);
        ipcMain.removeListener('snip:cancel', onCancel);
        for (const fn of cleanups) fn();
        resolve(payload);
      };

      const onConfirm = (_ev: Electron.IpcMainEvent, payload: SnipConfirmPayload) => done(payload);
      const onCancel = () => done(null);
      const onUnexpectedLoss = () => {
        overlaysDirty = true;
        done(null);
      };

      ipcMain.on('snip:confirm', onConfirm);
      ipcMain.on('snip:cancel', onCancel);
      for (const [, entry] of warmOverlays) {
        if (entry.win.isDestroyed()) continue;
        const winRef = entry.win;
        const wcRef = winRef.webContents;
        winRef.once('closed', onUnexpectedLoss);
        wcRef.once('render-process-gone', onUnexpectedLoss);
        cleanups.push(() => {
          if (!winRef.isDestroyed()) {
            winRef.removeListener('closed', onUnexpectedLoss);
          }
          if (!wcRef.isDestroyed()) {
            wcRef.removeListener('render-process-gone', onUnexpectedLoss);
          }
        });
      }
    });

    // 5. Hide overlays immediately
    hideAllOverlays();

    if (!picked || picked.width < 4 || picked.height < 4 || picked.viewWidth <= 0 || picked.viewHeight <= 0) {
      restoreMainWindow();
      snipInProgress = false;
      return null;
    }

    const entry = warmOverlays.get(picked.displayId) || [...warmOverlays.values()][0];
    if (!entry) {
      restoreMainWindow();
      snipInProgress = false;
      return null;
    }

    // 6. Wait 2 frames (~40ms) for DWM to clear the hidden selection border before fast BitBlt crop
    await new Promise((r) => setTimeout(r, 40));

    const dipRect = {
      x: Math.round(entry.display.bounds.x + picked.x),
      y: Math.round(entry.display.bounds.y + picked.y),
      width: Math.max(1, Math.round(picked.width)),
      height: Math.max(1, Math.round(picked.height)),
    };
    const physRect = screen.dipToScreenRect(
      entry.win.isDestroyed() ? null : entry.win,
      dipRect
    );

    let dir: string;
    if (customSaveDir) {
      try {
        fs.mkdirSync(customSaveDir, { recursive: true });
        dir = customSaveDir;
      } catch {
        // Fail closed for private sessions: never fall back to normal pasted-images/
        restoreMainWindow();
        snipInProgress = false;
        return null;
      }
    } else {
      dir = path.join(app.getPath('userData'), 'claude-code-desktop', 'pasted-images');
      fs.mkdirSync(dir, { recursive: true });
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const rand = Math.random().toString(36).slice(2, 6);
    const fileName = `snip-${stamp}-${rand}.png`;
    const fullPath = path.join(dir, fileName);

    let ok = await captureRectWithFastCap(
      physRect.x,
      physRect.y,
      physRect.width,
      physRect.height,
      fullPath
    );
    if (!ok) {
      ok = await captureRectWithFallback(entry.display, picked, fullPath);
    }

    restoreMainWindow();
    snipInProgress = false;

    if (!ok || !fs.existsSync(fullPath)) {
      return null;
    }

    const stat = fs.statSync(fullPath);
    let thumbnailDataUrl: string | undefined;
    try {
      const img = nativeImage.createFromPath(fullPath);
      if (!img.isEmpty()) {
        const sz = img.getSize();
        const maxSide = 220;
        const resized =
          sz.width > maxSide || sz.height > maxSide
            ? img.resize(sz.width >= sz.height ? { width: maxSide } : { height: maxSide })
            : img;
        thumbnailDataUrl = `data:image/jpeg;base64,${resized.toJPEG(85).toString('base64')}`;
      }
    } catch {
      // fallback without thumbnail
    }

    const item: AttachmentItem = {
      id: `${Date.now()}-${rand}`,
      name: fileName,
      path: fullPath,
      kind: 'image',
      size: stat.size,
      thumbnailDataUrl,
    };
    return item;
  } catch {
    hideAllOverlays();
    restoreMainWindow();
    snipInProgress = false;
    return null;
  } finally {
    if (overlaysDirty && !snipInProgress) {
      destroyWarmSnipperOverlays();
      void prewarmSnipper();
    }
  }
}
