import { describe, expect, test } from 'bun:test'
import { DrillTeachingSchema, TeachingDiagramSchema, DrillRecallReviewSchema, parseTeachingSvg } from '@techspar/contracts'
import { teachingDiagrams, learnerDiagram } from './fixtures/teaching-diagrams.ts'

describe('semantic teaching contracts', () => {
  test('supports event order, branches, state cycles and real containment', () => {
    for (const diagram of Object.values(teachingDiagrams)) expect(DrillTeachingSchema.safeParse({ version: 1, mode: 'diagram', terms: [], assumptions: [], diagram }).success).toBeTrue()
    expect(DrillTeachingSchema.safeParse({ version: 1, mode: 'text', terms: [], assumptions: [] }).success).toBeTrue()
  })
  test('rejects executable markup, unknown references, duplicate IDs and premature edges', () => {
    const sample = teachingDiagrams.flow
    for (const diagram of [
      { ...sample, svg: '<svg onload="alert(1)" />' },
      { ...sample, nodes: [sample.nodes[0], sample.nodes[0]] },
      { ...sample, edges: [{ ...sample.edges[0], from: 'unknown' }] },
      { ...sample, edges: [{ ...sample.edges[0], to: 'database', step: 1 }] },
      { ...sample, steps: [{ ...sample.steps[0], focus: ['database'] }] },
      { ...sample, nodes: sample.nodes.map(node => ({ ...node, parent_id: 'request' })) },
    ]) expect(TeachingDiagramSchema.safeParse(diagram).success).toBeFalse()
  })
  test('rejects cyclic or excessively deep containment and structures without relations', () => {
    const sample = teachingDiagrams.structure
    const cyclic = structuredClone(sample); cyclic.nodes[0]!.parent_id = 'object'
    expect(TeachingDiagramSchema.safeParse(cyclic).success).toBeFalse()
    const deep = structuredClone(sample); deep.nodes[3]!.parent_id = 'object'
    expect(TeachingDiagramSchema.safeParse(deep).success).toBeFalse()
    expect(TeachingDiagramSchema.safeParse({ ...teachingDiagrams.flow, edges: [] }).success).toBeFalse()
  })
  test('requires every learner-model element to be grounded in a statement and keeps uncertainty explicit', () => {
    const learner = learnerDiagram
    const review = { version: 1, statements: [{ quote: '先发起读取请求', verdict: 'correct', explanation: '这一点正确', model_ids: ['request'] }], clarification: null, learner_diagram: learner }
    expect(DrillRecallReviewSchema.safeParse(review).success).toBeTrue()
    expect(DrillRecallReviewSchema.safeParse({ ...review, statements: [] }).success).toBeFalse()
    expect(DrillRecallReviewSchema.safeParse({ ...review, clarification: '你指的是哪个请求？' }).success).toBeFalse()
    expect(DrillRecallReviewSchema.safeParse({ ...review, learner_diagram: null, statements: [{ ...review.statements[0], model_ids: [] }], clarification: '请补充读取发生的条件' }).success).toBeTrue()
  })
  test('rejects active content, resource loading, malformed XML and unbounded pictures', () => {
    for (const content of [
      '<script/>', '<style/>', '<image/>', '<foreignObject/>', '<a/>', '<animate/>', '<use href="#arrow"/>',
      '<rect onload="alert(1)"/>', '<rect style="fill:red"/>', '<rect fill="url(https://example.test/x)"/>',
      '<rect fill="&#114;ed"/>', '<path marker-end="url(#missing)"/>', '<g id="x"/><g id="x"/>',
      '<!-- comment -->', '<?xml version="1.0"?>', '<!DOCTYPE svg>', '<g><rect/></svg>',
      '<text x="0" y="20" font-size="15" data-label="request" data-width="100">another text source</text>',
    ]) expect(() => parseTeachingSvg(`<svg viewBox="0 0 600 300">${content}</svg>`)).toThrow()
    expect(() => parseTeachingSvg('<svg viewBox="0 0 600 300">' + '<g>'.repeat(18) + '</g>'.repeat(18) + '</svg>')).toThrow()
    expect(() => parseTeachingSvg('<svg viewBox="0 0 600 300">' + '<rect/>'.repeat(301) + '</svg>')).toThrow()
    expect(() => parseTeachingSvg('<svg viewBox="0 0 600 300">' + ' '.repeat(16000) + '</svg>')).toThrow()
    expect(() => parseTeachingSvg('<svg viewBox="0 0 600 300"/><svg viewBox="0 0 600 300"/>')).toThrow()
  })
  test('accepts a marker-local viewBox without applying full-canvas size rules', () => {
    const sample = teachingDiagrams.sequence
    expect(TeachingDiagramSchema.safeParse({ ...sample, svg: sample.svg.replace('<svg ', '<svg role="img" ').replace('<marker id="arrow"', '<marker viewBox="0 0 10 10" id="arrow"') }).success).toBeTrue()
    expect(() => parseTeachingSvg('<svg viewBox="0 0 600 300"><marker viewBox="0 0 0 10"/></svg>')).toThrow()
    expect(() => parseTeachingSvg('<svg viewBox="0 0 600 300"><marker viewBox="0 0 10000 10"/></svg>')).toThrow()
  })
  test('rejects mismatched visual references and step timing instead of substituting a template', () => {
    const sample = teachingDiagrams.flow
    for (const svg of [
      sample.svg.replace('data-element="request"', 'data-element="unknown"'),
      sample.svg.replace('data-label="request"', 'data-label="cache"'),
      sample.svg.replace('data-say="2"', 'data-say="3"'),
      sample.svg.replace('data-element="database"', 'data-element="database" data-step="1"'),
      sample.svg.replace('data-say="2"', 'data-say="1"'),
      sample.svg.replace('<g data-element="request"', '<g data-step="2"><g data-element="request"').replace('</svg>', '</g></svg>'),
    ]) expect(TeachingDiagramSchema.safeParse({ ...sample, svg }).success).toBeFalse()
    const narration = sample.svg.match(/<text data-say="1"[^>]*\/>/)![0]
    const trapped = sample.svg.replace(narration, '').replace('<g data-element="database">', '<g data-element="database">' + narration)
    expect(TeachingDiagramSchema.safeParse({ ...sample, svg: trapped }).success).toBeFalse()
  })
})
