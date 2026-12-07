import { SyncWorkspaceCommandSchema, SyncWorkspaceStatusSchema, type SyncWorkspaceCommand, type SyncWorkspaceStatus } from '@techspar/contracts'
import { NativeHttpError, type NativeNetwork } from './native-oauth-client.ts'

/** Main-to-sidecar commands target one launch and never expose its capability through IPC. */
export class SyncSidecarClient {
  constructor(private readonly origin: string, private readonly capability: string, private readonly network: NativeNetwork = fetch) {
    const url = new URL(origin)
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.origin !== origin || !/^[A-Za-z0-9_-]{43}$/.test(capability))
      throw new Error('Desktop sync requires the current loopback sidecar and launch capability')
  }
  async execute(input: SyncWorkspaceCommand): Promise<SyncWorkspaceStatus> {
    const command = SyncWorkspaceCommandSchema.parse(input)
    const response = await this.network(`${this.origin}/private/sync/workspace`, { method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', 'x-techspar-sync-capability': this.capability }, body: JSON.stringify(command), signal: AbortSignal.timeout(120_000) })
    const value: unknown = await response.json()
    if (!response.ok) {
      const error = value as { detail?: unknown; code?: unknown } | null
      throw new NativeHttpError(response.status, typeof error?.code === 'string' ? error.code : 'private_sync_failed',
        typeof error?.detail === 'string' ? error.detail : `本地同步服务请求失败（${response.status}）`)
    }
    const result = SyncWorkspaceStatusSchema.safeParse(value)
    if (!result.success) throw new NativeHttpError(502, 'invalid_sync_response', '本地同步状态无效')
    const accountId = command.kind === 'synchronize' ? command.identity.localAccountId : command.account_id
    if (result.data.accountId !== accountId) throw new NativeHttpError(403, 'sync_account_mismatch', '本地同步状态属于其他账户')
    return result.data
  }
}
