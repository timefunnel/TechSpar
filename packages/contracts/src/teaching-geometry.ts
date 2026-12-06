export type Box = { x: number; y: number; width: number; height: number };
export type Matrix = [number, number, number, number, number, number];
export const identity: Matrix = [1, 0, 0, 1, 0, 0];
export const multiply = (a: Matrix, b: Matrix): Matrix => [a[0]*b[0]+a[2]*b[1], a[1]*b[0]+a[3]*b[1], a[0]*b[2]+a[2]*b[3], a[1]*b[2]+a[3]*b[3], a[0]*b[4]+a[2]*b[5]+a[4], a[1]*b[4]+a[3]*b[5]+a[5]];
export function transform(value: string | undefined): Matrix {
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
export function transformed(box: Box, m: Matrix): Box {
  const points = [[box.x, box.y], [box.x + box.width, box.y], [box.x, box.y + box.height], [box.x + box.width, box.y + box.height]];
  const xs = points.map(([x, y]) => m[0]*x! + m[2]*y! + m[4]);
  const ys = points.map(([x, y]) => m[1]*x! + m[3]*y! + m[5]);
  return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs)-Math.min(...xs), height: Math.max(...ys)-Math.min(...ys) };
}
