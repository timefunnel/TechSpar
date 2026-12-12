export type DashScopeSocketOptions = {
  createWebSocket?: (url: string, options: { headers: Record<string, string> }) => WebSocket
  handshakeTimeoutMs?: number
}

export function dashScopeSocket(input: { apiKey: string; workspaceId?: string }, options: DashScopeSocketOptions): WebSocket {
  const workspace = input.workspaceId?.trim()
  if (workspace && !/^[a-zA-Z0-9-]{1,100}$/.test(workspace)) throw new Error('Invalid DashScope workspace ID')
  const host = workspace ? `${workspace}.cn-beijing.maas.aliyuncs.com` : 'dashscope.aliyuncs.com'
  const NativeSocket = WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => WebSocket
  const create = options.createWebSocket || ((url, init) => new NativeSocket(url, init))
  return create(`wss://${host}/api-ws/v1/inference`, { headers: { Authorization: `Bearer ${input.apiKey}` } })
}
