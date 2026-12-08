import { expect, test } from 'bun:test'
import { StrategyNavigator, type EmbeddingUseCases } from '@techspar/core'

const context = { userId: 'synthetic-user', requestId: 'synthetic-strategy', signal: new AbortController().signal }
const tree = { nodes: { root: { sample_questions: ['原问题'], intent: 'technical' } } }
function embeddings(): EmbeddingUseCases { return { async embed(_context, texts) { return texts.map(() => new Float32Array([1, 0])) }, async signature() { return 'synthetic-model-v1' }, reset() {} } }

for (const invalid of [[], [new Float32Array()], [new Float32Array([0, 0])], [new Float32Array([1, Number.NaN])], [new Float32Array([1, 0]), new Float32Array([1, 0])]]) test('strategy preparation rejects invalid returned vectors before publishing samples', async () => {
  const driver = embeddings(), navigator = new StrategyNavigator(tree)
  driver.embed = async () => invalid
  await expect(navigator.prepare(context, driver)).rejects.toMatchObject({ code: 'invalid_copilot_embedding' })
})
test('strategy matching surfaces the original embedding failure instead of fabricating zero confidence', async () => {
  const driver = embeddings(), navigator = new StrategyNavigator(tree)
  await navigator.prepare(context, driver)
  const failure = new Error('synthetic embedding service failure'); driver.embed = async () => { throw failure }
  await expect(navigator.match(context, driver, '原问题', 'root')).rejects.toBe(failure)
})
test('strategy matching rejects changed model configuration before embedding and rejects a changed vector dimension', async () => {
  const driver = embeddings(), navigator = new StrategyNavigator(tree)
  await navigator.prepare(context, driver)
  let calls = 0
  driver.signature = async () => 'synthetic-model-v2'; driver.embed = async () => { calls++; return [new Float32Array([1])] }
  await expect(navigator.match(context, driver, '原问题')).rejects.toMatchObject({ code: 'copilot_embedding_changed' }); expect(calls).toBe(0)
  driver.signature = async () => 'synthetic-model-v1'
  await expect(navigator.match(context, driver, '原问题')).rejects.toMatchObject({ code: 'invalid_copilot_embedding' })
})
test('an empty strategy uses the explicit unmatched rule without calling an embedding provider', async () => {
  const driver = embeddings(), navigator = new StrategyNavigator({ nodes: {} }); let calls = 0
  driver.embed = async () => { calls++; throw new Error('Unexpected empty embedding call') }
  await navigator.prepare(context, driver)
  expect(await navigator.match(context, driver, '技术原理')).toEqual({ intent: 'technical', confidence: -1 }); expect(calls).toBe(0)
})
