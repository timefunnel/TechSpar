import { Database } from 'bun:sqlite'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { AppError, type AuthUser, type UserRepository } from '@techspar/core'
import { users } from './schema.ts'

function authUser(row: typeof users.$inferSelect, defaultEmail: string): AuthUser {
  return {
    id: row.id,
    email: row.email,
    name: row.name || '',
    is_admin: row.email === defaultEmail.toLowerCase().trim(),
  }
}

export class BunUserRepository implements UserRepository {
  private readonly sqlite: Database
  private readonly db: ReturnType<typeof drizzle>
  private readonly ownsDatabase: boolean

  constructor(source: string | Database, private readonly defaultEmail: string) {
    this.ownsDatabase = typeof source === 'string'
    this.sqlite = typeof source === 'string' ? new Database(source, { create: true }) : source
    this.sqlite.exec('PRAGMA journal_mode = WAL')
    this.db = drizzle(this.sqlite)
  }

  initialize(): void {
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        password TEXT NOT NULL,
        name TEXT DEFAULT '',
        auth_version INTEGER NOT NULL DEFAULT 0,
        disabled INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `)
    const columns = new Set(this.sqlite.query<{ name: string }, []>('PRAGMA table_info(users)').all().map(row => row.name))
    if (!columns.has('auth_version')) this.sqlite.exec('ALTER TABLE users ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0')
    if (!columns.has('disabled')) this.sqlite.exec('ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0')
  }

  async findByEmail(email: string): Promise<(AuthUser & { password: string; auth_version?: number }) | undefined> {
    const [row] = await this.db.select().from(users).where(eq(users.email, email.toLowerCase().trim())).limit(1)
    return row && !row.disabled ? { ...authUser(row, this.defaultEmail), password: row.password, auth_version: row.authVersion } : undefined
  }

  async findById(id: string): Promise<AuthUser | undefined> {
    const [row] = await this.db.select().from(users).where(eq(users.id, id)).limit(1)
    return row && !row.disabled ? authUser(row, this.defaultEmail) : undefined
  }

  authorizationVersion(id: string): number | undefined {
    const row = this.sqlite.query<{ auth_version: number; disabled: number }, [string]>('SELECT auth_version,disabled FROM users WHERE id=?').get(id)
    return row && !row.disabled ? row.auth_version : undefined
  }

  async create(input: { id: string; email: string; password: string; name: string }): Promise<AuthUser> {
    const normalized = input.email.toLowerCase().trim()
    await this.db.insert(users).values({ ...input, email: normalized })
    return { id: input.id, email: normalized, name: input.name, is_admin: normalized === this.defaultEmail.toLowerCase().trim() }
  }

  async updatePassword(id: string, password: string, expectedAuthVersion?: number): Promise<void> {
    const changed = this.sqlite.query('UPDATE users SET password=?,auth_version=auth_version+1 WHERE id=? AND disabled=0 AND (? IS NULL OR auth_version=?)')
      .run(password, id, expectedAuthVersion ?? null, expectedAuthVersion ?? null).changes
    if (changed !== 1) throw new AppError('Account changed while saving the password', 409, 'account_changed')
  }

  close(): void {
    if (this.ownsDatabase) this.sqlite.close()
  }
}

export * from './schema.ts'
export * from './usage-repository.ts'
export * from './knowledge-vector-repository.ts'
export * from './interview-repositories.ts'
export * from './personal-agent-repository.ts'
export * from './data-migration-repository.ts'
export * from './copilot-repository.ts'
export * from './copilot-source-repository.ts'
export * from './copilot-source-migration.ts'
export * from './sync-repository.ts'
export * from './auth-session-repository.ts'
export * from './device-grant-repository.ts'
export * from './training-preferences-repository.ts'
export * from './sync-blob-repository.ts'
export * from './resume-source-repository.ts'
export * from './knowledge-source-repository.ts'
export * from './session-source-repository.ts'
export * from './task-source-authority.ts'

export * from './personal-source-repository.ts'
export * from './personal-source-model.ts'
export * from './profile-source-repository.ts'
export * from './profile-memory-index-repository.ts'
