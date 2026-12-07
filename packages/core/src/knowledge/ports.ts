import type { IdGenerator } from '../account/ports.ts'
import type { RequestContext } from '../kernel/context.ts'
import type { TextGenerationUseCases } from '../provider/ports.ts'
import type { KnowledgeArchiveSnapshot, KnowledgeFile, QuestionGraph, Topic, TopicMap } from './model.ts'
export interface KnowledgeArchiveStore {
  prepareLegacy(owner: string, files: ReadonlyMap<string, Uint8Array>): Promise<KnowledgeArchiveSnapshot | undefined>
  import(userId: string, snapshot: KnowledgeArchiveSnapshot, overwrite: boolean): Promise<{ imported: number; skipped: number }>
}

export interface KnowledgeStore {
  sourceRevision(userId: string, topic: string): Promise<string | undefined>
  loadTopics(userId: string): Promise<TopicMap>
  saveTopics(userId: string, topics: TopicMap): Promise<void>
  createTopic(userId: string, key: string, topic: Omit<Topic, 'dir'>): Promise<void>
  updateTopic(userId: string, key: string, patch: Partial<Omit<Topic, 'dir'>>): Promise<void>
  removeTopic(userId: string, key: string): Promise<boolean>
  ensureTopic(userId: string, directory: string, title: string): Promise<void>
  listCore(userId: string, directory: string): Promise<KnowledgeFile[]>
  writeCore(userId: string, directory: string, filename: string, content: string, mode: 'create' | 'replace' | 'upsert', documentId?: string): Promise<void>
  deleteCore(userId: string, directory: string, filename: string, documentId?: string): Promise<boolean>
  readHighFrequency(userId: string, topic: string): Promise<string>
  writeHighFrequency(userId: string, topic: string, content: string): Promise<void>
}

export interface DocumentTextExtractor {
  extract(filename: string, bytes: Uint8Array): Promise<string>
}

export interface KnowledgeIndex {
  invalidateTopic(userId: string, topic: string): Promise<void>
  graph(userId: string, topic: string): Promise<QuestionGraph>
}

export type VectorChunk = { content: string; embedding: Float32Array }
export type DrillSessionProjection = {
  sessionId: string
  questions: Array<Record<string, unknown>>
  scores: Array<Record<string, unknown>>
  createdAt: string
}

export interface KnowledgeVectorRepository {
  initialize(): void
  replaceChunks(input: { userId: string; chunkType: string; topic?: string; sourceRevision?: string; chunks: Array<{ content: string; source: string; embedding: Float32Array }> }): Promise<void>
  listChunks(userId: string, chunkType: string, topic?: string): Promise<VectorChunk[]>
  deleteChunks(userId: string, chunkType?: string, topic?: string): Promise<void>
  drillSessions(userId: string, topic: string): Promise<DrillSessionProjection[]>
  questionEmbeddings(userId: string, keys: readonly string[]): Promise<Map<string, Float32Array>>
  saveQuestionEmbedding(input: { userId: string; key: string; topic: string; question: string; embedding: Float32Array }): Promise<void>
  clearQuestionEmbeddings(userId: string): Promise<void>
}

export interface KnowledgeQuery {
  context(context: RequestContext, topic: string, queries: readonly string[], options?: { topK?: number; charBudget?: number }): Promise<string>
}

export interface KnowledgeUseCases {
  topics(context: RequestContext): Promise<TopicMap>
  createTopic(context: RequestContext, input: { name: string; icon?: string; key?: string }): Promise<{ ok: true; key: string }>
  updateTopic(context: RequestContext, key: string, patch: { name?: string; icon?: string }): Promise<{ ok: true }>
  deleteTopic(context: RequestContext, key: string): Promise<{ ok: true }>
  listCore(context: RequestContext, topic: string): Promise<KnowledgeFile[]>
  createCore(context: RequestContext, topic: string, input: { filename: string; content?: string }): Promise<{ ok: true; filename: string }>
  updateCore(context: RequestContext, topic: string, filename: string, content: string, documentId?: string): Promise<{ ok: true }>
  deleteCore(context: RequestContext, topic: string, filename: string, documentId?: string): Promise<{ ok: true }>
  importCore(context: RequestContext, topic: string, filename: string, bytes: Uint8Array): Promise<{ ok: true; filename: string }>
  generateCore(context: RequestContext, topic: string): Promise<{ ok: true; content: string }>
  getHighFrequency(context: RequestContext, topic: string): Promise<{ content: string }>
  updateHighFrequency(context: RequestContext, topic: string, content: string): Promise<{ ok: true }>
  graph(context: RequestContext, topic: string): Promise<QuestionGraph>
}

export type KnowledgeDependencies = {
  store: KnowledgeStore
  extractor: DocumentTextExtractor
  index: KnowledgeIndex
  ai: TextGenerationUseCases
  ids: IdGenerator
}
