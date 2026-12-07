type TechSparDesktopRuntimeInfo = {
  appVersion: string
  platform: string
  arch: string
  electronVersion: string
  chromeVersion: string
  nodeVersion: string
}

type TechSparDesktopBootstrapSession = {
  token: string
  user: { id: string; email: string; name: string; is_admin: boolean }
}
type TechSparDesktopSyncIdentity = { origin: string; localAccountId: string; cloudAccountId: string; deviceId: string;
  serverInstanceId: string; epoch: string; generation: string }

interface Window {
  techsparDesktop?: {
    getRuntimeInfo(): Promise<TechSparDesktopRuntimeInfo>
    bootstrapSession(): Promise<TechSparDesktopBootstrapSession>
    openAudioSettings?(kind: 'microphone' | 'system'): Promise<void>
    getSyncStatus(): Promise<import('@techspar/contracts').SyncDesktopStatus>
    connectSync(request: { origin: string; device_name: string; local_account_id: string }): Promise<TechSparDesktopSyncIdentity>
    cancelSyncAuthorization(): Promise<void>
    synchronizeNow(): Promise<void>
    onSyncStatus(listener: (state: import('@techspar/contracts').SyncDesktopStatus) => void): () => void
  }
}
