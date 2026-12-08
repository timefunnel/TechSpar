import { AppError, AuthenticationError } from '../kernel/errors.ts'
import { parseJsonResponse } from '../kernel/json.ts'
import type { RequestContext } from '../kernel/context.ts'
import type { SourceWriter } from '../kernel/source-unit-of-work.ts'
import { fill } from '../interview/prompts.ts'
import { STRUCTURED_CHAT_OPTIONS, type ChatMessage } from '../provider/ports.ts'
import { SyncCopilotOutputSchema, type SyncCopilotOutput } from '@techspar/contracts'
import { operationDigest } from '../kernel/operation-identity.ts'
import { canonicalSyncJson } from '../sync/model.ts'
import type { CopilotClientMessage, CopilotConversationTurn, CopilotServerEvent, CopilotSessionState } from './model.ts'
import type { CopilotDependencies, CopilotRealtimeConnection, CopilotRealtimeUseCases, RealtimeAsrSession } from './ports.ts'
import { COPILOT_ADVICE_PROMPT, COPILOT_HR_PROFILE_PROMPT, COPILOT_MONITOR_PROMPT } from './prompts.ts'
import { StrategyNavigator } from './strategy.ts'
import { validateHrProfile, validateMonitor } from './realtime-output.ts'

function object(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {} }
function items(value: unknown): Array<Record<string, unknown>> { return Array.isArray(value) ? value.map(object) : [] }
function strings(value: unknown): string[] { return Array.isArray(value) ? value.map(String) : [] }
type RealtimeInput = { state: CopilotSessionState; prep: Record<string, unknown>; prepRevision?: string }
function conversationText(turns: CopilotConversationTurn[]): string { return turns.map((turn) => `${turn.role === 'hr' ? 'HR' : '候选人'}: ${turn.text}`).join('\n') }
function summaryPoints(values: unknown, limit: number): string { return items(values).slice(0, limit).map((item) => String(item.point || JSON.stringify(item))).join('; ') || '无' }

class RealtimeConnection implements CopilotRealtimeConnection {
  private state?: CopilotSessionState
  private prep: Record<string, unknown> = {}
  private navigator?: StrategyNavigator
  private asrs = new Map<string, RealtimeAsrSession>()
  private audioEpoch = 0
  private dualAudio = false
  private stopped = false
  private closed = false
  private closing?: Promise<void>
  private chain = Promise.resolve()
  private answer?: AbortController
  private answerRunning = false
  private answerInput?: CopilotClientMessage
  private prepRevision?: string
  private sessionController = new AbortController()
  private readonly background = new Set<Promise<void>>()
  private readonly backgroundStorageErrors: unknown[] = []
  private publications = Promise.resolve()
  private readonly owner = crypto.randomUUID()
  private readonly sourceWriter?: SourceWriter

  constructor(private readonly deps: CopilotDependencies, private readonly context: RequestContext, private readonly sessionId: string, private readonly sink: (event: CopilotServerEvent) => Promise<void>) {
    this.sourceWriter = deps.sourceScope?.current()
    if (deps.sourceScope && (!this.sourceWriter || !deps.sourceScope.permits(this.userId()))) throw new AuthenticationError('实时会话缺少有效的源写授权')
  }
  private scoped<T>(action: () => T): T {
    if (!this.deps.sourceScope) return action()
    return this.deps.sourceScope.run(this.sourceWriter!, () => {
      if (!this.deps.sourceScope!.permits(this.userId())) throw new AuthenticationError('实时会话授权已失效')
      return action()
    })
  }

  private emit(event: CopilotServerEvent): Promise<void> {
    if (this.closed || this.context.signal.aborted) return Promise.resolve()
    return this.sink(event)
  }

  handle(message: CopilotClientMessage, fromAsr = false): Promise<void> {
    return this.scoped(() => this.enqueue(message, fromAsr))
  }
  private enqueue(message: CopilotClientMessage, fromAsr: boolean): Promise<void> {
    if (message.type === 'retry_answer' && this.answerRunning) return Promise.reject(new AppError('原回答仍在执行，请先确认其结果', 409, 'copilot_answer_busy'))
    if (this.deps.repository.isSourced && !fromAsr && (message.type === 'manual' || message.type === 'candidate_response') && (!message.message_id || message.parent_message_id === undefined)) return Promise.reject(new AppError('客户端缺少发言身份或父消息，请升级后再提交', 409, 'copilot_client_upgrade_required'))
    let answer: AbortController | undefined
    if (message.type === 'manual' && message.text?.trim()) {
      const previous = this.answerInput
      if (message.message_id && this.state?.conversation.some(turn => turn.message_id === message.message_id)) {
        answer = undefined // Confirming an existing input must not cancel another active answer.
      } else if (message.message_id && previous?.type === 'manual' && previous.message_id === message.message_id) {
        if (message.text.trim() !== previous.text?.trim() || message.parent_message_id !== previous.parent_message_id) return Promise.reject(new AppError('同一发言身份的输入已变化，原请求保留', 409, 'copilot_request_conflict'))
        answer = this.answer
      } else {
        if (!fromAsr && this.state && message.parent_message_id !== undefined && message.parent_message_id !== (this.state.conversation.at(-1)?.message_id ?? null)) return Promise.reject(new AppError('发言前的会话已变化，请刷新后确认原输入顺序', 409, 'copilot_input_changed'))
        this.answer?.abort(); answer = new AbortController(); this.answer = answer; this.answerInput = structuredClone(message)
      }
    } else if (message.type === 'stop' || message.type === 'start') this.answer?.abort()
    const next = this.chain.then(() => this.route(message, answer, fromAsr)).catch((error) => {
      if (!answer?.signal.aborted) throw error
      return this.emit({ type: 'error', message: '上一回答已取消，已返回的原材料保留' })
    })
    this.chain = next.catch(() => {})
    return next
  }

  private async route(message: CopilotClientMessage, answer?: AbortController, fromAsr = false): Promise<void> {
    if (this.closed || this.context.signal.aborted) return
    if (message.type === 'start') { try { await this.start(message.prep_id || '', message.audio_mode === 'dual') } catch (error) { this.stopped = true; await this.emit({ type: 'error', message: `初始化失败: ${error instanceof Error ? error.message : String(error)}` }) }; return }
    if (message.type === 'stop') { await this.stop(); return }
    if (!this.state || this.stopped) return
    if (message.type === 'manual' && message.text?.trim()) await this.utterance(message.text.trim(), 'hr', answer, message.message_id, fromAsr ? undefined : message.parent_message_id)
    if (message.type === 'retry_answer') await this.retryAnswer(message)
    if (message.type === 'candidate_response' && message.text.trim()) await this.utterance(message.text.trim(), 'candidate', undefined, message.message_id, fromAsr ? undefined : message.parent_message_id)
  }

  private userId(): string { if (!this.context.userId) throw new AuthenticationError(); return this.context.userId }

  private async start(prepId: string, dualAudio: boolean): Promise<void> {
    if (!prepId) throw new AppError('Prep session not ready', 400)
    this.context.signal.throwIfAborted(); this.stopped = true
    this.sessionController.abort(); this.sessionController = new AbortController()
    await this.stopAsr()
    const record = await this.deps.repository.getPrep(prepId, this.userId())
    if (!record || record.status !== 'done' || !record.result) throw new AppError('Prep session not ready', 400)
    const stored = await this.deps.repository.loadSession(this.sessionId, this.userId())
    if (record.read_only || stored?.read_only) throw new AppError('来自其他设备的 Copilot 准备或会话只读，请在原设备继续', 409, 'copilot_read_only')
    if (stored && stored.prep_id !== prepId) throw new AppError('已有会话的原准备不可替换，请创建新会话', 409, 'copilot_input_changed')
    const task = await this.deps.tasks.get(`copilot_prep:${prepId}`, this.userId())
    if (task && task.status !== 'done') throw new AppError('原准备任务尚未完成，请先确认或完成绑定', 409, 'copilot_prep_incomplete')
    const now = new Date().toISOString(), state: CopilotSessionState = stored ? { ...stored, status: 'active', updated_at: now } : { session_id: this.sessionId, user_id: this.userId(), prep_id: prepId, conversation: [], last_node_id: null, turn_count: 0, status: 'active', created_at: now, updated_at: now }
    await this.deps.repository.saveSession(state)
    const navigator = new StrategyNavigator(object(record.result.question_strategy_tree))
    await this.emit({ type: 'progress', message: '正在预计算策略树 embedding...' })
    await navigator.prepare(this.context, this.deps.embeddings)
    if (this.closed || this.context.signal.aborted) return
    await this.assertInput(state, record.source_revision)
    await this.deps.repository.saveSession(state)
    this.state = state; this.prep = record.result; this.prepRevision = record.source_revision; this.navigator = navigator
    this.stopped = false
    const services = (await this.deps.settings.loadProvider(this.userId())).services
    const key = this.deps.asrConfig?.apiKey || services.dashscope_api_key
    const workspaceId = this.deps.asrConfig?.apiKey ? this.deps.asrConfig.workspaceId : services.dashscope_workspace_id
    if (this.closed || this.context.signal.aborted) return
    await this.assertInput(this.state, this.prepRevision)
    await this.deps.repository.saveSession(this.state)
    this.dualAudio = dualAudio
    const epoch = this.audioEpoch
    const active = () => epoch === this.audioEpoch && !this.stopped && !this.closed && !this.context.signal.aborted
    if (key) {
      try {
        for (const source of dualAudio ? ['system', 'microphone'] : ['system']) {
          if (!active()) return
          const sourceRole = source === 'microphone' ? 'candidate' : 'hr'
          const asr = this.deps.asr.create({
            apiKey: key,
            workspaceId,
            onInterim: (text) => active() ? this.emit({ type: 'asr_interim', text, ...(dualAudio ? { role: sourceRole } : {}) }) : Promise.resolve(),
            onFinal: (text, legacyRole) => this.scoped(async () => {
              if (!active()) return
              const role = dualAudio ? sourceRole : legacyRole || 'hr'
              const messageId = crypto.randomUUID()
              await this.emit({ type: 'asr_final', text, role, ...(this.deps.repository.isSourced ? { message_id: messageId } : {}) })
              if (!active()) return
              try { await this.handle(role === 'candidate' ? { type: 'candidate_response', text, message_id: messageId } : { type: 'manual', text, message_id: messageId }, true) }
              catch (error) { await this.emit({ type: 'error', message: error instanceof Error ? error.message : String(error) }) }
            }),
            onError: async (message) => {
              if (!active()) return
              await this.emit({ type: 'error', message: dualAudio ? `ASR (${source === 'system' ? '对方' : '自己'}): ${message}` : `ASR: ${message}` })
              // Do not silently continue with only one speaker after a channel fails.
              if (dualAudio) await this.stopAsr()
            },
          })
          this.asrs.set(source, asr)
          await asr.start(this.context.signal)
        }
        if (active()) await this.emit({ type: 'progress', message: dualAudio ? '双路语音识别已就绪' : '语音识别已就绪' })
      } catch { await this.stopAsr(); await this.emit({ type: 'progress', message: '语音识别不可用，请使用手动输入' }) }
    } else await this.emit({ type: 'progress', message: '未配置 DashScope API Key，请使用手动输入' })
    if (this.closed || this.context.signal.aborted) return
    await this.emit({ type: 'started', session_id: this.sessionId, ...(dualAudio ? { audio_ready: this.asrs.size === 2 } : {}), ...(this.deps.repository.isSourced ? { protocol_version: 1 as const, retry_supported: true, head_message_id: this.state.conversation.at(-1)?.message_id ?? null } : {}) })
  }

  audio(bytes: Uint8Array, source: 'system' | 'microphone' = 'system'): void {
    if (this.closed || this.stopped || this.context.signal.aborted) return
    if (this.dualAudio && this.asrs.size !== 2) return
    const asr = this.asrs.get(source)
    if (asr && !asr.sendAudio(bytes)) {
      void this.emit({ type: 'error', message: 'ASR: 语音连接拥堵或已断开，请重新进入' })
      void this.stopAsr()
    }
  }

  private async persist(): Promise<void> { if (this.state) { this.state.updated_at = new Date().toISOString(); try { await this.deps.repository.saveSession(this.state) } catch (error) { this.stopped = true; throw error } } }

  private input(): RealtimeInput {
    if (!this.state) throw new AppError('Copilot 会话尚未开始', 409, 'copilot_session_required')
    return { state: structuredClone(this.state), prep: structuredClone(this.prep), prepRevision: this.prepRevision }
  }
  private manifest(input: RealtimeInput, messages: readonly ChatMessage[], options: Record<string, unknown>): Record<string, unknown> {
    return { version: 1, prep_id: input.state.prep_id, prep_revision: input.prepRevision ?? null, prep: input.prep, session_id: input.state.session_id,
      session_revision: input.state.source_revision ?? null, conversation: input.state.conversation, last_node_id: input.state.last_node_id ?? null, messages: structuredClone([...messages]), options }
  }
  private async preserve(input: RealtimeInput, operationId: string, materials: Record<string, unknown>, error: unknown): Promise<void> {
    try { await this.deps.repository.preserveRealtimeCandidate({ userId: this.userId(), sessionId: input.state.session_id, operationId, owner: this.owner,
      materials: { kind: 'copilot_realtime_materials', ...materials } }, error instanceof AppError && error.code ? error.code : 'copilot_realtime_failed') }
    catch (recordError) { throw new AggregateError([error, recordError], 'Copilot 实时处理失败，原成果保全也失败') }
  }
  private async publish(input: RealtimeInput, output: SyncCopilotOutput, signal: AbortSignal): Promise<void> {
    const next = this.publications.then(async () => {
      signal.throwIfAborted()
      if (this.stopped || this.closed || !this.state || canonicalSyncJson(this.state.conversation) !== canonicalSyncJson(input.state.conversation) || this.state.last_node_id !== input.state.last_node_id) throw new AppError('Copilot 原发言或策略位置已变化，迟到成果未接受', 409, 'copilot_input_changed')
      await this.assertInput(this.state, input.prepRevision)
      const state = structuredClone(this.state)
      state.outputs = [...(state.outputs ?? []), output]; state.updated_at = new Date().toISOString()
      await this.deps.repository.saveSession(state)
      this.state = state
    })
    this.publications = next.catch(() => {})
    return next
  }
  private track(action: Promise<void>): void {
    const pending = action.catch(async error => {
      if (error instanceof AggregateError) this.backgroundStorageErrors.push(error)
      await this.emit({ type: 'error', message: error instanceof Error ? error.message : String(error) })
    }).finally(() => { this.background.delete(pending) })
    this.background.add(pending)
  }

  private async assertInput(state: CopilotSessionState, prepRevision?: string): Promise<void> {
    this.context.signal.throwIfAborted()
    if (this.deps.sourceScope && !this.deps.sourceScope.permits(this.userId())) throw new AuthenticationError('实时会话授权已失效')
    if (!this.deps.repository.isSourced) return
    const [prep, session] = await Promise.all([this.deps.repository.getPrep(state.prep_id, this.userId()), this.deps.repository.loadSession(state.session_id, this.userId())])
    if (!prep || !session || prep.read_only || session.read_only || prep.status !== 'done' || prep.source_revision !== prepRevision || session.source_revision !== state.source_revision) throw new AppError('Copilot 原准备或会话版本已变化，后续外部调用已停止', 409, 'copilot_input_changed')
  }

  private async utterance(text: string, role: 'hr' | 'candidate', answer?: AbortController, messageId?: string, parentId?: string | null): Promise<void> {
    if (!this.state || !this.navigator) return
    if (messageId) {
      const current = await this.deps.repository.loadSession(this.sessionId, this.userId()), existing = current?.conversation.find(turn => turn.message_id === messageId)
      if (existing && current) {
        if (existing.role !== role || existing.text !== text || parentId !== undefined && existing.parent_message_id !== parentId) throw new AppError('同一发言身份的内容或父消息已变化，原输入保留', 409, 'copilot_request_conflict')
        await this.emit({ type: 'input_saved', message_id: messageId, parent_message_id: existing.parent_message_id ?? null, head_message_id: current.conversation.at(-1)!.message_id!, role })
        const outputs = current.outputs?.filter(output => output.input_message_id === messageId) ?? [], answers = outputs.filter(output => output.kind === 'answer')
        if (answers.length > 1) throw new AppError('原发言有多份已保存答案，请明确选择恢复材料', 409, 'copilot_result_selection_required')
        if (answers[0]) await this.emit({ type: 'answer_restored', input_message_id: messageId, text: answers[0].text })
        for (const output of outputs) if (output.kind !== 'answer') await this.emit({ ...output.data, type: output.kind === 'monitor' ? 'monitor_update' : 'hr_profile_update' })
        if (role === 'hr' && !answers.length) throw new AppError('原发言已保存，回答结果尚未完成或已失败；请查看原材料后明确选择恢复操作', 409, 'copilot_result_unconfirmed')
        return
      }
    }
    await this.assertInput(this.state, this.prepRevision)
    const parent = this.state.conversation.at(-1)?.message_id ?? null
    if (parentId !== undefined && parentId !== parent) throw new AppError('发言前的会话已变化，请刷新后确认原输入顺序', 409, 'copilot_input_changed')
    this.state.conversation.push({ role, text, at: new Date().toISOString(), message_id: messageId ?? crypto.randomUUID(), parent_message_id: parent })
    const acknowledge = () => { const turn = this.state!.conversation.at(-1)!; return this.emit({ type: 'input_saved', message_id: turn.message_id!, parent_message_id: turn.parent_message_id ?? null, head_message_id: turn.message_id!, role }) }
    if (role === 'candidate') { await this.persist(); await acknowledge(); this.track(this.analysis('monitor', this.input())); return }
    this.state.turn_count += 1
    await this.persist()
    await acknowledge()
    await this.generateAnswer(text, answer, this.state.conversation.at(-1)!.message_id!, this.state.source_revision ?? 'legacy')
  }
  private async retryAnswer(message: Extract<CopilotClientMessage, { type: 'retry_answer' }>): Promise<void> {
    const state = await this.deps.repository.loadSession(this.sessionId, this.userId())
    if (!state || state.read_only) throw new AppError('原会话只读或已删除', 409, 'copilot_read_only')
    this.state = state
    const turn = state.conversation.find(turn => turn.message_id === message.input_message_id)
    if (!turn || turn.role !== 'hr') throw new AppError('原提问不存在', 409, 'copilot_input_changed')
    const controller = new AbortController(); this.answer = controller; this.answerInput = undefined
    try { await this.generateAnswer(turn.text, controller, message.request_id, message.expected_revision, true, message.input_message_id) }
    finally { if (this.answer === controller) this.answer = undefined }
  }
  private async generateAnswer(text: string, answer: AbortController | undefined, requestId: string, expectedRevision: string, retry = false, inputId = this.state!.conversation.at(-1)!.message_id!): Promise<void> {
    if (!this.state || !this.navigator) throw new AppError('原会话尚未就绪', 409, 'copilot_session_required')
    const request = { userId: this.userId(), sessionId: this.sessionId, requestId, expectedRevision, inputMessageId: inputId, owner: this.owner,
      inputHash: await operationDigest({ prep_revision: this.prepRevision ?? null, conversation: this.state.conversation, last_node_id: this.state.last_node_id ?? null }) }
    const claim = this.deps.repository.prepareAnswer(request)
    if (!claim.claimed) {
      const current = await this.deps.repository.loadSession(this.sessionId, this.userId()), output = current?.outputs?.find(output => output.kind === 'answer' && output.output_id === requestId)
      if (claim.status === 'done' && !output) throw new AppError('原请求标为完成但缺少已接受答案，请检查原材料', 409, 'copilot_source_incomplete')
      if (claim.status === 'done' && output?.kind === 'answer') { await this.emit({type:'answer_restored',input_message_id:inputId,text:output.text,request_id:requestId}); return }
      throw new AppError(`原回答请求已登记（${claim.status}），请先查看原材料后明确发起新的生成操作`, 409, 'copilot_result_unconfirmed')
    }
    this.answerRunning = true
    try {
      const signal = answer ? AbortSignal.any([this.context.signal, answer.signal]) : this.context.signal
      signal.throwIfAborted()
      const answerContext = { ...this.context, signal }
      const matched = await this.navigator.match(answerContext, this.deps.embeddings, text, this.state.last_node_id)
      signal.throwIfAborted()
      await this.assertInput(this.state, this.prepRevision)
      if (matched.nodeId) this.state.last_node_id = matched.nodeId
      await this.persist()
      const node = this.navigator.node(matched.nodeId)
      const children = this.navigator.children(matched.nodeId).map((child) => ({ topic: String(child.topic || ''), question: String((Array.isArray(child.sample_questions) ? child.sample_questions[0] : '') || '') }))
      const hint = items(this.prep.prep_hints).find((item) => item.node_id === matched.nodeId)
      await this.emit({ type: 'copilot_update', intent: matched.intent, tree_position: matched.nodeId || null, topic: String(node?.topic || ''), confidence: matched.confidence, recommended_points: strings(node?.recommended_points), children, prep_hint: hint ? { safe_talking_points: strings(hint.safe_talking_points), redirect_suggestion: String(hint.redirect_suggestion || '') } : null })
      const riskLevel = String(node?.risk_level || 'safe')
      const riskAlert = riskLevel === 'danger' ? String(hint?.redirect_suggestion || `注意：'${node?.topic || ''}' 是你的薄弱领域，建议简述核心概念后引导到实际项目经验`) : riskLevel === 'caution' ? `提示：'${node?.topic || ''}' 需要注意，确保回答有条理` : ''
      if (riskAlert) await this.emit({ type: 'risk_alert', message: riskAlert, node_id: matched.nodeId || null })
      const turnCount = this.state.turn_count, input = this.input(), snapshot = input.state.conversation
      if (!retry && turnCount >= 3 && turnCount % 3 === 0) this.track(this.analysis('hr_profile', input))
      if (!retry) this.track(this.analysis('monitor', input))
      const fit = object(this.prep.fit_report); const profile = object(this.prep.profile)
      const prior = snapshot.slice(-13, -1).map((turn) => `  ${turn.role === 'hr' ? 'HR' : '候选人'}: ${turn.text}`).join('\n').slice(-8000)
      const prompt = fill(COPILOT_ADVICE_PROMPT, { conversation_section: prior ? `对话历史:\n${prior}\n\n` : '', utterance: text, highlights: summaryPoints(fit.highlights, 3), weak_points: summaryPoints(profile.weak_points, 5), key_points: [...strings(node?.recommended_points), ...strings(hint?.safe_talking_points)].slice(0, 5).join('; ') || '无' })
      const started = Date.now(); let first: number | undefined; let chunks = 0
      const messages: ChatMessage[] = [{ role: 'system', content: '直接输出答案，不要 JSON 格式' }, { role: 'user', content: prompt }], options = { reasoningEffort: 'none' as const, maxTokens: 600 }, manifest = this.manifest(input, messages, options), operationId = requestId
      let raw = '', providerInvoked = false
      try {
        signal.throwIfAborted(); providerInvoked = true
        for await (const token of this.deps.ai.stream(answerContext, messages, options)) {
          raw += token
          signal.throwIfAborted()
          chunks += 1; if (first === undefined) { first = Date.now() - started; await this.emit({ type: 'answer_meta', first_token_ms: first }) }
          await this.emit({ type: 'answer_chunk', text: token })
        }
        signal.throwIfAborted()
        if (!raw.trim()) throw new AppError('Copilot 模型未返回答案，原输入保留', 502, 'copilot_empty_answer')
        const output = SyncCopilotOutputSchema.parse({ kind: 'answer', output_id: operationId, input_message_id: snapshot.at(-1)!.message_id, input_manifest_hash: await operationDigest(manifest), input_manifest: manifest, raw_model_output: raw, accepted_at: new Date().toISOString(), text: raw })
        await this.publish(input, output, signal)
        await this.emit({ type: 'answer_done', total_ms: Date.now() - started, chunk_count: chunks, ...(this.deps.repository.isSourced ? { request_id: requestId, input_message_id: inputId } : {}) })
      } catch (error) {
        if (providerInvoked) await this.preserve(input, operationId, { operation: 'answer', input_manifest: manifest, raw_model_output: raw }, error)
        throw error
      }
    } catch (error) {
      try { this.deps.repository.failAnswer(request) } catch (recordError) { throw new AggregateError([error, recordError], '回答失败，执行状态登记也失败') }
      throw error
    } finally { this.answerRunning = false }
  }

  private async analysis(kind: 'hr_profile' | 'monitor', input: RealtimeInput): Promise<void> {
    const turns = input.state.conversation
    if (!turns.length || this.stopped) return
    const fit = object(input.prep.fit_report); const jd = object(input.prep.jd_analysis); const profile = object(input.prep.profile)
    const skills = items(jd.required_skills).slice(0, 10).map((item) => String(item.skill || JSON.stringify(item))).join('; ') || '无'
    const messages: ChatMessage[] = [{ role: 'system', content: '只输出 JSON' }, { role: 'user', content: kind === 'hr_profile' ? fill(COPILOT_HR_PROFILE_PROMPT, { conversation: conversationText(turns) }) : fill(COPILOT_MONITOR_PROMPT, { conversation: conversationText(turns), required_skills: skills, highlights: summaryPoints(fit.highlights, 5), weak_points: summaryPoints(profile.weak_points, 5) }) }]
    const signal = AbortSignal.any([this.context.signal, this.sessionController.signal]), context = { ...this.context, signal }, operationId = crypto.randomUUID(), manifest = this.manifest(input, messages, { ...STRUCTURED_CHAT_OPTIONS })
    let raw: string | undefined
    try {
      signal.throwIfAborted(); await this.assertInput(input.state, input.prepRevision)
      raw = await this.deps.ai.complete(context, messages, STRUCTURED_CHAT_OPTIONS)
      signal.throwIfAborted()
      const result = (kind === 'hr_profile' ? validateHrProfile : validateMonitor)(parseJsonResponse(raw))
      const output = SyncCopilotOutputSchema.parse({ kind, output_id: operationId, input_message_id: turns.at(-1)!.message_id, input_manifest_hash: await operationDigest(manifest), input_manifest: manifest, raw_model_output: raw, accepted_at: new Date().toISOString(), data: result })
      await this.publish(input, output, signal)
      await this.emit({ ...result, type: kind === 'hr_profile' ? 'hr_profile_update' : 'monitor_update' })
    } catch (error) { if (raw !== undefined) await this.preserve(input, operationId, { operation: kind, input_manifest: manifest, raw_model_output: raw }, error); throw error }
  }

  private async stopAsr(): Promise<void> {
    this.audioEpoch += 1
    const sessions = [...this.asrs.values()]
    this.asrs.clear()
    const results = await Promise.allSettled(sessions.map((asr) => asr.stop()))
    const failed = results.find((result) => result.status === 'rejected')
    if (failed?.status === 'rejected') throw failed.reason
  }

  private async stop(): Promise<void> { this.stopped = true; this.sessionController.abort(); await this.stopAsr(); if (this.state) { this.state.status = 'stopped'; await this.persist() }; await this.emit({ type: 'stopped' }) }
  close(): Promise<void> {
    this.closed = true; this.stopped = true
    this.answer?.abort()
    this.sessionController.abort()
    return this.closing ||= this.finishClose()
  }

  private async finishClose(): Promise<void> {
    // A pending handshake may need stop() to settle, so stop existing ASR first.
    try { await this.stopAsr() }
    finally {
      await this.chain.catch(() => {})
      // Also cover startup that was still acquiring dependencies when close began.
      await this.stopAsr()
      this.stopped = true
      await Promise.allSettled([...this.background])
      if (this.backgroundStorageErrors.length) throw new AggregateError(this.backgroundStorageErrors, 'Copilot 后台成果保全失败')
    }
  }
}

export class CopilotRealtimeService implements CopilotRealtimeUseCases {
  constructor(private readonly deps: CopilotDependencies) {}
  connect(context: RequestContext, sessionId: string, emit: (event: CopilotServerEvent) => Promise<void>): CopilotRealtimeConnection { return new RealtimeConnection(this.deps, context, sessionId, emit) }
}
