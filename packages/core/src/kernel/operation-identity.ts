import { canonicalSyncJson } from '../sync/model.ts'

export async function operationDigest(value: unknown): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalSyncJson(value as Parameters<typeof canonicalSyncJson>[0])))
  return [...new Uint8Array(bytes)].map(value => value.toString(16).padStart(2, '0')).join('')
}
export async function operationId(namespace: string, identity: string): Promise<string> {
  const digest = await operationDigest({ namespace, identity }), value = digest.slice(0, 32)
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-5${value.slice(13, 16)}-${((parseInt(value[16]!, 16) & 3) | 8).toString(16)}${value.slice(17, 20)}-${value.slice(20)}`
}
