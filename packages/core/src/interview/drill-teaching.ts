import { DrillTeachingSchema, DrillRecallReviewSchema, type DrillTeaching, type DrillRecallReview } from '@techspar/contracts'

export const TEACHING_INSTRUCTION = `在同一个 JSON 对象中附加文字讲解字段 teaching：
{"version":1,"mode":"text","terms":[{"name":"术语","meaning":"在本题的含义"}],"assumptions":["适用前提"]}。
术语最多 8 个，前提最多 6 条，没有时用空数组。讲解用简明文字说明机制、边界和例子，区分已知事实和待确认的推断。`

export const RECALL_INSTRUCTION = `这是隐藏材料后的复述。额外返回 recall_review：
{"version":1,"statements":[{"quote":"用户复述中的连续原句","verdict":"correct或incorrect或unclear","explanation":"依据与需要修改之处"}],"clarification":null}。
quote 必须逐字来自本次复述或此前澄清记录，不能改写。不能把未说出的内容补成用户的观点，遗漏放进 missing_points。
没有复述文本时 statements 为空，clarification 请用户说明理解。表达不足以判断时标为 unclear，并用 clarification 给出一个具体追问。已经讲对的部分照实认可。`

export function parseTeaching(value: unknown): DrillTeaching {
  const result = DrillTeachingSchema.safeParse(value)
  if (!result.success) throw new Error('讲解结构无效：' + result.error.issues.map(issue => issue.path.join('.') + '：' + issue.message).join('；'))
  return result.data
}

export function parseRecallReview(value: unknown, answer: readonly string[]): DrillRecallReview {
  const result = DrillRecallReviewSchema.safeParse(value)
  if (!result.success) throw new Error('复述对照无效：' + result.error.issues.map(issue => issue.message).join('；'))
  if (result.data.statements.some(statement => !answer.some(text => text.includes(statement.quote)))) throw new Error('复述反馈引用了用户未说过的话')
  if (answer.some(text => text.trim()) && !result.data.statements.length) throw new Error('复述反馈未引用用户的实际表达')
  return result.data
}

export function teachingText(teaching: DrillTeaching | undefined): string {
  if (!teaching) return ''
  return [...teaching.terms.flatMap(term => [term.name, term.meaning]), ...teaching.assumptions].join('\n')
}
