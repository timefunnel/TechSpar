# 双端同步实施记录

2026-12-07（Asia/Shanghai）。功能分支 `codex/web-desktop-sync`，集成目标 `codex/local-dev`。

用户已授权：桌面保留离线能力，联网后自动双向同步；单独分支实施，完整测试和候选验收通过后合并发布。当前没有合并或发布。详细范围及测试矩阵见 [实施方案](web-desktop-sync-implementation-plan.md)。方案文档描述目标，不代表上线能力。

## 已完成

- R1：事务复制内核、共同基线和字段修改意图、幂等回执、固定高水位分页、冲突和删除、首次对齐、epoch/generation 隔离恢复。提交 `1c6b9be50dacc5f41ffa5a905d1b08efd6945789` 的 GitHub CI 成功，run `47763679550`。
- R2 授权层：SQLite Web 会话、CSRF、授权版本和设备撤销；系统浏览器授权码 + S256 PKCE + ES256 DPoP；短 access token、refresh 轮换及同一持久 attempt 的 30 秒加密回执恢复。服务端仅保存令牌摘要，恢复记录用独立 AES-GCM 密钥。
- API 接线：网页 Cookie 模式明确拒绝 bearer；Host/Origin/CSRF 校验；原生批准、交换和设备管理路由；Cookie、CSRF 和 DPoP 的 OpenAPI 描述。
- 前端会话：Cookie 模式只缓存用户信息；CSRF 仅保存在内存；身份验证完成后加载业务数据；网络失败保留缓存、显式报错并提供重试；设备批准页保留安全的登录返回路径。
- 本地 JWT 校验授权版本；改密码或禁用账户后旧令牌失效。服务端同步 push 在提交前再次核验授权。
- 桌面授权组件：原生浏览器回调、OS 加密凭据存储、持久 refresh attempt、固定端点通信和主进程 IPC 已接线。每次启动产生专用 capability，sidecar 通信桥仅允许类型化同步命令，不能通用 fetch/sign，响应不含凭据。
- 服务端增量、提交、快照和游标确认路由已实现，真实 HTTP 到 SQLite 复制仓库的链路测试通过。生产入口尚未启用这些路由，等待真实业务 adapters 接入。
- 授权提交 `9a413f9b6438e90656d267fcb4dc842b16ed9a20` 的 GitHub CI 成功，run `47776091952`。
- 原生宿主提交 `8a9962b2ab707da5f16543b390025e8da6bddeb9` 的 GitHub CI 成功，run `47782751638`。
- R3 首个真实源：训练偏好两个字段使用专用 SQLite 表。普通保存通过共享 source transaction 同时记录源和 draft/change；入口及提交前核验当前账户授权。文件配置仍负责 provider/system，运行时旧训练偏好文件读写已关闭。
- 训练偏好停写迁移：旧资料校验、SQLite 与整个用户目录备份、hash/flush 校验；源、seed 和激活标记同事务。坏 JSON、未知字段、无归属资料或链接明确停止并保留原材料。个人归档从同一 SQL 快照导出偏好，旧归档偏好经 source transaction 导入，不能绕过同步队列。

## 当前验证

- 复制内核包括真实 SQLite 多副本模型和子进程 SIGKILL 测试。
- OAuth 库兼容、真实 ES256 + SQLite 授权，以及 HTTP 认证边界测试通过。
- 前端账户隔离、Cookie 重载、无缓存恢复、账户切换、网络失败和退出失败测试通过。
- 训练源接入后，后端全量回归 697 通过、0 失败；前端最近回归 73 通过、0 失败（另有 10 项 Node 测试通过）。Bun/Node 和前端类型检查通过；授权阶段的架构边界、API/Web 构建通过，后续改动仍按范围复验；Lint 无错误，现有 41 项警告保留。
- 隔离 macOS 开发启动 smoke 成功：Electron `43.4.1`、Node `24.18.1`，使用自动清理的临时用户数据目录。该结果不是 DMG/ZIP 验收，也未验证签名升级后的系统钥匙串访问。
- 设备批准页使用合成数据检查了窄屏和宽屏、长设备名、请求过期和按钮禁用状态。临时服务与文件已清理。界面技能的加载器下载失败，依据现有组件与样式直接完成检查。

## 必须继续完成

1. 连接 Bun 复制用例与主进程桥，完成自动 scheduler、首次绑定及状态界面。云端 refresh token 与设备私钥不得进入 Renderer 或 sidecar。
2. 其余真实业务源 adapter、共享事务和全写入口接入。当前 `entry.bun.ts` 的复制仓库仅注册训练偏好；主进程和 sidecar 的复制服务还未接通，不能将设备授权或训练源测试视为完整业务同步。
3. 文件源逐模块迁到 SQLite；附件持久化；消息稳定身份；画像事实和 accepted artifact；任务 fence；导入和系统恢复兼容。
4. 首次对齐、冲突与恢复操作界面，以及业务多副本、断网、故障、迁移和桌面集成验收。
5. 同一完整 SHA 的 CI 与 macOS 产物验收，通过后合并 `codex/local-dev`，构建不可变镜像，按已有身份门禁完成隔离验证、一致备份及正式发布。

macOS 分发方式仍待用户选择：沿用未签名社区包进行自用验收，或配置 Developer ID 签名和公证。该问题不阻塞代码实现；仓库没有签名、公证 Secrets 的结论只来自 Secret 名称查询，没有读取 Secret 值。
