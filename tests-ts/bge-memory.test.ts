import { expect, test } from 'bun:test'
import { embedBgeMemory } from '../packages/providers/src/bge-memory.ts'

test('BGE respects the 512 token window and returns a single weighted unit vector per long memory', async () => {
  const atLimit = '中'.repeat(510)
  const mixed = 'Java '.repeat(180).trim()
  const long = '上'.repeat(220) + '。' + '下'.repeat(290)
  const result = await embedBgeMemory([atLimit, mixed, long, '尾'], async inputs => {
    expect(inputs).toEqual([atLimit, mixed, '上'.repeat(220) + '。', '下'.repeat(290), '尾'])
    return [[0, 1], [1, 0], [1, 0], [0, 1], [1, 0]]
  })
  expect(result).toHaveLength(4)
  expect(result[0]).toEqual([0, 1])
  expect(result[1]).toEqual([1, 0])
  expect(result[2]![0]).toBeCloseTo(221 / Math.hypot(221, 290), 6)
  expect(result[2]![1]).toBeCloseTo(290 / Math.hypot(221, 290), 6)
  expect(result[3]).toEqual([1, 0])
})

test('BGE keeps the entire unpunctuated text, including supplementary characters', async () => {
  const long = '中'.repeat(1100) + '😀' + '文'.repeat(1100)
  await embedBgeMemory([long], async inputs => {
    expect(inputs.join('')).toBe(long)
    expect(inputs.every(text => Array.from(text).length <= 510 && !/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(text))).toBeTrue()
    return inputs.map(() => [1])
  })
})

test('BGE rejects partial, invalid, inconsistent or cancelling segment vectors', async () => {
  for (const vectors of [[[1]], [[1], [NaN]], [[1], [1, 0]], [[1], [-1]]]) {
    await expect(embedBgeMemory(['测'.repeat(512)], async () => vectors)).rejects.toThrow()
  }
})
