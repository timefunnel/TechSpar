import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { AppError, type WebSession, type WebSessionRepository } from '@techspar/core'

export const authTokenHash = (token: string): string => createHash('sha256').update(token).digest('hex')
type SessionRow = { id: string; account_id: string; auth_version: number; csrf: string; expires_at: number; authenticated_at: number; revoked: number }

export class BunWebSessionRepository implements WebSessionRepository {
  constructor(readonly database: Database, private readonly now: () => number = Date.now) {
    database.exec(`CREATE TABLE IF NOT EXISTS web_auth_sessions (
      token_hash TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, account_id TEXT NOT NULL, auth_version INTEGER NOT NULL,
      csrf TEXT NOT NULL, expires_at INTEGER NOT NULL, authenticated_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0
    ); CREATE INDEX IF NOT EXISTS idx_web_auth_account ON web_auth_sessions(account_id);
    CREATE INDEX IF NOT EXISTS idx_web_auth_expiry ON web_auth_sessions(expires_at);`)
  }
  create(input: Parameters<WebSessionRepository['create']>[0]): WebSession {
    return this.database.transaction(() => {
      this.database.query('DELETE FROM web_auth_sessions WHERE expires_at<=? OR revoked=1').run(this.now())
      const user = this.database.query<{ auth_version: number; disabled: number }, [string]>('SELECT auth_version,disabled FROM users WHERE id=?').get(input.accountId)
      if (!user || user.disabled || (input.expectedAuthVersion !== undefined && user.auth_version !== input.expectedAuthVersion))
        throw new AppError('Account changed during authentication', 401, 'authentication_required')
      this.database.query('INSERT INTO web_auth_sessions(token_hash,id,account_id,auth_version,csrf,expires_at,authenticated_at) VALUES (?,?,?,?,?,?,?)')
        .run(authTokenHash(input.token), input.id, input.accountId, user.auth_version, input.csrf, input.expiresAt, input.authenticatedAt)
      return { id: input.id, accountId: input.accountId, authVersion: user.auth_version, csrf: input.csrf,
        expiresAt: input.expiresAt, authenticatedAt: input.authenticatedAt }
    }).immediate()
  }
  find(token: string): WebSession | undefined {
    if (!/^[a-f0-9]{64}$/.test(token)) return undefined
    const row = this.database.query<SessionRow, [string]>('SELECT * FROM web_auth_sessions WHERE token_hash=?').get(authTokenHash(token))
    if (!row || row.revoked) return undefined
    const session = { id: row.id, accountId: row.account_id, authVersion: row.auth_version, csrf: row.csrf,
      expiresAt: row.expires_at, authenticatedAt: row.authenticated_at }
    return this.valid(session) ? session : undefined
  }
  valid(session: WebSession): boolean {
    if (session.expiresAt <= this.now()) return false
    const row = this.database.query<{ valid: number }, [string, string, number, number]>(`SELECT 1 AS valid FROM web_auth_sessions s
      JOIN users u ON u.id=s.account_id WHERE s.id=? AND s.account_id=? AND s.auth_version=? AND u.auth_version=s.auth_version
      AND s.revoked=0 AND u.disabled=0 AND s.expires_at>?`).get(session.id, session.accountId, session.authVersion, this.now())
    return row?.valid === 1
  }
  revoke(token: string): void { this.database.query('UPDATE web_auth_sessions SET revoked=1 WHERE token_hash=?').run(authTokenHash(token)) }
}
