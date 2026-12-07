import { AppError, AuthenticationError } from '../kernel/errors.ts'
import type { RequestContext } from '../kernel/context.ts'
import { defaultProfile, type CandidateProfile } from '../profile/model.ts'
import { mergeProfiles } from '../profile/merge.ts'
import { TrainingSettingsSchema } from '@techspar/contracts'
import { defaultTrainingSettings, type TrainingSettings } from '../provider/model.ts'
import type { ResumeArchiveSnapshot } from '../resume/ports.ts'
import type { KnowledgeArchiveSnapshot } from '../knowledge/model.ts'
import type { SessionArchiveSnapshot } from '../interview/archive.ts'
import {
  DATA_ARCHIVE_SCHEMA_VERSION,
  MAX_ARCHIVE_UPLOAD_BYTES,
  type ArchiveManifest,
  type DataMigrationDependencies,
  type DataMigrationUseCases,
} from './ports.ts'

function id(context: RequestContext): string { if (!context.userId) throw new AuthenticationError(); return context.userId }
function timestamp(): string { return new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15) }
function profileFrom(bytes: Uint8Array): CandidateProfile {
  const value = JSON.parse(new TextDecoder().decode(bytes)) as unknown
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppError('归档解析失败: 画像文件必须是 JSON 对象', 400)
  return { ...defaultProfile(), ...value as CandidateProfile }
}
function record(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {} }
function trainingFrom(bytes: Uint8Array): TrainingSettings {
  let value: unknown
  try { value = JSON.parse(new TextDecoder().decode(bytes)) } catch { throw new AppError('归档训练偏好 JSON 无效', 400, 'invalid_archive_training') }
  const result = TrainingSettingsSchema.strict().safeParse(value)
  if (!result.success || !value || typeof value !== 'object' || Object.keys(value).length !== 2) throw new AppError('归档训练偏好字段无效', 400, 'invalid_archive_training')
  return result.data
}

export class DataMigrationService implements DataMigrationUseCases {
  constructor(private readonly deps: DataMigrationDependencies) {
    if (deps.profileArchive && deps.profiles) throw new AppError('画像归档不能同时配置源仓库和旧文件 writer', 500, 'profile_source_writer_conflict')
    if (!deps.profileArchive && !deps.profiles) throw new AppError('画像归档端口未配置', 500, 'source_archive_unavailable')
  }

  private manifest(userId: string | null, sensitive: boolean): ArchiveManifest {
    return { schema_version: DATA_ARCHIVE_SCHEMA_VERSION, exported_at: new Date().toISOString().slice(0, 19), user_id: userId, backup_kind: userId ? 'personal' : 'system', includes_sensitive_credentials: userId ? sensitive : true, source: 'data',
      ...(this.deps.training || this.deps.resumes || this.deps.knowledge || this.deps.sessions || this.deps.personal || this.deps.profileArchive ? { source_modules: [...(this.deps.training ? ['training_preferences'] : []), ...(this.deps.resumes ? ['resume'] : []), ...(this.deps.knowledge ? ['knowledge'] : []), ...(this.deps.sessions ? ['interview_sessions'] : []), ...(this.deps.personal?['personal_agent']:[]), ...(this.deps.profileArchive ? ['profile'] : [])] } : {}) }
  }
  private async trainingSnapshot(database: Uint8Array | undefined, owner?: string): Promise<Map<string, TrainingSettings>> {
    if (!this.deps.training || !database) return new Map()
    if (!this.deps.database.trainingSnapshot) throw new AppError('训练偏好源导出接口未配置', 500, 'source_archive_unavailable')
    return this.deps.database.trainingSnapshot(database, owner)
  }
  private async addTrainingSnapshot(database: Uint8Array | undefined, files: Map<string, Uint8Array>, owner?: string): Promise<void> {
    if (!this.deps.training) return
    for (const path of files.keys()) if (/^data\/users\/[A-Za-z0-9_-]+\/settings\.json$/.test(path)) files.delete(path)
    const values = await this.trainingSnapshot(database, owner)
    if (owner && !values.has(owner)) values.set(owner, defaultTrainingSettings())
    for (const [account, value] of values) files.set(`data/users/${account}/settings.json`, new TextEncoder().encode(JSON.stringify(value)))
  }
  private async resumeSnapshot(database: Uint8Array | undefined, owner?: string): Promise<Map<string, ResumeArchiveSnapshot>> {
    if (!this.deps.resumes || !database) return new Map()
    if (!this.deps.database.resumeSnapshot) throw new AppError('简历源导出接口未配置', 500, 'source_archive_unavailable')
    return this.deps.database.resumeSnapshot(database, owner)
  }
  private async verifyResumeExport(database: Uint8Array | undefined, owner?: string): Promise<void> {
    if (!this.deps.resumes) return
    const snapshot = await this.resumeSnapshot(database, owner)
    if (owner && !snapshot.has(owner)) throw new AppError('简历源快照缺少当前账户，导出未完成', 409, 'source_archive_incomplete')
  }
  private async knowledgeSnapshot(database: Uint8Array | undefined, owner?: string): Promise<Map<string, KnowledgeArchiveSnapshot>> {
    if (!this.deps.knowledge || !database) return new Map()
    if (!this.deps.database.knowledgeSnapshot) throw new AppError('知识源导出接口未配置', 500, 'source_archive_unavailable')
    return this.deps.database.knowledgeSnapshot(database, owner)
  }
  private async verifyKnowledgeExport(database: Uint8Array | undefined, owner?: string): Promise<void> {
    if (!this.deps.knowledge) return
    const snapshot = await this.knowledgeSnapshot(database, owner)
    if (owner && !snapshot.has(owner)) throw new AppError('知识源快照缺少当前账户，导出未完成', 409, 'source_archive_incomplete')
  }
  private async sessionSnapshot(database: Uint8Array | undefined, owner?: string): Promise<Map<string, SessionArchiveSnapshot>> {
    if (!this.deps.sessions || !database) return new Map()
    if (!this.deps.database.sessionSnapshot) throw new AppError('会话源导出接口未配置', 500, 'source_archive_unavailable')
    return this.deps.database.sessionSnapshot(database, owner)
  }
  private async verifySessionExport(database: Uint8Array | undefined, owner?: string): Promise<void> {
    if (!this.deps.sessions) return
    const snapshot = await this.sessionSnapshot(database, owner)
    if (owner && !snapshot.has(owner)) throw new AppError('会话源快照缺少当前账户，导出未完成', 409, 'source_archive_incomplete')
  }

  private async personalSnapshot(database:Uint8Array|undefined,owner?:string,files?:ReadonlyMap<string,Uint8Array>){
    if(!this.deps.personal||!database)return new Map<string,import('../personal-agent/ports.ts').PersonalArchiveSnapshot>()
    if(!this.deps.database.personalSnapshot)throw new AppError('个人资料源快照接口未配置',500,'source_archive_unavailable')
    return this.deps.database.personalSnapshot(database,owner,files)
  }
  private async verifyPersonalExport(database:Uint8Array|undefined,owner?:string):Promise<void>{if(!this.deps.personal)return;const snapshot=await this.personalSnapshot(database,owner);if(owner&&!snapshot.has(owner))throw new AppError('个人资料源快照缺少当前账户',409,'source_archive_incomplete')}
  private async profileSnapshot(database: Uint8Array | undefined, owner?: string): Promise<Map<string, import('../profile/archive.ts').ProfileArchiveSnapshot>> {
    if (!this.deps.profileArchive || !database) return new Map()
    if (!this.deps.database.profileSnapshot) throw new AppError('画像源归档快照端口未配置', 500, 'source_archive_unavailable')
    return this.deps.database.profileSnapshot(database, owner)
  }
  private async verifyProfileExport(database: Uint8Array | undefined, owner?: string): Promise<void> {
    if (!this.deps.profileArchive) return
    const snapshots = await this.profileSnapshot(database, owner)
    if (owner && !snapshots.has(owner)) throw new AppError('画像归档缺少当前账户的源清单', 409, 'source_archive_incomplete')
  }
  async exportSystem(context: RequestContext) {
    const userId = id(context)
    if (!(await this.deps.users.findById(userId))?.is_admin) throw new AppError('Only administrators can export system data', 403)
    const [database, files] = await Promise.all([this.deps.database.exportSystem(), this.deps.files.exportSystem()])
    await this.addTrainingSnapshot(database, files)
    await this.verifyResumeExport(database)
    await this.verifyKnowledgeExport(database)
    await this.verifySessionExport(database)
    await this.verifyPersonalExport(database)
    await this.verifyProfileExport(database)
    return { filename: `techspar-backup-${timestamp()}.tar.gz`, bytes: await this.deps.codec.pack({ manifest: this.manifest(null, true), ...(database ? { database } : {}), files }) }
  }

  async exportPersonal(context: RequestContext, includeSensitive: boolean) {
    const userId = id(context)
    const [database, files] = await Promise.all([this.deps.database.exportPersonal(userId), this.deps.files.exportPersonal(userId, includeSensitive)])
    await this.addTrainingSnapshot(database, files, userId)
    await this.verifyResumeExport(database, userId)
    await this.verifyKnowledgeExport(database, userId)
    await this.verifySessionExport(database, userId)
    await this.verifyPersonalExport(database,userId)
    await this.verifyProfileExport(database, userId)
    return { filename: `techspar-personal-${timestamp()}.tar.gz`, bytes: await this.deps.codec.pack({ manifest: this.manifest(userId, includeSensitive), ...(database ? { database } : {}), files }) }
  }

  async importPersonal(context: RequestContext, filename: string, bytes: Uint8Array, options: { dbStrategy: 'skip' | 'overwrite'; overwriteFiles: boolean }) {
    const userId = id(context)
    if (!filename.endsWith('.tar.gz') && !filename.endsWith('.tgz')) throw new AppError('仅支持 .tar.gz / .tgz 归档', 400)
    if (!bytes.length) throw new AppError('归档内容为空', 400)
    if (bytes.length > MAX_ARCHIVE_UPLOAD_BYTES) throw new AppError('归档过大（上限 500 MB）', 413)
    if (!['skip', 'overwrite'].includes(options.dbStrategy)) throw new AppError("db_strategy 必须是 'skip' 或 'overwrite'", 400)
    let archive
    try { archive = await this.deps.codec.unpack(bytes) } catch (error) { throw new AppError(`归档解析失败: ${error instanceof Error ? error.message : String(error)}`, 400) }
    if (!archive.manifest?.user_id?.trim()) throw new AppError('归档解析失败: 仅支持带 user_id 的单账户备份，不能导入整站全量归档', 400)
    if (![1, 2].includes(archive.manifest.schema_version)) throw new AppError('归档版本无法识别，请使用兼容版本导入', 400, 'archive_upgrade_required')
    const supported = new Set([...(this.deps.training ? ['training_preferences'] : []), ...(this.deps.resumes ? ['resume'] : []), ...(this.deps.knowledge ? ['knowledge'] : []), ...(this.deps.sessions ? ['interview_sessions'] : []), ...(this.deps.personal?['personal_agent']:[]), ...(this.deps.profileArchive ? ['profile'] : [])])
    if (archive.manifest.source_modules?.some(module => !supported.has(module))) throw new AppError('归档含当前版本未支持的数据源，请升级后导入', 400, 'archive_upgrade_required')
    const accountFiles = new Map<string, Uint8Array>()
    for (const [path, content] of archive.files) {
      const parts = path.split('/')
      if (parts[0] !== 'data' || parts[1] !== 'users' || parts.length < 4) continue
      if (parts[2] !== archive.manifest.user_id) throw new AppError('个人归档包含多个账户目录，未导入', 400, 'archive_account_mismatch')
      accountFiles.set(parts.slice(3).join('/'), content)
    }
    let importedResumes: ResumeArchiveSnapshot | undefined
    if (this.deps.resumes) {
      importedResumes = (await this.resumeSnapshot(archive.database, archive.manifest.user_id)).get(archive.manifest.user_id)
      const legacy = await this.deps.resumes.prepareLegacy(archive.manifest.user_id, accountFiles)
      if (legacy.editor || legacy.pdfs.length) {
        if (importedResumes) throw new AppError('归档同时含新简历源与旧简历文件，请先核对内容，未导入', 400, 'archive_source_mismatch')
        importedResumes = legacy
      }
      if (archive.manifest.source_modules?.includes('resume') && !importedResumes) throw new AppError('归档声明了简历源但没有对应快照，未导入', 400, 'invalid_archive_resume')
    }
    let importedTraining: TrainingSettings | undefined
    let importedKnowledge: KnowledgeArchiveSnapshot | undefined
    if (this.deps.knowledge) {
      importedKnowledge = (await this.knowledgeSnapshot(archive.database, archive.manifest.user_id)).get(archive.manifest.user_id)
      const legacy = await this.deps.knowledge.prepareLegacy(archive.manifest.user_id, accountFiles)
      if (legacy) {
        if (importedKnowledge) throw new AppError('归档同时含新知识源与旧知识文件，请先核对内容，未导入', 400, 'archive_source_mismatch')
        importedKnowledge = legacy
      }
      if (archive.manifest.source_modules?.includes('knowledge') && !importedKnowledge) throw new AppError('归档声明了知识源但没有对应快照，未导入', 400, 'invalid_archive_knowledge')
    }
    if (this.deps.training) {
      importedTraining = (await this.trainingSnapshot(archive.database, archive.manifest.user_id)).get(archive.manifest.user_id)
      for (const [path, content] of archive.files) {
        const parts = path.split('/').filter(Boolean)
        if (parts.length < 4 || parts[0] !== 'data' || parts[1] !== 'users') continue
        if (parts[2] !== archive.manifest.user_id) throw new AppError('个人归档包含多个账户目录，未导入', 400, 'archive_account_mismatch')
        if (parts.slice(3).join('/') !== 'settings.json') continue
        const value = trainingFrom(content)
        if (importedTraining && (value.num_questions !== importedTraining.num_questions || value.divergence !== importedTraining.divergence))
          throw new AppError('归档训练偏好的 SQLite 与文件快照不一致，未导入', 400, 'archive_source_mismatch')
        importedTraining = value
      }
    }
    const importedSessions = this.deps.sessions ? (await this.sessionSnapshot(archive.database, archive.manifest.user_id)).get(archive.manifest.user_id) : undefined
    if (archive.manifest.source_modules?.includes('interview_sessions') && !importedSessions) throw new AppError('归档声明了会话源但缺少对应快照，未导入', 400, 'invalid_archive_session')
    const importedPersonal=this.deps.personal?(await this.personalSnapshot(archive.database,archive.manifest.user_id,accountFiles)).get(archive.manifest.user_id):undefined
    if(archive.manifest.source_modules?.includes('personal_agent')&&!importedPersonal)throw new AppError('归档声明了个人资料源但缺少快照',400,'invalid_archive_personal')
    let importedProfileSources: import('../profile/archive.ts').ProfileArchiveSnapshot | undefined
    if (this.deps.profileArchive) {
      importedProfileSources = (await this.profileSnapshot(archive.database, archive.manifest.user_id)).get(archive.manifest.user_id)
      let profileSessions = importedSessions
      if (!profileSessions && archive.database && [...accountFiles.keys()].some(path => path === 'profile/profile.json')) {
        if (!this.deps.database.sessionSnapshot) throw new AppError('旧画像归档缺少会话边界预检端口', 500, 'source_archive_unavailable')
        profileSessions = (await this.deps.database.sessionSnapshot(archive.database, archive.manifest.user_id)).get(archive.manifest.user_id)
      }
      const legacy = await this.deps.profileArchive.prepareLegacy(archive.manifest.user_id, accountFiles, profileSessions?.sessions.filter(session => session.header.status === 'reviewed').map(session => session.id) ?? [])
      if (legacy) {
        if (importedProfileSources) throw new AppError('归档同时含画像源与旧文件，请先核对，未导入', 400, 'archive_source_mismatch')
        importedProfileSources = legacy
      }
      if (archive.manifest.source_modules?.includes('profile') && !importedProfileSources) throw new AppError('归档声明了画像源但缺少对应清单', 400, 'invalid_archive_profile')
    }
    let db = { inserted: 0, skipped: 0 }
    if(archive.database)db=await this.deps.database.importPersonal(archive.database,userId,options.dbStrategy,[...(this.deps.sessions?['interview_sessions']:[]),...(this.deps.personal?['personal_agent']:[])])
    let sourceImported = 0, sourceSkipped = 0
    if (importedTraining && this.deps.training) {
      if (!options.overwriteFiles && await this.deps.training.hasTraining(userId)) sourceSkipped++
      else { await this.deps.training.saveTraining(userId, importedTraining); sourceImported++ }
    }
    if (importedResumes && this.deps.resumes) {
      const result = await this.deps.resumes.import(userId, importedResumes, options.overwriteFiles)
      sourceImported += result.imported; sourceSkipped += result.skipped
    }
    if (importedKnowledge && this.deps.knowledge) {
      const result = await this.deps.knowledge.import(userId, importedKnowledge, options.overwriteFiles)
      sourceImported += result.imported; sourceSkipped += result.skipped
    }
    if (importedSessions && this.deps.sessions) {
      const result = await this.deps.sessions.import(userId, importedSessions, options.dbStrategy === 'overwrite')
      sourceImported += result.imported; sourceSkipped += result.skipped
    }
    if(importedPersonal&&this.deps.personal){const result=await this.deps.personal.import(userId,importedPersonal,options.dbStrategy==='overwrite');sourceImported+=result.imported;sourceSkipped+=result.skipped}
    let requiresProfileResolution = false
    if (importedProfileSources && this.deps.profileArchive) {
      const result = await this.deps.profileArchive.import(userId, importedProfileSources, options.overwriteFiles)
      sourceImported += result.imported; sourceSkipped += result.skipped; requiresProfileResolution = result.requires_choice
    }
    let copied = 0; let skipped = 0; let importedProfile: CandidateProfile | undefined
    for (const [path, content] of archive.files) {
      const parts = path.split('/').filter(Boolean)
      if (parts.length < 4 || parts[0] !== 'data' || parts[1] !== 'users') continue
      const relative = parts.slice(3).join('/')
      if (!relative || relative.split('/').some((part) => part === '..' || part === '.index_cache' || part === '__pycache__')) continue
      if (this.deps.training && relative === 'settings.json') continue
      if (this.deps.resumes && relative.startsWith('resume/')) continue
      if(this.deps.personal&&relative.startsWith('library/'))continue
      if (this.deps.profileArchive && relative.startsWith('profile/')) continue
      if (this.deps.knowledge && /^(?:topics\.json$|\.preset_topics_state\.json$|knowledge\/|high_freq\/)/.test(relative)) continue
      if (relative === 'profile/profile.json') { importedProfile = profileFrom(content); copied += 1; continue }
      if (!options.overwriteFiles && await this.deps.files.exists(userId, relative)) { skipped += 1; continue }
      await this.deps.files.write(userId, relative, content); copied += 1
    }
    if (!this.deps.profileArchive) {
    const profiles = this.deps.profiles!
    await profiles.update(userId, (local) => {
      const merged = importedProfile ? mergeProfiles(local, importedProfile) : local
      Object.assign(local, merged)
    })
    const rebuilt = await this.deps.database.rebuiltStats(userId)
    await profiles.update(userId, (profile) => {
      const stats = record(rebuilt.stats)
      for (const key of ['total_sessions', 'total_answers', 'resume_sessions', 'drill_sessions', 'job_prep_sessions', 'recording_sessions', 'copilot_sessions']) profile.stats[key] = Math.max(Number(profile.stats[key] || 0), Number(stats[key] || 0))
      if (Array.isArray(stats.score_history) && stats.score_history.length) profile.stats.score_history = stats.score_history as Array<Record<string, unknown>>
      if (typeof stats.avg_score === 'number') profile.stats.avg_score = stats.avg_score
      for (const key of ['resume_avg_score', 'drill_avg_score', 'job_prep_avg_score', 'recording_avg_score', 'copilot_avg_score', 'dimension_scores']) if (stats[key] !== undefined) profile.stats[key] = stats[key]
      const topicCounts = record(rebuilt.topic_counts)
      for (const [topic, count] of Object.entries(topicCounts)) { const mastery = profile.topic_mastery[topic]; if (mastery) mastery.session_count = Math.max(Number(mastery.session_count || 0), Number(count || 0)) }
      profile.updated_at = new Date().toISOString()
    })
    }
    await this.deps.database.invalidateDerivedData(userId)
    if(this.deps.personal)await this.deps.personal.invalidate(userId)
    if (this.deps.profileArchive) await this.deps.profileArchive.invalidate(userId)
    return { ok: true, schema_version: archive.manifest.schema_version, current_schema_version: DATA_ARCHIVE_SCHEMA_VERSION, db_inserted: db.inserted, db_skipped: db.skipped, files_copied: copied, files_skipped: skipped,
      ...(this.deps.training || this.deps.resumes || this.deps.knowledge || this.deps.sessions || this.deps.personal || this.deps.profileArchive ? { source_imported: sourceImported, source_skipped: sourceSkipped } : {}),
      ...(this.deps.profileArchive ? { requires_profile_resolution: requiresProfileResolution } : {}), requires_reindex: true }
  }
}
