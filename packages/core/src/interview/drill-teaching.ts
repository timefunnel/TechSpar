import { DrillTeachingSchema, DrillRecallReviewSchema, prepareTeachingSvg, assertLearnerDiagramEvidence, type DrillTeaching, type DrillRecallReview, type TeachingDiagram } from '@techspar/contracts'
import { STRUCTURED_CHAT_OPTIONS } from '../provider/ports.ts'

// SVG plus its semantic model and reasoning can exceed an 8K output budget.
export const TEACHING_CHAT_OPTIONS = { ...STRUCTURED_CHAT_OPTIONS, maxTokens: 16384 }

// Teaching and grading share the same reference snapshot. SVG arranges the
// picture; its text references the semantic model rather than duplicating it.
export const TEACHING_INSTRUCTION = `在结果中增加 teaching，必须显式选择表达方式，不得省略。
简单定义使用 mode:text；对比问题在 detailed_answer 中给紧凑 Markdown 表格；顺序、状态、包含关系值得画图时使用 mode:diagram。
teaching 通用字段为 {"version":1,"mode":"text或diagram","terms":[{"name":"真术语","meaning":"大白话解释"}],"assumptions":["适用前提或明确标注的假设"]}。
mode:diagram 还须包含 diagram：
{"kind":"sequence或flow或state或structure","title":"图名","nodes":[{"id":"a","label":"发起者","description":"作用","step":1},{"id":"b","label":"接收者","description":"作用","step":1}],"edges":[{"id":"e","from":"a","to":"b","label":"动作或条件","step":1}],"steps":[{"title":"发生的变化","explanation":"谁做了什么、为什么","focus":["a","e"]}],"svg":"完整的受限SVG"}。
字段严格限定：diagram仅kind/title/nodes/edges/steps/svg；nodes每项仅id/label/description/step以及可选parent_id；edges每项仅id/from/to/label/step，绝对不要增加description；steps每项仅title/explanation/focus以及可选prediction。不要添加示例之外的元数据字段。
sequence 表示参与者之间的按序事件（最多4个参与者，节点step均为1）；flow 表示有条件的执行分支；state 表示合法状态转换；structure 表示包含与连接，节点可用 parent_id 表示真实包含，不把引用关系画成包含。
题目明确要求“时序图/流程图/状态图/结构图”时，kind须分别为sequence/flow/state/structure；只有未指定图类时才自行选择。不要把按参与者排列的时序图标成flow。
最多8个节点、12条连线、7步；简单关系可以只有1步。ID用字母开头的英文、数字或下划线，全图唯一。节点先出现，连线后连接；focus只引用本步已经出现的节点或连线。
每步只讲一个有意义的变化，说明紧贴这一变化。图标签尽量12字以内（节点上限40字、连线上限80字），description解释术语（240字以内），explanation尽量25到60字。不要把整段文章拆成方框。
对比错误做法与正确做法时，明确画成同一前提下的两条独立路径，或明确标出回到哪个共同前提。不能把“误删B的锁”和“B的锁仍在”画成同一条连续时间线。不要只用“反事实”三个字代替路径分隔或前提重置。
适合预测时，可在某一步加入 prediction:{"question":"接下来会怎样","answer":"结果和原因"}；预测答案不得提前出现在这一步的说明或标签中。
图、文字、边界和纠错必须来自同一份参考资料；资料不足或结论有争议时明确说明，不把旧AI答案当作事实依据。
画图采用一张完整 SVG，AI 自己按知识关系安排位置、形状、箭头和说明，不套固定节点布局。只画几何图解，不画装饰插画。viewBox='0 0 600 高度'，高度100到2400；不用width或height锁定根元素。SVG属性一律用单引号，外层JSON字符串用双引号，避免双重转义破坏JSON；svg字符串必须在</svg>之后用双引号结束。
每个节点和连线各有一个 <g data-element="对应ID">，组内放形状及标签。节点和连线的出现步骤只在 nodes/edges.step 中声明，页面据此控制整组显隐；data-element组绝对不要再写data-step，也不要套进另一个定时显隐的组。标签用空的 <text data-label="对应ID" x="中心横坐标" y="第一行基线" data-width="可用宽度" font-size="15" text-anchor="middle"/>；页面自动填入label并按宽度换行，不再写一份文字。矩形节点内左右各留6像素，建议至少120宽、56高；80宽30高的框放不下“Redis单实例”。字号最低12，不能依靠进一步缩小字号挤字，须扩大形状或缩短标签。容器标题放在上沿，预留内部子节点的位置。
每步讲解放在对应变化右边或下面，用空的 <text data-say="步骤号" x="起点" y="第一行基线" data-width="可用宽度" font-size="16"/>；页面填入该步explanation并换行。文字行高为字号的1.6倍，中文每字约一个字号，英文字符按0.6个字号估算，必须计算换行行数并预留空间。每段文字的范围约为y-字号到y+(行数-1)*字号*1.6+字号*0.3，标签与讲解之间至少留12像素。请使用明确分开的画图区与讲解区，连线标签不要进入讲解区。不要用低矮窄框容纳多行文字；标签和说明不能压字、压线或出边界。所有形状的边缘、路径控制点和最后一行文字须落在viewBox内，并留至少24像素底部余量；例如600宽画布中x=510、width=100会越界，必须调整。每个对象标签和每步讲解各出现一次。
所有元素共用最终完整图的位置，翻步只显隐，不重排。data-step仅用于模型对象之外的装饰：普通 <g data-step="2"> 从第2步起出现，data-step="2-3" 只在第2到3步出现，可用于当前变化的临时强调。过往讲解会变淡；每步的图和话一起出现，最终形成完整画面。
SVG总量不超过16KB，最多300个元素、16层。只允许svg/g/defs/marker/rect/circle/ellipse/line/path/polyline/polygon/text；允许几何坐标、d、points、transform、描边、圆角、透明度和文字定位。箭头用marker-end="url(#本图ID)"，ID会自动隔离。
fill和stroke只用none、currentColor或var(--teaching-ink/muted/line/surface/accent/accent-soft/warning/error)中的一个实际完整变量，如var(--teaching-accent)。不写style/class，不允许HTML、脚本、事件、外链、图片、动画或任何外部资源。text中不写正文、不嵌套标签；只能通过data-label或data-say引用内容。`

export const RECALL_INSTRUCTION = `这是隐藏材料后的复述。额外返回 recall_review：
{"version":1,"statements":[{"quote":"用户复述中的连续原句","verdict":"correct或incorrect或unclear","explanation":"依据与需要修改之处","model_ids":[]}],"clarification":null,"learner_diagram":null}。
quote必须逐字来自本次复述或此前澄清记录，不能改写。没有提供复述文本时statements为空、clarification请求他先说明理解、learner_diagram为null。不能把未说出的内容补成用户的观点；遗漏放进missing_points。
上面的null只是未能确定用户理解时的占位；当teaching.mode为diagram、用户已明确表达关系且clarification为null时，learner_diagram必须返回完整图，绝不能仍填null。用户明确表达的错误关系也足以画用户模型，不因结论错误而省略图。
learner_diagram只摘录用户原话：title固定为“我的理解”；每个节点的label和description、每条连线的label，都必须逐字摘自通过statements.model_ids关联的那条quote（连续片段，不得改写、加标点或补术语）。每步title和explanation也只能逐字摘自其focus关联的原句；用户图不添加prediction。它不是参考答案，不能把资料中的命令或对象补进去。例如用户只说“A最初获得锁，结束后直接删除锁”，可以用节点“A”“锁”和连线“直接删除锁”，绝不能补SET、NX、PX、A-ID、Redis或B，因为用户没有说。节点description可以重复该节点对应的原句，步骤可只有1步，错误用incorrect标记；遗漏只放missing_points。
teaching.diagram画修正后的模型，可以使用资料中的准确术语，保留相同概念的ID和SVG位置，只修改确需纠正的关系，新增遗漏放在邻近空位，让用户能直接对照。两张图采用紧凑的1到3步，避免重复大段文字。
表达不足以判断时，clarification给出一个具体追问，learner_diagram保持null，对应句子标为unclear，不推断用户模型。
已经讲对的部分照实认可，不硬找错。项目经历中尚待确认的事实不能被图解包装成已核实事实。`

export function parseTeaching(value: unknown, forceDiagram = false): DrillTeaching {
  const result = DrillTeachingSchema.safeParse(value)
  if (!result.success) throw new Error('讲解结构无效：' + result.error.issues.map(issue => issue.path.join('.') + '：' + issue.message).join('；'))
  if (forceDiagram && result.data.mode !== 'diagram') throw new Error('本次请求需要图解，未返回有效图解')
  if (result.data.mode === 'diagram') prepareTeachingSvg(result.data.diagram)
  return result.data
}

export function parseRecallReview(value: unknown, answer: readonly string[]): DrillRecallReview {
  const result = DrillRecallReviewSchema.safeParse(value)
  if (!result.success) throw new Error('复述对照无效：' + result.error.issues.map(issue => issue.message).join('；'))
  if (result.data.statements.some(statement => !answer.some(text => text.includes(statement.quote)))) throw new Error('复述反馈引用了用户未说过的话')
  if (answer.some(text => text.trim()) && !result.data.statements.length) throw new Error('复述反馈未引用用户的实际表达')
  assertLearnerDiagramEvidence(result.data)
  if (result.data.learner_diagram) prepareTeachingSvg(result.data.learner_diagram)
  return result.data
}

export function diagramText(diagram: TeachingDiagram): string {
  return [diagram.title, ...diagram.nodes.flatMap(node => [node.label, node.description, node.label + '：' + node.description]), ...diagram.edges.map(edge => edge.label), ...diagram.steps.flatMap(step => [step.title, step.explanation])].join('\n')
}

export function teachingText(teaching: DrillTeaching | undefined): string {
  if (!teaching) return ''
  return [...teaching.terms.flatMap(term => [term.name, term.meaning]), ...teaching.assumptions, ...(teaching.mode === 'diagram' ? [diagramText(teaching.diagram)] : [])].join('\n')
}
