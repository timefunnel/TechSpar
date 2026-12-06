import type { TeachingDiagram } from './drill-teaching.ts';
import { identity, multiply, transform, type Matrix, type Box } from './teaching-geometry.ts';
import { teachingSvgStep, type TeachingSvgNode } from './teaching-svg.ts';

type Point = { x: number; y: number };
type Placed = { node: TeachingSvgNode; matrix: Matrix; mask: number; owner?: string; stroke: string; fill: string; width: number; opacity: number };
const tolerance = 2; // SVG units, including the stroke at an attachment point.
const project = (p: Point, m: Matrix): Point => ({ x: m[0]*p.x+m[2]*p.y+m[4], y: m[1]*p.x+m[3]*p.y+m[5] });
const distance = (a: Point, b: Point) => Math.hypot(a.x-b.x, a.y-b.y);
function segmentDistance(p: Point, a: Point, b: Point): number {
  const length = (b.x-a.x)**2+(b.y-a.y)**2;
  const t = length ? Math.max(0, Math.min(1, ((p.x-a.x)*(b.x-a.x)+(p.y-a.y)*(b.y-a.y))/length)) : 0;
  return distance(p, { x: a.x+t*(b.x-a.x), y: a.y+t*(b.y-a.y) });
}
const boundaryDistance = (p: Point, polygon: Point[]) => Math.min(...polygon.map((a, i) => segmentDistance(p, a, polygon[(i+1)%polygon.length]!)));
function inside(p: Point, polygon: Point[]): boolean {
  let hit = false;
  for (let i = 0, j = polygon.length-1; i < polygon.length; j = i++) {
    const a = polygon[i]!; const b = polygon[j]!;
    if ((a.y > p.y) !== (b.y > p.y) && p.x < (b.x-a.x)*(p.y-a.y)/(b.y-a.y)+a.x) hit = !hit;
  }
  return hit;
}
function vertices(value: string | undefined): Point[] {
  const values = (value ?? '').trim().split(/[\s,]+/).map(Number);
  if (values.length < 4 || values.length%2 || values.some(n => !Number.isFinite(n))) throw new Error('图解顶点坐标不完整');
  return Array.from({ length: values.length/2 }, (_, i) => ({ x: values[i*2]!, y: values[i*2+1]! }));
}
function outline(placed: Placed): Point[] {
  const { node, matrix } = placed; const a = node.attributes;
  const n = (key: string, fallback = 0) => Number(a[key] ?? fallback);
  let points: Point[];
  if (node.tag === 'polygon') points = vertices(a.points);
  else if (node.tag === 'rect') {
    const x = n('x'); const y = n('y'); const w = n('width'); const h = n('height');
    if (w <= 0 || h <= 0) throw new Error('节点边界尺寸必须为正');
    const rx = Math.min(w/2, n('rx', n('ry'))); const ry = Math.min(h/2, n('ry', rx));
    if (rx < 0 || ry < 0) throw new Error('节点圆角不能为负');
    points = rx && ry ? [
      [x+w-rx, y+ry, -Math.PI/2], [x+w-rx, y+h-ry, 0], [x+rx, y+h-ry, Math.PI/2], [x+rx, y+ry, Math.PI],
    ].flatMap(([cx, cy, start]) => Array.from({ length: 17 }, (_, i) => ({ x: cx!+rx*Math.cos(start!+i*Math.PI/32), y: cy!+ry*Math.sin(start!+i*Math.PI/32) })))
      : [{ x, y }, { x: x+w, y }, { x: x+w, y: y+h }, { x, y: y+h }];
  } else {
    const rx = n('r', n('rx')); const ry = n('r', n('ry'));
    if (rx <= 0 || ry <= 0) throw new Error('节点半径必须为正');
    points = Array.from({ length: 128 }, (_, i) => ({ x: n('cx')+rx*Math.cos(i*Math.PI/64), y: n('cy')+ry*Math.sin(i*Math.PI/64) }));
  }
  if (points.length < 3) throw new Error('节点边界至少需要三个顶点');
  const result = points.map(p => project(p, matrix));
  const area = result.reduce((sum, p, i) => { const q = result[(i+1)%result.length]!; return sum+p.x*q.y-q.x*p.y; }, 0);
  if (Math.abs(area) < 1) throw new Error('节点边界不能退化');
  return result;
}

// Connectors are a continuous, open path. Sampling curves also lets validation
// catch routes through unrelated nodes, rather than checking just their ends.
function route(placed: Placed): Point[] {
  const a = placed.node.attributes; let points: Point[] = [];
  if (placed.node.tag === 'line') points = [{ x: Number(a.x1 ?? 0), y: Number(a.y1 ?? 0) }, { x: Number(a.x2 ?? 0), y: Number(a.y2 ?? 0) }];
  else if (placed.node.tag === 'polyline') points = vertices(a.points);
  else {
    const source = a.d ?? '';
    const tokens = source.match(/[a-zA-Z]|[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g) ?? [];
    if (source.replace(/[a-zA-Z]|[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|[\s,]+/g, '')) throw new Error('连线路径格式无效');
    let at = 0; let command = ''; let current: Point = { x: 0, y: 0 }; let control: Point | undefined; let previous = '';
    while (at < tokens.length) {
      if (/^[a-zA-Z]$/.test(tokens[at]!)) command = tokens[at++]!;
      const upper = command.toUpperCase(); const relative = command !== upper;
      const counts: Record<string, number> = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2 };
      const count = counts[upper];
      if (!count || (upper === 'M' && points.length) || (!points.length && upper !== 'M')) throw new Error('连线须为单条开放路径，只支持 M/L/H/V/C/S/Q/T，不能断开或闭合');
      const values = tokens.slice(at, at+count).map(Number); at += count;
      if (values.length !== count || values.some(n => !Number.isFinite(n) || Math.abs(n) > 10000)) throw new Error('连线路径坐标不完整或超限');
      const point = (i: number): Point => ({ x: values[i]!+(relative ? current.x : 0), y: values[i+1]!+(relative ? current.y : 0) });
      const end = upper === 'H' ? { x: values[0]!+(relative ? current.x : 0), y: current.y } : upper === 'V' ? { x: current.x, y: values[0]!+(relative ? current.y : 0) } : point(count-2);
      if (upper === 'M') points.push(end);
      else if (['C', 'S', 'Q', 'T'].includes(upper)) {
        const reflected = control && (upper === 'S' ? ['C', 'S'] : ['Q', 'T']).includes(previous) ? { x: 2*current.x-control.x, y: 2*current.y-control.y } : current;
        const c1 = upper === 'C' || upper === 'Q' ? point(0) : reflected;
        const cubic = upper === 'C' || upper === 'S';
        const c2 = upper === 'C' ? point(2) : upper === 'S' ? point(0) : end;
        const samples = Math.max(16, Math.min(2048, Math.ceil((distance(current, c1)+distance(c1, c2)+distance(c2, end))/2)));
        for (let i = 1; i <= samples; i++) {
          const t = i/samples; const u = 1-t;
          points.push(cubic ? { x: u**3*current.x+3*u*u*t*c1.x+3*u*t*t*c2.x+t**3*end.x, y: u**3*current.y+3*u*u*t*c1.y+3*u*t*t*c2.y+t**3*end.y }
            : { x: u*u*current.x+2*u*t*c1.x+t*t*end.x, y: u*u*current.y+2*u*t*c1.y+t*t*end.y });
        }
        control = cubic ? c2 : c1;
      } else { points.push(end); control = undefined; }
      current = end; previous = upper;
      if (upper === 'M') command = relative ? 'l' : 'L';
    }
  }
  if (points.length < 2 || points.every(p => distance(p, points[0]!) < 0.01)) throw new Error('连线不能是空路径');
  // Subdivide straight segments too, in root coordinates (transforms included).
  const world = points.map(p => project(p, placed.matrix));
  const result = [world[0]!];
  for (let i = 1; i < world.length; i++) {
    const p = world[i]!; const from = world[i-1]!; const count = Math.max(1, Math.ceil(distance(from, p)/2));
    if (result.length+count > 12000) throw new Error('连线路径尺寸超限');
    for (let j = 1; j <= count; j++) result.push({ x: from.x+(p.x-from.x)*j/count, y: from.y+(p.y-from.y)*j/count });
  }
  return result;
}

/** Geometric roles annotate the very shapes being rendered; there is no second
 * set of coordinates and no repair/replacement of model output. */
export function assertTeachingConnections(root: TeachingSvgNode, diagram: TeachingDiagram, texts: Array<{ name: string; box: Box; mask: number }>): void {
  const elements = new Map([...diagram.nodes, ...diagram.edges].map(item => [item.id, item]));
  const bodies = new Map<string, Placed>(); const lifelines = new Map<string, Placed>(); const connectors = new Map<string, Placed>();
  const markers = new Map<string, Placed>(); const placements = new Map<TeachingSvgNode, Placed>();
  const fullMask = (1 << (diagram.steps.length+1))-2;
  const visit = (node: TeachingSvgNode, parent: Placed, definitions = false) => {
    const a = node.attributes;
    const placed: Placed = { node, matrix: multiply(parent.matrix, transform(a.transform)), mask: parent.mask, owner: a['data-element'] ?? parent.owner,
      stroke: a.stroke ?? parent.stroke, fill: a.fill ?? parent.fill, width: Number(a['stroke-width'] ?? parent.width), opacity: parent.opacity*Number(a.opacity ?? 1) };
    const element = elements.get(placed.owner ?? ''); const say = Number(a['data-say'] ?? 0);
    for (let step = 1; step <= diagram.steps.length; step++) if ((element && element.step > step) || say > step || !teachingSvgStep(a['data-step'], step)) placed.mask &= ~(1 << step);
    placements.set(node, placed);
    if (node.tag === 'marker' && a.id) markers.set(a.id, placed);
    for (const [attribute, registry, ids] of [
      ['data-body', bodies, diagram.nodes], ['data-lifeline', lifelines, diagram.nodes], ['data-connector', connectors, diagram.edges],
    ] as const) if (a[attribute]) {
      const id = a[attribute]!;
      if (definitions || id !== placed.owner || !ids.some(item => item.id === id) || registry.has(id)) throw new Error('图解几何标记须唯一对应所属对象：'+attribute+'='+id);
      const required = fullMask & ~((1 << elements.get(id)!.step)-1);
      if ((placed.mask & required) !== required || placed.opacity < 0.2) throw new Error('节点或连线几何不能提前隐藏：'+id);
      registry.set(id, placed);
    }
    if (!definitions && (a['marker-end'] || a['marker-start']) && !a['data-connector']) throw new Error('箭头必须属于明确标记的连线');
    node.children.forEach(child => visit(child, placed, definitions || node.tag === 'defs' || node.tag === 'marker'));
  };
  visit(root, { node: root, matrix: identity, mask: fullMask, stroke: 'none', fill: 'currentColor', width: 1, opacity: 1 });
  const polygons = new Map<string, Point[]>();
  for (const node of diagram.nodes) {
    const body = bodies.get(node.id);
    if (!body) throw new Error('节点“'+node.label+'”缺少可核验的 data-body 边界，请重新生成图解');
    if ((body.fill === 'none' && (body.stroke === 'none' || body.width <= 0))) throw new Error('节点边界不可见：'+node.id);
    polygons.set(node.id, outline(body));
  }
  const [, , width, height] = root.attributes.viewBox!.split(/[\s,]+/).map(Number);
  const lines = new Map<string, [Point, Point]>();
  for (const node of diagram.nodes) {
    const line = lifelines.get(node.id);
    if (diagram.kind !== 'sequence') { if (line) throw new Error('仅时序图使用生命线'); continue; }
    if (!line || line.stroke === 'none' || line.width <= 0 || line.node.attributes['stroke-dasharray'] === '0') throw new Error('时序参与者“'+node.label+'”缺少可见生命线');
    const points = route(line); const start = points[0]!; const end = points.at(-1)!;
    const polygon = polygons.get(node.id)!;
    const center = (Math.min(...polygon.map(p => p.x))+Math.max(...polygon.map(p => p.x)))/2;
    const bottom = Math.max(...polygon.map(p => p.y));
    if (Math.abs(start.x-center) > tolerance || Math.abs(start.x-end.x) > tolerance || Math.abs(start.y-bottom) > tolerance || end.y <= start.y+16) throw new Error('生命线必须从参与者底部中心垂直向下连接：'+node.id);
    for (const text of texts) if ((line.mask & text.mask) && points.some(p => p.x > text.box.x-2 && p.x < text.box.x+text.box.width+2 && p.y > text.box.y-2 && p.y < text.box.y+text.box.height+2)) throw new Error('参与者“'+node.label+'”的生命线压住'+text.name+'，请移动文字');
    lines.set(node.id, [start, end]);
  }
  for (const node of diagram.nodes) if (node.parent_id) {
    const child = polygons.get(node.id)!; const parent = polygons.get(node.parent_id)!;
    if (child.some(p => !inside(p, parent) || boundaryDistance(p, parent) < tolerance)) throw new Error('包含关系未画在父节点内部：'+node.id);
  }
  let previousY = -Infinity; let previousStep = 0;
  for (const edge of diagram.edges) {
    const connector = connectors.get(edge.id);
    if (!connector) throw new Error('关系“'+edge.label+'”缺少可核验的 data-connector 连线，请重新生成图解');
    const a = connector.node.attributes;
    if (connector.stroke === 'none' || connector.width <= 0 || connector.fill !== 'none' || a['marker-start'] || !a['marker-end']) throw new Error('连线须有可见描边、fill=none，且只在 to 端放箭头：'+edge.id);
    const placedMarker = markers.get(a['marker-end'].slice(5, -1)); const marker = placedMarker?.node; const m = marker?.attributes;
    const arrow = marker?.children[0]; const placedArrow = arrow && placements.get(arrow);
    const markerViewport = m?.viewBox ? m.viewBox.split(/[\s,]+/).map(Number) : [0, 0, Number(m?.markerWidth), Number(m?.markerHeight)];
    const correctViewport = m?.viewBox ? markerViewport.every((n, i) => n === [0, 0, 10, 10][i]) : markerViewport[2]! >= 10 && markerViewport[3]! >= 10;
    if (!marker || !m || !correctViewport || Number(m.refX) !== 10 || Number(m.refY) !== 5 || m.orient !== 'auto' || m.markerUnits !== 'userSpaceOnUse'
      || ![m.markerWidth, m.markerHeight].every(n => Number(n) >= 6 && Number(n) <= 12) || m.transform || Number(m.opacity ?? 1) < 0.2
      || !placedArrow || placedArrow.opacity < 0.2 || placedArrow.fill === 'none' || (placedArrow.mask & connector.mask) !== connector.mask
      || marker.children.length !== 1 || arrow?.tag !== 'path' || arrow.attributes.d?.replace(/[\s,]+/g, '') !== 'M00L105L010Z'
      || arrow.attributes.transform || (arrow.attributes.fill ?? m.fill ?? 'currentColor') === 'none' || Number(arrow.attributes.opacity ?? 1) < 0.2) throw new Error('箭头必须使用尖端对齐终点的标准 marker：'+edge.id);
    const points = route(connector); const start = points[0]!; const end = points.at(-1)!;
    if (points.some(p => p.x < 0 || p.y < 0 || p.x > width! || p.y > height!)) throw new Error('连线路径超出图解画布：'+edge.id);
    for (const text of texts) if ((connector.mask & text.mask) && points.some(p => p.x > text.box.x-2 && p.x < text.box.x+text.box.width+2 && p.y > text.box.y-2 && p.y < text.box.y+text.box.height+2)) throw new Error('连线“'+edge.label+'”压住'+text.name+'，请为换行文字留出空间');
    if (diagram.kind === 'sequence') {
      for (const [id, p] of [[edge.from, start], [edge.to, end]] as const) {
        const [top, bottom] = lines.get(id)!;
        if (Math.abs(p.x-top.x) > tolerance || p.y < top.y+12 || p.y > bottom.y-12) throw new Error('消息“'+edge.label+'”没有连接到参与者“'+id+'”的生命线');
      }
      if (edge.step < previousStep || start.y < previousY+12) throw new Error('时序消息须按步骤从上到下排列：'+edge.id);
      if (edge.from !== edge.to && (Math.abs(start.y-end.y) > tolerance || points.some(p => Math.abs(p.y-start.y) > tolerance))) throw new Error('参与者间的时序消息须水平连接：'+edge.id);
      if (edge.from === edge.to && (end.y < start.y+12 || Math.max(...points.map(p => Math.abs(p.x-start.x))) < 12)) throw new Error('自调用须离开并返回同一生命线：'+edge.id);
      previousY = end.y; previousStep = edge.step;
    } else {
      if (boundaryDistance(start, polygons.get(edge.from)!) > tolerance || boundaryDistance(end, polygons.get(edge.to)!) > tolerance) throw new Error('连线“'+edge.label+'”的起终点未接到 from/to 节点边界');
      if (edge.from === edge.to && (distance(start, end) < 8 || Math.max(...points.map(p => distance(p, start))) < 16)) throw new Error('自循环须连接节点的两个不同边界位置：'+edge.id);
    }
    for (const node of diagram.nodes) {
      const polygon = polygons.get(node.id)!;
      // Structure containers may surround the whole route. The endpoints are
      // still checked against their actual leaf nodes above.
      if (diagram.nodes.some(child => child.parent_id === node.id) && node.id !== edge.from && node.id !== edge.to) continue;
      if (points.some(p => inside(p, polygon) && boundaryDistance(p, polygon) > tolerance)) throw new Error('连线“'+edge.label+'”穿过节点“'+node.label+'”内部');
    }
  }
}
