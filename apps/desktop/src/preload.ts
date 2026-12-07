import { contextBridge, ipcRenderer } from 'electron'
import { DESKTOP_AUDIO_SETTINGS_CHANNEL, DESKTOP_BOOTSTRAP_CHANNEL, DESKTOP_RUNTIME_CHANNEL, DESKTOP_SYNC_STATUS_CHANNEL, DESKTOP_SYNC_CONNECT_CHANNEL, DESKTOP_SYNC_CANCEL_CHANNEL, DESKTOP_SYNC_NOW_CHANNEL, DESKTOP_SYNC_CHANGED_CHANNEL,
  type DesktopBootstrapSession, type DesktopRuntimeInfo, type DesktopSyncStatus, type DesktopSyncIdentity } from './contracts.ts'

contextBridge.exposeInMainWorld('techsparDesktop', {
  getRuntimeInfo: (): Promise<DesktopRuntimeInfo> => ipcRenderer.invoke(DESKTOP_RUNTIME_CHANNEL),
  bootstrapSession: (): Promise<DesktopBootstrapSession> => ipcRenderer.invoke(DESKTOP_BOOTSTRAP_CHANNEL),
  openAudioSettings: (kind: 'microphone' | 'system'): Promise<void> => ipcRenderer.invoke(DESKTOP_AUDIO_SETTINGS_CHANNEL, kind),
  getSyncStatus: (): Promise<DesktopSyncStatus> => ipcRenderer.invoke(DESKTOP_SYNC_STATUS_CHANNEL),
  connectSync: (request: { origin: string; device_name: string; local_account_id: string }): Promise<DesktopSyncIdentity> => ipcRenderer.invoke(DESKTOP_SYNC_CONNECT_CHANNEL, request),
  cancelSyncAuthorization: (): Promise<void> => ipcRenderer.invoke(DESKTOP_SYNC_CANCEL_CHANNEL),
  synchronizeNow: (): Promise<void> => ipcRenderer.invoke(DESKTOP_SYNC_NOW_CHANNEL),
  onSyncStatus: (listener: (state: DesktopSyncStatus) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: DesktopSyncStatus) => listener(state)
    ipcRenderer.on(DESKTOP_SYNC_CHANGED_CHANNEL, handler)
    return () => { ipcRenderer.removeListener(DESKTOP_SYNC_CHANGED_CHANNEL, handler) }
  },
})
