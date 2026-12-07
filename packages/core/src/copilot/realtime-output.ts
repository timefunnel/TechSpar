import { isRecord, stringArray, textValue, StructuredOutputError } from '../kernel/structured-output.ts'

function stringFields(value: Record<string, unknown>, fields: readonly string[]): void {
  for (const field of fields) textValue(value[field], field)
}
export function validateHrProfile(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new StructuredOutputError('expected an object')
  stringFields(value, ['style', 'focus', 'satisfaction_signals', 'advice'])
  return value
}
export function validateMonitor(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new StructuredOutputError('expected an object')
  stringFields(value, ['phase', 'last_answer_feedback', 'strategy_tip'])
  for (const field of ['covered_topics', 'uncovered_topics']) value[field] = stringArray(value[field], field)
  return value
}
