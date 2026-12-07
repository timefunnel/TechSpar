import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { SYNC_MAX_PAGE_BYTES, SyncBridgeRequestSchema } from '@techspar/contracts'
import type { SyncBindingIdentity } from '@techspar/contracts'
import type { NativeAuthHost } from './native-auth.ts'
import { sameSyncIdentity } from '@techspar/core'
import { NativeHttpError, NativeOAuthClient, type NativeNetwork } from './native-oauth-client.ts'

export type ProtectedSidecarBridge = { origin: string; capability: string; stop(): Promise<void> }
/** A per-launch capability grants a trusted sidecar these typed sync commands only. */
export async function startProtectedSidecarBridge(auth: Pick<NativeAuthHost, 'credential' | 'identity'>, network: NativeNetwork = fetch): Promise<ProtectedSidecarBridge> {
  const capability = randomBytes(32).toString('base64url')
  let origin = '', active = 0
  let cached: { identity: SyncBindingIdentity; client: NativeOAuthClient } | undefined
  const server = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json; charset=utf-8'); response.setHeader('Cache-Control', 'no-store')
    const fail = (status: number, code: string, detail: string) => { response.writeHead(status); response.end(JSON.stringify({ code, detail })) }
    const supplied = request.headers['x-techspar-sync-capability']
    if (!origin || request.headers.host !== new URL(origin).host || request.headers.origin || request.headers.cookie ||
      typeof supplied !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(supplied) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(capability))) {
      fail(401, 'private_sync_authentication_required', 'Private sidecar capability is required'); return
    }
    if (request.method !== 'POST' || request.url !== '/private/sync/request' || request.headers['content-type']?.split(';', 1)[0] !== 'application/json') {
      fail(400, 'invalid_private_sync_request', 'Only the registered sync command endpoint is available'); return
    }
    if (active >= 2) { fail(429, 'sync_busy', 'Private sync bridge is busy'); return }
    active++
    try {
      let bytes = 0; const chunks: Buffer[] = []
      for await (const chunk of request) {
        const buffer = Buffer.from(chunk); bytes += buffer.byteLength
        if (bytes > 4 * SYNC_MAX_PAGE_BYTES) { fail(413, 'sync_payload_too_large', 'Private sync command exceeds the size limit'); return }
        chunks.push(buffer)
      }
      let json: unknown
      try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
      catch { fail(400, 'invalid_private_sync_request', 'Malformed sync JSON'); return }
      const parsed = SyncBridgeRequestSchema.safeParse(json)
      if (!parsed.success) { fail(422, 'invalid_private_sync_request', 'Only typed sync commands are allowed'); return }
      const credential = await auth.credential()
      const identity = auth.identity()
      const credentialIdentity = { origin: credential.origin, localAccountId: credential.localAccountId, deviceId: credential.deviceId,
        cloudAccountId: credential.tokens!.cloud_account_id, serverInstanceId: credential.tokens!.server_instance_id,
        epoch: credential.tokens!.epoch, generation: credential.tokens!.replica_generation }
      if (!identity || !sameSyncIdentity(identity, credentialIdentity) || !sameSyncIdentity(identity, parsed.data.identity)) { fail(403, 'sync_account_mismatch', 'Sync belongs to a different approved workspace binding'); return }
      if (!cached || !sameSyncIdentity(cached.identity, identity)) cached = { identity, client: await NativeOAuthClient.fromCredential(credential, network) }
      const client = cached.client
      const result = await client.execute(parsed.data.command, credential.tokens!.access_token)
      const current = auth.identity()
      if (!current || !sameSyncIdentity(current, identity)) { fail(409, 'sync_binding_changed', 'Workspace binding changed; late sync response was discarded'); return }
      response.writeHead(200); response.end(JSON.stringify(result))
    } catch (error) {
      if (error instanceof NativeHttpError) fail(error.status, error.code, error.message)
      else if (error instanceof TypeError || error instanceof DOMException && ['TimeoutError', 'AbortError'].includes(error.name)) fail(503, 'sync_network_unavailable', 'Cloud sync network is unavailable; local changes are retained')
      else fail(502, 'private_sync_failed', error instanceof Error ? error.message : 'Private sync command failed')
    } finally { active-- }
  })
  server.requestTimeout = 60_000; server.headersTimeout = 5000; server.keepAliveTimeout = 1000
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() }) })
  const address = server.address()
  if (!address || typeof address === 'string') { server.close(); throw new Error('Private sync bridge did not allocate a loopback port') }
  origin = `http://127.0.0.1:${address.port}`
  return { origin, capability, stop: () => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections() }) }
}
