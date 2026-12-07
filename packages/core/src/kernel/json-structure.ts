import { AppError } from './errors.ts'

/** Check the budget before enqueuing children, before recursive schema validation. */
export function assertJsonStructure(value: unknown, options: { maxNodes?: number; maxDepth?: number; message?: string; code?: string } = {}): void {
  const maxNodes = options.maxNodes ?? 200000, maxDepth = options.maxDepth ?? 64
  const pending = [{ value, depth: 0 }]; let visited = 0
  while (pending.length) {
    const current = pending.pop()!
    if (++visited > maxNodes || current.depth > maxDepth) throw new AppError(options.message ?? '资料 JSON 结构过深或节点过多，原内容保留', 422, options.code ?? 'source_structure_limit')
    const add = (child: unknown) => {
      if (visited + pending.length >= maxNodes || current.depth >= maxDepth) throw new AppError(options.message ?? '资料 JSON 结构过深或节点过多，原内容保留', 422, options.code ?? 'source_structure_limit')
      pending.push({ value: child, depth: current.depth + 1 })
    }
    if (Array.isArray(current.value)) for (const child of current.value) add(child)
    else if (current.value && typeof current.value === 'object') for (const key in current.value) if (Object.hasOwn(current.value, key)) add((current.value as Record<string, unknown>)[key])
  }
}
