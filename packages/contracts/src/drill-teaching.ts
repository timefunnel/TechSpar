import { z } from 'zod'
import { parseTeachingSvg, teachingSvgStep, type TeachingSvgNode } from './teaching-svg.ts'

const id = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/)
const text = (max: number) => z.string().trim().min(1).max(max)

export const TeachingDiagramSchema = z.strictObject({
  kind: z.enum(['sequence', 'flow', 'state', 'structure']),
  title: text(100),
  svg: z.string().min(1).max(16000),
  nodes: z.array(z.strictObject({
    id, label: text(40), description: text(240), step: z.number().int().min(1).max(7),
    parent_id: id.optional(),
  })).min(1).max(8),
  edges: z.array(z.strictObject({
    id, from: id, to: id, label: text(80), step: z.number().int().min(1).max(7),
  })).max(12),
  steps: z.array(z.strictObject({
    title: text(80), explanation: text(600), focus: z.array(id).min(1).max(12),
    prediction: z.strictObject({ question: text(240), answer: text(400) }).optional(),
  })).min(1).max(7),
}).superRefine((diagram, context) => {
  const fail = (message: string) => context.addIssue({ code: 'custom', message })
  const nodes = new Map(diagram.nodes.map(node => [node.id, node]))
  const elements = new Map([...diagram.nodes, ...diagram.edges].map(item => [item.id, item]))
  if (elements.size !== diagram.nodes.length + diagram.edges.length) fail('图中对象标识必须唯一')
  if (diagram.kind === 'sequence' && diagram.nodes.length > 4) fail('时序图最多包含四个参与者')
  if (diagram.kind === 'sequence' && !diagram.edges.length) fail('时序图必须包含事件')
  if (diagram.nodes.length > 1 && !diagram.edges.length && !diagram.nodes.some(node => node.parent_id)) fail('图解必须包含真实的关系')
  for (const node of diagram.nodes) {
    if (node.step > diagram.steps.length) fail('节点出现步骤不存在')
    if (diagram.kind === 'sequence' && node.step !== 1) fail('时序图参与者须从第一步出现')
    if (node.parent_id) {
      const parent = nodes.get(node.parent_id)
      if (diagram.kind !== 'structure' || !parent || parent.step > node.step) fail('包含关系或出现顺序无效')
      const visited = new Set([node.id])
      let ancestor = parent
      while (ancestor) {
        if (visited.has(ancestor.id)) { fail('包含关系不能成环'); break }
        visited.add(ancestor.id)
        if (visited.size > 3) { fail('包含关系最多三层，请拆解讲解'); break }
        ancestor = ancestor.parent_id ? nodes.get(ancestor.parent_id) : undefined
      }
    }
  }
  for (const edge of diagram.edges) {
    const from = nodes.get(edge.from); const to = nodes.get(edge.to)
    if (!from || !to || edge.step > diagram.steps.length || from.step > edge.step || to.step > edge.step) fail('连线必须引用已出现的节点与有效步骤')
  }
  diagram.steps.forEach((step, index) => {
    if (new Set(step.focus).size !== step.focus.length) fail('步骤强调对象不能重复')
    for (const key of step.focus) if (!elements.has(key) || elements.get(key)!.step > index + 1) fail('步骤不能强调尚未出现或不存在的对象')
  })
  try {
    const root = parseTeachingSvg(diagram.svg)
    const drawn = new Set<string>(); const labels = new Set<string>(); const says = new Set<number>()
    const visit = (node: TeachingSvgNode, owner?: string, ancestors: TeachingSvgNode[] = []) => {
      const attributes = node.attributes
      const elementId = attributes['data-element']
      const visible = (step: number) => [...ancestors, node].every(item => teachingSvgStep(item.attributes['data-step'], step) && (!item.attributes['data-element'] || (elements.get(item.attributes['data-element'])?.step ?? Infinity) <= step))
      if (attributes['data-step']?.split('-').some(value => Number(value) > diagram.steps.length)) fail('SVG 显隐步骤不存在')
      if (elementId) {
        const element = elements.get(elementId)
        if (!element || drawn.has(elementId)) fail('SVG 对象须唯一对应模型对象')
        if (attributes['data-step']) fail('模型对象的出现步骤统一使用 nodes/edges.step，SVG 不得重复声明')
        if (element && !visible(element.step)) fail('SVG 不能隐藏该步骤已出现的模型对象')
        drawn.add(elementId)
      }
      const label = attributes['data-label']
      if (label) {
        const element = elements.get(label)
        if (!element || labels.has(label) || label !== owner || !visible(element.step)) fail('SVG 标签须引用所属模型对象，且不能重复或提前隐藏')
        labels.add(label)
      }
      if (attributes['data-say']) {
        const step = Number(attributes['data-say'])
        if (step > diagram.steps.length || says.has(step) || !visible(step)) fail('SVG 讲解须唯一对应有效步骤')
        says.add(step)
      }
      for (const child of node.children) visit(child, elementId ?? owner, [...ancestors, node])
    }
    visit(root)
    if (drawn.size !== elements.size || labels.size !== elements.size) fail('SVG 缺少模型对象或对应标签')
    if (says.size !== diagram.steps.length) fail('SVG 每一步须在图中放置对应讲解')
  } catch (error) {
    fail(error instanceof Error ? error.message : 'SVG 解析失败')
  }
})

const teachingFields = {
  version: z.literal(1),
  terms: z.array(z.strictObject({ name: text(60), meaning: text(240) })).max(8),
  assumptions: z.array(text(400)).max(6),
}
export const DrillTeachingSchema = z.discriminatedUnion('mode', [
  z.strictObject({ ...teachingFields, mode: z.literal('text') }),
  z.strictObject({ ...teachingFields, mode: z.literal('diagram'), diagram: TeachingDiagramSchema }),
])

export const DrillRecallReviewSchema = z.strictObject({
  version: z.literal(1),
  statements: z.array(z.strictObject({
    quote: text(1000), verdict: z.enum(['correct', 'incorrect', 'unclear']),
    explanation: text(600), model_ids: z.array(id).max(20),
  })).max(10),
  clarification: text(600).nullable(),
  learner_diagram: TeachingDiagramSchema.nullable(),
}).superRefine((review, context) => {
  const fail = (message: string) => context.addIssue({ code: 'custom', message })
  if (review.clarification && review.learner_diagram) fail('理解尚待澄清时不能推断用户模型')
  const ids = new Set(review.learner_diagram ? [...review.learner_diagram.nodes, ...review.learner_diagram.edges].map(item => item.id) : [])
  const linked = new Set(review.statements.flatMap(statement => statement.model_ids))
  for (const key of linked) if (!ids.has(key)) fail('复述反馈引用了不存在的模型对象')
  for (const key of ids) if (!linked.has(key)) fail('用户模型中的每个对象必须关联复述原句')
})

export const DrillLearningBasisSchema = z.strictObject({ knowledge: text(16000), captured_at: z.iso.datetime() })
export const DrillQuickAnchorSchema = z.strictObject({
  source: z.enum(['explanation', 'attempt', 'recall', 'learner']), element_id: id.optional(), step: z.number().int().min(1).max(7).optional(),
})
export const DrillQuickTurnSchema = z.strictObject({
  id: z.string().min(1).max(200), request_id: z.string().min(1).max(200), at: z.iso.datetime(),
  intent: z.enum(['explain', 'compare', 'current', 'interview', 'custom']), question: text(1000), answer: text(12000),
})
export const DrillQuickThreadSchema = z.strictObject({
  id: z.string().min(1).max(200), selection: text(500), anchor: DrillQuickAnchorSchema.optional(),
  turns: z.array(DrillQuickTurnSchema).min(1).max(20),
})

export type TeachingDiagram = z.infer<typeof TeachingDiagramSchema>
export type DrillTeaching = z.infer<typeof DrillTeachingSchema>
export type DrillRecallReview = z.infer<typeof DrillRecallReviewSchema>
export type DrillLearningBasis = z.infer<typeof DrillLearningBasisSchema>
export type DrillQuickAnchor = z.infer<typeof DrillQuickAnchorSchema>
export type DrillQuickThread = z.infer<typeof DrillQuickThreadSchema>
