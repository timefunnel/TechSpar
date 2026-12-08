import type { EmbeddingUseCases } from '../provider/ports.ts'
import type { RequestContext } from '../kernel/context.ts'
import { AppError } from '../kernel/errors.ts'

function object(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {} }
function cosine(left: Float32Array, right: Float32Array): number {
  let dot = 0; let l = 0; let r = 0
  for (let index = 0; index < left.length; index += 1) { dot += left[index]! * right[index]!; l += left[index]! ** 2; r += right[index]! ** 2 }
  return dot / Math.sqrt(l * r)
}
function vectors(values: readonly Float32Array[], count: number, dimension?: number): number {
  const size = dimension ?? values[0]?.length
  if (values.length !== count || !size || values.some(value => !(value instanceof Float32Array) || value.length !== size || !value.every(Number.isFinite) || !value.some(number => number !== 0))) throw new AppError('Copilot embedding 数量、维度或数值无效', 502, 'invalid_copilot_embedding')
  return size
}

export class StrategyNavigator {
  readonly nodes: Record<string, Record<string, unknown>>
  private readonly samples: Array<{ nodeId: string; vector: Float32Array }> = []
  private signature?: string
  constructor(private readonly tree: Record<string, unknown>) { this.nodes = object(tree.nodes) as Record<string, Record<string, unknown>> }

  async prepare(context: RequestContext, embeddings: EmbeddingUseCases): Promise<void> {
    const values = Object.entries(this.nodes).flatMap(([nodeId, node]) => (Array.isArray(node.sample_questions) ? node.sample_questions : []).flatMap((question) => typeof question === 'string' && question.trim() ? [{ nodeId, question }] : []))
    if (!values.length) { this.samples.length = 0; return }
    context.signal.throwIfAborted()
    const signature = await embeddings.signature(context), result = await embeddings.embed(context, values.map((value) => value.question))
    context.signal.throwIfAborted(); vectors(result, values.length)
    if (await embeddings.signature(context) !== signature) throw new AppError('Copilot embedding 配置已变化，请重新确认准备', 409, 'copilot_embedding_changed')
    this.samples.splice(0, this.samples.length, ...values.map((value, index) => ({ nodeId: value.nodeId, vector: result[index]! })))
    this.signature = signature
  }

  async match(context: RequestContext, embeddings: EmbeddingUseCases, utterance: string, lastNodeId?: string | null): Promise<{ nodeId?: string; intent: string; confidence: number }> {
    context.signal.throwIfAborted()
    if (!this.samples.length) return { intent: ruleIntent(utterance), confidence: -1 }
    if (await embeddings.signature(context) !== this.signature) throw new AppError('Copilot embedding 配置已变化，请重新确认准备', 409, 'copilot_embedding_changed')
    const result = await embeddings.embed(context, [utterance]); vectors(result, 1, this.samples[0]!.vector.length)
    context.signal.throwIfAborted()
    if (await embeddings.signature(context) !== this.signature) throw new AppError('Copilot embedding 配置已变化，原匹配未接受', 409, 'copilot_embedding_changed')
    const vector = result[0]!
    let best: { nodeId?: string; score: number } = { score: -1 }
    for (const sample of this.samples) { const score = cosine(vector, sample.vector); if (score > best.score) best = { nodeId: sample.nodeId, score } }
    if ((!best.nodeId || best.score < 0.5) && lastNodeId && this.nodes[lastNodeId]) return { nodeId: lastNodeId, intent: String(this.nodes[lastNodeId]!.intent || 'unknown'), confidence: Math.round(best.score * 1000) / 1000 }
    if (best.nodeId && best.score >= 0.45) return { nodeId: best.nodeId, intent: String(this.nodes[best.nodeId]?.intent || 'unknown'), confidence: Math.round(best.score * 1000) / 1000 }
    return { intent: ruleIntent(utterance), confidence: Math.round(best.score * 1000) / 1000 }
  }
  node(nodeId?: string): Record<string, unknown> | undefined { return nodeId ? this.nodes[nodeId] : undefined }
  children(nodeId?: string): Array<Record<string, unknown>> { const node = this.node(nodeId); return (Array.isArray(node?.children) ? node.children : []).flatMap((id) => typeof id === 'string' && this.nodes[id] ? [this.nodes[id]!] : []) }
}

const KEYWORDS: Record<string, string[]> = { greeting: ['你好', '自我介绍', '介绍一下自己', '先聊聊'], technical: ['原理', '实现', '底层', '区别', '机制', '解释一下'], project: ['项目', '做过', '负责', '经历', '案例', '上线'], behavioral: ['团队', '冲突', '压力', '失败', '困难', '挑战', '合作'], pressure: ['为什么', '怎么看', '质疑', '反驳', '不同意'] }
export function ruleIntent(text: string): string { let winner = 'technical'; let count = 0; for (const [intent, words] of Object.entries(KEYWORDS)) { const hits = words.filter((word) => text.toLowerCase().includes(word)).length; if (hits > count) { winner = intent; count = hits } } return winner }
