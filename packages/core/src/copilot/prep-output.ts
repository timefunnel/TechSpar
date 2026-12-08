import { parseJsonResponse } from '../kernel/json.ts'
import { enumValue, finiteNumber, record, requiredText, stringArray, StructuredOutputError } from '../kernel/structured-output.ts'
import { INTERVIEW_PHASES } from '../interview/model.ts'
import { SyncCopilotPrepResultSchema, type SyncCopilotPrepCheckpoint } from '@techspar/contracts'
import { AppError } from '../kernel/errors.ts'
import { assertJsonStructure } from '../kernel/json-structure.ts'
import { canonicalSyncJson } from '../sync/model.ts'

function text(value: unknown, path: string): string {
  if (typeof value !== 'string') throw new StructuredOutputError('expected a string', path)
  return value.trim()
}
export function validateCompanyReport(value: unknown): Record<string, unknown> {
  const source = record(value)
  requiredText(source.company_name, 'company_name')
  for (const field of ['main_business', 'interviewer_mindset', 'how_to_reference', 'interview_style', 'culture_notes']) text(source[field], field)
  for (const field of ['tech_stack', 'common_focus_areas', 'sources']) source[field] = stringArray(source[field], field)
  return source
}
export function validateJdAnalysis(value: unknown): Record<string, unknown> {
  const source = record(value)
  requiredText(source.role_title, 'role_title')
  enumValue(source.seniority, ['junior', 'mid', 'senior', 'lead'] as const, 'seniority')
  if (!Array.isArray(source.required_skills)) throw new StructuredOutputError('expected an array', 'required_skills')
  source.required_skills = source.required_skills.map((raw, index) => {
    const item = record(raw, `required_skills[${index}]`)
    requiredText(item.skill, `required_skills[${index}].skill`)
    enumValue(item.weight, ['core', 'preferred', 'bonus'] as const, `required_skills[${index}].weight`)
    text(item.jd_evidence, `required_skills[${index}].jd_evidence`)
    return item
  })
  if (!Array.isArray(source.likely_question_dimensions)) throw new StructuredOutputError('expected an array', 'likely_question_dimensions')
  source.likely_question_dimensions = source.likely_question_dimensions.map((raw, index) => {
    const item = record(raw, `likely_question_dimensions[${index}]`)
    requiredText(item.dimension, `likely_question_dimensions[${index}].dimension`)
    item.skills = stringArray(item.skills, `likely_question_dimensions[${index}].skills`)
    finiteNumber(item.estimated_proportion, `likely_question_dimensions[${index}].estimated_proportion`, 0, 1)
    return item
  })
  source.key_phrases = stringArray(source.key_phrases, 'key_phrases')
  return source
}
export function validateFitReport(value: unknown): Record<string, unknown> {
  const source = record(value)
  finiteNumber(source.overall_fit, 'overall_fit', 0, 1)
  text(source.coach_brief, 'coach_brief')
  if (!Array.isArray(source.highlights)) throw new StructuredOutputError('expected an array', 'highlights')
  source.highlights = source.highlights.map((raw, index) => {
    const item = record(raw, `highlights[${index}]`)
    requiredText(item.point, `highlights[${index}].point`)
    text(item.jd_link, `highlights[${index}].jd_link`)
    return item
  })
  if (!Array.isArray(source.gaps)) throw new StructuredOutputError('expected an array', 'gaps')
  source.gaps = source.gaps.map((raw, index) => {
    const item = record(raw, `gaps[${index}]`)
    requiredText(item.point, `gaps[${index}].point`)
    enumValue(item.risk, ['high', 'medium', 'low'] as const, `gaps[${index}].risk`)
    text(item.mitigation, `gaps[${index}].mitigation`)
    return item
  })
  source.talking_points = stringArray(source.talking_points, 'talking_points')
  return source
}
export function validateStrategyTree(value: unknown): Record<string, unknown> {
  const source = record(value)
  const roots = stringArray(source.root_nodes, 'root_nodes')
  source.root_nodes = roots
  if (!roots.length) throw new StructuredOutputError('must contain at least one root node', 'root_nodes')
  if (new Set(roots).size !== roots.length) throw new StructuredOutputError('must be unique', 'root_nodes')
  const nodes = record(source.nodes, 'nodes')
  if (!Object.keys(nodes).length) throw new StructuredOutputError('must contain at least one node', 'nodes')
  source.phase_order = stringArray(source.phase_order, 'phase_order')
  for (const phase of source.phase_order as string[]) enumValue(phase, INTERVIEW_PHASES, 'phase_order')
  const ids = new Set(Object.keys(nodes))
  const childrenById = new Map<string, string[]>()
  for (const [nodeId, raw] of Object.entries(nodes)) {
    const item = record(raw, `nodes.${nodeId}`)
    if (requiredText(item.id, `nodes.${nodeId}.id`) !== nodeId) throw new StructuredOutputError('must match node map key', `nodes.${nodeId}.id`)
    item.id = nodeId
    requiredText(item.topic, `nodes.${nodeId}.topic`)
    item.sample_questions = stringArray(item.sample_questions, `nodes.${nodeId}.sample_questions`)
    enumValue(item.intent, INTERVIEW_PHASES, `nodes.${nodeId}.intent`)
    if (!Number.isInteger(item.depth) || (item.depth as number) < 0 || (item.depth as number) > 3) throw new StructuredOutputError('must be an integer from 0 to 3', `nodes.${nodeId}.depth`)
    enumValue(item.risk_level, ['safe', 'caution', 'danger'] as const, `nodes.${nodeId}.risk_level`)
    const children = stringArray(item.children, `nodes.${nodeId}.children`)
    item.children = children
    if (new Set(children).size !== children.length) throw new StructuredOutputError('must be unique', `nodes.${nodeId}.children`)
    if (item.trigger_condition !== undefined) text(item.trigger_condition, `nodes.${nodeId}.trigger_condition`)
    item.recommended_points = stringArray(item.recommended_points, `nodes.${nodeId}.recommended_points`)
    for (const child of children) if (!ids.has(child)) throw new StructuredOutputError('references an unknown node', `nodes.${nodeId}.children`)
    childrenById.set(nodeId, children)
  }
  for (const root of roots) if (!ids.has(root)) throw new StructuredOutputError('references an unknown node', 'root_nodes')
  const visiting = new Set<string>(); const visited = new Set<string>()
  const walk = (nodeId: string, expectedDepth: number): void => {
    const node = nodes[nodeId] as Record<string, unknown>
    if (visiting.has(nodeId)) throw new StructuredOutputError('contains a cycle', `nodes.${nodeId}.children`)
    if (node.depth !== expectedDepth) throw new StructuredOutputError('does not match tree depth', `nodes.${nodeId}.depth`)
    if (visited.has(nodeId)) throw new StructuredOutputError('node must have only one parent', `nodes.${nodeId}`)
    visiting.add(nodeId)
    for (const child of childrenById.get(nodeId) || []) walk(child, expectedDepth + 1)
    visiting.delete(nodeId); visited.add(nodeId)
  }
  for (const root of roots) walk(root, 0)
  if (visited.size !== ids.size) throw new StructuredOutputError('contains unreachable nodes', 'nodes')
  return source
}
export function validateRiskReport(value: unknown, nodeIds: ReadonlySet<string>): Record<string, unknown> {
  const source = record(value)
  text(source.risk_summary, 'risk_summary')
  if (!Array.isArray(source.risk_map)) throw new StructuredOutputError('expected an array', 'risk_map')
  source.risk_map = source.risk_map.map((raw, index) => {
    const item = record(raw, `risk_map[${index}]`)
    const nodeId = requiredText(item.node_id, `risk_map[${index}].node_id`)
    if (!nodeIds.has(nodeId)) throw new StructuredOutputError('references an unknown strategy node', `risk_map[${index}].node_id`)
    enumValue(item.risk_level, ['danger', 'caution'] as const, `risk_map[${index}].risk_level`)
    for (const field of ['reason', 'avoidance_strategy']) text(item[field], `risk_map[${index}].${field}`)
    return item
  })
  if (!Array.isArray(source.prep_hints)) throw new StructuredOutputError('expected an array', 'prep_hints')
  source.prep_hints = source.prep_hints.map((raw, index) => {
    const item = record(raw, `prep_hints[${index}]`)
    const nodeId = requiredText(item.node_id, `prep_hints[${index}].node_id`)
    if (!nodeIds.has(nodeId)) throw new StructuredOutputError('references an unknown strategy node', `prep_hints[${index}].node_id`)
    item.must_know = stringArray(item.must_know, `prep_hints[${index}].must_know`)
    item.safe_talking_points = stringArray(item.safe_talking_points, `prep_hints[${index}].safe_talking_points`)
    text(item.redirect_suggestion, `prep_hints[${index}].redirect_suggestion`)
    return item
  })
  return source
}

export function validateCopilotPrepResult(value: Record<string, unknown>): void {
  const company = validateCompanyReport(parseJsonResponse(text(value.company_report, 'company_report')))
  validateJdAnalysis(value.jd_analysis)
  validateFitReport(value.fit_report)
  const tree = validateStrategyTree(value.question_strategy_tree)
  const nodes = new Set(Object.keys(record(tree.nodes))), risk = validateRiskReport({ risk_summary: value.risk_summary, risk_map: value.risk_map, prep_hints: value.prep_hints }, nodes)
  if (value.generation_materials !== undefined) {
    const expected = { company, jd: value.jd_analysis, fit: value.fit_report, strategy: value.question_strategy_tree, risk }
    for (const [kind, raw] of Object.entries(record(value.generation_materials))) {
      if (!Object.hasOwn(expected, kind)) throw new StructuredOutputError('unknown generation step', kind)
      const step = record(raw), parsed = parseJsonResponse(text(step.raw, `${kind}.raw`))
      const actual = kind === 'company' ? validateCompanyReport(parsed) : kind === 'jd' ? validateJdAnalysis(parsed) : kind === 'fit' ? validateFitReport(parsed) : kind === 'strategy' ? validateStrategyTree(parsed) : validateRiskReport(parsed, nodes)
      const projection = kind === 'risk' ? { risk_summary: actual.risk_summary, risk_map: actual.risk_map, prep_hints: actual.prep_hints } : actual
      if (canonicalSyncJson(projection as Parameters<typeof canonicalSyncJson>[0]) !== canonicalSyncJson(expected[kind as keyof typeof expected] as Parameters<typeof canonicalSyncJson>[0])) throw new AppError('Copilot 生成原文与已接受成果不一致，原材料保留', 409, 'invalid_copilot_source')
    }
  }
}

/** Normalize only documented execution/local fields; unknown source data remains an explicit schema error. */
export function portableCopilotPrepResult(value: unknown, owner: string): NonNullable<SyncCopilotPrepCheckpoint['result']> {
  assertJsonStructure(value)
  const original = record(value), { user_id, status: _status, progress: _progress, error: _error, ...material } = original
  if (user_id !== undefined && user_id !== owner) throw new AppError('Copilot 成果与原账户不一致', 409, 'source_identity_conflict')
  const profile = material.profile
  if (profile && typeof profile === 'object' && !Array.isArray(profile)) material.profile = Object.fromEntries(Object.entries(profile).filter(([key]) => !['view_marker', 'due_reviews', '_pending_memory', '_drill_applied_attempts'].includes(key)))
  const parsed = SyncCopilotPrepResultSchema.parse(material)
  validateCopilotPrepResult(parsed)
  return parsed
}
