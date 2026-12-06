import type { TeachingDiagram } from './drill-teaching.ts';
import { parseTeachingSvg, teachingSvgStep, type TeachingSvgNode } from './teaching-svg.ts';

export function wrapTeachingText(value: string, width: number, size: number): string[] {
  const lines: string[] = []; let line = ''; let used = 0;
  for (const glyph of Array.from(value)) {
    const advance = /[\u0020-\u007e]/.test(glyph) ? size * 0.6 : size;
    if (glyph === '\n' || (line && used + advance > width)) {
      lines.push(line); line = ''; used = 0;
      if (glyph === '\n') continue;
    }
    line += glyph; used += advance;
  }
  if (line) lines.push(line);
  return lines;
}

type Box = { x: number; y: number; width: number; height: number };
function shapeBox(node: TeachingSvgNode): Box | undefined {
  const a = node.attributes;
  if (a.transform) return undefined;
  if (node.tag === 'rect') return { x: Number(a.x ?? 0), y: Number(a.y ?? 0), width: Number(a.width), height: Number(a.height) };
  if (node.tag === 'circle' || node.tag === 'ellipse') {
    const rx = Number(a.r ?? a.rx); const ry = Number(a.r ?? a.ry);
    return { x: Number(a.cx ?? 0) - rx * 0.7, y: Number(a.cy ?? 0) - ry * 0.7, width: rx * 1.4, height: ry * 1.4 };
  }
  if (node.tag === 'polygon') {
    const points = (a.points ?? '').trim().split(/[\s,]+/).map(Number);
    const xs = points.filter((_, i) => i % 2 === 0); const ys = points.filter((_, i) => i % 2 === 1);
    if (!xs.length || !ys.length) return undefined;
    const x = Math.min(...xs); const y = Math.min(...ys); const width = Math.max(...xs) - x; const height = Math.max(...ys) - y;
    return { x: x + width / 4, y: y + height / 4, width: width / 2, height: height / 2 };
  }
}

// The AI owns shapes and relationships. Typography fits the shape it already
// drew; neither node positions nor connector endpoints are moved.
export function fitTeachingLabels(root: TeachingSvgNode, diagram: TeachingDiagram): void {
  const labels = new Map(diagram.nodes.map(node => [node.id, node.label]));
  const visit = (node: TeachingSvgNode) => {
    const label = labels.get(node.attributes['data-element'] ?? '');
    if (label) {
      const text = node.children.find(child => child.tag === 'text' && child.attributes['data-label'] === node.attributes['data-element']);
      if (text) {
        const a = text.attributes; const x = Number(a.x); const y = Number(a.y);
        const box = node.children.map(shapeBox).filter((box): box is Box => !!box && box.width > 0 && box.height > 0 && x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height).sort((a, b) => a.width * a.height - b.width * b.height)[0];
        if (box) {
          const anchor = a['text-anchor'] ?? 'start';
          const room = anchor === 'middle' ? 2 * Math.min(x - box.x - 6, box.x + box.width - x - 6) : anchor === 'end' ? x - box.x - 6 : box.x + box.width - x - 6;
          const width = Math.min(Number(a['data-width']), room);
          let fitted = false;
          for (let size = Number(a['font-size']); size >= 12; size--) {
            const lines = wrapTeachingText(label, width, size);
            if (width < size || (lines.length - 1) * size * 1.6 + size * 1.2 > box.height - 6) continue;
            a['font-size'] = String(size); a['data-width'] = String(width);
            const firstBaseline = box.y + 3 + size * 0.9;
            const lastBaseline = box.y + box.height - 3 - size * 0.3 - (lines.length - 1) * size * 1.6;
            a.y = String(Math.max(firstBaseline, Math.min(y, lastBaseline)));
            fitted = true; break;
          }
          if (!fitted) throw new Error('“' + label + '”的文字区域过小，请扩大图形或缩短标签');
        }
      }
    }
    node.children.forEach(visit);
  };
  visit(root);
}

type Matrix = [number, number, number, number, number, number];
const identity: Matrix = [1, 0, 0, 1, 0, 0];
const multiply = (a: Matrix, b: Matrix): Matrix => [a[0]*b[0]+a[2]*b[1], a[1]*b[0]+a[3]*b[1], a[0]*b[2]+a[2]*b[3], a[1]*b[2]+a[3]*b[3], a[0]*b[4]+a[2]*b[5]+a[4], a[1]*b[4]+a[3]*b[5]+a[5]];
function transform(value: string | undefined): Matrix {
  let result = identity;
  for (const match of (value ?? '').matchAll(/(\w+)\(([^)]+)\)/g)) {
    const v = match[2]!.trim().split(/[\s,]+/).map(Number); let next: Matrix;
    const angle = (v[0] ?? 0) * Math.PI / 180;
    switch (match[1]) {
      case 'matrix': if (v.length !== 6) throw new Error('matrix 需要六个参数'); next = v as Matrix; break;
      case 'translate': if (v.length < 1 || v.length > 2) throw new Error('translate 参数无效'); next = [1, 0, 0, 1, v[0]!, v[1] ?? 0]; break;
      case 'scale': if (v.length < 1 || v.length > 2) throw new Error('scale 参数无效'); next = [v[0]!, 0, 0, v[1] ?? v[0]!, 0, 0]; break;
      case 'rotate': {
        if (v.length !== 1 && v.length !== 3) throw new Error('rotate 参数无效');
        const rotation: Matrix = [Math.cos(angle), Math.sin(angle), -Math.sin(angle), Math.cos(angle), 0, 0];
        next = v.length === 1 ? rotation : multiply(multiply([1, 0, 0, 1, v[1]!, v[2]!], rotation), [1, 0, 0, 1, -v[1]!, -v[2]!]); break;
      }
      case 'skewX': if (v.length !== 1) throw new Error('skewX 参数无效'); next = [1, 0, Math.tan(angle), 1, 0, 0]; break;
      case 'skewY': if (v.length !== 1) throw new Error('skewY 参数无效'); next = [1, Math.tan(angle), 0, 1, 0, 0]; break;
      default: throw new Error('不支持的图解变换');
    }
    if (next.some(value => !Number.isFinite(value))) throw new Error('图解变换参数无效');
    result = multiply(result, next);
  }
  return result;
}
function transformed(box: Box, m: Matrix): Box {
  const points = [[box.x, box.y], [box.x + box.width, box.y], [box.x, box.y + box.height], [box.x + box.width, box.y + box.height]];
  const xs = points.map(([x, y]) => m[0]*x! + m[2]*y! + m[4]);
  const ys = points.map(([x, y]) => m[1]*x! + m[3]*y! + m[5]);
  return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs)-Math.min(...xs), height: Math.max(...ys)-Math.min(...ys) };
}
function geometryBox(node: TeachingSvgNode): Box | undefined {
  const a = node.attributes;
  if (node.tag === 'rect') return { x: Number(a.x ?? 0), y: Number(a.y ?? 0), width: Number(a.width ?? 0), height: Number(a.height ?? 0) };
  if (node.tag === 'circle' || node.tag === 'ellipse') {
    const rx = Number(a.r ?? a.rx ?? 0); const ry = Number(a.r ?? a.ry ?? 0);
    return { x: Number(a.cx ?? 0)-rx, y: Number(a.cy ?? 0)-ry, width: 2*rx, height: 2*ry };
  }
  let points: number[][] = [];
  if (node.tag === 'line') points = [[Number(a.x1 ?? 0), Number(a.y1 ?? 0)], [Number(a.x2 ?? 0), Number(a.y2 ?? 0)]];
  if (node.tag === 'polygon' || node.tag === 'polyline') {
    const values = (a.points ?? '').trim().split(/[\s,]+/).map(Number);
    if (values.length < 4 || values.length % 2) throw new Error('图解顶点坐标不完整');
    points = Array.from({ length: values.length/2 }, (_, index) => [values[index*2]!, values[index*2+1]!]);
  }
  if (!points.length) return undefined;
  const xs = points.map(point => point[0]!); const ys = points.map(point => point[1]!);
  return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs)-Math.min(...xs), height: Math.max(...ys)-Math.min(...ys) };
}

// Used by generation and rendering. The semantic model remains unchanged;
// unreadable output is an explicit error, never silently clipped or truncated.
export function prepareTeachingSvg(diagram: TeachingDiagram): TeachingSvgNode {
  const root = parseTeachingSvg(diagram.svg);
  fitTeachingLabels(root, diagram);
  const [, , width, height] = root.attributes.viewBox!.split(/[\s,]+/).map(Number);
  const elements = new Map([...diagram.nodes, ...diagram.edges].map(item => [item.id, item]));
  const textBoxes: Array<{ name: string; box: Box; mask: number }> = [];
  const checkBounds = (box: Box, name: string) => {
    if (![box.x, box.y, box.width, box.height].every(Number.isFinite) || box.width < 0 || box.height < 0) throw new Error(name + '的尺寸无效');
    if (box.x < -1 || box.y < -1 || box.x+box.width > width!+1 || box.y+box.height > height!+1) throw new Error(name + '超出图解画布，请重新安排位置或扩大画布');
  };
  const visit = (node: TeachingSvgNode, parent: Matrix, mask: number) => {
    if (node.tag === 'defs' || node.tag === 'marker') return;
    const a = node.attributes; const m = multiply(parent, transform(a.transform));
    const element = elements.get(a['data-element'] ?? ''); const say = Number(a['data-say'] ?? 0);
    for (let step = 1; step <= diagram.steps.length; step++) if ((element && element.step > step) || say > step || !teachingSvgStep(a['data-step'], step)) mask &= ~(1 << step);
    if (!mask) return;
    const geometry = geometryBox(node);
    if (geometry) checkBounds(transformed(geometry, m), a['data-element'] ?? node.tag);
    if (node.tag === 'text') {
      const label = elements.get(a['data-label'] ?? '');
      const text = label?.label ?? diagram.steps[say-1]!.explanation;
      const size = Number(a['font-size']); const lines = wrapTeachingText(text, Number(a['data-width']), size);
      const measure = (line: string) => Array.from(line).reduce((total, glyph) => total + (/[\u0020-\u007e]/.test(glyph) ? 0.6 : 1)*size, 0);
      const span = Math.max(...lines.map(measure));
      const x = Number(a.x) - (a['text-anchor'] === 'middle' ? span/2 : a['text-anchor'] === 'end' ? span : 0);
      const box = transformed({ x, y: Number(a.y)-size*0.9, width: span, height: size*1.2+(lines.length-1)*size*1.6 }, m);
      const name = label ? '标签“'+label.label+'”' : '第'+say+'步讲解';
      checkBounds(box, name); textBoxes.push({ name, box, mask });
    }
    node.children.forEach(child => visit(child, m, mask));
  };
  visit(root, identity, (1 << (diagram.steps.length+1))-2);
  for (let i = 0; i < textBoxes.length; i++) for (let j = i+1; j < textBoxes.length; j++) {
    const left = textBoxes[i]!; const right = textBoxes[j]!;
    if (!(left.mask & right.mask)) continue;
    const x = Math.min(left.box.x+left.box.width, right.box.x+right.box.width)-Math.max(left.box.x, right.box.x);
    const y = Math.min(left.box.y+left.box.height, right.box.y+right.box.height)-Math.max(left.box.y, right.box.y);
    if (x > 2 && y > 2) throw new Error(left.name+'与'+right.name+'重叠，请为换行后的文字预留空间');
  }
  return root;
}
