import type { DrillRecallReview } from './drill-teaching.ts'

// Learner diagrams are extractive: teaching may introduce terminology, but a
// diagram attributed to the learner may only display that learner's own words.
export function assertLearnerDiagramEvidence(review: DrillRecallReview): void {
  const diagram = review.learner_diagram
  if (!diagram) return
  if (diagram.title !== '我的理解') throw new Error('用户理解图的标题须为“我的理解”')
  const quotesFor = (ids: readonly string[]) => review.statements.filter(statement => statement.model_ids.some(id => ids.includes(id))).map(statement => statement.quote)
  const assertQuote = (values: readonly string[], quotes: readonly string[], name: string) => {
    if (values.some(value => !quotes.some(quote => quote.includes(value)))) throw new Error(name + '加入了复述原句之外的内容，请只摘录用户实际说过的话')
  }
  for (const node of diagram.nodes) assertQuote([node.label, node.description], quotesFor([node.id]), '用户理解图节点“'+node.id+'”')
  for (const edge of diagram.edges) assertQuote([edge.label], quotesFor([edge.id]), '用户理解图连线“'+edge.id+'”')
  for (const step of diagram.steps) {
    if (step.prediction) throw new Error('用户理解图不能添加用户未表达的预测')
    assertQuote([step.title, step.explanation], quotesFor(step.focus), '用户理解图步骤')
  }
}
