import { contextBridge, ipcRenderer } from 'electron';

export interface SnipActivateMeta {
  displayId: string;
  scaleFactor: number;
}

export interface SnipConfirmPayload {
  displayId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  viewWidth: number;
  viewHeight: number;
}

contextBridge.exposeInMainWorld('snipAPI', {
  onActivate: (callback: (meta: SnipActivateMeta) => void): void => {
    ipcRenderer.removeAllListeners('snip:activate');
    ipcRenderer.on('snip:activate', (_ev, meta: SnipActivateMeta) => {
      callback(meta);
    });
  },
  confirm: (payload: SnipConfirmPayload): void => {
    ipcRenderer.send('snip:confirm', payload);
  },
  cancel: (): void => {
    ipcRenderer.send('snip:cancel');
  },
});
