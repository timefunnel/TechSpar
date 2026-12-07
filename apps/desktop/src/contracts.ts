export type DesktopRuntimeInfo = {
  appVersion: string
  platform: NodeJS.Platform
  arch: string
  electronVersion: string
  chromeVersion: string
  nodeVersion: string
}

export const DESKTOP_RUNTIME_CHANNEL = 'techspar:runtime-info'
export const DESKTOP_AUDIO_SETTINGS_CHANNEL = 'techspar:audio-settings'

export type DesktopBootstrapSession = {
  token: string
  user: { id: string; email: string; name: string; is_admin: boolean }
}

export const DESKTOP_BOOTSTRAP_CHANNEL = 'techspar:bootstrap-session'
export type DesktopSyncIdentity = { origin: string; localAccountId: string; cloudAccountId: string; deviceId: string;
  serverInstanceId: string; epoch: string; generation: string }
export type DesktopSyncStatus = import('@techspar/contracts').SyncDesktopStatus
export const DESKTOP_SYNC_STATUS_CHANNEL = 'techspar:sync-status'
export const DESKTOP_SYNC_CONNECT_CHANNEL = 'techspar:sync-connect'
export const DESKTOP_SYNC_CANCEL_CHANNEL = 'techspar:sync-cancel-authorization'
export const DESKTOP_SYNC_NOW_CHANNEL = 'techspar:sync-now'
export const DESKTOP_SYNC_CHANGED_CHANNEL = 'techspar:sync-changed'
