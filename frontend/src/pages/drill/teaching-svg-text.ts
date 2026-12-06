import type { TeachingDiagram, TeachingSvgNode } from '@techspar/contracts';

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
