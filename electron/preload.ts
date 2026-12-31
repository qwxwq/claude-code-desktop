import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type {
  AppSettings,
  ClaudeStreamEvent,
  DesktopAPI,
  MainWindowAction,
  SendMessageParams,
  Session,
} from '../src/types';

const api: DesktopAPI = {
  getTurnReview: id => ipcRenderer.invoke('review:detail', id),
  getTurnDiff: (id, fileId) => ipcRenderer.invoke('review:diff', id, fileId),
  restoreTurnFiles: (id, fileIds, manualPath) => ipcRenderer.invoke('review:restore', id, fileIds, manualPath),
  savePrivateTurnCopy: (id, fileId) => ipcRenderer.invoke('review:savePrivateCopy', id, fileId),
  getRestoreStorage: () => ipcRenderer.invoke('review:storage'),
  cleanupRestoreBackups: token => ipcRenderer.invoke('review:cleanup', token),
  getAppInfo: () => ipcRenderer.invoke('app:getInfo'),
  detectBinary: (customPath?: string) => ipcRenderer.invoke('claude:detectBinary', customPath),
  saveSettings: (settings: AppSettings) => ipcRenderer.invoke('settings:save', settings),
  saveSessions: (sessions: Session[]) => ipcRenderer.invoke('sessions:save', sessions),
  onFinalSnapshot: (read) => {
    const reply = (_: Electron.IpcRendererEvent, token: number) => {
      ipcRenderer.send('sessions:final', token, read());
    };
    ipcRenderer.on('sessions:requestFinal', reply);
    return () => ipcRenderer.removeListener('sessions:requestFinal', reply);
  },
  pickFolder: (defaultPath?: string) => ipcRenderer.invoke('dialog:pickFolder', defaultPath),
  pickFiles: () => ipcRenderer.invoke('dialog:pickFiles'),
  getPathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch {
      return '';
    }
  },
  inspectPaths: (filePaths: string[]) => ipcRenderer.invoke('attachments:inspectPaths', filePaths),
  savePastedImage: (payload) => ipcRenderer.invoke('attachments:savePastedImage', payload),
  captureScreenAttachment: (hideWindow?: boolean, ephemeralSessionId?: string) =>
    ipcRenderer.invoke('attachments:captureScreen', hideWindow, ephemeralSessionId),
  cleanupPrivateSessionMedia: (sessionId?: string) =>
    ipcRenderer.invoke('attachments:cleanupPrivateMedia', sessionId),
  setActiveSessionContext: (ctx: { sessionId: string; ephemeral: boolean }) =>
    ipcRenderer.send('session:setActiveContext', ctx),
  readImageDataUrl: (imagePath: string) =>
    ipcRenderer.invoke('attachments:readImageDataUrl', imagePath),
  resolveRealPaths: (paths: string[]) =>
    ipcRenderer.invoke('shell:resolveRealPaths', paths),
  openPath: (targetPath: string, baseCwd?: string) =>
    ipcRenderer.invoke('shell:openPath', targetPath, baseCwd),
  showItemInFolder: (targetPath: string, baseCwd?: string) =>
    ipcRenderer.invoke('shell:showItemInFolder', targetPath, baseCwd),
  openFolderInExplorer: (folderPath: string) => ipcRenderer.invoke('shell:openFolder', folderPath),
  openExternal: (url: string) => ipcRenderer.invoke('shell:openExternal', url),
  getAlwaysOnTop: () => ipcRenderer.invoke('window:getAlwaysOnTop'),
  toggleAlwaysOnTop: () => ipcRenderer.invoke('window:toggleAlwaysOnTop'),
  exportSessionMarkdown: (payload: { title: string; markdown: string }) =>
    ipcRenderer.invoke('session:exportMarkdown', payload),
  exportReplyDocx: (payload: { title: string; markdown: string }) =>
    ipcRenderer.invoke('reply:exportDocx', payload),
  exportReplyPdf: (payload: { title: string; markdown: string }) =>
    ipcRenderer.invoke('reply:exportPdf', payload),
  getStorageStats: () => ipcRenderer.invoke('storage:getStats'),
  cleanupMediaCache: (extraReferencedPaths?: string[]) =>
    ipcRenderer.invoke('storage:cleanupCache', extraReferencedPaths),
  sendMessage: (params: SendMessageParams) => ipcRenderer.invoke('claude:sendMessage', params),
  abortSession: (sessionId: string) => ipcRenderer.invoke('claude:abort', sessionId),
  onClaudeEvent: (callback: (event: ClaudeStreamEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: ClaudeStreamEvent) => {
      callback(payload);
    };
    ipcRenderer.on('claude:event', listener);
    return () => {
      ipcRenderer.removeListener('claude:event', listener);
    };
  },
  onMainAction: (callback: (action: MainWindowAction) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: MainWindowAction) => {
      callback(payload);
    };
    ipcRenderer.on('app:mainAction', listener);
    return () => {
      ipcRenderer.removeListener('app:mainAction', listener);
    };
  },
};

contextBridge.exposeInMainWorld('desktopAPI', api);
