import { ProfileIndexDigestSchema, SyncProfileExtractionSchema, type SyncProfileBasis, type SyncProfileArtifactBody } from '@techspar/contracts'
import { ProfileSourceCommands, profileCommandDigest, profileCommandId } from './source-commands.ts'
import type { ProfileSourceArtifact } from './source-projection.ts'
import { profileMatchingVectors } from './review-evidence.ts'
import { profileCosine as cosine, object, masteryInput, statsInput, BEHAVIOR_NAMESPACES, BEHAVIOR_ID } from './rules.ts'
import { canonicalSyncJson } from '../sync/model.ts'
export { sm2Update } from './rules.ts'
import type { RequestContext } from '../kernel/context.ts'
import type { DrillProfileObservation } from '../interview/drill-model.ts'
import { AppError, AuthenticationError } from '../kernel/errors.ts'
import { parseJsonResponse } from '../kernel/json.ts'
import { enumValue, finiteNumber, objectArray, record, requiredText, textValue, StructuredOutputError } from '../kernel/structured-output.ts'
import { STRUCTURED_CHAT_OPTIONS } from '../provider/ports.ts'
import type { CandidateProfilePort, TaskExecution } from '../interview/ports.ts'
import type { InterviewSession, TaskRecord } from '../interview/model.ts'
import { fill } from '../interview/prompts.ts'
import type { CandidateProfile, ProfileViewMarker, RetrospectiveResult, WeakPoint } from './model.ts'
import type { ProfileDependencies, ProfileMemorySearchResult, ProfileUseCases } from './ports.ts'

const INFER_ROLE_PROMPT = `根据以下简历内容，推断候选人最可能应聘的岗位名称。给出一个具体岗位，12 个汉字以内；学生可带实习生或校招后缀。只返回岗位名称，不要解释。\n\n{resume}`
const EXTRACT_PROMPT = `你是面试教练分析引擎。根据本次面试记录提取结构化洞察。不要把表达习惯混入知识弱点，不得编造记录中没有的事实。\n\n模式：{mode}\n领域：{topic}\n对话：\n{transcript}\n\n逐题评分：\n{scores}\n\n现有行为信号（尽量复用 ID）：\n{existing_behavior_signals}\n\n复盘：\n{review}\n\n只返回 JSON：{"session_summary":"摘要","weak_points":[{"point":"具体知识薄弱点","topic":"领域"}],"strong_points":[{"point":"具体知识强项","topic":"领域"}],"behavior_signals":[{"action":"ADD|UPDATE|IMPROVE|NOOP","id":"reasoning.example","namespace":"reasoning","polarity":"negative","description":"行为描述","snippet":"本次新证据","evidence_snippet":"改善证据"}],"topic_mastery":{"notes":"掌握情况"},"avg_score":7,"dimension_scores":{"technical_depth":7,"project_articulation":7,"communication":7,"problem_solving":7}}。仅 resume 模式返回四维 dimension_scores，其他模式省略。avg_score 为有效维度的平均分，保留一位小数。行为信号按 action 提供内容：ADD 必须有非空 description 和 snippet；UPDATE 必须有非空 snippet；IMPROVE 必须有非空 evidence_snippet；NOOP 不应用变更。各 action 不适用的文本字段可以省略或填空字符串，但不能使用 null、对象或数组。`
const RETROSPECTIVE_PROMPT = `你是面试教练，请基于「{topic_name}」的多次训练历史生成一份适合窄卡片阅读的 Markdown 回顾。总结整体诊断、逐题得分与依据、进步趋势、稳定强项、反复薄弱点，并给出下一轮训练计划。每个判断必须能在历史中找到依据，不得编造训练记录之外的事实。

当前掌握度：{mastery}

训练历史：
{history}

## 输出要求

- 只输出 Markdown 正文，不要解释生成过程，不要包裹在代码块中。
- 禁止使用 Markdown 表格，不要输出任何由「|」分隔的表格行。当前页面适合窄卡片，表格会降低可读性。
- 只使用当前页面稳定支持的基础 Markdown：标题（#、##、###）、粗体、斜体、无序列表（-）、引用（>）、行内代码、代码块和分割线。
- 不要使用 GFM 表格、任务清单、删除线、HTML、JSX、Mermaid 或数学公式。
- 一级标题只用于报告标题；下面固定使用以下四个二级标题，标题文字必须完全一致：

## 总体诊断

用 2-4 句说明当前掌握度、最近表现和最核心的问题；随后分别用粗体标签「稳定强项」和「反复薄弱点」列出有历史证据支持的内容。必要时使用无序列表，但不要使用有序列表。

## 逐题复盘

先写一句「逐题得分与依据」，然后每道题使用一个独立的粗体行，不要再使用三级或更深标题。格式如下：

**Q1 · 题目或考查点 · 7/10**

- **考查点：** [知识点]
- **关键依据：** [基于回答的具体判断，1-2句话]
- **遗漏与改进：** [最重要的遗漏和下一步改进]

题目较多时，每道题保持简洁；不要把多道题合并到同一段。没有作答的题目明确写「未作答」，不要推测原因。

## 进步趋势

用简短段落或无序列表说明与历史记录相比的变化。只有在至少两次训练记录能够支持时，才描述“进步”“退步”或“稳定”。

## 下一轮训练计划

用 3-5 条无序列表给出按优先级排列的练习动作，每条都要对应前面的薄弱点或遗漏点。

如果历史中没有足够证据支持某个部分，明确写「暂无足够记录」，不要用泛泛的夸奖或推测代替。`
const CONSOLIDATION_PROMPT = `你是面试教练的模式识别引擎。仅从下列活跃薄弱点中归纳跨至少两个领域、比原观察更抽象、可被后续证据证伪的稳定规律。宁可返回空数组，不要编造。\n\n{weak_points}\n\n只返回 JSON：{"patterns":[{"statement":"40字以内的规律","supporting_wp_indices":[0,2],"topic":"cross_cutting","confidence":0.8}]}`

const MEMORY_HALF_LIFE_DAYS = 14
const MEMORY_DECAY_WEIGHT = 0.3
const MEMORY_CANDIDATE_COUNT = 20
const MEMORY_ITEM_CHARS = 600
const MEMORY_CONTEXT_CHARS = 2000
const CONSOLIDATION_MIN_ACTIVE = 5
const CONSOLIDATION_COOLDOWN_MS = 24 * 60 * 60 * 1000

function id(context: RequestContext): string { if (!context.userId) throw new AuthenticationError(); return context.userId }

function validateProfileObservation(value: unknown, path: string, weak: boolean): void {
  const item = record(value, path)
  requiredText(item.point, `${path}.point`)
  if (item.topic !== undefined) requiredText(item.topic, `${path}.topic`)
  if (item.score !== undefined) finiteNumber(item.score, `${path}.score`, 0, 10)
  if (item.confidence !== undefined) finiteNumber(item.confidence, `${path}.confidence`, 0, 1)
  // These known persisted fields survive observation spreads. Check them before
  // any write, while preserving genuinely unknown provider extensions.
  for (const field of ['first_seen', 'last_seen', 'improved_at', 'archived_at', 'archived_reason', 'source', 'axis']) {
    if (item[field] !== undefined) textValue(item[field], `${path}.${field}`)
  }
  if (item.times_seen !== undefined) finiteNumber(item.times_seen, `${path}.times_seen`)
  for (const field of ['improved', 'archived', ...(weak ? ['user_acknowledged'] : [])]) {
    if (item[field] !== undefined && typeof item[field] !== 'boolean') throw new StructuredOutputError('expected a boolean', `${path}.${field}`)
  }
  if (item.history !== undefined) {
    objectArray(item.history, `${path}.history`).forEach((event, index) => {
      for (const field of ['date', 'event', 'evidence']) if (event[field] !== undefined) textValue(event[field], `${path}.history[${index}].${field}`)
      if (event.score !== undefined) finiteNumber(event.score, `${path}.history[${index}].score`, 0, 10)
    })
  }
  if (weak && item.sr !== undefined) {
    const sr = record(item.sr, `${path}.sr`)
    for (const field of ['interval_days', 'ease_factor', 'repetitions', 'last_score']) if (sr[field] !== undefined) finiteNumber(sr[field], `${path}.sr.${field}`)
    if (sr.next_review !== undefined) textValue(sr.next_review, `${path}.sr.next_review`)
  }
  if (weak && item.consolidates !== undefined) {
    if (!Array.isArray(item.consolidates)) throw new StructuredOutputError('expected an array', `${path}.consolidates`)
    item.consolidates.forEach((point, index) => textValue(point, `${path}.consolidates[${index}]`))
  }
}

function validateProfileExtraction(value: unknown): Record<string, unknown> {
  const source = record(value)
  requiredText(source.session_summary, 'session_summary')
  for (const field of ['weak_points', 'strong_points', 'behavior_signals']) if (!Array.isArray(source[field])) throw new StructuredOutputError('expected an array', field)
  const weakPoints = source.weak_points as unknown[]
  const strongPoints = source.strong_points as unknown[]
  for (const [name, items] of [['weak_points', weakPoints], ['strong_points', strongPoints] ] as const) {
    items.forEach((raw, index) => validateProfileObservation(raw, `${name}[${index}]`, name === 'weak_points'))
  }
  const behaviorSignals = source.behavior_signals as unknown[]
  const behaviorIds = new Set<string>()
  behaviorSignals.forEach((raw, index) => {
    const item = record(raw, `behavior_signals[${index}]`)
    const action = enumValue(item.action, ['ADD', 'UPDATE', 'IMPROVE', 'NOOP'] as const, `behavior_signals[${index}].action`)
    const signalId = requiredText(item.id, `behavior_signals[${index}].id`)
    if (behaviorIds.has(signalId)) throw new StructuredOutputError('IDs must be unique', `behavior_signals[${index}].id`)
    behaviorIds.add(signalId)
    const match = signalId.match(BEHAVIOR_ID)
    if (!match || !BEHAVIOR_NAMESPACES.has(match[1]!)) throw new StructuredOutputError('invalid behavior signal id', `behavior_signals[${index}].id`)
    if (item.namespace !== undefined) {
      requiredText(item.namespace, `behavior_signals[${index}].namespace`)
      if (item.namespace !== match[1]) throw new StructuredOutputError('namespace must match id', `behavior_signals[${index}].namespace`)
    } else item.namespace = match[1]
    if (item.polarity !== undefined) enumValue(item.polarity, ['positive', 'negative'] as const, `behavior_signals[${index}].polarity`)
    for (const field of ['description', 'snippet', 'evidence_snippet']) if (item[field] !== undefined) textValue(item[field], `behavior_signals[${index}].${field}`)
    if (action === 'ADD') requiredText(item.description, `behavior_signals[${index}].description`)
    if (action === 'ADD' || action === 'UPDATE') requiredText(item.snippet, `behavior_signals[${index}].snippet`)
    if (action === 'IMPROVE') requiredText(item.evidence_snippet, `behavior_signals[${index}].evidence_snippet`)
  })
  if (source.avg_score !== undefined) finiteNumber(source.avg_score, 'avg_score', 0, 10)
  if (source.dimension_scores !== undefined) {
    const dimensions = record(source.dimension_scores, 'dimension_scores')
    for (const [key, value] of Object.entries(dimensions)) finiteNumber(value, `dimension_scores.${key}`, 0, 10)
  }
  if (source.topic_mastery !== undefined) {
    const mastery = record(source.topic_mastery, 'topic_mastery')
    for (const [topic, raw] of Object.entries(mastery)) {
      // The extraction prompt permits a compact top-level { notes } object
      // when no per-topic mastery details are available.
      if (topic === 'notes' && typeof raw === 'string') continue
      const item = record(raw, `topic_mastery.${topic}`)
      if (item.score !== undefined) finiteNumber(item.score, `topic_mastery.${topic}.score`, 0, 100)
      if (item.coverage !== undefined) finiteNumber(item.coverage, `topic_mastery.${topic}.coverage`, 0, 1)
      if (item.notes !== undefined) requiredText(item.notes, `topic_mastery.${topic}.notes`)
    }
  }
  return source
}

function validateConsolidation(value: unknown, active: readonly WeakPoint[]): Array<Record<string, unknown>> {
  const source = record(value)
  if (!Array.isArray(source.patterns)) throw new StructuredOutputError('expected an array', 'patterns')
  return source.patterns.map((raw, index) => {
    const item = record(raw, `patterns[${index}]`)
    const statement = requiredText(item.statement, `patterns[${index}].statement`)
    if (statement.length > 80) throw new StructuredOutputError('must be at most 80 characters', `patterns[${index}].statement`)
    if (!Array.isArray(item.supporting_wp_indices)) throw new StructuredOutputError('expected an array', `patterns[${index}].supporting_wp_indices`)
    const indexes = item.supporting_wp_indices.map((rawIndex, itemIndex) => {
      if (!Number.isInteger(rawIndex) || (rawIndex as number) < 0 || (rawIndex as number) >= active.length) throw new StructuredOutputError('invalid weak point index', `patterns[${index}].supporting_wp_indices[${itemIndex}]`)
      return rawIndex as number
    })
    if (new Set(indexes).size !== indexes.length || indexes.length < 2) throw new StructuredOutputError('must contain at least two unique weak point indexes', `patterns[${index}].supporting_wp_indices`)
    if (new Set(indexes.map((itemIndex) => active[itemIndex]?.topic).filter(Boolean)).size < 2) throw new StructuredOutputError('must span at least two topics', `patterns[${index}].supporting_wp_indices`)
    if (item.topic !== undefined) requiredText(item.topic, `patterns[${index}].topic`)
    if (item.confidence !== undefined) finiteNumber(item.confidence, `patterns[${index}].confidence`, 0, 1)
    return item
  })
}

function behaviorSummary(profile: CandidateProfile): string {
  const entries = Object.entries(profile.behavior_signals)
  if (!entries.length) return '暂无'
  return entries.slice(0, 20).map(([key, value]) => `- ${key} [${value.improved ? '已改善' : value.polarity || 'negative'}] 出现 ${value.times_seen || 1} 次：${value.description || ''}`).join('\n')
}

function salience(point: WeakPoint): number {
  const seen = String(point.last_seen || point.first_seen || '')
  const age = seen ? Math.max(0, (Date.now() - new Date(seen).getTime()) / 86_400_000) : 0
  return (0.5 ** (age / 30)) * (1 + Math.min(Math.log2(Number(point.times_seen || 1)), 2))
}

export class ProfileService implements ProfileUseCases, CandidateProfilePort {
  private readonly commands: ProfileSourceCommands
  constructor(private readonly deps: ProfileDependencies) { this.commands = new ProfileSourceCommands(deps.repository, deps.embeddings) }

  private async profile(userId: string): Promise<CandidateProfile> { return this.deps.repository.load(userId) }

  private context(userId: string, operation: string): RequestContext {
    const context = this.deps.context(userId, operation)
    if (context.userId !== userId) throw new AppError('画像请求上下文与账户不一致', 401, 'profile_context_mismatch')
    context.signal.throwIfAborted()
    return context
  }

  async semanticHistory(userId: string, topic: string, query = `${topic} 面试薄弱点 常见错误`, topK = 3): Promise<ProfileMemorySearchResult[]> {
    const context = this.context(userId, 'memory-search')
    {
      const source = this.deps.repository.memorySource(userId), basis = source.basis
      this.deps.repository.assertBasis(userId, basis)
      if (!source.entries.some(row => ['session_summary', 'insight'].includes(row.chunkType))) return []
      const configuration = ProfileIndexDigestSchema.parse(await this.deps.embeddings.signature(context))
      const rows = (await this.deps.memories.memories(context)).filter(row => ['session_summary', 'insight'].includes(row.chunkType))
      if (!rows.length) return []
      const queryVector = profileMatchingVectors([query], await this.deps.embeddings.embed(context, [query])).get(query.trim())!
      context.signal.throwIfAborted()
      if (await this.deps.embeddings.signature(context) !== configuration) throw new AppError('画像检索期间 embedding 配置已变化，请重建索引', 409, 'profile_index_stale')
      this.deps.repository.assertBasis(userId, basis)
      const now = Date.now()
      const ranked = rows.map((row) => {
        const timestamp = Date.parse(row.createdAt)
        const age = Number.isFinite(timestamp) ? Math.max(0, (now - timestamp) / 86_400_000) : 0
        const decay = MEMORY_DECAY_WEIGHT * (0.5 ** (age / MEMORY_HALF_LIFE_DAYS)) + (1 - MEMORY_DECAY_WEIGHT)
        return { chunkType: row.chunkType, content: row.content, ...(row.topic ? { topic: row.topic } : {}), ...(row.sessionId ? { sessionId: row.sessionId } : {}), createdAt: row.createdAt, score: cosine(queryVector, row.embedding) * decay }
      }).filter((row) => Number.isFinite(row.score) && row.score > 0 && row.content.trim()).sort((left, right) => right.score - left.score).slice(0, MEMORY_CANDIDATE_COUNT)
      const sessions = new Map<string, ProfileMemorySearchResult>()
      const candidates: ProfileMemorySearchResult[] = []
      for (const row of ranked) {
        const existing = row.sessionId ? sessions.get(row.sessionId) : undefined
        if (existing) {
          // An insight already contains its session summary. Keep that richer
          // representation at the session's best decayed relevance score.
          if (row.chunkType === 'insight' && existing.chunkType !== 'insight') {
            Object.assign(existing, row, { score: existing.score })
          }
        } else {
          const candidate = { ...row }
          candidates.push(candidate)
          if (row.sessionId) sessions.set(row.sessionId, candidate)
        }
      }
      const seen = new Set<string>()
      return candidates.filter((row) => {
        const content = row.content.trim()
        if (seen.has(content)) return false
        seen.add(content)
        return true
      }).slice(0, Math.max(1, topK))
    }
  }

  async get(context: RequestContext): Promise<CandidateProfile> {
    const userId = id(context)
    const profile = await this.profile(userId)
    const { _pending_memory: _, _drill_applied_attempts: __, ...publicProfile } = profile
    if (!Object.keys(object(publicProfile.session_extractions)).length) delete publicProfile.session_extractions
    return { ...publicProfile, due_reviews: (await this.dueReviews(context)).map((point) => ({ point: point.point, topic: point.topic, next_review: object(point.sr).next_review })) }
  }

  async targetRole(userId: string): Promise<string> { return (await this.profile(userId)).target_role || '' }

  sourceBasis(userId: string): SyncProfileBasis {
    const basis = this.deps.repository.snapshot(userId).basis
    this.deps.repository.assertBasis(userId, basis)
    return basis
  }

  async recordDrillAttempt(context: RequestContext, observation: DrillProfileObservation): Promise<void> {
    const userId = id(context), input = this.deps.reviewInputs.captureProfileInput(userId, observation.session_id)
    await this.commands.drill(context, input, observation, () => this.deps.reviewInputs.assertProfileInput(userId, input))
  }
  async updateTargetRole(userId: string, role: string): Promise<void> {
    const value = role.trim(); if (!value) throw new AppError('目标岗位不能为空', 422, 'invalid_profile_identity')
    this.commands.identity(this.context(userId, 'target-role'), { target_role: value }, this.sourceBasis(userId))
  }
  async addPredictedWeakPoints(input: { userId: string; topic: string; points: string[]; prepId: string; sourceHash: string; profileBasis?: SyncProfileBasis; execution?: TaskExecution }): Promise<void> {
    const context = this.context(input.userId, `predicted:${input.prepId}`)
    if (!input.profileBasis) throw new AppError('预测成果缺少生成时的画像源版本', 409, 'profile_input_required')
    const artifactId = await profileCommandId('prep-prediction', `${input.prepId}/${input.sourceHash}`)
    const stored = this.deps.repository.artifact(input.userId, artifactId)
    const body: SyncProfileArtifactBody = { kind: 'predicted', prep_id: input.prepId, source_hash: input.sourceHash, topic: input.topic, points: input.points }
    const artifact = stored ?? await this.commands.preserve(context, artifactId, input.profileBasis, body, { input_manifest_hash: input.sourceHash, accepted_at: new Date().toISOString() }, () => input.execution?.assertActive(), input.execution)
    if (artifact.body.kind !== 'predicted' || JSON.stringify(artifact.body.points) !== JSON.stringify(input.points) || artifact.body.topic !== input.topic || artifact.body.source_hash !== input.sourceHash) throw new AppError('预测请求身份已用于不同成果', 409, 'profile_nonce_reused')
    await this.commands.bindPredicted(context, artifact, () => input.execution?.assertActive(), input.execution)
  }

  async summary(userId: string, topic?: string, memoryQuery?: string): Promise<string> {
    const profile = await this.profile(userId)
    const parts: string[] = []
    const weak = profile.weak_points.filter((point) => point.source !== 'consolidated' && !point.improved && !point.archived && point.axis !== 'performance' && (!topic || point.topic === topic)).sort((a, b) => salience(b) - salience(a)).slice(0, topic ? 10 : 6)
    if (weak.length) parts.push(`已知知识薄弱点：${weak.map((point) => point.point).join('、')}`)
    const consolidated = profile.weak_points.filter((point) => point.source === 'consolidated' && !point.improved && !point.archived).sort((a, b) => Number(b.confidence ?? 0.7) - Number(a.confidence ?? 0.7)).slice(0, 3)
    if (consolidated.length) parts.push(`跨会话规律：\n${consolidated.map((point) => `- ${point.point}`).join('\n')}`)
    const strong = [...profile.strong_points].sort((a, b) => String(b.first_seen || '').localeCompare(String(a.first_seen || ''))).slice(0, 5)
    if (strong.length) parts.push(`知识强项：${strong.map((point) => point.point).join('、')}`)
    const behaviors = Object.entries(profile.behavior_signals).filter(([, value]) => !value.improved && (value.polarity || 'negative') === 'negative').sort(([, left], [, right]) => salience(right as WeakPoint) - salience(left as WeakPoint)).slice(0, 6)
    if (behaviors.length) parts.push(`行为模式短板：\n${behaviors.map(([key, value]) => `- ${key}: ${value.description || ''}`).join('\n')}`)
    if (profile.stats.total_sessions) parts.push(`已完成 ${profile.stats.total_sessions} 次模拟面试`)
    if (topic) {
      const mastery = profile.topic_mastery[topic]
      if (mastery) parts.push(`${topic} 掌握度：${mastery.score ?? Number(mastery.level || 0) * 20}/100 — ${mastery.notes || ''}`)
      const today = new Date().toISOString().slice(0, 10)
      const due = profile.weak_points.filter((point) => point.topic === topic && point.source !== 'consolidated' && (!point.improved || !!point.drill_source) && !point.archived && point.axis !== 'performance' && String(object(point.sr).next_review || '2000-01-01') <= today).sort((left, right) => Number(object(left.sr).ease_factor || 2.5) - Number(object(right.sr).ease_factor || 2.5)).slice(0, 5)
      if (due.length) parts.push(`本轮到期复习：${due.map((point) => point.point).join('、')}`)
      const query = [
        `检索有助于本轮专项训练的历史表现。训练主题：${topic}`,
        memoryQuery?.trim().slice(0, 1500),
        due.length ? `优先复习：${due.map((point) => point.point).join('、').slice(0, 400)}` : '',
        weak.length ? `当前薄弱点：${weak.map((point) => point.point).join('、').slice(0, 400)}` : '',
      ].filter(Boolean).join('\n')
      const insights = await this.semanticHistory(userId, topic, query)
      if (insights.length) {
        const history = insights.map((item) => `- [${item.topic || '未分类'} · ${item.createdAt.slice(0, 10)}] ${item.content.slice(0, MEMORY_ITEM_CHARS)}`).join('\n').slice(0, MEMORY_CONTEXT_CHARS)
        parts.push(`历史语义洞察（历史表现，以当前画像的改善和纠正状态为准）：\n${history}`)
      }
    }
    return parts.join('\n') || '新用户，暂无历史数据'
  }

  async inferTargetRole(context: RequestContext) {
    const resume = await this.deps.resume.text(context)
    if (!resume) throw new AppError('请先上传简历', 400)
    const role = (await this.deps.ai.complete(context, [{ role: 'system', content: '你是岗位推断引擎。只返回岗位名称，不要其他内容。' }, { role: 'user', content: fill(INFER_ROLE_PROMPT, { resume }) }])).trim().replace(/^["「]|["」]$/g, '').trim()
    if (!role) throw new AppError('推断失败，请手动填写', 500)
    return { target_role: role }
  }

  async viewed(context: RequestContext): Promise<ProfileViewMarker> {
    const userId = id(context), profile = await this.profile(userId)
    const marker = { at: new Date().toISOString(), total_sessions: profile.stats.total_sessions, topic_scores: Object.fromEntries(Object.entries(profile.topic_mastery).map(([topic, mastery]) => [topic, Number(mastery.score ?? Number(mastery.level || 0) * 20)])) }
    this.deps.repository.viewed(userId, marker)
    return marker
  }

  async feedback(context: RequestContext, point: string, verdict: string): Promise<WeakPoint> {
    if (!point.trim() || !['accurate', 'inaccurate', 'acknowledged'].includes(verdict)) throw new AppError('需要 point 和 verdict (accurate|inaccurate|acknowledged)', 400)
    const userId = id(context), snapshot = this.deps.repository.snapshot(userId)
    const matches = snapshot.profile.weak_points.filter(item => item.source === 'consolidated' && item.point === point && !item.archived)
    if (!matches.length) throw new AppError('未找到该规律', 404)
    if (matches.length > 1) throw new AppError('该规律对应多个独立事实，需要明确选择', 409, 'profile_fact_choice_required')
    const target = matches[0]!
    await this.commands.feedback(context, String(target.fact_id), verdict as 'accurate' | 'inaccurate' | 'acknowledged', crypto.randomUUID(), new Date().toISOString(), snapshot.basis)
    return this.deps.repository.snapshot(userId).profile.weak_points.find(value => value.fact_id === target.fact_id)!
  }

  async dueReviews(context: RequestContext, topic?: string): Promise<WeakPoint[]> {
    const today = new Date().toISOString().slice(0, 10)
    return (await this.profile(id(context))).weak_points.filter((point) => (!point.improved || !!point.drill_source) && !point.archived && point.source !== 'consolidated' && point.axis !== 'performance' && (!topic || point.topic === topic) && String(object(point.sr).next_review || '2000-01-01') <= today).sort((a, b) => Number(object(a.sr).ease_factor || 2.5) - Number(object(b.sr).ease_factor || 2.5))
  }

  async topicHistory(context: RequestContext, topic: string) { return this.deps.sessions.reviewedByTopic(id(context), topic) }

  async retrospective(context: RequestContext, topic: string) {
    const userId = id(context)
    if (!(await this.deps.sessions.reviewedByTopic(userId, topic)).length) throw new AppError('该领域暂无训练记录', 400)
    const taskId = `retro_${topic}_${userId.slice(0, 8)}`
    const existing = await this.deps.tasks.get(taskId, userId)
    if (!existing || !['pending', 'running'].includes(existing.status)) await this.deps.tasks.enqueue({ taskId, userId, type: 'retrospective', payload: { topic } })
    return { task_id: taskId, status: 'pending' as const }
  }

  async runRetrospectiveTask(task: TaskRecord, execution?: TaskExecution): Promise<RetrospectiveResult> {
    const topic = String(task.payload.topic || ''), userId = task.user_id
    const context = this.context(userId, `task:${task.task_id}`)
    this.attachProfileGuard(userId, execution)
    const snapshot = this.deps.repository.snapshot(userId), pending = snapshot.pending_artifacts.filter(value => value.body.kind === 'retrospective' && value.body.topic === topic)
    if (pending.length > 1) throw new AppError('有多份待处理回顾，请先选择', 409, 'profile_material_choice_required')
    let artifact: ProfileSourceArtifact
    if (pending[0]) {
      artifact = pending[0]
      const retained = artifact.meta.history_input
      if (!retained) throw new AppError('已保存回顾缺少完整原历史输入，请恢复材料', 409, 'profile_input_required')
      const inputs = retained.sessions.map(input => this.deps.reviewInputs.readProfileInput(userId, input.session_id, input.revision, input.source))
      const assertInput = () => {
        this.deps.reviewInputs.assertTopicProfileInputs(userId, topic, inputs)
        if ((this.deps.topicName(userId, topic) ?? null) !== retained.topic_name) throw new AppError('画像回顾的领域名称已变化，原成果保留', 409, 'profile_source_stale')
      }
      execution?.addGuard(assertInput)
      await this.commands.bindRetrospective(context, artifact, assertInput, execution)
    } else {
      const inputs = this.deps.reviewInputs.captureTopicProfileInputs(userId, topic), sessions = inputs.map(input => input.session)
      if (!sessions.length) throw new AppError('该领域暂无训练记录', 400)
      const capturedName = this.deps.topicName(userId, topic), topicName = capturedName || topic
      const assertInput = () => {
        this.deps.reviewInputs.assertTopicProfileInputs(userId, topic, inputs)
        if (this.deps.topicName(userId, topic) !== capturedName) throw new AppError('画像回顾的领域名称已变化，原成果保留', 409, 'profile_source_stale')
      }
      execution?.addGuard(assertInput)
      this.deps.repository.assertBasis(userId, snapshot.basis); assertInput(); execution?.assertActive()
      const history = sessions.map(session => `### ${session.created_at.slice(0, 10)}\n${session.review || ''}\n评分：${JSON.stringify(session.scores)}`).join('\n\n'), mastery = snapshot.profile.topic_mastery[topic] || {}
      const raw = await this.deps.ai.complete(context, [{ role: 'system', content: '你是面试教练。用 Markdown 生成回顾报告。' }, { role: 'user', content: fill(RETROSPECTIVE_PROMPT, { topic_name: topicName, mastery: `${mastery.score ?? Number(mastery.level || 0) * 20}/100 — ${mastery.notes || ''}`, history }) }])
      try { context.signal.throwIfAborted(); if (!raw.trim()) throw new AppError('模型返回空回顾，原输入保留', 502, 'invalid_profile_output') }
      catch (error) { return this.preserveRaw(execution, raw, { basis: snapshot.basis, inputs, topic_name: capturedName }, error) }
      artifact = await this.commands.preserve(context, crypto.randomUUID(), snapshot.basis, { kind: 'retrospective', topic, topic_name: topicName, text: raw.trim(), session_ids: sessions.map(session => session.session_id), session_count: sessions.length },
        { input_manifest_hash: await profileCommandDigest({ basis: snapshot.basis, inputs: inputs.map(input => ({ source: input.source, revision: input.revision, session_id: input.session.session_id })), topic_name: capturedName ?? null }), accepted_at: new Date().toISOString(),
          history_input: { topic_name: capturedName ?? null, sessions: inputs.map(input => ({ session_id: input.session.session_id, revision: input.revision, source: input.source })) } }, assertInput, execution)
      await this.commands.bindRetrospective(context, artifact, assertInput, execution)
    }
    const body = artifact.body as Extract<SyncProfileArtifactBody, { kind: 'retrospective' }>
    return { topic, topic_name: body.topic_name, retrospective: body.text, retrospective_at: artifact.meta.accepted_at, session_count: body.session_count }
  }

  private attachProfileGuard(userId: string, execution?: TaskExecution): void {
    if (!execution) return
    const token = this.deps.sourceTaskToken()
    if (!token) throw new AppError('画像任务缺少真实源执行上下文', 401, 'profile_task_context_required')
    const fence = this.deps.repository.captureFence(userId)
    execution.addGuard(() => { if (!this.deps.repository.allowsFence(userId, fence, token)) throw new AppError('画像任务的输入源已变化', 409, 'source_writer_fenced') })
  }
  private assertAcceptedReview(userId: string, artifact: ProfileSourceArtifact): void {
    const retained = artifact.meta.review_input, body = artifact.body
    if (!retained || body.kind !== 'review') throw new AppError('已接受画像成果缺少原会话输入，请恢复材料', 409, 'profile_input_required')
    const original = this.deps.reviewInputs.readProfileInput(userId, retained.session_id, retained.revision, retained.source).session
    const current = this.deps.reviewInputs.captureProfileInput(userId, retained.session_id).session
    const modelInput = (session: InterviewSession) => ({ mode: session.mode, topic: session.topic, questions: session.questions, transcript: session.transcript, scores: session.scores, review: session.review })
    const canonical = (value: unknown) => canonicalSyncJson(value as Parameters<typeof canonicalSyncJson>[0])
    const { source_hash: _hash, mastery, ...statistics } = body.session
    // Resume metrics written from this very extraction are accepted output. Other input/score changes require explicit recovery.
    if (canonical(modelInput(original)) !== canonical(modelInput(current)) || canonical(statsInput(current, body.extraction)) !== canonical(statistics) || canonical(masteryInput(current, body.extraction)) !== canonical(mastery))
      throw new AppError('已接受画像成果的会话输入已变化，请恢复原材料或建立新分支', 409, 'profile_source_stale')
  }
  private async preserveRaw(execution: TaskExecution | undefined, raw: string, input: Record<string, unknown>, error: unknown): Promise<never> {
    if (execution) {
      try { await execution.preserveCandidate({ kind: 'profile_model_raw', raw, input }, error instanceof AppError && error.code ? error.code : 'invalid_profile_output') }
      catch (recordError) { throw new AggregateError([error, recordError], '画像生成失败，原模型输出保全也失败') }
    }
    throw error
  }
  private async consolidate(userId: string, execution?: TaskExecution): Promise<void> {
    const snapshot = this.deps.repository.snapshot(userId), pending = snapshot.pending_artifacts.filter(artifact => artifact.body.kind === 'consolidation')
    const context = this.context(userId, 'consolidation')
    if (pending.length > 1) throw new AppError('有多份待处理的画像归纳，请先选择', 409, 'profile_material_choice_required')
    if (pending[0]) { await this.commands.bindConsolidation(context, pending[0], () => execution?.assertActive(), execution); return }
    const profile = snapshot.profile, active = profile.weak_points.filter(point => (point.source || 'observed') === 'observed' && point.axis !== 'performance' && !point.improved && !point.archived)
    if (active.length < CONSOLIDATION_MIN_ACTIVE || new Set(active.map(point => point.topic).filter(Boolean)).size < 2) return
    const last = Date.parse(profile.last_consolidation_at || '')
    if (Number.isFinite(last) && Date.now() - last < CONSOLIDATION_COOLDOWN_MS) return
    this.deps.repository.assertBasis(userId, snapshot.basis)
    const formatted = active.map((point, index) => `[${index}] ${point.point} (领域: ${point.topic || '未知'}, 观察 ${point.times_seen ?? 1} 次)`).join('\n')
    execution?.assertActive()
    const raw = await this.deps.ai.complete(context, [{ role: 'system', content: '你是模式识别引擎。只返回 JSON。' }, { role: 'user', content: fill(CONSOLIDATION_PROMPT, { weak_points: formatted }) }], STRUCTURED_CHAT_OPTIONS)
    let body: SyncProfileArtifactBody
    try { context.signal.throwIfAborted(); body = { kind: 'consolidation', supporting_facts: active as Extract<SyncProfileArtifactBody, { kind: 'consolidation' }>['supporting_facts'], patterns: validateConsolidation(parseJsonResponse(raw), active) as Extract<SyncProfileArtifactBody, { kind: 'consolidation' }>['patterns'] } }
    catch (error) { return this.preserveRaw(execution, raw, { basis: snapshot.basis, supporting_facts: active }, error) }
    const artifact = await this.commands.preserve(context, crypto.randomUUID(), snapshot.basis, body, { input_manifest_hash: await profileCommandDigest({ basis: snapshot.basis, supporting_facts: active }), accepted_at: new Date().toISOString() }, () => execution?.assertActive(), execution)
    await this.commands.bindConsolidation(context, artifact, () => execution?.assertActive(), execution)
  }

  async afterReview(input: { userId: string; session: InterviewSession; execution?: TaskExecution }): Promise<Record<string, unknown>> {
    const context = this.context(input.userId, input.session.session_id), execution = input.execution
    if (input.session.user_id !== input.userId) throw new AppError('画像复盘与账户不一致', 401, 'profile_input_mismatch')
    const state = this.deps.repository.reviewState(input.userId, input.session.session_id)
    if (state.kind === 'unproven' || state.kind === 'historical' && !state.extraction) throw new AppError('旧画像无法证明该会话的提取边界，需要先确认历史材料', 409, 'profile_historical_boundary')
    if (state.kind === 'historical') return state.extraction!
    if (state.kind === 'artifact' && state.applied) { this.assertAcceptedReview(input.userId, state.artifact); this.attachProfileGuard(input.userId, execution); await this.consolidate(input.userId, execution); return (state.artifact.body as Extract<SyncProfileArtifactBody, { kind: 'review' }>).extraction }
    this.attachProfileGuard(input.userId, execution)
    let artifact: ProfileSourceArtifact
    let captured: import('./ports.ts').ProfileReviewInputSnapshot
    if (state.kind === 'artifact') {
      artifact = state.artifact
      const retained = artifact.meta.review_input
      if (!retained) throw new AppError('已保存画像成果缺少完整原会话输入，请恢复材料', 409, 'profile_input_required')
      captured = this.deps.reviewInputs.readProfileInput(input.userId, retained.session_id, retained.revision, retained.source)
    } else {
      captured = this.deps.reviewInputs.captureProfileInput(input.userId, input.session.session_id)
      const before = this.deps.repository.snapshot(input.userId)
      this.deps.repository.assertBasis(input.userId, before.basis)
      const session = captured.session
      if (session.review == null) throw new AppError('画像提取需要已保存复盘', 409, 'profile_input_required')
      const transcript = session.transcript.map(message => `${message.role === 'user' ? '候选人' : '面试官'}: ${message.content}`).join('\n')
      this.deps.reviewInputs.assertProfileInput(input.userId, captured); execution?.assertActive()
      const raw = await this.deps.ai.complete(context, [{ role: 'system', content: '你是面试分析引擎。只返回 JSON。' }, { role: 'user', content: fill(EXTRACT_PROMPT, { mode: session.mode, topic: session.topic || '综合', transcript, scores: JSON.stringify(session.scores), existing_behavior_signals: behaviorSummary(before.profile), review: session.review }) }], STRUCTURED_CHAT_OPTIONS)
      const at = new Date().toISOString()
      let extraction: Record<string, unknown>, body: SyncProfileArtifactBody
      try { context.signal.throwIfAborted(); extraction = SyncProfileExtractionSchema.parse(validateProfileExtraction(parseJsonResponse(raw))); body = this.commands.reviewBody(captured, extraction, at) }
      catch (error) { return this.preserveRaw(execution, raw, { basis: before.basis, review_input: { session_id: session.session_id, revision: captured.revision, source: captured.source } }, error) }
      const retained = { session_id: session.session_id, revision: captured.revision, source: captured.source }
      artifact = await this.commands.preserve(context, crypto.randomUUID(), before.basis, body, { input_manifest_hash: await profileCommandDigest({ basis: before.basis, review_input: retained }), accepted_at: at, review_input: retained }, () => this.deps.reviewInputs.assertProfileInput(input.userId, captured), execution)
    }
    await this.commands.bindReview(context, artifact, captured, () => this.deps.reviewInputs.assertProfileInput(input.userId, captured), execution)
    await this.consolidate(input.userId, execution)
    return (artifact.body as Extract<SyncProfileArtifactBody, { kind: 'review' }>).extraction
  }

}
