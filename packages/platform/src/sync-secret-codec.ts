import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import type { SyncSecretCodec } from '@techspar/core'

export class AesGcmSyncSecretCodec implements SyncSecretCodec {
  private readonly key: Buffer
  constructor(key: string) {
    this.key = Buffer.from(key, 'base64url')
    if (!/^[A-Za-z0-9_-]{43}$/.test(key) || this.key.length !== 32 || this.key.toString('base64url') !== key)
      throw new Error('Sync credential recovery key must be a canonical 256-bit base64url secret')
  }
  encrypt(value: string): string {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.key, iv)
    const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    return ['1', iv.toString('base64url'), encrypted.toString('base64url'), cipher.getAuthTag().toString('base64url')].join(':')
  }
  decrypt(value: string): string {
    const [version, iv, body, tag, extra] = value.split(':')
    if (version !== '1' || !iv || !body || !tag || extra !== undefined || value.length > 16_384) throw new Error('Invalid encrypted sync credential record')
    const nonce = Buffer.from(iv, 'base64url'), authTag = Buffer.from(tag, 'base64url')
    if (nonce.length !== 12 || authTag.length !== 16) throw new Error('Invalid sync credential nonce or authentication tag')
    const decipher = createDecipheriv('aes-256-gcm', this.key, nonce)
    decipher.setAuthTag(authTag)
    return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8')
  }
}
