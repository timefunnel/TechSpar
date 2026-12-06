// A deliberately small SVG language. It is parsed into React elements rather
// than inserted as HTML; unsupported markup is an error, never silently stripped.
export type TeachingSvgNode = { tag: string; attributes: Record<string, string>; children: TeachingSvgNode[] }
const tags = new Set(['svg', 'g', 'defs', 'marker', 'rect', 'circle', 'ellipse', 'line', 'path', 'polyline', 'polygon', 'text'])
const numeric = new Set(['x', 'y', 'x1', 'x2', 'y1', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'width', 'height', 'refX', 'refY', 'markerWidth', 'markerHeight', 'stroke-width', 'stroke-dashoffset', 'data-width'])
const enums: Record<string, readonly string[]> = {
  'stroke-linecap': ['butt', 'round', 'square'], 'stroke-linejoin': ['miter', 'round', 'bevel'],
  'text-anchor': ['start', 'middle', 'end'], 'font-weight': ['normal', 'bold', '400', '500', '600', '700'],
  'font-family': ['inherit', 'monospace'], orient: ['auto', 'auto-start-reverse'], markerUnits: ['strokeWidth', 'userSpaceOnUse'],
}
const number = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/
const identifier = /^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/
const paint = /^(?:none|currentColor|var\(--teaching-(?:ink|muted|line|surface|accent|accent-soft|warning|error)\))$/
const numbers = (value: string) => value.trim().split(/[\s,]+/).every(part => number.test(part) && Number.isFinite(Number(part)) && Math.abs(Number(part)) <= 10000)
function invalid(reason: string): never { throw new Error('图解 SVG 无效：' + reason) }

export function parseTeachingSvg(source: string): TeachingSvgNode {
  if (new TextEncoder().encode(source).length > 16000) invalid('超过 16KB')
  const stack: TeachingSvgNode[] = []
  let root: TeachingSvgNode | undefined
  const ids = new Set<string>(); const references: string[] = []
  let count = 0; let offset = 0
  const tokens = /<[^<>]*>|[^<]+/gy
  while (offset < source.length) {
    tokens.lastIndex = offset
    const match = tokens.exec(source)
    if (!match) invalid('标签未闭合')
    const token = match[0]; offset = tokens.lastIndex
    if (!token.startsWith('<')) {
      if (token.trim()) invalid('文字须使用 data-label 或 data-say 引用同一份教学内容')
      continue
    }
    const close = /^<\/([a-zA-Z]+)\s*>$/.exec(token)
    if (close) {
      if (stack.pop()?.tag !== close[1]) invalid('标签嵌套不匹配')
      continue
    }
    const open = /^<([a-zA-Z]+)(\s[\s\S]*?)?\s*(\/?)>$/.exec(token)
    if (!open || !tags.has(open[1]!)) invalid('包含不支持的标签')
    const tag = open[1]!
    if ((tag === 'svg') !== !root) invalid('只能有一个 SVG 根元素')
    if (!stack.length && root) invalid('根元素外存在内容')
    if (++count > 300 || stack.length >= 16) invalid('图形过于复杂，请拆解讲解')
    const node: TeachingSvgNode = { tag, attributes: {}, children: [] }
    const raw = (open[2] ?? '').trim()
    const attributes = /\s*([a-zA-Z][a-zA-Z0-9-]*)\s*=\s*(?:"([^"<>]*)"|'([^'<>]*)')/gy
    let at = 0
    while (at < raw.length) {
      attributes.lastIndex = at
      const attr = attributes.exec(raw)
      if (!attr) invalid('属性必须使用引号且格式完整')
      const name = attr[1]!; const value = attr[2] ?? attr[3]!
      at = attributes.lastIndex
      if (name in node.attributes) invalid('属性重复')
      let valid = false
      if (numeric.has(name)) valid = number.test(value) && Number.isFinite(Number(value)) && Math.abs(Number(value)) <= 10000
      else if (name === 'fill' || name === 'stroke') valid = paint.test(value)
      else if (name === 'id') { valid = identifier.test(value); if (ids.has(value)) invalid('ID 重复'); ids.add(value) }
      else if (name === 'data-element' || name === 'data-label') valid = identifier.test(value) && (name === 'data-element' ? tag === 'g' : tag === 'text')
      else if (name === 'data-body') valid = identifier.test(value) && ['rect', 'circle', 'ellipse', 'polygon'].includes(tag)
      else if (name === 'data-lifeline') valid = identifier.test(value) && tag === 'line'
      else if (name === 'data-connector') valid = identifier.test(value) && ['line', 'path', 'polyline'].includes(tag)
      else if (name === 'data-step') valid = /^(?:[1-7])(?:-[1-7])?$/.test(value) && (!value.includes('-') || Number(value[0]) <= Number(value[2]))
      else if (name === 'data-say') valid = tag === 'text' && /^[1-7]$/.test(value)
      else if (name === 'font-size') valid = number.test(value) && Number(value) >= 12 && Number(value) <= 32
      else if (name === 'opacity') valid = number.test(value) && Number(value) >= 0 && Number(value) <= 1
      else if (name === 'viewBox') {
        const parts = value.trim().split(/[\s,]+/).map(Number)
        valid = numbers(value) && parts.length === 4 && (tag === 'svg'
          ? parts[0] === 0 && parts[1] === 0 && parts[2]! >= 320 && parts[2]! <= 960 && parts[3]! >= 100 && parts[3]! <= 2400
          : tag === 'marker' && parts[2]! > 0 && parts[2]! <= 128 && parts[3]! > 0 && parts[3]! <= 128)
      }
      else if (name === 'xmlns') valid = tag === 'svg' && value === 'http://www.w3.org/2000/svg'
      else if (name === 'role') valid = tag === 'svg' && (value === 'img' || value === 'group')
      else if (name === 'd') valid = tag === 'path' && /^[MmZzLlHhVvCcSsQqTtAa0-9eE+.,\s-]+$/.test(value)
      else if (name === 'points' || name === 'stroke-dasharray') valid = numbers(value)
      else if (name === 'transform') valid = /^(?:(?:translate|scale|rotate|skewX|skewY|matrix)\([0-9eE+.,\s-]+\)\s*)+$/.test(value)
      else if (name === 'marker-end' || name === 'marker-start') { const ref = /^url\(#([a-zA-Z][a-zA-Z0-9_-]{0,39})\)$/.exec(value); valid = !!ref; if (ref) references.push(ref[1]!) }
      else if (enums[name]) valid = enums[name]!.includes(value)
      if (!valid) invalid('不允许的属性或属性值：' + name)
      node.attributes[name] = value
    }
    if (tag === 'text') {
      if (!!node.attributes['data-label'] === !!node.attributes['data-say'] || !node.attributes['data-width'] || Number(node.attributes['data-width']) < 32) invalid('文字必须引用一个标签或步骤，并给出排版宽度')
      if (!node.attributes.x || !node.attributes.y || !node.attributes['font-size']) invalid('文字须给出位置和字号')
    }
    if (stack.at(-1)?.tag === 'text') invalid('文字引用内不能嵌套标签')
    if (stack.length) stack.at(-1)!.children.push(node)
    else root = node
    if (!open[3]) stack.push(node)
  }
  if (!root || stack.length || !root.attributes.viewBox) invalid('缺少完整 SVG 或 viewBox')
  for (const ref of references) if (!ids.has(ref)) invalid('箭头引用了不存在的 ID')
  return root
}

export function teachingSvgStep(value: string | undefined, step: number): boolean {
  if (!value) return true
  const [start, end] = value.split('-').map(Number)
  return step >= start! && (end === undefined || step <= end)
}
