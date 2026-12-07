# Web / 桌面双向同步：改动点、实施方案与测试方案

> 状态：实施规划，未实现、未运行同步业务测试、未发布。日期：2026-12-07（Asia/Shanghai）。
>
> 源码基线：`codex/local-dev`，完整 HEAD `3d1593963a83ce544adcbace1b90239c98a09356`，版本 `0.4.4`，Bun `1.3.14`，桌面依赖声明 Electron `43.4.1`。
>
> 用户已确认：**桌面保留离线能力，联网后自动双向同步**。本次仅新增本规划文档；现有[同步架构草案](web-desktop-sync-design.md)和其他未提交改动保留。下文“新增”“修改”和命令中的新增测试均为后续实施计划，不代表已经落地。

## 1. 范围与交付标准

### 1.1 已确认目标与本方案默认范围

桌面编辑仍访问本地 Bun sidecar，本地保存不依赖云端；网页访问服务器业务 API。桌面经明确授权绑定云端账户，自动交换已经持久化的业务变更。

| 内容 | 首个完整业务版本的范围 | 验收标准 |
| --- | --- | --- |
| 模板简历、上传的简历 PDF | 双向同步内容、元数据与附件；当前选中简历留在设备上 | 任一端编辑后另一端可读取；并发修改不丢稿 |
| 主题、知识库、高频题 Markdown | 按主题和文档稳定 ID 双向同步 | 新增、改名、修改和删除均收敛；内置初始化不复活已删除内容 |
| 训练、面试、复盘、录音分析结果 | 双向同步已保存内容，父会话与相关恢复状态保持一致 | 历史、评分、复盘和引用完整；同步不再次评分或转写 |
| 个人文档与对话 | 双向同步源文件、文档元数据和已提交消息 | 附件可打开，消息有稳定身份和顺序；并发分支明确可见 |
| 用户画像、反馈和复习事实 | 双向同步事实、已接受的 AI 成果与历史基线 | 不丢用户纠正；同一反馈不重复更新 SM-2 或计数 |
| Copilot | 同步稳定准备材料和已保存结果 | 不复制音频流、运行句柄或另一端的 worker 状态 |
| 普通偏好 | 首版仅同步现有 `training.num_questions`、`training.divergence` | 两字段分别合并；维持现有数量和范围校验 |
| 密钥、账号密码、声纹、设备权限、本地路径、代理 | 设备或服务器各自保存 | 不进入同步 DTO、附件清单、诊断和同步日志 |
| 索引、向量、纯统计、模型缓存 | 从源版本各自生成，状态独立报告 | 源同步成功不冒充索引已就绪；默认不因复制触发付费调用 |

首次绑定必须保全双方旧数据。同邮箱不是已批准绑定，同名文档不是同一实体，本地缺少某项也不是删除证据。

### 1.2 活动会话的明确边界

首个完整业务版本同步已提交 checkpoint 和结果，另一端可查看；**跨端继续正在运行的会话**在后续阶段逐模式实现，不能承诺所有模式立即接力。现有桌面离线流程继续使用本地数据；在尚未实现 writer 交接的模式中，另一端只能查看或显式另建分支，不通过复制 `active` / `running` 自动执行。

网页离线编辑、正在输出的模型流迁移、原始录音自动上传、多服务器自动互通及业务端到端加密不纳入首版。原始录音若以后需要上传，另设用户选择和存储策略；现有云端 AI 所需的可读内容不能被描述为已端到端加密。

### 1.3 交付必须同时成立的条件

1. “本地已保存”表示源内容和待同步记录已同事务持久化。
2. 服务器成功提交时，源内容、版本、变更日志和操作回执已同事务持久化。
3. 网络恢复并完成队列处理后，所有**无未决冲突**的规范源内容及删除状态一致。
4. 有未决冲突时，双方候选与共同基线保留，阻塞的编辑可恢复，不能显示全部同步完成。
5. 重试不重复提交，收到自己的变更不制造回声；中断后游标不跳过未应用内容。
6. 设备被撤销后不能继续读取或提交云端数据，本地离线内容仍可保留。

## 2. 改动点

### 2.1 已核对的源码事实

| 现状 | 对改动的要求 | 现有入口 |
| --- | --- | --- |
| Electron 设置自己的 `data/interviews.db` 并启动本地 API | 保留本地后端；新增主进程同步宿主 | [main.ts](../apps/desktop/src/main.ts) |
| Hono 组装多个独立 SQLite 连接及文件仓库 | 增加共享事务上下文，再接入所有源写入口 | [entry.bun.ts](../apps/api/src/entry.bun.ts)、[interview-repositories.ts](../packages/db/src/interview-repositories.ts) |
| 简历编辑状态有 `expected_revision`，但整份账户简历 JSON 写文件 | 保留原业务 CAS；源迁入 SQLite，复制粒度拆到每份简历 | [resume-store.ts](../packages/platform/src/resume-store.ts)、[resume-editor.ts](../packages/contracts/src/resume-editor.ts) |
| 知识读取包含 preset seed 和 `ensureTopic` 写文件 | 初始化改为一次性、有版本的源提交 | [knowledge-store.ts](../packages/platform/src/knowledge-store.ts) |
| 画像含 facts、stats、`_pending_memory` 和开放扩展字段 | 分类迁移，保留旧事实与 accepted artifacts，不整包覆盖或全部重算 | [profile/model.ts](../packages/core/src/profile/model.ts)、[profile-service.ts](../packages/core/src/profile/profile-service.ts) |
| 个人对话消息目前没有 `message_id` 和父消息标识 | 消息稳定 ID、因果关系及旧消息映射迁移 | [personal-agent/model.ts](../packages/core/src/personal-agent/model.ts) |
| 常用 ID 生成器只保留 UUID 前 8 位 | 新源实体使用完整随机 UUID，旧引用通过持久映射转换 | [platform/index.ts](../packages/platform/src/index.ts) |
| 改密码只修改密码哈希，JWT 校验只返回用户 ID | 增加可撤销会话、授权版本和设备授权 | [auth-service.ts](../packages/core/src/account/auth-service.ts)、[http/context.ts](../apps/api/src/http/context.ts) |
| 任务已有租约，续租失败未传播至 handler；源写在任务 complete 之前 | 源提交增加任务代际校验，防过期 worker 晚到写入 | [task-queue.ts](../packages/core/src/interview/task-queue.ts) |
| 个人归档仅覆盖五张业务表 | 归档兼容需单独升级，不能作为实时同步实现 | [data-migration-repository.ts](../packages/db/src/data-migration-repository.ts) |
| macOS 社区工作流明确关闭签名自动发现 | 用户已选择沿用社区包，验收同 SHA 安装、升级与 OS 凭据恢复 | [desktop-dmg.yml](../.github/workflows/desktop-dmg.yml) |

以上为源码事实，不表示核查过当前生产数据、配置或实际安装包。

### 2.2 文件与模块改动清单

下表新增路径是拟定目录，实施前以冻结后的命名为准。业务模块仍拥有自己的源模型与校验；同步模块不获得任意表、路径或业务写入能力。

| 模块 | 拟修改的现有文件 | 拟新增文件 / 目录 | 具体责任 |
| --- | --- | --- | --- |
| 契约 | `packages/contracts/src/index.ts`、`resume-editor.ts`、生成的 `openapi.json`；`frontend/src/api/schema.d.ts` | `packages/contracts/src/sync.ts`、`sync-events.ts` | 请求、响应、版本、冲突、快照、附件和错误码；严格白名单，明确未知 schema 的行为 |
| 上下文和事务端口 | `packages/core/src/kernel/context.ts`；各领域 `ports.ts` | `packages/core/src/kernel/unit-of-work.ts` | 认证 principal、mutation origin、业务版本与 writer fence；事务回调不得包含网络 await |
| 复制规则 | `packages/core/src/index.ts` | `packages/core/src/sync/{model,ports,sync-service,replica-service,merge-policy}.ts` | 增量、幂等、共同基线、draft/outbox、冲突与首次对齐；只依赖 core 端口 |
| 账号授权 | `packages/core/src/account/{ports,auth-service}.ts` | `packages/core/src/account/{session-service,device-grant-service}.ts` | Web 会话、近期认证、设备批准、撤销、令牌轮换；独立于本地 bootstrap 登录 |
| DB 基础 | `packages/db/src/{index,schema}.ts`、现有 repository 构造和初始化 | `packages/db/src/{database,unit-of-work,sync-repository,auth-session-repository}.ts`、版本化 migrations | 一个宿主内共享事务句柄；业务源和同步元数据原子提交 |
| 现有 SQL 源 | `packages/db/src/{interview-repositories,personal-agent-repository,copilot-repository}.ts` | 各模块的复制适配与源提交方法 | 所有 create/update/delete、AI 结果和父子聚合接入统一提交；禁止同步 worker lease |
| 文件源迁移 | `packages/platform/src/{resume-store,knowledge-store,profile-repository,provider-settings-repository}.ts` 的接线及迁移读取职责 | `packages/db/src/{resume-repository,knowledge-repository,profile-repository,training-preferences-repository}.ts` | SQLite 成为已迁模块唯一可写源；旧文件不作后台回退读源 |
| 附件 | `packages/platform/src/personal-document-store.ts`；各领域文件端口 | `packages/db/src/sync-blob-repository.ts`、core blob 端口和受限 transport | 首版不可变字节使用账户隔离的 512 KiB SQLite 分块；哈希校验后发布引用；备份与领域源一致，不保存外部绝对路径 |
| 领域服务 | `packages/core/src/resume/`、`knowledge/`、`interview/`、`personal-agent/`、`profile/`、`copilot/`、`recording/` 内相关服务及 ports | 需要时新增领域专属源命令 / reducer | 业务 CAS、稳定消息/事件 ID、接受 AI 成果的版本检查；远端应用不重播 AI 业务 |
| API | `apps/api/src/{app,entry.bun}.ts`、`http/{context,openapi,static-frontend}.ts`、`routes/{auth,copilot}.ts` 及源写路由 | `apps/api/src/routes/{sync,sync-devices,sync-blobs,sync-conflicts}.ts`、认证/本地来源校验中间件 | 原生授权、设备接口、Web 管理、分页、推送和事件提示；在静态 SPA 路由前注册 |
| Electron | `apps/desktop/src/{main,contracts,preload,backend-supervisor}.ts` | `apps/desktop/src/sync/{native-auth,credential-store,transport,sidecar-client,scheduler}.ts` | 配对、OS 凭据保护、固定云端 API、启动能力、调度及状态通知；云端令牌留在主进程 |
| 前端基础 | `frontend/src/{App.tsx,lib/authSession.ts,api/client.ts}`、`contexts/AuthContext.tsx`、`lib/desktop.ts`、`types/desktop.d.ts` | `frontend/src/api/sync.ts`、`frontend/src/contexts/SyncContext.tsx` | Web Cookie 会话、账号切换隔离、状态订阅与 API 类型；不在 Renderer 存云端 refresh token |
| 前端流程 | `frontend/src/pages/Settings.jsx`、`components/Sidebar.tsx`、`resume/store/resumeAccount.ts` 及必要业务编辑页 | `frontend/src/pages/{SyncAuthorize,SyncConflicts}.tsx`、`components/sync/` | 连接云端、首次对齐、设备撤销、冲突对比；区分本地已保存和云端已确认 |
| 备份和恢复 | `packages/core/src/data-migration/`、`packages/db/src/data-migration-repository.ts`、`packages/platform/src/{data-archive,system-restore}.ts`、`scripts/restore-system.ts` | 显式源迁移命令、迁移清单和验证工具 | 新源归档、旧归档识别、epoch 更新；导入走源提交，系统恢复停写并撤销旧授权 |
| 测试和 CI | `package.json`、`.github/workflows/{ci,desktop-dmg}.yml`、相关既有回归测试 | 本文第 5 节中的 tests、harness 和脚本 | 多副本、崩溃、协议、安全和 macOS 验收；按阶段增加，不运行生产负载测试 |
| 文档 | 后续按实现结果更新架构、开发、部署和构建说明 | 当前文档及同步故障处理说明 | 准确记录支持范围、迁移/恢复方法和同 SHA 产物；不把规划写为上线能力 |

`packages/platform` 不为新 SQLite 仓库额外依赖 `packages/db`。DB 实现放 `packages/db`，文件与 OS 实现留在 platform/desktop，由 `entry.bun.ts` 注入 core 端口。保留现有 `check:boundaries`，补查同步模块未反向导入宿主和 provider。

### 2.3 逐业务源写入清单

| 源 | 必须接入的入口 | 聚合和防漏要求 |
| --- | --- | --- |
| 简历 | `replaceEditorState`、PDF replace/delete、优化副本保存、导入 | 账户聚合 CAS 保留；同次多简历变更、附件引用和 outbox 同事务 |
| 知识库 | `saveTopics`、`ensureTopic`、`writeCore`、`deleteCore`、`writeHighFrequency`、AI 生成、preset seed | 主题和文档有独立 ID；删除/改名验证引用；初始化不覆盖用户源 |
| 会话 | `create`、`completeJobPrep`、`confirmResumeDrillPlan`、`saveDrillState`、`appendMessage`、`saveQuestions`、`saveAnswers`、`updateStatus`、`saveReview`、`updateMeta`、`saveReferenceAnswer`、`delete`、过期状态更新 | 与 `resume_interview_state.save/delete` 等相关状态构成事务组；持续源写须版本和 fence 校验 |
| 个人文档 | create/delete、源文件替换、相关引用变更 | indexing/status/chunk_count/error 为本地投影状态，不能作为另一端源状态覆盖 |
| 个人对话 | create、save/append messages、delete | 不把整个数组做无基线 union；一次已提交轮次保存明确父子消息关系 |
| 画像 | save/update、feedback、afterDrill、afterReview、归纳/回顾结果保存 | 保留 accepted artifact；反馈有事件 ID；远端复制不调用 afterReview/afterDrill |
| Copilot | prep create、结果完成/删除、已提交 conversation/checkpoint | progress、lease、实时音频不复制；prep 与引用它的会话依赖一致 |
| 设置 | training 两字段保存、导入偏好 | 明确字段白名单；provider/services/system 原配置不随复制变化 |
| 导入与恢复 | personal import、system restore、初始化、后台源修复 | 同步模块启用后不能绕过版本/日志直接写旧文件；恢复不能沿用旧 epoch/授权 |

实施时用此清单逐项登记“源写入口 → 提交方法 → 测试 ID”。仅给部分业务表加触发器或扫描文件 mtime 不算覆盖完成。

## 3. 详细方案

### 3.1 数据和事务设计

保留当前 SQL 业务表及公开查询；小型文件源迁到领域文档/专用表，大附件放不可变 blob。**不建立另一份可独立修改的业务镜像表**。

```mermaid
flowchart LR
  Web["网页编辑器"] --> API["服务器 Hono 业务与同步 API"]
  API --> SDB["服务器源数据、版本、变更和回执"]
  UI["桌面编辑器"] --> Local["本地 Bun 业务与复制用例"]
  Local --> DDB["本地源数据、draft/outbox 和共同基线"]
  Main["Electron 主进程：授权与同步调度"] <--> Local
  Main <-->|"已批准的 HTTPS 连接"| API
```

网页和桌面继续调用同一套业务规则；离线保存由本地源事务完成，主进程只负责受限云端通信与调度。

拟定新增持久状态如下。DDL、列名和索引在 R1 冻结，协议大整数使用十进制字符串，避免 JavaScript Number 对长序列丢精度；既有简历等业务 revision 可继续使用其原有受校验整数。

| 类别 | 概念表 | 关键约束和职责 |
| --- | --- | --- |
| 宿主身份 | `sync_server_state`、`sync_workspace_binding` | instance、epoch、批准 origin、cloud account、local workspace、device；禁止按邮箱隐式关联 |
| 源文件内容 | 领域文档 / 各模块专用表 | `(local_account, entity_id)`；payload schema 与 source revision；模块只有一个可写真相源 |
| 版本 | `sync_entity_versions` | `(account, type, id)` 唯一；server revision、hash、deleted 和 schema version |
| 增量 | `sync_changes` | 账户内单调 seq、事务组、不可变 payload/blob 引用、origin；分页不拆事务组 |
| 幂等 | `sync_op_receipts` | `(account, device, replica_generation, op_id)` 唯一；请求摘要和不可变终态 |
| 本地编辑 | `sync_drafts`、`sync_outbox` | draft 的本地序列；定稿 op 不变；每实体最多一个在途 op，后续编辑独立保留 |
| 共同基线 | `sync_shadow`、`sync_replica_state` | 服务器已确认源、epoch/generation、已持久化 cursor；不同于可写业务源 |
| 冲突 / 删除 | `sync_conflicts`、`sync_retired_entities` | base/local/server 候选、当前版本；删除身份长期保留，旧 ID 不自动复活 |
| 设备授权 | Web sessions、device grants、token families、code/proof 状态 | 服务端存随机 token 摘要；scope、auth_version、撤销、过期和密钥绑定 |
| 附件和投影 | `blob_refs`、`projection_jobs` | 账户授权引用；源版本、投影版本和 provider signature；不复制执行租约 |
| 迁移 | `source_migrations`、`legacy_identity_map` | 原数据清单/hash、迁移版本和激活状态；旧 ID/消息引用映射稳定可重复读取 |

三条提交路径共用领域校验，但明确 origin：

```text
桌面本地编辑：领域 CAS → 源保存 + durable draft/outbox → commit → “本地已保存”
网页业务编辑：领域 CAS → 源保存 + server version + changes → commit → 返回业务结果
设备云端提交：授权重验 + receipt/CAS → 源 + version + changes + receipt → commit → 返回终态
远端应用到桌面：依赖/附件齐备 → shadow + 业务视图/冲突 + cursor → commit → ack
```

事务回调只执行同步 DB 操作；解析、网络、AI、hash/大文件写入在事务外准备，提交时重验源版本、授权、引用和 fence。共享路径不等于共享事务，不能在不同 DB 连接上分别提交上述部分。

远端应用的来源标记绑定**本次提交上下文**，不使用全局 `ignoreWrites`。同步期间发生的真实本地编辑照常记录，不能被禁写标志吞掉。SQLite 的原子提交是该设计的基础；实际运行仍需验证 SQLite/Bun 配置与文件持久化流程，不能以数据库事务替代附件落盘。[SQLite 事务说明](https://www.sqlite.org/transactional.html)

### 3.2 业务源与旧数据迁移

1. 启动前进行 schema 与旧源只读预检，输出可解释的模块清单；不读取/打印密钥正文。
2. 在本机和服务器各自进入该数据目录的维护停写状态，确认旧 writer、任务和 sidecar 均停止。不能一边运行旧版一边让新版摄取同一目录。
3. 获取 SQLite 和用户文件一致备份，记录迁移清单、大小、hash、关联关系和旧 schema。数据库备份使用运行时可验证的 SQLite backup/VACUUM INTO 路线，不能仅复制运行中主 DB 文件；文件快照仍需同一停写窗口。[SQLite 备份说明](https://www.sqlite.org/backup.html)
4. 在 staging 解析和校验，保留未知扩展字段的原始迁移材料。未知字段不能直接进入同步 DTO；无法分类时保留为未解析迁移项，并暂停该模块激活，不丢弃后继续宣布完整成功。
5. 为旧主题、文档、消息和反馈建立稳定映射。映射以迁移源身份、旧记录位置/ID 与持久清单为依据，不能每次读取随机分配，也不能按文本相似度自动删重。
6. 事务写入新源与迁移完成标记。失败保留旧权威源和备份；成功后接线只读新源，旧文件只保留迁移/导出用途，旧写入口显式拒写。
7. 验证模块计数、内容 hash、父子引用、附件与业务查询结果，才允许启动已迁模块。未迁模块与已迁模块的职责必须明确，不能同模块双写或读失败回退。

画像迁移是独立子任务：先保存完整旧基线，再提取用户事实、反馈事件、已接受提取/归纳与 `_pending_memory` 中的文本成果；本地“待投影”状态独立登记。旧基线已经包含的 feedback/history 不重新执行。两份无法证明共同切点的旧画像保留为分歧基线，首次对齐要求选择或显式合并；不自动累加两份统计。

正常 personal import 在接入后生成当前账户的源提交。system restore 为破坏性恢复：停写、恢复一致源、产生新 epoch、失效旧授权和复制代际，设备重新批准及对齐。旧版 archive 无复制基线，不得据此生成自动删除。

### 3.3 账号配对、授权和设备凭据

原生授权路线采用系统浏览器 Authorization Code + PKCE S256，绑定 DPoP 公钥。独立 loopback 回调仅监听 `127.0.0.1` 的实际随机端口，固定 callback 路径；严格检查 state、issuer、redirect 和 code 单次消费。回调不和本地业务 API 共用 Cookie/认证规则。[RFC 8252](https://www.rfc-editor.org/rfc/rfc8252)

| 环节 | 计划行为 |
| --- | --- |
| Web 登录 | 同源 HttpOnly/Secure/SameSite Cookie、服务端可撤销会话、CSRF 和近期认证；桌面本地登录另有受限宿主策略 |
| 旧 Web JWT | 明确重新登录和客户端升级；不能继续用旧长期 localStorage token 批准设备；本地 bootstrap 兼容单独验证 |
| 设备批准 | 显示服务器、账户、设备名称、同步范围和用途；用户明确同意，code 与公钥摘要/PKCE 绑定 |
| Access token | 推荐 10 分钟 opaque token，服务端存摘要；只允许批准账户的 sync read/write |
| Refresh | 推荐 30 天无活动/90 天绝对期限，单次轮换；主进程单飞，结果先安全持久化 |
| 刷新响应丢失 | 持久化 attempt ID；受限窗口内同设备密钥/同 attempt 可恢复同结果；不同 attempt 重用旧 token 撤销 family |
| DPoP | 校验 typ、非对称算法、公钥绑定、method/URL、ath、nonce、时间和 jti；每次 HTTP 重试使用新 proof |
| 撤销 | 单设备、全部设备、改密码/账号禁用更新授权版本；每次访问及最终事务提交重验，长连接收到撤销后关闭 |
| 设备管理 | Web 管理权限与 device sync 权限分开；设备令牌不能管理账号、配额或 provider 地址 |
| 云端目的地 | 已批准的 HTTPS origin、有效证书和 server instance；拒绝跨 origin 带凭据跳转，不允许同步 payload 修改目的地 |

DPoP 不是对整个请求体的签名，传输仍依赖 TLS；幂等摘要解决“同 op ID 不同内容”，不能把它描述为替代 TLS 的防篡改机制。[RFC 9449](https://www.rfc-editor.org/rfc/rfc9449)

主进程使用 OS 提供的加密服务保护 refresh token 和设备私钥；Renderer、sidecar 启动参数、环境变量、日志均不包含云端秘密。`safeStorage` 不等于数据库加密；Linux `basic_text` 或服务不可用时明确暂停同步，不写明文。持久凭据写入采用临时文件、权限限制和原子替换，崩溃恢复按刷新 attempt 状态处理。[Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)

主进程与 sidecar 的通信保留本地 loopback HTTP，但新增仅主进程掌握的每次启动随机 capability、固定路由/方法和 schema。Renderer 只获得状态/连接/冲突操作等最小 IPC；继续验证 sender、mainFrame、origin。packaged 模式拒绝开发 Renderer URL/任意后端路径覆盖。[Electron IPC 安全说明](https://www.electronjs.org/docs/latest/tutorial/security)

协议组件的维护状态、许可证、Bun/Node/Electron 兼容需要在 R0 做可复现 PoC，冻结版本后才新增依赖和锁文件。当前 `jose` 是签名组件，不能据此宣称项目已有完整 OAuth 服务；不为规避兼容问题再引入一套备用授权协议。

### 3.4 接口与响应规则

所有同步接口版本化为 `/api/sync/v1/…`。授权协议端点按标准元数据和冻结的 issuer 配置实现；下表是功能划分，不代表当前已有路由。

| 接口 | 调用方 | 请求 / 响应重点 |
| --- | --- | --- |
| authorize / token | 系统浏览器 / 主进程 | 标准原生授权、PKCE、公钥绑定、issuer、固定 redirect、单次 code 与轮换 |
| capabilities | 已授权设备 | protocol/schema capabilities、instance、epoch、限额和可用的业务类型 |
| bootstrap | 已授权设备 | 创建固定 snapshot ID、高水位 C、期限；后续页和附件引用固定在同一快照 |
| changes | 已授权设备 | epoch、generation、cursor、limit；有界不可变事务组和下一游标 |
| push | 已授权设备 | 固定 op ID、事务组、base revision、payload hash、schema、依赖；逐组明确终态 |
| ack | 已授权设备 | 已本地持久化 cursor、快照/复制代际；更新有效基线和保留判断 |
| events | 已授权设备 / Web 观察者 | 仅有变更提示/高水位；不以事件正文替代拉取事实；授权持续重验 |
| blobs | 已授权设备 | 账户授权句柄、类型/大小/hash、上传完成状态；不接受表名或任意本地路径 |
| conflicts | 设备或有权限的 Web 会话 | base/local/server、引用和当前 revision；解决操作必须 CAS |
| devices/revoke | 近期认证的 Web 管理会话 | 列设备、最近活动、范围、撤销；设备 token 无此管理权限 |

新 op 首先检查授权、epoch/generation、大小和摘要。在最终事务中先重验授权并查询 receipt：已存在且摘要相同返回同一终态；不同摘要明确拒绝。仅新操作校验当前源 schema、依赖与 CAS。事务组全成功或整体冲突，不把一半源状态提交后返回模糊 `ok: true`。

错误必须区分：`authentication_required`、`device_revoked`、`grant_expired`、`conflict`、`reset_required`、`upgrade_required`、`blob_unavailable`、`payload_too_large`、`quota_exceeded`、临时网络/服务故障。冲突是已记录终态；限额不是成功；schema/epoch 错误暂停云端写并保留本地编辑。HTTP 状态和结构化错误在契约冻结时同时确定，不能使用某个统一 200 状态掩盖业务失败。

源实体 schema 使用白名单 DTO。未知协议/schema 不静默删字段；旧迁移原始数据可在私有恢复材料中保留，但不因此开放任意 JSON 远端写入。

### 3.5 每轮同步与在途编辑

1. 主进程单飞唤醒，校验设备授权、绑定身份、协议和 epoch。
2. 拉取到固定高水位，附件先持久化，再逐事务组应用；本地有未确认编辑时保留或三方合并，不覆盖工作稿。
3. 为可发送 draft 定稿 op；已经发出的 op ID/payload 不修改，每实体只允许一个在途 op。
4. 推送事务组，处理 accepted/conflict/rejected 终态。网络未知结果保留原 op，重试仍用原 op ID。
5. 根据回执只确认对应本地编辑序列；网络等待期间的新编辑保留，基于新共同基线定稿后续 op。
6. 拉取包括自身提交的增量，按 origin/op 显式确认，禁止靠“内容看起来一样”清空编辑。
7. 本地事务完成才推进 cursor 并 ack；重启从持久状态继续。

同时记录本地 mutation sequence 与 server revision，不能将两者混成一个“最新时间”。例如 D1 已提交本地编辑 10，在云端等待期间保存编辑 11；回执确认 10 后，11 仍显示待同步，不能被清掉。

推荐调度初值：本地保存后约 1 秒去抖；启动、网络恢复和系统唤醒立即检查；活跃在线时 events 加 30 秒有界兜底轮询；断网指数退避 1/2/4/8…秒，上限 60 秒并带抖动。关闭/退出只停止调度，不丢队列；不依赖“退出时最后同步一次”保全数据。参数须经测试调整，不是已验证性能。

### 3.6 首次对齐

1. 配对确认不可变云端账户和 server instance，在本地生成可恢复备份。
2. 获取一致 snapshot 和高水位 C；快照分页与引用由固定 snapshot ID 锁定，不能每页查当前最新源。
3. 将下载源与附件放 staging，校验 hash、schema、依赖和容量。首次对齐期间明确暂停该 workspace 编辑；取消/失败保留原 workspace，避免大规模新编辑与激活竞争。
4. 本地/云端不同实体保留并建立映射；同 ID 同规范内容可认领同基线；同 ID 不同内容形成可见待对齐冲突。不同 ID 同名/相似内容默认保留。
5. 激活源、shadow、绑定、cursor C 和剩余本地 draft 的同一事务。附件引用必须已可用；大迁移采用 staging+短激活事务，不能在事务里等待网络。
6. 拉取 C 之后增量，再推本地剩余编辑。未决画像基线或依赖冲突明确阻塞受影响聚合，不阻塞无关实体同步。

快照过期时重新获取，保留 staging 可验证材料与原编辑；不能继续以旧高水位拼新页面。换服务器/账户要求新批准及独立 workspace/显式迁移，原队列不自动发送到新账户。

### 3.7 合并、冲突和删除

| 场景 | 规则 |
| --- | --- |
| 不同实体各自编辑 | 独立提交 |
| 同一实体改成相同规范内容 | 幂等确认同一结果 |
| 简历不同已定义稳定区块、两项独立 training 偏好 | 三方比较 base/local/server；只有定义明确且不重叠才自动合并 |
| 文本同段、同字段、数组顺序或引用不明 | 保留三份候选并要求选择；不做任意 JSON merge 或文本 CRDT |
| 消息从相同父节点独立追加 | 保存两条分支和稳定 message ID；不猜测拼成一条对话历史 |
| 父实体删除与子编辑并发 | 墓碑与候选保留，聚合引用一致；不自动复活父实体 |
| 旧画像无共同基线 | 分歧基线处理；不重放旧反馈或累加 stats |
| 冲突解决期间服务器又更新 | 解决 CAS 失败，保留本次解决草稿并重新展示当前版本 |

冲突页面展示业务名称、双方修改摘要、base 与候选内容，可选择服务器版、本地版、编辑后提交或另存副本。已删除实体恢复采用显式新 ID，并处理关联引用。冲突候选和解决也进入账户变更流，其他已授权设备能看到同一冲突状态。

墓碑完整内容、变更和回执不能只按固定天数清除。清理必须结合有效设备基线、最短保留窗口、未决 op/冲突和附件引用；清理前失效相关旧 replica generation。紧凑退役身份在账户存续期间保留。

cursor 过期、epoch 变化或旧回执无法保证幂等时返回 `reset_required`：停推，导出保全未确认编辑，取新快照，重新安全对齐，服务端增加 generation。旧 op 不能改装成全新创建自动提交。

### 3.8 附件、投影和长期任务

附件使用账户授权的逻辑句柄。blob hash 只做完整性/账户内去重，不能作为可猜测的跨账户下载许可。下载/上传使用 staging，验证完整 hash、大小、类型并持久化后才在 DB 发布引用；DB 失败只留下可清理孤儿，不能留下已发布的缺文件实体。

首版可先实现有界流式整文件重试：最大沿用现有业务限制（简历 PDF 50 MiB、个人文档 20 MiB），每次 push 建议最多 100 操作、元数据页 1 MiB、附件并发 2。大实体不塞进无限 JSON。分块续传属后续优化，未实现时 UI 必须明确整文件重试；同一 snapshot 和 hash 仍可复用已完整验证附件。账户总容量和请求频率在 R0 冻结，先做容量预检及明确限额，不留无限增长的默认值。

GC roots 包括当前源、日志、回执、冲突、未完成快照和上传。只能处理本任务精确的孤儿引用，不进行宽泛目录/镜像/卷清理。磁盘满、哈希错误、目录权限错误均显式失败，cursor 不前移。

索引投影按 `(source_revision, projector_version, provider_signature)` 标识，源提交登记待投影。embedding/解析结束后重验源还存在且版本匹配，再发布；查询只使用有效源对应投影。默认同步不重播 LLM、评分、SM-2 或付费 embedding；尚未获自动重建许可时展示“内容已同步，索引待重建”。

为 AI 结果和 task handler 增加捕获源版本、task generation、writer fence。续租失败通过 AbortSignal 和显式失败状态传播；最终源提交和任务完成验证同一有效 generation。晚到结果保留为候选，不覆盖新源。外部费用无法仅靠 DB op ID 保证恰好一次，响应未知时明确显示，不能自动重复付费调用。

活动会话接力后续采用单 writer/checkpoint/fencing：服务器换代后旧 writer 晚到结果拒绝；离线旧 writer 的内容保全为分支。各模式需要独立 checkpoint 契约和验收，禁止只复制状态字符串即宣称可继续。

### 3.9 UI 与可观测性

UI 分开显示：本地保存、待同步数量、云端确认时间、附件可用性、索引状态和冲突数量。提供未连接、首次对齐、在线同步、已同步、离线待传、需重新授权、升级、重对齐、失败和冲突等明确状态。

简历现有“已保存到服务器”文案在桌面宿主下改为“已保存到本机”，云端确认独立显示；收到云端变更不能直接覆盖前端正在编辑的内存草稿。账号切换取消旧订阅和网络结果应用；退出云端连接不删除本地源。

结构化诊断只含阶段、错误码、耗时、计数、游标和不含内容的关联 ID；不记录 token、proof、code、密码、blob 内容和简历正文。测量保存到其他在线端可读的延迟、pending 年龄、重试、冲突、附件和日志空间；不把“请求返回 200”计为已完成同步。

## 4. 实施顺序与阶段交付

复用当前开发目录和 `codex/local-dev`，按顺序推进可审查提交。不先合入 main，不创建普通任务 worktree。每阶段只暂存该阶段文件，检查暂存差异和 `git diff --check`；未获得发布指令不切换生产。

| 阶段 | 交付与依赖 | 放行条件 / 测试组 |
| --- | --- | --- |
| R0：冻结范围和 PoC | 源写清单、实体/引用/schema、授权组件、Bun/Electron 能力、总容量、社区包分发路线；不接真实账户 | 每个源入口能定位；授权与 OS 存储兼容可证明；所有剩余假设登记 |
| R1：事务和复制内核 | UoW、source commit、版本、draft/outbox、receipt、changes、shadow、snapshot、epoch；合成实体 | T01–T16、模型测试通过；故障前后状态可解释，不接真实数据 |
| R2：授权和宿主隔离 | Web 会话、配对、设备令牌/撤销、主进程凭据、sidecar capability、IPC/loopback | S01–S13、桌面 D01–D04；未过门禁保持真实账户同步关闭 |
| R3：迁移与首个闭环 | 简历、PDF、主题/知识文档、两项偏好；迁移、首次对齐、冲突页面、自动调度 | M01–M09、B01–B05、U01–U08；闭环只宣称上述业务已支持 |
| R4：完整普通业务 | 历史/恢复状态、个人文档/消息、画像事实/基线、Copilot 成果、导入恢复兼容；任务源 fencing | B06–B13、T17–T20、M10–M12；所有普通业务矩阵覆盖后才称业务双向完成 |
| R5：活动会话与优化 | 按模式 checkpoint/交接/分支；根据实测再加入续传/性能优化 | A01–A05、P01–P05；每模式单独列支持与限制 |
| R6：候选验收 | 全量现有回归、合成三副本 E2E、同 SHA API/Web/macOS 产物、社区包安装/升级验收 | 全套测试无未解释失败；真实账户分发门禁已满足 |
| 正式发布 | 用户另行明确要求后，按现有运维手册做隔离验证和一致备份、发布/回滚 | 精确 SHA、release tag、已隔离验证的同一 digest；不由本规划获得授权 |

R1 和 R2 的设计依赖可分别分析，但实际提交与验证按本表排队，不因赶进度跳过门禁。R3 是有用的最小闭环，**不等于用户要求的全业务同步已完成**。不在没有运行证据时承诺人天、固定日期或性能达标。

## 5. 测试方案

### 5.1 环境与分层

同步测试统一使用合成账户、临时 SQLite/附件目录、随机本地端口、假 AI/provider 和可控时钟，不连接生产、不使用个人简历/生产凭据、不调用 115 或付费外部 API。

| 层 | 执行方式 | 重点 |
| --- | --- | --- |
| 纯规则单元 | Bun test，fake clock/ID/transport | merge、状态机、op 定稿、版本和 reset；不依赖真实时间 sleep |
| repository 合约 | 真实 Bun SQLite、多个连接、真实临时文件 | 原子提交、CAS、持久化、唯一约束、跨账户拒绝和迁移 |
| Hono 集成 | 真实 createApp/Bun HTTP/SSE；测试专用受信本地 TLS/代理配置 | 接口/schema、Cookie/CSRF、设备授权、分页、大小、事件断开 |
| 多副本与故障 | S + D1 + D2 独立进程/DB/目录；可控网络代理 | drop/duplicate/delay/reorder、SIGKILL、响应未知、事务边界与恢复 |
| React 流程 | 复用 `frontend/tests/setup-dom.ts` 的 Bun + happy-dom | 保存/同步状态、冲突、首次对齐、账号切换和编辑草稿保全 |
| Electron 原生 | 主进程单元 + macOS 实机/CI 集成 | IPC 来源、OS 凭据、授权回调、休眠/重启、社区包升级 |
| 发布候选 | 现有 CI + macOS 工作流 +后续隔离业务探针 | 同完整 SHA、社区产物资源、校验和、安装启动与升级；不在生产重复跑全量 CI |

测试中的本地 CA/目的地、私有目录与启动覆盖仅在明确的测试宿主注入；生产代码不增加 `ignore TLS`、HTTP 云端降级或任意 URL 代理开关。SIGKILL 证明进程中断恢复，不能单独证明所有断电/磁盘故障语义。

### 5.2 测试基础设施与判定器

拟新增 `tests-ts/sync/helpers/replica-harness.ts`、`fault-transport.ts`、`fixtures.ts`、`model-oracle.ts`。S、D1、D2 使用不同本地账户 ID 和稳定测试设备 ID，覆盖真实旧 ID 映射，而不是预设三端 ID 完全相同。

故障代理能在“收到请求前、服务端 commit 后、响应发送中、客户端应用前、应用 commit 后”分别暂停/丢失/断开。真实事务崩溃测试运行子进程并在确定性 hook 处终止，不靠随机 sleep 猜时机。生产运行不开放测试 hook。

独立判定器根据业务 fixture 和接受操作/显式冲突解决规则构建期望源，不能直接调用被测 merge 或读取被测函数输出作为期望。每轮检查：

- source/receipt/changes/draft 的原子关系和游标连续性；
- 净空队列且无冲突时，各端规范源内容、引用和墓碑一致；
- 有冲突时，server 规范源一致，设备 local 草稿与候选保全，不能要求丢弃草稿以强行相等；
- 收到自身回声不增加 draft；已确认 op 不二次应用；删除不复活；
- 假 AI/embedding/转写和 SM-2 reducer 计数符合用户操作，纯同步计数为零；
- token/私钥/code 等合成 canary 不出现在 DTO、日志、归档式增量和 Renderer 中。

临时进程、监听器、数据库连接、目录在 finally/afterEach 清理；失败只保留脱敏的 seed、调度序列和诊断报告作为 CI artifact，不将临时数据库或个人数据入库。

### 5.3 核心一致性与中断恢复矩阵

| ID | 可复现步骤 / 注入点 | 预期 |
| --- | --- | --- |
| T01 | 本地源写后、draft/outbox 写前抛错，重新打开 DB | 整事务回滚；不存在源已成功而队列漏记 |
| T02 | 本地完整 commit 后立即 SIGKILL，再启动 | 本地内容和同编辑队列都存在，可继续同步 |
| T03 | S 源更新后、receipt/changes 写前抛错 | 全事务回滚，不出现半成功版本 |
| T04 | S commit 后丢响应，用原 op ID 重试 | 相同终态和 revision，只一份业务修改/变更 |
| T05 | 相同 op ID 改 payload/hash 后发送 | 明确拒绝，不覆盖原回执或业务源 |
| T06 | D 拉取后、apply commit 前 SIGKILL | cursor 未前进，重启重复拉取后正确应用 |
| T07 | apply commit 后、ack 前 SIGKILL | 重启重复页不二次应用，cursor 与源一致 |
| T08 | 阻塞编辑 10 的响应，期间保存编辑 11 | 确认 10 后仍保留 11；最终按前序基线提交 |
| T09 | 接收自己已确认 op 的 changes，再重复接收 | 不产生回声 outbox，不清掉后续编辑 |
| T10 | S/D1/D2 同时修改三个不同实体 | 不互相阻塞，最终源一致 |
| T11 | 同实体同内容与同字段不同内容分别并发 | 前者收敛；后者保留 base/local/server 冲突 |
| T12 | 简历独立已定义区块并发，另测数组重排 | 仅可证明独立的区块自动合并；重排不猜测 |
| T13 | 删除时另一端离线编辑，再上线 | 删除不自动复活；编辑作为可恢复候选 |
| T14 | changes 分页时 S 持续提交及修改同一实体 | 每页引用正确历史 payload；事务组不拆，cursor 无遗漏 |
| T15 | snapshot 分页过程中 S 新增/删除源 | 所有页属于固定快照 C，C 后增量补齐 |
| T16 | 丢 events、重复提示、反序发送提示 | 仅唤醒；facts 由 cursor 拉取，内容不漏不乱 |
| T17 | 设备超过有效基线，清理历史后重放旧 op | reset_required；旧 op 不当新创建，退役 ID 不复活 |
| T18 | S 恢复旧备份并切换 epoch，D 有未确认编辑 | 停推并保全 draft；重新授权/对齐后才能新提交 |
| T19 | 未知协议/schema、不同账户 cursor 或 snapshot | 明确拒绝/升级；不删字段、不误用其他账户数据 |
| T20 | 源已变更/删除或任务代际过期后 AI 返回 | 晚到写拒绝/留候选，当前源/任务结果不被旧 worker 覆盖 |

### 5.4 授权与宿主安全矩阵

| ID | 步骤 | 预期 |
| --- | --- | --- |
| S01 | 错账户访问实体、blob、conflict、snapshot；伪造 body user_id | 认证上下文决定账户，统一无越权信息泄漏 |
| S02 | 设备 token 调用 Web 设备管理、配额、settings/provider 写 | 拒绝，sync scope 不能扩大 |
| S03 | 请求入口认证后暂停，另一连接撤销设备，再继续 commit | 最终事务拒绝；撤销顺序之后无新源提交 |
| S04 | 改密码、全部撤销、账号禁用后继续旧 token/SSE | 旧授权失效，长连接关闭，本地数据保留 |
| S05 | 缺 PKCE、plain 降级、verifier/state/issuer/redirect 不符、重复 code | 不完成绑定；错误 state 不提前消费合法授权事务 |
| S06 | 批准 code 后兑换时换公钥/设备标识 | 拒绝，code 与原批准公钥绑定 |
| S07 | DPoP 重放、错误 method/URL/ath/nonce、过期、none/对称算法 | 拒绝；有 nonce 后不能降级无 nonce |
| S08 | 两个并发 refresh、响应丢失、密文写前后崩溃、恢复窗口过期 | 只一次有效轮换；同 attempt 有界恢复，非法旧 token 重用撤销 |
| S09 | Web 跨站批准/撤销、缺 CSRF、非近期认证 | 明确拒绝；loopback callback 按自己的 state/PKCE 规则处理 |
| S10 | 假 origin、无 capability、DNS rebinding Host、跨 origin WS | 无本地源读取/写入；不得仅凭 loopback IP 放行 |
| S11 | iframe/非主窗口 IPC、未知命令/参数、通用 fetch/sign 请求 | 来源/schema/能力白名单拒绝，Renderer 不取得云端秘密 |
| S12 | HTTPS 到 HTTP/其他 origin 跳转、非法证书、payload 指定内网/provider URL | 不降级、不携带凭据跨 origin；源内容不获得网络能力 |
| S13 | 弱/缺失/用途混用密钥，OS 加密不可用/basic_text，secret canary | 同步 fail-closed 且错误可见；无明文凭据或日志泄漏 |

### 5.5 迁移、业务与 UI 矩阵

| ID | 步骤 | 预期 |
| --- | --- | --- |
| M01 | 旧文件+SQL 合成全集迁移，核对清单和业务查询 | 计数/hash/引用一致，新源唯一，旧 writer 拒写 |
| M02 | 坏 JSON、未知扩展字段、缺附件、孤立引用分别迁移 | 原材料保留、问题显式；有阻断问题的模块不激活 |
| M03 | staging/事务提交/激活处中断，再重启迁移 | 未激活继续旧源；激活后只用新源；映射不重新随机生成 |
| M04 | 不同 local/cloud account ID、相同 legacy entity ID 不同内容 | 显式绑定/映射；双方内容不覆盖 |
| M05 | 同名不同 ID、相似正文、本地缺项首次对齐 | 默认保留，不隐式删重或发删除 |
| M06 | 首次对齐取消、快照过期、下载中断、磁盘容量不足 | 原 workspace/备份保留，不半激活、不假成功 |
| M07 | 删除 preset 主题后启动/读取/升级初始化 | 不通过 seed/ensureTopic 复活删除源 |
| M08 | 两份旧画像包含重叠历史及不同反馈 | 不累加统计；无共同边界时保留分歧基线 |
| M09 | 旧画像含 accepted artifacts 和 pending memory，迁移后纯同步 | 文本成果保留，projection job 本地化，反馈/AI 不重播 |
| M10 | 新 personal export/import，以及旧五表归档导入 | 新源完整；旧格式显式能力说明，不据缺失生成删除 |
| M11 | system restore 后旧设备携带旧 epoch/授权请求 | 拒绝并重新批准/对齐；源与附件一致恢复 |
| M12 | 升级到新 schema 和回到旧代码分别尝试启动 | 新版迁移可恢复；不支持新 schema 的旧版拒写，回滚使用一致备份 |
| B01 | D 编辑简历，S Web 读取；S 编辑，D 读取 | 双向内容正确；原业务 CAS 继续有效 |
| B02 | 两份简历独立编辑、删除选中简历、优化副本引用 | 每份源身份正确；active_resume_id 本地有效，不变成跨端竞争 |
| B03 | 主题/文档新增、改名、删除及关联引用 | 稳定 ID 与引用一致，文件名不代替身份 |
| B04 | PDF/个人附件中断、重复、hash 错误、路径穿越、跨账户 hash | 完整后才发布；不越界、cursor 不假前进 |
| B05 | training 两字段并发修改，夹带 services/system/API key | 白名单独立合并；敏感/管理字段不接受 |
| B06 | 保存各训练/面试/录音分析结果并同步 | 评分、复盘、教学图和父/恢复状态完整，provider 调用不增加 |
| B07 | 个人对话并发追加、重试同消息、分支选择 | ID 幂等、因果顺序明确，两条分支都可见 |
| B08 | 文档同步后索引未建、模型签名变化、旧 embedding 返回 | 状态区分，旧投影不发布/不被检索使用 |
| B09 | 同反馈事件重复到达和两个独立反馈到达 | 同事件仅应用一次，独立事件按固定接受序处理 |
| B10 | afterReview 成果复制到另外两端 | accepted artifact 保留；不重复抽取、统计、SM-2 或计费 |
| B11 | Copilot prep/结果及 conversation 同步 | 引用完整，不把 active/running 自动恢复为远端任务 |
| B12 | 假 provider 计数，source 同步后检查 usage/账务 | 纯复制零付费调用；服务端账务不被桌面覆盖 |
| B13 | 并发删除父源与后台修复/AI/导入 | 无孤立源引用和旧内容复活；失败可见，成果保全 |
| U01 | 本地保存成功但断网 | 显示本地已保存/离线待传；不显示云端成功 |
| U02 | 重连、休眠唤醒、关闭重启、重复手动同步 | 单飞执行并收敛；pending 记录持久，不靠退出 flush |
| U03 | 云端更新到达时本地编辑器有未保存内存稿 | 内存稿保留，提示合并/冲突，不被自动 hydrate 覆盖 |
| U04 | 冲突选服务器/本地/编辑后提交/另存，期间再有远端修改 | 解决 CAS 生效或保全解决稿；其他设备看到同冲突终态 |
| U05 | 切换账户/服务器、退出绑定，旧请求稍后返回 | 旧结果不应用、不发送旧队列到新账户；本地内容保留 |
| U06 | 撤销/过期/需升级/需重对齐/限额分别出现 | 精确状态与恢复动作；不能无限网络重试冒充处理中 |
| U07 | 源成功但附件失败/索引失败 | 分项状态真实，不能一个绿色状态掩盖缺项 |
| U08 | 键盘操作连接/冲突/设备撤销，确认提示与读屏名称 | 操作可达；危险删除/恢复范围明确；文案不暴露实现细节 |

### 5.6 桌面、活动会话与负载测试

| ID | 场景 | 预期 / 目标 |
| --- | --- | --- |
| D01 | macOS safeStorage 加密、解密、文件损坏、访问被拒 | 正确保护或明确暂停；无明文 fallback |
| D02 | 正常/恶意 loopback 回调，错误 state 后再合法回调 | 合法授权可继续；listener 超时/完成后释放，无残留秘密 |
| D03 | 原生 IPC、sidecar 退出/重启、启动 capability 换代 | 非可信请求拒绝；过期启动能力失效；pending 保留 |
| D04 | 社区未签名包首次安装与同应用 ID 升级；核对校验和、凭据访问及同步 | 同 SHA 产物，启动可用，合法密文可恢复；旧数据不丢 |
| A01 | 在线 writer 交接，原 writer 晚到保存/AI 返回 | 新 generation 唯一生效，旧成果保全为候选 |
| A02 | 原 writer 离线继续，另一端显式建立分支，再重连 | 不伪造全球互斥，两分支可恢复 |
| A03 | 检查每个模式 checkpoint 的输入、消息、游标和关联状态 | 能复现受支持模式继续点；不支持模式明确只读/分支 |
| A04 | worker 续租失败、重复领取、取消、结果未知 | 过期 handler 无源写权，未知外部调用不自动重播 |
| A05 | 模型流/音频还在进行时在另一端打开 | 只读已提交 checkpoint，不伪装接力成功 |
| P01 | 受控本地 HTTPS，在线前台小内容保存到其他端可读 | 暂定 P95 ≤ 5 秒；注明样本、RTT、负载和阶段，含长断网不计入在线样本 |
| P02 | 少量数据、1k 和 10k 合成实体，两台桌面+网页 | 同步正确；分页/内存/CPU/数据库空间有界，保存不等云端网络 |
| P03 | 50 MiB 简历、20 MiB 文档边界、容量/速率超限 | 合法边界符合业务限制；超限明确拒绝，不无限缓冲 |
| P04 | 长期模拟设备 lag、回执/墓碑/附件 GC、活跃冲突 | 无仍被引用文件删除；旧 generation reset；日志空间按策略收敛 |
| P05 | 多种 seed 的断网/重复/延迟/进程终止调度 | 判定器无丢源/二次应用/回声/复活；失败调度可复现 |

建议 PR 运行固定 20 个 seed、每个 200 操作；候选运行 200 个 seed、每个 1,000 操作。种子与操作数是拟定测试规模，实际超时预算由 R1 基准确定；不为本次规划创建未来定时任务，也不对生产做持续测试。

### 5.7 拟新增测试文件与执行命令

| 拟新增位置 | 覆盖组 |
| --- | --- |
| `tests-ts/sync/replica.test.ts`、`receipts.test.ts`、`crash-recovery.test.ts`、`model.test.ts` | T01–T19、P05 |
| `tests-ts/sync/source-migration.test.ts`、`bootstrap.test.ts`、`business-adapters.test.ts`、`blobs.test.ts` | M01–M12、B01–B13 |
| `tests-ts/sync/authorization.test.ts`、`routes.test.ts`、`retention.test.ts` | S01–S13、T14–T19、P04 |
| 现有 `tests-ts/task-queue.test.ts`、各业务/profile/迁移回归的定向扩展 | T20、A01–A05、B09–B13 |
| `apps/desktop/src/sync/{native-auth,credential-store,transport,scheduler,sidecar-client}.test.ts` | D01–D03、调度和凭据轮换；OS 原生断言另跑 macOS |
| `frontend/tests/{sync-status,sync-conflicts,sync-authorization}.test.tsx`、既有 resume-account/auth-provider 扩展 | U01–U08、旧客户端兼容 |
| `scripts/smoke-sync.ts` | 三副本合成端到端；本地开发链路，不打包、不发布 |

实施后按影响运行定向测试，再在候选阶段运行现有完整检查。以下第一组是**拟新增路径实现后**才能执行的命令：

```bash
# 拟新增测试和脚本，不是当前仓库已有能力
bun test tests-ts/sync
bun test apps/desktop/src/sync
bun test --preload ./frontend/tests/setup-dom.ts frontend/tests/sync-status.test.tsx frontend/tests/sync-conflicts.test.tsx frontend/tests/sync-authorization.test.tsx
bun scripts/smoke-sync.ts
```

当前已有的候选检查命令（均在 `app/` 内）保持：

```bash
bun --version                       # 固定 1.3.14
bun run typecheck
bun run typecheck:node
bun run check:boundaries
bun run test
bun run test:web
bun run --cwd frontend typecheck
bun run --cwd frontend lint
bun run gen:api                     # 实施改变契约后更新并核对生成差异
bun run build:api
bun run build:web
bun run build:desktop:main
git diff --check
```

候选 CI 在现有 backend/frontend jobs 加入同步覆盖和生成契约一致性检查；Electron 模拟测试不能代替 D04 原生验收。macOS 应用目录、DMG、ZIP 仍由 GitHub Actions 生成，本机不运行 `pack:desktop`、`dist:desktop:mac-arm64`、`check` 或 `check:desktop`。用户已选择沿用未签名社区包；工作流成功仍需补齐同 SHA 的实际安装、升级及同步验收，不据工作流结果宣称实机通过。

### 5.8 失败处理与验收记录

每次记录完整 SHA、schema/protocol、宿主/OS、case/seed、预期/实际、故障注入点、源/队列/冲突摘要和清理结果。断言失败必须失败退出，不能 catch 后返回成功、跳过关键用例或自动换数据源。

通过标准是各阶段矩阵和既有相关回归全部通过，迁移材料可恢复，未确认编辑无丢失，复制不导致额外业务执行，macOS 同 SHA 社区产物可安装升级并恢复 OS 加密凭据。实机或配置条件不足的用例标为“未验证”，不能标通过。

本次只有文档改动，因此本轮只校验 UTF-8、Markdown 内部链接、路径、内容一致性和改动范围；不运行不存在的同步测试，也不把编译通过当成同步功能已实现。

## 6. 实施前需验证的条件

| 条件 | 当前结论 | 处理阶段 |
| --- | --- | --- |
| 用户选择离线双向 | 已确认 | 按本方案实施，不再重复询问模式 |
| 全普通业务同步，活动会话逐模式接力 | 本方案默认边界；跨端接力能力待逐项设计 | R0 冻结实体清单，R5 单独交付 |
| OAuth/DPoP 组件兼容与锁定版本 | 未做 PoC，不宣称已有服务 | R0；不通过则先解决同一协议路线 |
| macOS 社区包安装、升级与凭据访问 | 用户已明确选择沿用未签名社区 workflow；同 SHA 实机验收待完成 | R2/R6；DMG/ZIP 由 GitHub Actions 生成 |
| 实际存储/备份加密与恢复密钥 | 未核查生产，不宣称已具备 | 真实账户候选前按运维授权核验 |
| 总容量、账号/设备规模、保留期限 | 本文给出测试规模与单业务现有限制；账户总额度待冻结 | R0/P02–P04；有界默认，超限显式 |
| 当前生产配置、服务器和切换 | 本任务未核查/未修改 | 后续明确要求服务器操作时先读上级生产手册 |

相关入口：[同步架构草案](web-desktop-sync-design.md)、[现有后端架构](typescript-backend-architecture.md)、[构建与发布约定](../../docs/build-and-release.md)。本方案批准或本地测试通过均不等于获得生产发布授权。
