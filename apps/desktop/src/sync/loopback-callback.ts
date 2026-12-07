import { createServer } from 'node:http'

export type LoopbackCallback = { redirectUri: string; callback: Promise<URL>; cancel(): Promise<void> }

/** The one-time listener accepts only this flow's issuer/state on a random loopback port. */
export async function openLoopbackCallback(state: string, issuer: string, timeoutMs = 5 * 60_000): Promise<LoopbackCallback> {
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(state)) throw new Error('Invalid authorization state')
  const origin = new URL(issuer)
  if (origin.protocol !== 'https:' || origin.origin !== issuer) throw new Error('Authorization requires an exact HTTPS issuer')
  let resolveCallback!: (url: URL) => void, rejectCallback!: (error: Error) => void
  const callback = new Promise<URL>((resolve, reject) => { resolveCallback = resolve; rejectCallback = reject })
  let redirectUri = '', complete = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/plain; charset=utf-8')
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
    if (!redirectUri) { response.writeHead(503); response.end('授权监听尚未就绪。'); return }
    const expected = new URL(redirectUri)
    let url: URL
    try { url = new URL(request.url ?? '/', expected.origin) }
    catch { response.writeHead(400); response.end('无效的回调地址。'); return }
    const allowed = new Set(['state', 'iss', 'code', 'error', 'error_description'])
    const duplicates = [...url.searchParams.keys()].some(key => url.searchParams.getAll(key).length !== 1)
    const valid = !complete && request.method === 'GET' && request.headers.host === expected.host && url.origin === expected.origin &&
      url.pathname === expected.pathname && !url.hash && !duplicates && [...url.searchParams.keys()].every(key => allowed.has(key)) &&
      url.searchParams.get('state') === state && url.searchParams.get('iss') === issuer &&
      Boolean(url.searchParams.get('code') || url.searchParams.get('error')) && url.href.length <= 2048
    if (!valid) { response.writeHead(400); response.end('无效的授权回调，请返回桌面端。'); return }
    complete = true; clearTimeout(timer)
    response.writeHead(200); response.end('授权响应已交给桌面端，请返回应用查看连接结果。')
    server.close(); resolveCallback(url)
  })
  server.requestTimeout = 5000; server.headersTimeout = 5000; server.keepAliveTimeout = 1000
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  server.on('error', error => { if (!complete) { complete = true; clearTimeout(timer); rejectCallback(error) } })
  const address = server.address()
  if (!address || typeof address === 'string' || address.port < 1024) {
    server.close(); throw new Error('Could not allocate a non-privileged loopback callback')
  }
  redirectUri = `http://127.0.0.1:${address.port}/oauth/callback`
  const cancel = async () => {
    if (complete) return
    complete = true; clearTimeout(timer)
    rejectCallback(new Error('桌面授权已取消'))
    await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections() })
  }
  timer = setTimeout(() => {
    if (complete) return
    complete = true; server.close(); server.closeAllConnections(); rejectCallback(new Error('设备授权已过期，请重新连接'))
  }, timeoutMs)
  return { redirectUri, callback, cancel }
}
