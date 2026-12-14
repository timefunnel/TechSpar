# 简历模块(移植自 Magic Resume)

本目录代码移植自 [Magic Resume](https://github.com/JOYCEQL/magic-resume),
基于其 v2.0.7(commit `33b9b6db1bba480af630951472446feea3e2993b`,2026-07-27)。

## 协议

本目录代码遵循上游原始协议:**Apache License 2.0 + 附加商业限制条款**,
全文见本目录 [`LICENSE`](./LICENSE)。要点:

- 仅限个人非商业用途免费使用;任何商业化使用(SaaS、嵌入商业产品、二开商用等)须先获得上游作者的商业授权。
- TechSpar 本身为 CC BY-NC 4.0 的非商业开源项目,与上述条款不冲突;但如果你 fork 本项目并商用,需自行处理本目录的授权问题。

## 相对上游的主要改动(Apache 2.0 §4 要求的变更声明)

- **框架适配**:TanStack Start / Next.js 残留 → Vite + react-router-dom;路由 shim(`lib/navigation.ts`)重写。
- **剥离 AI 能力**:删除 AI 润色、语法检查及 Gemini 依赖(`components/ai`、`grammar`、相关 store/hooks/api)。
  TechSpar 自有的简历诊断和单段润色入口位于 `advice/`，复用账号的模型服务，不依赖上游 Gemini 服务。
- **PDF 导出**:删除依赖上游远程服务(api.magicv.art)的导出路径,保留纯客户端的浏览器打印、JSON、Markdown 导出。
- **数据持久化**:仅保留 localStorage(zustand persist);删除 File System Access API 目录同步与 IndexedDB 句柄存储。
- **i18n**:上游 next-intl shim 精简为仅中文的静态实现,删除英文文案与示例数据。
- **字体**:不再随仓库分发上游的 ttf/otf 字体原件(约 149MB),改用 `@fontsource/noto-sans-sc`、`@fontsource/noto-serif-sc`(SIL OFL)自托管 woff2 切片,按 unicode-range 按需加载;另保留系统楷体选项(`utils/fonts.ts`、`styles/fonts.ts`)。
- **模板缩略图**:删除 Playwright 生成的静态 PNG 快照,改为用当前简历数据实时缩放渲染(`shared/TemplateSheet.tsx`)。
- **HeroUI**:移除仅剩的两个 HeroUI 日期输入组件,日期字段改为自由文本输入(`editor/Field.tsx`)。
- **杂项**:lodash 用内联 throttle/debounce 替代;uuid 依赖改为 `crypto.randomUUID`;`tiptap.scss` 预编译为 CSS;样式令牌桥接到 TechSpar 的 Tailwind 4 主题变量。

## 入口

- 列表页:`src/pages/ResumeManager.jsx`(路由 `/resume-manager`)
- 编辑器:`src/pages/ResumeEditor.jsx` → `WorkbenchPage.tsx`(路由 `/resume-manager/:id`)

## 简历诊断与修改

- 在编辑器顶部打开“简历诊断”，选填目标岗位和 JD，点击“开始诊断”。PDF 区仅评估当前账号的原始 PDF。需要修改时先解析为模板简历，再在编辑器中诊断。
- 诊断报告展示五维等权平均分、原文依据、问题和待补信息。评分只反映文本质量。完整 JD 会逐项展示已有证据、需要补充的细节和缺口。
- 展开“定位原文”查看字段及高亮引文。可针对一条问题生成修改方案，或勾选多条批量生成。缺失信息标为“原文未提供”，需先补充本人经历。可以忽略或恢复建议。姓名、日期等资料请前往对应模块手动修改，跨章节问题由本人处理。
- 生成方案仅发送所选正文、对应问题、补充回答和岗位设置。同一字段的建议合并成一份完整正文，未处理的问题逐项说明原因。后续批次保留其他字段的审阅结果，重做同一字段前请先撤回该段方案。
- 审阅时对照原建议、理由、修改前后文本和本人补充。默认不采纳，可逐项采纳、拒绝、撤销或手动调整。手动调整后需重新采纳。确认后仅将已采纳项另存为优化版，保留原稿、资料、经历条目、模板和全局排版，不替换面试使用的 PDF。
- 在新副本中主动点击“重新诊断并对比”，才会再次调用模型。逐项展示上次问题是否解决、判断理由和本次原文。对比信息只在当前编辑会话中保留，关闭诊断窗口或更换账号后清空。
- 富文本工具栏的“AI 润色”仅发送选中文字，未选择时使用光标所在段落。预览并确认后直接替换当前编辑器中的对应文字，可撤销。
- 使用“设置”中的模型服务和额度。诊断会发送可见的联系方式，不发送照片和证书图片。简历文本上限 40000 字符，JD 上限 12000 字符。每批最多补充 12 条回答，单条最多 4000 字符，合计最多 12000 字符。超长明确拒绝，不截断。
- 后端校验引文、字段、问题关联和修改中的数字。模型输出异常、引用未知字段、漏答或挪用其他项目的数字时拒绝生成。分析期间切换账号、修改原稿会使旧建议失效。生成或保存失败会明确报错。
