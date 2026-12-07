import { SyncPersonalMessageSchema } from '@techspar/contracts'
import { Database } from 'bun:sqlite'
import { AppError } from '@techspar/core'
import { personalDigest, personalMessages, personalMessageIdentity, readPersonalMessages } from './personal-source-model.ts'
import { requireRecoveryCapacity } from './recovery-capacity.ts'
import type { PersonalSourceHooks } from './personal-source-repository.ts'
import type {
  AgentMessage,
  PersonalAgentRepository,
  PersonalChatInput, PersonalChatExecution, PersonalChatStart,
  PersonalConversation,
  PersonalDocument,
  PersonalDocumentHit,
} from '@techspar/core'

function toBlob(vector: Float32Array): Uint8Array {
  const bytes = new Uint8Array(vector.length * 4); const view = new DataView(bytes.buffer)
  vector.forEach((value, index) => view.setFloat32(index * 4, value, true)); return bytes
}
function fromBlob(bytes: Uint8Array): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); const values = new Float32Array(bytes.byteLength / 4)
  for (let index = 0; index < values.length; index += 1) values[index] = view.getFloat32(index * 4, true)
  return values
}
function cosine(left: Float32Array, right: Float32Array): number {
  if (!left.length || left.length !== right.length) return 0
  let dot = 0; let aNorm = 0; let bNorm = 0
  for (let index = 0; index < left.length; index += 1) { const a = left[index]!; const b = right[index]!; dot += a * b; aNorm += a * a; bNorm += b * b }
  return dot / (Math.sqrt(aNorm) * Math.sqrt(bNorm) + 1e-12)
}
function parse<T>(value: string | null | undefined, empty: T): T { if (value === null || value === undefined) return empty; try { return JSON.parse(value) as T } catch { throw new AppError('个人历史 JSON 损坏，原记录保留', 409, 'invalid_personal_history') } }

type DocumentRow = { document_id: string; user_id: string; filename: string; stored_name: string; extension: string; size_bytes: number; status: PersonalDocument['status']; chunk_count: number; error: string | null; created_at: string; updated_at: string }
type ConversationRow = { conversation_id: string; user_id: string; title: string; messages: string; created_at: string; updated_at: string }

export function initializePersonalBusinessSchema(database: Database): void {
  database.exec(`CREATE TABLE IF NOT EXISTS personal_documents (
    document_id TEXT NOT NULL,user_id TEXT NOT NULL,filename TEXT NOT NULL,stored_name TEXT NOT NULL,extension TEXT NOT NULL,size_bytes INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'indexing',chunk_count INTEGER NOT NULL DEFAULT 0,error TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP,updated_at TEXT DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(user_id,document_id));
    CREATE INDEX IF NOT EXISTS idx_personal_documents_user ON personal_documents(user_id,created_at);
    CREATE TABLE IF NOT EXISTS personal_conversations (
    conversation_id TEXT NOT NULL,user_id TEXT NOT NULL,title TEXT NOT NULL DEFAULT '新对话',messages TEXT NOT NULL DEFAULT '[]',created_at TEXT DEFAULT CURRENT_TIMESTAMP,updated_at TEXT DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(user_id,conversation_id));
    CREATE INDEX IF NOT EXISTS idx_personal_conversations_user ON personal_conversations(user_id,updated_at);
    `)
}
export function initializePersonalSchema(database:Database):void {
  initializePersonalBusinessSchema(database)
  database.exec(`    CREATE TABLE IF NOT EXISTS memory_vectors (id INTEGER PRIMARY KEY AUTOINCREMENT,chunk_type TEXT NOT NULL,content TEXT NOT NULL,topic TEXT,session_id TEXT,metadata TEXT DEFAULT '{}',embedding BLOB NOT NULL,user_id TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE INDEX IF NOT EXISTS idx_mv_user ON memory_vectors(user_id);
    CREATE TABLE IF NOT EXISTS personal_chat_executions(user_id TEXT NOT NULL,request_id TEXT NOT NULL,conversation_id TEXT NOT NULL,input_hash TEXT NOT NULL,user_message_id TEXT NOT NULL,base_hash TEXT NOT NULL,owner TEXT NOT NULL,status TEXT NOT NULL,lease_until INTEGER NOT NULL,assistant_message_id TEXT,assistant_hash TEXT,error TEXT,PRIMARY KEY(user_id,request_id));
    CREATE TABLE IF NOT EXISTS personal_chat_candidates(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,request_id TEXT NOT NULL,owner TEXT NOT NULL,hash TEXT NOT NULL,content TEXT NOT NULL,reason TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(user_id,request_id,owner,hash));`)
}
type ChatRow = { conversation_id: string; input_hash: string; user_message_id: string; base_hash: string; owner: string; status: string; lease_until: number; assistant_message_id: string | null; assistant_hash: string | null }

export class BunPersonalAgentRepository implements PersonalAgentRepository {
  private readonly sqlite: Database
  private readonly ownsDatabase: boolean
  get isSourced(): boolean { return Boolean(this.source) }
  constructor(path: string | Database, private readonly source?: PersonalSourceHooks, private readonly now: () => number = Date.now) { this.ownsDatabase = typeof path === 'string'; this.sqlite = typeof path === 'string' ? new Database(path, { create: true }) : path; this.sqlite.exec('PRAGMA journal_mode = WAL'); this.sqlite.exec('PRAGMA busy_timeout = 5000') }

  initialize(): void {
    initializePersonalSchema(this.sqlite)
  }

  async listDocuments(userId: string): Promise<PersonalDocument[]> {
    return this.sqlite.query<DocumentRow, { $userId: string }>('SELECT * FROM personal_documents WHERE user_id = $userId ORDER BY created_at DESC, rowid DESC').all({ $userId: userId }).map(row => this.source ? this.source.document(row) : row)
  }
  async getDocument(documentId: string, userId: string): Promise<PersonalDocument | undefined> {
    const row = this.sqlite.query<DocumentRow, { $id: string; $userId: string }>('SELECT * FROM personal_documents WHERE document_id = $id AND user_id = $userId').get({ $id: documentId, $userId: userId }); return row ? (this.source ? this.source.document(row) : row) : undefined
  }
  async createDocument(input: { documentId: string; userId: string; filename: string; storedName: string; extension: string; sizeBytes: number }): Promise<void> {
    this.mutate('personal_document', input.userId, input.documentId, () => this.sqlite.query("INSERT INTO personal_documents (document_id, user_id, filename, stored_name, extension, size_bytes, status) VALUES ($id, $userId, $filename, $storedName, $extension, $size, 'indexing')").run({ $id: input.documentId, $userId: input.userId, $filename: input.filename, $storedName: input.storedName, $extension: input.extension, $size: input.sizeBytes }), input.storedName)
  }
  async setDocumentStatus(input: Parameters<PersonalAgentRepository['setDocumentStatus']>[0]): Promise<void> {
    this.projection(input, () => this.sqlite.query('UPDATE personal_documents SET status = $status, chunk_count = $count, error = $error WHERE document_id = $id AND user_id = $userId').run({ $status: input.status, $count: input.chunkCount || 0, $error: input.error ?? null, $id: input.documentId, $userId: input.userId }))
  }
  async deleteDocument(documentId: string, userId: string): Promise<boolean> { return this.mutate('personal_document', userId, documentId, () => this.sqlite.query('DELETE FROM personal_documents WHERE document_id = $id AND user_id = $userId').run({ $id: documentId, $userId: userId }).changes > 0) }
  async replaceDocumentChunks(input: Parameters<PersonalAgentRepository['replaceDocumentChunks']>[0]): Promise<void> {
    if (this.source && !input.signature) throw new AppError('索引提交缺少配置签名',409,'personal_index_signature_required')
    const dimension = input.chunks[0]?.embedding.length
    if (!dimension || input.chunks.some(chunk => chunk.embedding.length !== dimension || [...chunk.embedding].some(value => !Number.isFinite(value)))) throw new AppError('索引向量维度或数值无效', 422, 'invalid_personal_index')
    this.projection(input, () => this.sqlite.transaction(() => {
      this.sqlite.query("DELETE FROM memory_vectors WHERE chunk_type = 'personal_document_chunk' AND session_id = $id AND user_id = $userId").run({ $id: input.documentId, $userId: input.userId })
      const statement = this.sqlite.query("INSERT INTO memory_vectors (chunk_type, content, topic, session_id, metadata, embedding, user_id, created_at) VALUES ('personal_document_chunk', $content, NULL, $id, $metadata, $embedding, $userId, $createdAt)")
      const createdAt = new Date().toISOString(); const metadata = JSON.stringify({ document_id: input.documentId, source: input.filename, signature: input.signature ?? null, document_hash: input.expectedSourceHash ?? null, generation: input.indexGeneration ?? null, dimension, index_version: 1 })
      for (const chunk of input.chunks) statement.run({ $content: chunk.content, $id: input.documentId, $metadata: metadata, $embedding: toBlob(chunk.embedding), $userId: input.userId, $createdAt: createdAt })
      this.sqlite.query("UPDATE personal_documents SET status='ready',chunk_count=?,error=NULL WHERE user_id=? AND document_id=?").run(input.chunks.length,input.userId,input.documentId)
    }).immediate())
  }
  async deleteDocumentChunks(documentId: string, userId: string): Promise<void> { this.sqlite.query("DELETE FROM memory_vectors WHERE chunk_type = 'personal_document_chunk' AND session_id = $id AND user_id = $userId").run({ $id: documentId, $userId: userId }) }
  async searchDocuments(userId: string, embedding: Float32Array, topK: number, signature?: string): Promise<PersonalDocumentHit[]> {
    const rows = this.sqlite.query<{ document_id: string; source: string; content: string; embedding: Uint8Array; metadata: string }, { $userId: string }>(`SELECT mv.session_id AS document_id, COALESCE(pd.filename, json_extract(mv.metadata, '$.source'), '') AS source, mv.content, mv.embedding, mv.metadata FROM memory_vectors mv LEFT JOIN personal_documents pd ON pd.document_id = mv.session_id AND pd.user_id = mv.user_id WHERE mv.chunk_type = 'personal_document_chunk' AND mv.user_id = $userId`).all({ $userId: userId })
    return rows.filter(row => {
      if (!this.source) return true
      if (!signature) throw new AppError('检索缺少当前索引配置签名', 409, 'personal_index_signature_required')
      const metadata = parse<Record<string, unknown>>(row.metadata, {})
      const state = this.source.indexState(userId, row.document_id)
      if(state&&metadata.signature===signature&&metadata.document_hash===state.sourceHash&&metadata.generation===state.generation&&metadata.dimension!==embedding.length)throw new AppError('个人资料向量维度已变化，请重建索引',409,'personal_index_dimension_changed')
      return Boolean(state && metadata.signature === signature && metadata.document_hash === state.sourceHash && metadata.generation === state.generation && metadata.dimension === embedding.length && metadata.index_version === 1)
    })
      .map((row) => ({ document_id: row.document_id, source: row.source, content: row.content, ...(this.source ? { document_hash: this.source.indexState(userId, row.document_id)!.sourceHash } : {}), score: Math.round(cosine(embedding, fromBlob(row.embedding)) * 10_000) / 10_000 }))
      .filter((row) => row.score >= 0.18)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK)
  }

  async listConversations(userId:string) {
    return this.sqlite.query<{conversation_id:string;title:string;message_count:number;created_at:string;updated_at:string},[string]>('SELECT conversation_id,title,json_array_length(messages) AS message_count,created_at,updated_at FROM personal_conversations WHERE user_id=? ORDER BY updated_at DESC,rowid DESC').all(userId)
  }
  async getConversation(conversationId: string, userId: string): Promise<PersonalConversation | undefined> {
    const row = this.sqlite.query<ConversationRow, { $id: string; $userId: string }>('SELECT * FROM personal_conversations WHERE conversation_id = $id AND user_id = $userId').get({ $id: conversationId, $userId: userId })
    if(!row)return undefined
    const messages=this.messages(row),last=messages.at(-1)
    const execution=last?.role==='user'?this.sqlite.query<{status:string;lease_until:number},[string,string,string]>('SELECT status,lease_until FROM personal_chat_executions WHERE user_id=? AND conversation_id=? AND user_message_id=? ORDER BY rowid DESC LIMIT 1').get(userId,conversationId,last.message_id!):null
    const pending=last?.role==='user'?{message_id:last.message_id!,status:execution?.status==='running'&&execution.lease_until>this.now()?'running' as const:execution?.status==='failed'?'failed' as const:'unknown' as const}:undefined
    return {...row,messages,...(pending?{pending_input:pending}:{}),...(this.source?{source_revision:this.source.conversationHash(userId,conversationId)}:{})}
  }
  async createConversation(input: { conversationId: string; userId: string; title: string }): Promise<PersonalConversation> {
    this.mutate('personal_conversation', input.userId, input.conversationId, () => this.sqlite.query('INSERT INTO personal_conversations (conversation_id, user_id, title) VALUES ($id, $userId, $title)').run({ $id: input.conversationId, $userId: input.userId, $title: input.title }))
    return (await this.getConversation(input.conversationId, input.userId))!
  }
  async saveConversation(conversationId: string, userId: string, messages: AgentMessage[]): Promise<void> {
    this.mutate('personal_conversation', userId, conversationId, () => {
      this.writeMessages(conversationId, userId, personalMessages(conversationId, messages, !this.source))
    })
  }
  async appendConversationMessages(conversationId: string, userId: string, messages: readonly AgentMessage[]): Promise<boolean> {
    return this.mutate('personal_conversation', userId, conversationId, () => {
      const row = this.conversationRow(userId, conversationId); if (!row) return false
      const current = this.messages(row)
      const added = messages.map((message, index) => ({ ...message, message_id: message.message_id ?? crypto.randomUUID(), parent_message_id: message.parent_message_id !== undefined ? message.parent_message_id : (index ? messages[index - 1]?.message_id : current.at(-1)?.message_id) ?? null }))
      // Allocate the whole successor chain before validating it.
      for (let index = 1; index < added.length; index++) if (messages[index]?.parent_message_id === undefined) added[index]!.parent_message_id = added[index - 1]!.message_id!
      this.writeMessages(conversationId, userId, personalMessages(conversationId, [...current, ...added], false)); return true
    })
  }
  async deleteConversation(conversationId: string, userId: string): Promise<boolean> {
    return this.mutate('personal_conversation', userId, conversationId, () => this.sqlite.query('DELETE FROM personal_conversations WHERE conversation_id=? AND user_id=?').run(conversationId, userId).changes > 0)
  }
  private mutate<T>(type: 'personal_document' | 'personal_conversation', user: string, id: string, action: () => T, storedName?: string): T {
    return this.source ? this.source.mutate(type, user, id, action, storedName) : this.sqlite.transaction(action).immediate()
  }
  private projection<T>(input: { documentId: string; userId: string; expectedSourceHash?: string; indexGeneration?: number; signature?: string }, action: () => T): T {
    return this.source ? this.source.projection(input, action) : this.sqlite.transaction(action).immediate()
  }
  private local<T>(user: string, action: () => T): T { return this.source ? this.source.local(user, action) : this.sqlite.transaction(action).immediate() }
  private conversationRow(user: string, id: string): ConversationRow | null { return this.sqlite.query<ConversationRow, [string,string]>('SELECT * FROM personal_conversations WHERE user_id=? AND conversation_id=?').get(user,id) }
  private messages(row: ConversationRow): AgentMessage[] { return readPersonalMessages(row.conversation_id,row.messages,!this.source) }
  private writeMessages(id: string,user: string,messages: AgentMessage[]): void {
    if (!this.sqlite.query('UPDATE personal_conversations SET messages=?,updated_at=? WHERE user_id=? AND conversation_id=?').run(JSON.stringify(messages),new Date(this.now()).toISOString(),user,id).changes) throw new AppError('对话不存在',404)
  }
  private chatRow(user: string,request: string): ChatRow | null { return this.sqlite.query<ChatRow,[string,string]>('SELECT * FROM personal_chat_executions WHERE user_id=? AND request_id=?').get(user,request) }
  async beginChat(input: PersonalChatInput): Promise<PersonalChatStart> {
    if(this.source&&(!input.requestId||input.parentMessageId===undefined))throw new AppError('客户端缺少请求身份或父消息，请升级后再提交',409,'personal_client_upgrade_required')
    SyncPersonalMessageSchema.shape.message_id.parse(input.requestId)
    if(input.parentMessageId!==undefined)SyncPersonalMessageSchema.shape.parent_message_id.parse(input.parentMessageId)
    if(input.retryMessageId)SyncPersonalMessageSchema.shape.message_id.parse(input.retryMessageId)
    return this.local(input.userId, () => {
      const fingerprint = personalDigest([input.message,input.conversationId ?? null,input.parentMessageId ?? null,input.retryMessageId ?? null]), old = this.chatRow(input.userId,input.requestId)
      if (old) {
        if (old.input_hash !== fingerprint) throw new AppError('同一请求身份对应不同输入',409,'personal_request_mismatch')
        const conversation = this.conversationRow(input.userId,old.conversation_id)
        if (!conversation) throw new AppError('对话不存在',404)
        const messages = this.messages(conversation), assistant = messages.find(message => message.message_id === old.assistant_message_id)
        if (old.status === 'completed' && assistant && personalMessageIdentity(assistant) === old.assistant_hash) return { kind:'cached', conversation:{...conversation,messages},message:assistant }
        throw new AppError('此请求的执行状态未确认或未完成；请查看已保存输入后显式重试',409,'personal_execution_unconfirmed')
      }
      const id = input.conversationId ?? crypto.randomUUID(), owner = crypto.randomUUID()
      let result!: PersonalChatExecution
      this.mutate('personal_conversation',input.userId,id,() => {
        let row = this.conversationRow(input.userId,id)
        if (input.conversationId && !row) throw new AppError('对话不存在',404)
        if (!row) {
          this.sqlite.query('INSERT INTO personal_conversations(conversation_id,user_id,title) VALUES (?,?,?)').run(id,input.userId,input.message.replace(/\s+/g,' ').slice(0,28) || '新对话')
          row = this.conversationRow(input.userId,id)!
        }
        const messages = this.messages(row), parent = messages.at(-1)?.message_id ?? null
        if (input.parentMessageId !== undefined && input.parentMessageId !== parent) throw new AppError('对话已由其他操作推进，请先查看最新消息',409,'personal_parent_changed')
        const busy = this.sqlite.query(`SELECT 1 FROM personal_chat_executions WHERE user_id=? AND conversation_id=? AND status='running' AND lease_until>?`).get(input.userId,id,this.now())
        if (busy) throw new AppError('此对话已有请求执行中，输入尚未提交',409,'personal_execution_busy')
        let userMessage: AgentMessage
        if (input.retryMessageId) {
          const previous = messages.at(-1)
          if (!previous || previous.message_id !== input.retryMessageId || previous.role !== 'user' || previous.content !== input.message) throw new AppError('重试必须明确选择尚未回复的原始输入',409,'personal_retry_mismatch')
          userMessage = previous
        } else {
          userMessage = {message_id:crypto.randomUUID(),parent_message_id:parent,role:'user',content:input.message,created_at:new Date(this.now()).toISOString()}
          messages.push(userMessage); this.writeMessages(id,input.userId,messages)
        }
        result = {kind:'started',conversation:{...this.conversationRow(input.userId,id)!,messages},userMessage,owner,requestId:input.requestId,baseHash:personalDigest(messages)}
      })
      result.baseHash=this.currentHash(input.userId,id)
      this.sqlite.query(`INSERT INTO personal_chat_executions VALUES (?,?,?,?,?,?,?,'running',?,NULL,NULL,NULL)`).run(input.userId,input.requestId,id,fingerprint,result.userMessage.message_id!,result.baseHash,owner,this.now()+30000)
      return result
    })
  }
  private currentHash(user:string,id:string):string { const row=this.conversationRow(user,id);if(!row)throw new AppError('对话不存在',404);return this.source?this.source.conversationHash(user,id):personalDigest(this.messages(row)) }
  private assertExecution(user: string,execution: PersonalChatExecution): void {
    const row = this.chatRow(user,execution.requestId), conversation = this.conversationRow(user,execution.conversation.conversation_id)
    if (!conversation) throw new AppError('对话不存在',404)
    if (!row || row.status !== 'running' || row.owner !== execution.owner || row.lease_until <= this.now() || row.base_hash !== execution.baseHash || this.currentHash(user,execution.conversation.conversation_id) !== execution.baseHash) throw new AppError('对话源或执行租约已变化，迟到回复未应用',409,'personal_result_fenced')
  }
  async renewChat(user: string,execution: PersonalChatExecution): Promise<void> {
    this.local(user,() => { this.assertExecution(user,execution); this.sqlite.query('UPDATE personal_chat_executions SET lease_until=? WHERE user_id=? AND request_id=?').run(this.now()+30000,user,execution.requestId) })
  }
  async finishChat(user: string,execution: PersonalChatExecution,message: AgentMessage): Promise<PersonalConversation> {
    return this.local(user,() => {
      this.assertExecution(user,execution)
      const id = execution.conversation.conversation_id
      this.mutate('personal_conversation',user,id,() => {
        this.assertExecution(user,execution)
        const messages = personalMessages(id,[...this.messages(this.conversationRow(user,id)!),message],false)
        this.writeMessages(id,user,messages)
        this.sqlite.query(`UPDATE personal_chat_executions SET status='completed',assistant_message_id=?,assistant_hash=?,lease_until=0 WHERE user_id=? AND request_id=? AND owner=?`).run(message.message_id!,personalMessageIdentity(message),user,execution.requestId,execution.owner)
      })
      const row = this.conversationRow(user,id)!; return {...row,messages:this.messages(row)}
    })
  }
  async failChat(user: string,execution: PersonalChatExecution,reason: string,unknown: boolean): Promise<void> {
    // A receipt is private execution evidence; failure recording does not change the source or mint renewed authority.
    this.sqlite.query(`UPDATE personal_chat_executions SET status=?,error=?,lease_until=0 WHERE user_id=? AND request_id=? AND owner=? AND status='running'`).run(unknown?'unknown':'failed',reason.slice(0,500),user,execution.requestId,execution.owner)
  }
  async preserveChatResult(user: string,execution: PersonalChatExecution,message: AgentMessage,reason: string): Promise<string> {
    return this.sqlite.transaction(() => {
      const content = JSON.stringify({conversation_id:execution.conversation.conversation_id,request_id:execution.requestId,parent_message_id:execution.userMessage.message_id,base_hash:execution.baseHash,message}), hash = personalDigest(JSON.parse(content))
      const old = this.sqlite.query<{id:string},[string,string,string,string]>('SELECT id FROM personal_chat_candidates WHERE user_id=? AND request_id=? AND owner=? AND hash=?').get(user,execution.requestId,execution.owner,hash)
      if (old) return old.id
      requireRecoveryCapacity(this.sqlite,user,new TextEncoder().encode(content).byteLength,this.source?.storageByteLimit ?? 2*1024*1024*1024)
      const id = crypto.randomUUID(); this.sqlite.query('INSERT INTO personal_chat_candidates VALUES (?,?,?,?,?,?,?,?)').run(id,user,execution.requestId,execution.owner,hash,content,reason.slice(0,500),new Date(this.now()).toISOString()); return id
    }).immediate()
  }
  async recentConversationMemory(userId: string, excludeConversationId: string, limit: number): Promise<Array<Record<string, unknown>>> {
    const rows=this.sqlite.query<Pick<ConversationRow,'conversation_id'|'title'|'updated_at'>,[string]>('SELECT conversation_id,title,updated_at FROM personal_conversations WHERE user_id=? ORDER BY updated_at DESC,rowid DESC LIMIT 8').all(userId)
    const output:Array<Record<string,unknown>>=[]
    for(const row of rows){
      if(row.conversation_id===excludeConversationId)continue
      const messages=this.sqlite.query<{role:string;content:string},[string,string]>(`SELECT json_extract(j.value,'$.role') AS role,substr(json_extract(j.value,'$.content'),1,1200) AS content FROM personal_conversations c,json_each(c.messages) j WHERE c.user_id=? AND c.conversation_id=? ORDER BY CAST(j.key AS INTEGER) DESC LIMIT 6`).all(userId,row.conversation_id)
      for(const item of messages){output.push({conversation:row.title,role:item.role,content:item.content,date:row.updated_at.slice(0,10)});if(output.length>=limit)return output.reverse()}
    }
    return output.reverse()
  }
  async recentMistakes(userId: string, limit: number): Promise<Array<Record<string, unknown>>> {
    const hasSessions = this.sqlite.query<{ present: number }, []>("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get()
    if (!hasSessions) return []
    const rows = this.sqlite.query<{ topic: string | null; questions: string; scores: string; created_at: string }, { $userId: string }>("SELECT topic, questions, scores, created_at FROM sessions WHERE user_id = $userId AND scores != '[]' ORDER BY created_at DESC, rowid DESC LIMIT 30").all({ $userId: userId })
    const output: Array<Record<string, unknown>> = []
    for (const row of rows) {
      const questions = parse<Array<Record<string, unknown>>>(row.questions, []); const byId = new Map(questions.map((question) => [String(question.id), question]))
      for (const score of parse<Array<Record<string, unknown>>>(row.scores, [])) {
        if (typeof score.score === 'number' && score.score <= 6) {
          const question = byId.get(String(score.question_id))
          output.push({ topic: row.topic, question: question?.question || score.question || '', score: score.score, assessment: score.assessment || '', improvement: score.improvement || '', key_missing: Array.isArray(score.key_missing) ? score.key_missing : [], date: row.created_at.slice(0, 10) })
          if (output.length >= limit) return output
        }
      }
    }
    return output
  }
  close(): void { if (this.ownsDatabase) this.sqlite.close() }
}
