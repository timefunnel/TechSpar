import type { TeachingDiagram } from '@techspar/contracts'

const models: Record<TeachingDiagram['kind'], Omit<TeachingDiagram, 'svg'>> = {
  sequence: {
    kind: 'sequence', title: '锁到期后，释放时仍须核对持有者',
    nodes: [
      { id: 'clientA', label: '请求 A', description: '先获得锁的请求', step: 1 },
      { id: 'lock', label: '锁服务', description: '保存锁的持有者标识和有效期', step: 1 },
      { id: 'clientB', label: '请求 B', description: '随后竞争同一把锁的请求', step: 1 },
    ],
    edges: [
      { id: 'acquireA', from: 'clientA', to: 'lock', label: '获得锁，保存 A 的唯一标识', step: 1 },
      { id: 'expire', from: 'lock', to: 'lock', label: '有效期结束，原锁到期', step: 2 },
      { id: 'acquireB', from: 'clientB', to: 'lock', label: '获得锁，保存 B 的唯一标识', step: 3 },
      { id: 'releaseA', from: 'clientA', to: 'lock', label: '核对标识，保留属于 B 的锁', step: 4 },
    ],
    steps: [
      { title: '记录持有者', explanation: 'A 获得锁时保存自己的唯一标识，后续释放时用它核对身份。', focus: ['clientA', 'lock', 'acquireA'] },
      { title: '锁先到期', explanation: '锁的有效期结束，并不表示 A 的业务一定已经完成。', focus: ['lock', 'expire'] },
      { title: '另一个请求竞争', explanation: '原锁到期后，B 可以取得锁；此时服务保存的是 B 的标识。', focus: ['clientB', 'acquireB'], prediction: { question: '原锁已经到期，B 能否取得这把锁？', answer: '可以。取得后保存 B 的标识，A 不能再把它当成自己的锁释放。' } },
      { title: '释放时核对身份', explanation: 'A 释放前须原子地核对标识并决定是否删除，避免误释放 B 的锁。', focus: ['clientA', 'lock', 'releaseA'] },
    ],
  },
  flow: {
    kind: 'flow', title: '一次缓存查询的命中与未命中分支',
    nodes: [
      { id: 'request', label: '读取请求', description: '按指定键获取业务数据', step: 1 },
      { id: 'cache', label: '缓存查询', description: '检查缓存中是否存在可用值', step: 1 },
      { id: 'database', label: '数据库查询', description: '缓存未命中时读取原始数据', step: 2 },
      { id: 'result', label: '返回结果', description: '把查询到的数据返回调用方', step: 2 },
    ],
    edges: [
      { id: 'lookup', from: 'request', to: 'cache', label: '按键查询', step: 1 },
      { id: 'hit', from: 'cache', to: 'result', label: '命中：使用缓存值', step: 2 },
      { id: 'miss', from: 'cache', to: 'database', label: '未命中：读取原始数据', step: 2 },
      { id: 'read', from: 'database', to: 'result', label: '返回数据库查询结果', step: 2 },
    ],
    steps: [
      { title: '先查缓存', explanation: '请求先按键查询缓存。', focus: ['request', 'cache', 'lookup'] },
      { title: '根据查询结果分支', explanation: '命中时使用缓存值；未命中时读取数据库。本图省略缓存回填与异常处理。', focus: ['hit', 'miss', 'read'] },
    ],
  },
  state: {
    kind: 'state', title: '线程竞争监视器锁时的状态转换',
    nodes: [
      { id: 'runnable', label: 'RUNNABLE', description: '线程可运行，也可能正在执行', step: 1 },
      { id: 'blocked', label: 'BLOCKED', description: '线程等待进入同步块所需的监视器锁', step: 1 },
      { id: 'terminated', label: 'TERMINATED', description: '线程执行已经结束', step: 2 },
    ],
    edges: [
      { id: 'contend', from: 'runnable', to: 'blocked', label: '进入同步块时未取得监视器锁', step: 1 },
      { id: 'resume', from: 'blocked', to: 'runnable', label: '取得所需的监视器锁', step: 1 },
      { id: 'finish', from: 'runnable', to: 'terminated', label: '线程执行结束', step: 2 },
    ],
    steps: [
      { title: '等待监视器锁', explanation: '本图只展示 Java 线程竞争监视器锁相关的部分状态。等待锁和取得锁会改变线程状态。', focus: ['runnable', 'blocked', 'contend', 'resume'] },
      { title: '执行结束', explanation: '线程执行结束后进入 TERMINATED；该线程不能重新启动。', focus: ['terminated', 'finish'] },
    ],
  },
  structure: {
    kind: 'structure', title: '线程栈中的局部引用指向堆对象',
    nodes: [
      { id: 'memory', label: '进程地址空间', description: '本例中堆和线程栈所在的地址空间', step: 1 },
      { id: 'heap', label: '堆', description: '本例中对象所在的区域', step: 1, parent_id: 'memory' },
      { id: 'object', label: '对象', description: '被局部变量引用的对象', step: 2, parent_id: 'heap' },
      { id: 'stack', label: '线程栈中的局部引用', description: '本例中用于访问堆对象的引用', step: 2, parent_id: 'memory' },
    ],
    edges: [{ id: 'reference', from: 'stack', to: 'object', label: '引用指向对象，引用自身并非对象', step: 2 }],
    steps: [
      { title: '区分所在区域', explanation: '示意图先区分堆与线程栈，暂不展示其他内存区域。', focus: ['memory', 'heap'] },
      { title: '区分包含与引用', explanation: '对象位于堆中，线程栈中的局部引用指向它；连线表示引用，嵌套表示包含。', focus: ['stack', 'object', 'reference'] },
    ],
  },
}

// Authored examples, not the application's layout engine. Each deliberately
// uses a different spatial arrangement to exercise model-designed pictures.
const box = (x: number, y: number, width: number, height: number, radius = 10) => `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${radius}" fill="var(--teaching-surface)" stroke="var(--teaching-line)"/>`
const path = (d: string) => `<path d="${d}" fill="none" stroke="var(--teaching-ink)" stroke-width="1.5" marker-end="url(#arrow)"/>`
const nodeIds = new Set(Object.values(models).flatMap(model => model.nodes.map(node => node.id)));
const element = (id: string, geometry: string, x: number, y: number, width: number) => `<g data-element="${id}">${geometry.replace(/<(rect|polygon|circle|ellipse|path|polyline)/, `<$1 ${nodeIds.has(id) ? 'data-body' : 'data-connector'}="${id}"`)}<text data-label="${id}" x="${x}" y="${y}" data-width="${width}" font-size="15" text-anchor="middle"/></g>`
const say = (step: number, x: number, y: number, width = 220) => `<text data-say="${step}" x="${x}" y="${y}" data-width="${width}" font-size="16"/>`
const svg = (height: number, body: string) => `<svg viewBox="0 0 600 ${height}"><defs><marker id="arrow" viewBox="0 0 10 10" markerUnits="userSpaceOnUse" markerWidth="10" markerHeight="10" refX="10" refY="5" orient="auto"><path d="M0 0L10 5L0 10Z" fill="var(--teaching-ink)"/></marker></defs>${body}</svg>`

const drawings = {
  sequence: svg(770,
    element('clientA', '<line data-lifeline="clientA" x1="60" y1="80" x2="60" y2="740" stroke="var(--teaching-line)" stroke-dasharray="5 5"/>' + box(10, 20, 100, 60), 60, 55, 90) + element('lock', '<line data-lifeline="lock" x1="180" y1="80" x2="180" y2="740" stroke="var(--teaching-line)" stroke-dasharray="5 5"/>' + box(130, 20, 100, 60), 180, 55, 90) + element('clientB', '<line data-lifeline="clientB" x1="300" y1="80" x2="300" y2="740" stroke="var(--teaching-line)" stroke-dasharray="5 5"/>' + box(250, 20, 100, 60), 300, 55, 90) +
    element('acquireA', path('M60 170H180'), 120, 105, 100) + say(1, 370, 125, 210) +
    element('expire', path('M180 310H220V340H180'), 120, 270, 100) + say(2, 370, 280, 210) +
    element('acquireB', path('M300 475H180'), 240, 405, 100) + say(3, 370, 435, 210) +
    element('releaseA', path('M60 650H180'), 120, 580, 100) + say(4, 370, 605, 210)),
  flow: svg(680,
    element('request', box(50, 20, 180, 64), 140, 58, 160) +
    element('cache', '<polygon points="140,170 250,225 140,280 30,225" fill="var(--teaching-accent-soft)" stroke="var(--teaching-ink)"/>', 140, 230, 140) +
    element('lookup', path('M140 84V170'), 230, 135, 140) + say(1, 370, 60, 210) +
    element('database', box(175, 350, 170, 64), 260, 388, 150) +
    element('result', box(50, 580, 180, 64), 140, 618, 160) +
    element('hit', path('M30 225H12V612H50'), 92, 470, 140) +
    element('miss', path('M250 225H260V350'), 165, 300, 180) +
    element('read', path('M260 414H330V540H140V580'), 220, 510, 190) + say(2, 370, 300, 210)),
  state: svg(680,
    element('runnable', box(60, 40, 220, 70, 30), 170, 82, 200) +
    element('blocked', box(60, 300, 220, 70, 30), 170, 342, 200) +
    element('contend', path('M280 75H300V335H280'), 165, 180, 160) +
    element('resume', path('M60 335H40V75H60'), 165, 250, 160) + say(1, 365, 65, 215) +
    element('terminated', box(60, 550, 220, 70, 30), 170, 592, 200) +
    element('finish', path('M280 75H330V585H280'), 210, 465, 200) + say(2, 365, 460, 215)),
  structure: svg(610,
    element('memory', box(16, 20, 314, 560), 173, 56, 290) +
    element('heap', box(32, 90, 282, 245), 173, 128, 260) + say(1, 365, 60, 215) +
    element('object', box(100, 200, 146, 70), 173, 242, 125) +
    element('stack', box(48, 470, 250, 80), 173, 507, 230) +
    element('reference', path('M173 470V270'), 75, 365, 100) + say(2, 365, 385, 215)),
}

export const teachingDiagrams: Record<TeachingDiagram['kind'], TeachingDiagram> = Object.fromEntries(
  Object.entries(models).map(([kind, model]) => [kind, { ...model, svg: drawings[kind as TeachingDiagram['kind']] }]),
) as Record<TeachingDiagram['kind'], TeachingDiagram>

export const learnerDiagram: TeachingDiagram = {
  kind: 'flow', title: '我的理解',
  nodes: [{ id: 'request', label: '读取请求', description: '先发起读取请求', step: 1 }], edges: [],
  steps: [{ title: '先发起读取请求', explanation: '先发起读取请求', focus: ['request'] }],
  svg: svg(170, element('request', box(30, 40, 220, 70), 140, 82, 200) + say(1, 300, 65, 260)),
}
