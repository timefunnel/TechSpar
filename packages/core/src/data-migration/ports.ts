import type { PersonalArchiveSnapshot, PersonalArchiveStore } from '../personal-agent/ports.ts'
import type { UserRepository } from '../account/ports.ts'
import type { RequestContext } from '../kernel/context.ts'
import type { CandidateProfileRepository } from '../profile/ports.ts'
import type { TrainingPreferencesStore } from '../provider/ports.ts'
import type { TrainingSettings } from '../provider/model.ts'
import type { ResumeArchiveSnapshot, ResumeArchiveStore } from '../resume/ports.ts'
import type { KnowledgeArchiveSnapshot } from '../knowledge/model.ts'
import type { KnowledgeArchiveStore } from '../knowledge/ports.ts'
import type { SessionArchiveSnapshot, SessionArchiveStore } from '../interview/archive.ts'
import type { ProfileArchiveSnapshot, ProfileArchiveStore } from '../profile/archive.ts'

export const DATA_ARCHIVE_SCHEMA_VERSION = 2
export const MAX_ARCHIVE_UPLOAD_BYTES = 500 * 1024 * 1024

export type ArchiveManifest = {
  schema_version: number
  exported_at: string
  user_id: string | null
  backup_kind: 'personal' | 'system'
  includes_sensitive_credentials: boolean
  source?: string
  source_modules?: string[]
}
export type ArchiveContents = { manifest?: ArchiveManifest; database?: Uint8Array; files: Map<string, Uint8Array>; directories?: string[] }

export interface DataArchiveCodec {
  pack(contents: { manifest: ArchiveManifest; database?: Uint8Array; files: Map<string, Uint8Array> }): Promise<Uint8Array>
  unpack(bytes: Uint8Array): Promise<ArchiveContents>
}

export interface MigrationDatabase {
  exportPersonal(userId: string): Promise<Uint8Array | undefined>
  exportSystem(): Promise<Uint8Array | undefined>
  importPersonal(bytes: Uint8Array, userId: string, strategy: 'skip' | 'overwrite', sourceModules?: readonly string[]): Promise<{ inserted: number; skipped: number }>
  rebuiltStats(userId: string): Promise<Record<string, unknown>>
  invalidateDerivedData(userId: string): Promise<void>
  trainingSnapshot?(bytes: Uint8Array, expectedOwner?: string): Promise<Map<string, TrainingSettings>>
  resumeSnapshot?(bytes: Uint8Array, expectedOwner?: string): Promise<Map<string, ResumeArchiveSnapshot>>
  knowledgeSnapshot?(bytes: Uint8Array, expectedOwner?: string): Promise<Map<string, KnowledgeArchiveSnapshot>>
  personalSnapshot?(bytes:Uint8Array,expectedOwner?:string,files?:ReadonlyMap<string,Uint8Array>):Promise<Map<string,PersonalArchiveSnapshot>>
  sessionSnapshot?(bytes: Uint8Array, expectedOwner?: string): Promise<Map<string, SessionArchiveSnapshot>>
  profileSnapshot?(bytes: Uint8Array, expectedOwner?: string): Promise<Map<string, ProfileArchiveSnapshot>>
}

export interface MigrationFileStore {
  exportPersonal(userId: string, includeSensitive: boolean): Promise<Map<string, Uint8Array>>
  exportSystem(): Promise<Map<string, Uint8Array>>
  exists(userId: string, relativePath: string): Promise<boolean>
  write(userId: string, relativePath: string, bytes: Uint8Array): Promise<void>
}

export interface DataMigrationUseCases {
  exportSystem(context: RequestContext): Promise<{ filename: string; bytes: Uint8Array }>
  exportPersonal(context: RequestContext, includeSensitive: boolean): Promise<{ filename: string; bytes: Uint8Array }>
  importPersonal(context: RequestContext, filename: string, bytes: Uint8Array, options: { dbStrategy: 'skip' | 'overwrite'; overwriteFiles: boolean }): Promise<Record<string, unknown>>
}

export type DataMigrationDependencies = {
  codec: DataArchiveCodec
  database: MigrationDatabase
  files: MigrationFileStore
  profiles?: CandidateProfileRepository
  profileArchive?: ProfileArchiveStore
  users: UserRepository
  training?: TrainingPreferencesStore
  resumes?: ResumeArchiveStore
  knowledge?: KnowledgeArchiveStore
  sessions?: SessionArchiveStore
  personal?: PersonalArchiveStore
}
