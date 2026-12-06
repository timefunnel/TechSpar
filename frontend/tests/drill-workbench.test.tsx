import { afterAll, afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import type {
  DrillAction,
  DrillQuickAnswer,
  DrillQuickAnswerInput,
  DrillSession,
} from "../src/api/drill";
import { teachingDiagrams, learnerDiagram } from '../../tests-ts/fixtures/teaching-diagrams';

const browser = new Window({ url: "http://localhost" });
Object.defineProperty(browser, "SyntaxError", {
  configurable: true,
  value: SyntaxError,
});
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: browser,
  document: browser.document,
  navigator: browser.navigator,
  HTMLElement: browser.HTMLElement,
  HTMLInputElement: browser.HTMLInputElement,
  HTMLTextAreaElement: browser.HTMLTextAreaElement,
  Node: browser.Node,
  Element: browser.Element,
  MutationObserver: browser.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value,
  });
}
const { DrillWorkbench } = await import("../src/pages/drill/DrillWorkbench");
const { TeachingDiagramView } = await import('../src/pages/drill/TeachingDiagramView');
const { createRoot } = await import("react-dom/client");
let root: Root | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  document.body.innerHTML = "";
});
afterAll(() => {
  for (const [key, value] of originals) {
    if (value) Object.defineProperty(globalThis, key, value);
    else Reflect.deleteProperty(globalThis, key);
  }
  void browser.happyDOM.close();
});
function sample(): DrillSession {
  return {
    session_id: "synthetic",
    topic: "java",
    today: "2026-10-13",
    status: "ongoing",
    state: {
      version: 1,
      revision: 0,
      source: "new",
      questions: ["judgment", "choice", "code", "scenario"].map((kind, i) => ({
        id: String(i + 1),
        question: "合成题目",
        focus_area: "消息幂等",
        difficulty: 2,
        kind: kind as "judgment",
        options: kind === "choice" ? ["方案一", "方案二"] : [],
        review_point: "消息幂等",
        primed: false,
      })),
      progress: Object.fromEntries(
        [1, 2, 3, 4].map((id) => [id, { hints: [] }]),
      ),
    },
  };
}
const feedback = {
  score: 9,
  correct_points: ["正确部分"],
  missing_points: ["遗漏部分"],
  misconceptions: ["错误部分"],
  short_answer: "需要隐藏的核心答案",
  detailed_answer: "需要隐藏的详细答案",
};
function quickResponse(input: DrillQuickAnswerInput, answer: string, base: DrillSession): DrillQuickAnswer {
  const session = structuredClone(base);
  session.state.revision += 1;
  const progress = session.state.progress[input.question_id]!;
  const threadId = input.thread_id ?? 'test-thread';
  let thread = progress.quick_threads?.find(item => item.id === threadId);
  if (!thread) {
    thread = { id: threadId, selection: input.selection, ...(input.anchor ? { anchor: input.anchor } : {}), turns: [] };
    (progress.quick_threads ??= []).push(thread);
  }
  thread.turns.push({ id: 'turn-' + session.state.revision, request_id: input.request_id ?? 'test-request', at: new Date().toISOString(), intent: input.intent, question: input.question ?? input.intent, answer });
  progress.exposure_at = new Date().toISOString();
  return { selection: input.selection, intent: input.intent, answer, thread_id: threadId, session };
}
async function mount(
  session: DrillSession,
  onAction: (input: DrillAction) => Promise<boolean>,
  pending = false,
  onQuickAnswer: (
    input: DrillQuickAnswerInput,
    signal: AbortSignal,
  ) => Promise<DrillQuickAnswer> = async (input) => quickResponse(input, "合成快捷答疑", session),
) {
  if (!root) {
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  await act(async () =>
    root!.render(
      <DrillWorkbench
        session={session}
        pending={pending}
        onAction={onAction}
        onQuickAnswer={onQuickAnswer}
        onFinish={() => {}}
      />,
    ),
  );
}
async function click(text: string) {
  const button = [...document.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === text,
  );
  expect(button).toBeDefined();
  await act(async () => button!.click());
}
async function type(text: string) {
  const field = document.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      browser.HTMLTextAreaElement.prototype,
      "value",
    )!.set!.call(field, text);
    field.dispatchEvent(new browser.Event("input", { bubbles: true }));
  });
}

test("renders four forms and submits selection with explanation, not just an option", async () => {
  const calls: DrillAction[] = [];
  await mount(sample(), async (input) => {
    calls.push(input);
    return true;
  });
  expect(document.body.textContent).toContain("判断纠错");
  expect(document.body.textContent).toContain("代码找错");
  expect(document.body.textContent).toContain("场景问答");
  await click("2. 选择解释待尝试");
  const radio = document.querySelector("input[type=radio]") as HTMLInputElement;
  await act(async () => radio.click());
  await type("选择理由与边界");
  await click("提交并立即反馈");
  expect(calls[0]).toMatchObject({
    action: "answer",
    question_id: "2",
    answer: "方案一\n理由／分析：选择理由与边界",
    revision: 0,
  });
});
test("records hint/explanation actions and allows explicit forgot instead of skipping", async () => {
  const calls: DrillAction[] = [];
  const s = sample();
  await mount(s, async (input) => {
    calls.push(input);
    return true;
  });
  await click("给我提示");
  await click("查看讲解（计为辅助）");
  await click("忘了");
  await click("提交并立即反馈");
  expect(calls.map((input) => input.action)).toEqual([
    "hint",
    "explain",
    "answer",
  ]);
  expect(calls[2]).toMatchObject({ reason: "forgot" });
  s.state.progress["1"]!.hints = ["第一层", "第二层"];
  await mount(s, async () => true);
  const button = [...document.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === "下一层提示",
  );
  expect(button?.disabled).toBeTrue();
});
test("shows targeted feedback, hides answers during recall and marks recall as practice", async () => {
  const s = sample();
  s.state.progress["1"]!.attempt = {
    id: "a1",
    answer: "原回答",
    at: "2026-10-13T00:00:00Z",
    reason: null,
    assistance: "hinted",
    outcome: "assisted_correct",
    feedback,
  };
  const calls: DrillAction[] = [];
  await mount(s, async (input) => {
    calls.push(input);
    return true;
  });
  expect(document.body.textContent).toContain("辅助后答对");
  expect(document.body.textContent).toContain("遗漏部分");
  expect(document.body.textContent).toContain("错误部分");
  await click("隐藏答案并复述");
  expect(document.body.textContent).not.toContain("需要隐藏的核心答案");
  expect(document.body.textContent).not.toContain("需要隐藏的详细答案");
  await type("自己的话");
  await click("评估复述");
  expect(calls[0]).toMatchObject({ action: "recall", answer: "自己的话" });
});
test("failed submissions keep the typed answer; pending and ended states cannot mutate", async () => {
  const s = sample();
  await mount(s, async () => false);
  await type("失败后保留输入");
  await click("提交并立即反馈");
  expect(document.querySelector("textarea")?.value).toBe("失败后保留输入");
  await mount(s, async () => true, true);
  expect(
    [...document.querySelectorAll("button")].every((button) => button.disabled),
  ).toBeTrue();
  s.status = "reviewed";
  await mount(s, async () => true);
  expect(document.querySelector("textarea")).toBeNull();
  expect(document.body.textContent).not.toContain("给我提示");
});

test('shows source provenance and expression-only scoring without exposing reference answers during recall', async () => {
  const s = sample();
  s.state.questions[0]!.resume_context = { plan_id: 'plan', source_id: 'resume', source_title: '合成通用版', point_id: '1', project: '合成兑付项目', evidence: '简历中可核对的原文依据', pending_facts: ['项目时间待补'], stage: 'expression' };
  s.state.progress['1']!.attempt = { id: 'expr', answer: '项目表达回答', at: '2026-10-13T00:00:00Z', reason: null, assistance: 'independent', outcome: 'independent_correct', feedback };
  await mount(s, async () => true);
  expect(document.body.textContent).toContain('合成通用版 · 合成兑付项目');
  expect(document.body.textContent).toContain('项目表达 · 独立答对');
  expect(document.body.textContent).toContain('不影响技术掌握度');
  await click('隐藏答案并复述');
  expect(document.body.textContent).not.toContain('需要隐藏的核心答案');
  expect(document.body.textContent).toContain('原文依据与待确认信息');
});

test("opens a context-bound quick-answer panel from selected feedback text", async () => {
  const s = sample();
  s.state.progress["1"]!.attempt = {
    id: "quick",
    answer: "原回答",
    at: "2026-10-13T00:00:00Z",
    reason: null,
    assistance: "independent",
    outcome: "needs_review",
    feedback: {
      ...feedback,
      short_answer: "使用 SET key value NX EX/PX 原子加锁",
    },
  };
  const calls: DrillQuickAnswerInput[] = [];
  await mount(
    s,
    async () => true,
    false,
    async (input) => {
      calls.push(input);
      const result = quickResponse(input, input.intent === "compare"
          ? "| 参数 | 单位 |\n|---|---|\n| EX | 秒 |\n| PX | 毫秒 |"
          : "NX 表示键不存在时才写入。", s);
      Object.assign(s, result.session);
      return result;
    },
  );
  const paragraph = [...document.querySelectorAll("p")].find((item) =>
    item.textContent?.includes("SET key value NX EX/PX"),
  )!;
  const range = document.createRange();
  range.selectNodeContents(paragraph);
  const selected = window.getSelection()!;
  selected.removeAllRanges();
  selected.addRange(range);
  await act(async () => {
    paragraph.dispatchEvent(
      new browser.MouseEvent("contextmenu", {
        bubbles: true,
        clientX: 240,
        clientY: 320,
      }),
    );
  });
  await click("快捷答疑");
  await act(async () => {
    await Promise.resolve();
  });
  expect(calls[0]).toMatchObject({
    selection: "使用 SET key value NX EX/PX 原子加锁",
    intent: "explain",
    question_id: "1",
    revision: 0,
  });
  expect(document.body.textContent).toContain("NX 表示键不存在时才写入");
  expect(document.body.textContent).toContain("不修改本题评分");
  await click("参数区别");
  await act(async () => {
    await Promise.resolve();
  });
  expect(calls.at(-1)?.intent).toBe("compare");
  expect(document.querySelector("table")?.textContent).toContain("PX");
  expect(document.body.textContent).toContain("毫秒");
});

test('all four diagrams render and steps reveal changes without exposing prediction results early', async () => {
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  for (const diagram of Object.values(teachingDiagrams)) {
    await act(async () => root!.render(<TeachingDiagramView key={diagram.kind} diagram={diagram} />));
    expect(document.querySelector('figure')?.getAttribute('aria-label')).toBe(diagram.title);
    await click('下一步');
    expect(document.body.textContent).toContain(diagram.steps[1]!.title);
    if (diagram.kind === 'sequence') {
      await click('下一步');
      expect(document.body.textContent).toContain('原锁已经到期，B 能否取得这把锁');
      expect(document.body.textContent).not.toContain('获得锁，保存 B 的唯一标识');
      await click('看看结果与原因');
      expect(document.body.textContent).toContain('获得锁，保存 B 的唯一标识');
    }
    await click('看全图');
    expect(document.body.textContent).toContain(diagram.steps.at(-1)!.explanation);
  }
});

test('floating messages in a saved diagram show an error and offer redraw', async () => {
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  const diagram = { ...teachingDiagrams.sequence, svg: teachingDiagrams.sequence.svg.replace('M60 170H180', 'M110 170H130') };
  let redrawn = 0;
  await act(async () => root!.render(<TeachingDiagramView diagram={diagram} onRedraw={() => redrawn++} />));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('没有连接到参与者');
  expect(document.querySelector('svg')).toBeNull();
  await act(async () => [...document.querySelectorAll('button')].find(button => button.textContent === '重新生成图解')!.click());
  expect(redrawn).toBe(1);
});

test('diagram objects open a follow-up bound to the exact source, object and current step', async () => {
  const s = sample();
  s.state.progress['1']!.exposure_at = '2026-10-13T10:00:00Z';
  s.state.progress['1']!.explanation = { ...feedback, teaching: { version: 1, mode: 'diagram', terms: [], assumptions: [], diagram: teachingDiagrams.sequence } };
  const calls: DrillQuickAnswerInput[] = [];
  await mount(s, async () => true, false, async input => { calls.push(input); return quickResponse(input, '锁服务保存持有者标识。', s); });
  await act(async () => document.querySelector('[data-element="lock"]')!.dispatchEvent(new browser.MouseEvent('click', { bubbles: true })));
  await click('问这一处');
  expect(calls[0]).toMatchObject({ selection: '锁服务：保存锁的持有者标识和有效期', anchor: { source: 'explanation', element_id: 'lock', step: 1 } });
  expect(document.body.textContent).toContain('锁服务保存持有者标识');
});

test('recall closes follow-up, aborts its request and rejects a late response containing an answer', async () => {
  const s = sample();
  s.state.progress['1']!.attempt = { id: 'a', answer: '我的解释', at: '2026-10-13T10:00:00Z', reason: null, assistance: 'independent', outcome: 'needs_review', feedback: { ...feedback, teaching: { version: 1, mode: 'diagram', terms: [], assumptions: [], diagram: teachingDiagrams.sequence } } };
  let finish!: (value: DrillQuickAnswer) => void;
  let signal!: AbortSignal;
  let input!: DrillQuickAnswerInput;
  await mount(s, async () => true, false, async (request, requestSignal) => { input = request; signal = requestSignal; return new Promise(resolve => { finish = resolve; }); });
  await click('追问这段讲解');
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  await click('隐藏答案并复述');
  expect(signal.aborted).toBeTrue();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.querySelector('figure')).toBeNull();
  await act(async () => finish(quickResponse(input, '不应在复述期间出现的迟到答案', s)));
  expect(document.body.textContent).not.toContain('不应在复述期间出现的迟到答案');
  expect(document.body.textContent).not.toContain('需要隐藏的核心答案');
  expect(document.body.textContent).toContain('参考答案已隐藏');
});

test('persisted follow-up can reopen without generation and continue with the saved thread', async () => {
  const s = sample();
  s.state.progress['1']!.attempt = { id: 'a', answer: '我的解释', at: '2026-10-13T10:00:00Z', reason: null, assistance: 'independent', outcome: 'needs_review', feedback };
  s.state.progress['1']!.quick_threads = [{ id: 'saved-thread', selection: '需要隐藏的核心答案', turns: [{ id: 'saved-turn', request_id: 'saved-request', at: '2026-10-13T10:00:00Z', intent: 'custom', question: '前面的问题', answer: '前面的解释仍然保留' }] }];
  const calls: DrillQuickAnswerInput[] = [];
  await mount(s, async () => true, false, async input => { calls.push(input); return quickResponse(input, '补充后的解释', s); });
  await click('需要隐藏的核心答案 · 1 次');
  expect(calls).toHaveLength(0);
  expect(document.body.textContent).toContain('前面的解释仍然保留');
  await type('结合前面的解释再说一下');
  await act(async () => document.querySelector('form')!.dispatchEvent(new browser.Event('submit', { bubbles: true, cancelable: true })));
  expect(calls[0]?.thread_id).toBe('saved-thread');
  expect(document.body.textContent).toContain('补充后的解释');
  expect(document.body.textContent).toContain('前面的解释仍然保留');
});

test('new-day teaching stays hidden until server exposure is recorded', async () => {
  const s = sample(); s.today = '2026-10-14';
  s.state.progress['1']!.explanation = { ...feedback, teaching: { version: 1, mode: 'text', terms: [], assumptions: [] } };
  const calls: DrillAction[] = [];
  await mount(s, async input => { calls.push(input); return false; });
  expect(calls[0]?.action).toBe('expose');
  expect(document.body.textContent).not.toContain('需要隐藏的核心答案');
  s.state.progress['1']!.exposure_at = '2026-10-14T10:00:00Z';
  s.state.revision++;
  await mount(s, async () => true);
  expect(document.body.textContent).toContain('需要隐藏的核心答案');
});

test('recall contrasts quoted understanding with the corrected diagram and supports questions from both', async () => {
  const s = sample();
  const learner = learnerDiagram
  s.state.progress['1']!.attempt = { id: 'a', answer: '原回答', at: '2026-10-13T10:00:00Z', reason: null, assistance: 'independent', outcome: 'needs_review', feedback };
  s.state.progress['1']!.recall = { ...s.state.progress['1']!.attempt!, id: 'r', answer: '先发起读取请求', assistance: 'after_feedback', feedback: { ...feedback, teaching: { version: 1, mode: 'diagram', terms: [], assumptions: [], diagram: teachingDiagrams.flow }, recall_review: { version: 1, statements: [{ quote: '先发起读取请求', verdict: 'correct', explanation: '这一点准确', model_ids: ['request'] }], clarification: null, learner_diagram: learner } } };
  const calls: DrillQuickAnswerInput[] = [];
  await mount(s, async () => true, false, async input => { calls.push(input); return quickResponse(input, '合成解释', s); });
  expect(document.body.textContent).toContain('“先发起读取请求”');
  await act(async () => document.querySelector('[data-element="request"]')!.dispatchEvent(new browser.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  await click('问这一处');
  expect(calls[0]?.anchor?.source).toBe('learner');
  await act(async () => (document.querySelector('[aria-label="关闭快捷答疑"]') as HTMLButtonElement).click());
  await click('修正后的模型');
  expect(document.querySelector('figure')?.getAttribute('aria-label')).toBe(teachingDiagrams.flow.title);
  const repeat = [...document.querySelectorAll('button')].find(button => button.textContent?.trim() === '隐藏答案并复述');
  expect(repeat?.disabled).toBeTrue();
});

test('SVG preserves model geometry, isolates marker IDs and dims previous narration', async () => {
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  const diagram = teachingDiagrams.sequence;
  await act(async () => root!.render(<><TeachingDiagramView diagram={diagram}/><TeachingDiagramView diagram={diagram}/></>));
  const figures = [...document.querySelectorAll('figure')];
  const markerIds = [...document.querySelectorAll('marker')].map(node => node.id);
  expect(new Set(markerIds).size).toBe(2);
  for (const figure of figures) expect(figure.querySelector('[marker-end]')!.getAttribute('marker-end')).toBe('url(#' + figure.querySelector('marker')!.id + ')');
  const initial = figures[0]!.querySelector('[data-element="lock"] rect')!;
  const coordinates = [initial.getAttribute('x'), initial.getAttribute('y')];
  await click('下一步');
  const after = figures[0]!.querySelector('[data-element="lock"] rect')!;
  expect([after.getAttribute('x'), after.getAttribute('y')]).toEqual(coordinates);
  expect(figures[0]!.querySelector('[data-say="1"]')!.classList.contains('teaching-said')).toBeTrue();
  expect(figures[0]!.querySelector('[data-say="2"]')!.classList.contains('teaching-saying')).toBeTrue();
  expect(document.querySelector('script,image,foreignObject,a[href]')).toBeNull();
});

test('invalid SVG gives an explicit error without rendering executable markup', async () => {
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(<TeachingDiagramView diagram={{ ...teachingDiagrams.flow, svg: '<svg viewBox="0 0 600 300"><script/></svg>' }}/>));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('图解无法显示');
  expect(document.querySelector('svg,script')).toBeNull();
});

test('long node labels fit the existing shape without moving its geometry', async () => {
  const diagram = structuredClone(learnerDiagram);
  diagram.nodes[0]!.label = 'Redis 单实例';
  diagram.svg = diagram.svg.replace('width="220" height="70"', 'width="100" height="40"').replace('x="140" y="82" data-width="200"', 'x="80" y="65" data-width="80"');
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(<TeachingDiagramView diagram={diagram}/>));
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(document.querySelector('[data-element="request"] rect')?.getAttribute('width')).toBe('100');
  const label = document.querySelector('[data-label="request"]')!;
  expect(Number(label.getAttribute('font-size'))).toBeGreaterThanOrEqual(12);
  expect(label.querySelectorAll('tspan')).toHaveLength(1);
  await act(async () => root!.render(<TeachingDiagramView diagram={teachingDiagrams.structure}/>));
  expect(Number(document.querySelector('[data-label="memory"]')?.getAttribute('y'))).toBeLessThan(90);
  const invalid = structuredClone(diagram); invalid.nodes[0]!.label = '这是一段不能挤进这个小图形中的过长节点标签说明文字';
  await act(async () => root!.render(<TeachingDiagramView diagram={invalid}/>));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('文字区域过小');
});

test('a persisted bad diagram offers an explicit redraw action instead of serving the same cache', async () => {
  const s = sample(); const diagram = structuredClone(learnerDiagram);
  diagram.svg = diagram.svg.replace('height="70"', 'height="10"').replace('y="82"', 'y="45"');
  s.state.progress['1']!.exposure_at = '2026-10-13T00:00:00Z';
  s.state.progress['1']!.explanation = { short_answer: '核心答法', detailed_answer: '详细讲解', teaching: { version: 1, mode: 'diagram', terms: [], assumptions: [], diagram } };
  const calls: DrillAction[] = [];
  await mount(s, async input => { calls.push(input); return false; });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('文字区域过小');
  await click('重新生成图解');
  expect(calls[0]).toMatchObject({ action: 'redraw', revision: 0, question_id: '1' });
});

test('a saved learner model with invented words is withheld and can be explicitly regenerated', async () => {
  const s = sample(); const learner = structuredClone(learnerDiagram); learner.nodes[0]!.label = 'SET NX PX A-ID';
  s.state.progress['1']!.attempt = { id: 'attempt', answer: '原回答', at: '2026-10-13T00:00:00Z', reason: null, assistance: 'independent', outcome: 'needs_review', feedback };
  s.state.progress['1']!.recall = { ...s.state.progress['1']!.attempt!, id: 'recall', answer: '先发起读取请求', feedback: { ...feedback, teaching: { version: 1, mode: 'diagram', terms: [], assumptions: [], diagram: teachingDiagrams.flow }, recall_review: { version: 1, statements: [{ quote: '先发起读取请求', verdict: 'incorrect', explanation: '原句判定', model_ids: ['request'] }], clarification: null, learner_diagram: learner } } };
  const calls: DrillAction[] = [];
  await mount(s, async input => { calls.push(input); return false; });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('原句之外');
  expect(document.querySelector('[data-label="request"]')).toBeNull();
  await click('重新生成图解');
  expect(calls[0]?.action).toBe('redraw');
});
