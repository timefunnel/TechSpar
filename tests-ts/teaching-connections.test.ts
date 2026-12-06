import { describe, expect, test } from 'bun:test'
import { prepareTeachingSvg, parseTeachingSvg, TeachingDiagramSchema, type TeachingDiagram } from '@techspar/contracts'
import { assertTeachingConnections } from '../packages/contracts/src/teaching-connections.ts'
import disconnected from './fixtures/disconnected-sequence.json'
import { teachingDiagrams } from './fixtures/teaching-diagrams.ts'

const change = (diagram: TeachingDiagram, before: string, after: string) => ({ ...diagram, svg: diagram.svg.replace(before, after) })
const sequence = teachingDiagrams.sequence
const flow = teachingDiagrams.flow

describe('rendered teaching connections', () => {
  test('rejects the actual accepted-but-disconnected screenshot; old records remain readable', () => {
    const legacy = TeachingDiagramSchema.parse(disconnected)
    expect(() => prepareTeachingSvg(legacy)).toThrow('明确标记')
    let svg = legacy.svg.replace(/<defs>.*?<\/defs>/, sequence.svg.match(/<defs>.*?<\/defs>/)![0]).replaceAll('arrowT', 'arrow')
    for (const node of legacy.nodes) svg = svg.replace(`<g data-element='${node.id}'><rect`, `<g data-element='${node.id}'><rect data-body='${node.id}'`)
    for (const edge of legacy.edges) svg = svg.replace(`<g data-element='${edge.id}'><path`, `<g data-element='${edge.id}'><path data-connector='${edge.id}'`)
    expect(() => prepareTeachingSvg({ ...legacy, svg })).toThrow('缺少可见生命线')
    for (const [id, x] of [['a', 90], ['r', 310], ['b', 510]]) svg = svg.replace(`<g data-element='${id}'>`, `<g data-element='${id}'><line data-lifeline='${id}' x1='${x}' y1='86' x2='${x}' y2='390' stroke='var(--teaching-line)'/>`)
    // Adding decorative lifelines alone must not make the same floating arrows pass.
    expect(() => prepareTeachingSvg({ ...legacy, svg })).toThrow('生命线压住')
    // Independently check endpoints, without typography masking their failure.
    expect(() => assertTeachingConnections(parseTeachingSvg(svg), legacy, [])).toThrow('没有连接到参与者')
  })
  test('accepts authored sequence, branch, state-cycle and containment drawings', () => {
    for (const diagram of Object.values(teachingDiagrams)) expect(() => prepareTeachingSvg(diagram)).not.toThrow()
  })
  test('checks real node boundaries, not just IDs, labels or bounding boxes', () => {
    for (const [before, after] of [
      ['M140 84V170', 'M140 96V158'], // both ends float
      ['M140 84V170', 'M140 170V84'], // reversed from/to
      ['M250 225H260V350', 'M240 170H260V350'], // on diamond bbox, off its outline
      ['M140 84V170', 'M140 70V180'], // ends inside nodes
    ]) expect(() => prepareTeachingSvg(change(flow, before!, after!))).toThrow('起终点')
  })
  test('checks lifeline attachment, message direction, order and self calls', () => {
    for (const [before, after, reason] of [
      ['y1="80"', 'y1="92"', '底部中心'],
      ['x2="60"', 'x2="70"', '底部中心'],
      ['M60 170H180', 'M110 170H130', '没有连接'],
      ['M60 170H180', 'M180 170H60', '没有连接'],
      ['M60 170H180', 'M60 170L180 190', '水平连接'],
      ['M180 310H220V340H180', 'M180 310H220V340H190', '没有连接'],
      ['M180 310H220V340H180', 'M180 310V340', '自调用'],
      ['M300 475H180', 'M300 320H180', '从上到下'],
      ['y2="740"', 'y2="650"', '没有连接'],
    ]) expect(() => prepareTeachingSvg(change(sequence, before!, after!))).toThrow(reason!)
    expect(() => prepareTeachingSvg(change(sequence, 'data-label="expire" x="120" y="270"', 'data-label="expire" x="300" y="270"'))).toThrow('生命线压住')
  })
  test('validates continuous curves, relative commands and nested coordinate transforms', () => {
    for (const path of ['m140 84v86', 'M140 84C130 110 150 140 140 170', 'M140 84Q145 120 140 170', 'M140 84C140 100 140 110 140 125S140 150 140 170', 'M140 84Q140 110 140 125T140 170']) {
      expect(() => prepareTeachingSvg(change(flow, 'M140 84V170', path))).not.toThrow()
    }
    const translated = change(flow, '<path data-connector="lookup" d="M140 84V170"', '<path data-connector="lookup" transform="translate(10,0)" d="M130 84V170"')
    expect(() => prepareTeachingSvg(translated)).not.toThrow()
    const movedNode = change(flow, 'data-element="request"', 'data-element="request" transform="translate(0,10)"')
    expect(() => prepareTeachingSvg(movedNode)).toThrow('起终点')
    const ellipse = change(flow, '<rect data-body="request" x="50" y="20" width="180" height="64" rx="10"', '<ellipse data-body="request" cx="140" cy="52" rx="90" ry="32"')
    expect(() => prepareTeachingSvg(ellipse)).not.toThrow()
    expect(() => prepareTeachingSvg(change(ellipse, 'M140 84V170', 'M100 84V170'))).toThrow('起终点')
  })
  test('rejects fragmented, closed, incomplete, hidden and zero-length connectors', () => {
    for (const path of ['M140 84V110M140 140V170', 'M140 84V170Z', 'M140 84C140 100', 'M140 84A40 40 0 0 1 140 170', 'M140 84']) {
      expect(() => prepareTeachingSvg(change(flow, 'M140 84V170', path))).toThrow()
    }
    expect(() => prepareTeachingSvg(change(flow, 'data-connector="lookup"', 'data-connector="lookup" opacity="0"'))).toThrow('提前隐藏')
    expect(() => prepareTeachingSvg(change(flow, 'data-connector="lookup"', 'data-connector="lookup" data-step="2"'))).toThrow('提前隐藏')
    expect(() => prepareTeachingSvg(change(flow, 'data-connector="lookup"', 'data-connector="unknown"'))).toThrow('几何标记')
  })
  test('requires a visible forward arrow whose tip coincides with the actual endpoint', () => {
    expect(() => prepareTeachingSvg(change(flow, 'viewBox="0 0 10 10" ', ''))).not.toThrow()
    expect(() => prepareTeachingSvg(change(change(flow, 'viewBox="0 0 10 10" ', ''), 'markerWidth="10"', 'markerWidth="8"'))).toThrow('尖端对齐')
    for (const [before, after, reason] of [
      ['refX="10"', 'refX="7"', '尖端对齐'],
      ['orient="auto"', 'orient="auto-start-reverse"', '尖端对齐'],
      ['M0 0L10 5L0 10Z', 'M10 0L0 5L10 10Z', '尖端对齐'],
      ['<defs>', '<defs opacity="0">', '尖端对齐'],
      ['<marker id="arrow"', '<marker data-step="2" id="arrow"', '尖端对齐'],
      ['marker-end="url(#arrow)"', 'marker-start="url(#arrow)"', '只在 to 端'],
      ['marker-end="url(#arrow)"', '', '只在 to 端'],
    ]) expect(() => prepareTeachingSvg(change(flow, before!, after!))).toThrow(reason!)
  })
  test('rejects paths through another node and containment drawn outside the parent', () => {
    // This still starts/ends on the correct nodes, but detours through database.
    expect(() => prepareTeachingSvg(change(flow, 'M140 84V170', 'M140 84H300V380H360V150H140V170'))).toThrow('穿过节点')
    expect(() => prepareTeachingSvg(change(teachingDiagrams.structure, 'data-element="object"', 'data-element="object" transform="translate(0,180)"'))).toThrow('父节点内部')
    expect(() => prepareTeachingSvg(change(flow, 'data-label="lookup" x="230" y="135"', 'data-label="lookup" x="140" y="135"'))).toThrow('压住')
  })
})
