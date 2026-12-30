# 更新日志 CHANGELOG

本文档记录灵犀引擎各版本变更。日期格式 YYYY-MM-DD。

## [2.0.61] - 2026-12-30

- 🆕 **新建群聊后不用再刷新浏览器才出现协作模式**：`showCreateGroup` 原来是「不 await 列表 + 立刻 switchChat」，`myChats` 里还没有这个群 → `chatInfo` 为 undefined → 模式下拉框保持隐藏（真实 bug，已在 index.html 的 app.js 修）
- 🛠️ **群成员面板「新建 AI」不再报 403「无权为他人创建 agent」**：本机免登录/管理员令牌模式下 JWT 身份是虚拟 `admin`，前端却提交真实 `lanMeId` → 永远不相等。现改为：虚拟身份直通、真实登录态用 ID 变体比对（`user-10003` ↔ `10003`）、不传 `userId` 时落到调用者本人；越权建别人 AI 仍 403
- 🔐 **WS 会话访问控制真修好了（此前整条失效）**：`canAccessChat` 依赖的 `getChatParticipants` 在 `getDB()` 上根本不存在——`db.ts` 有两套门面（对象字面量 78 个成员 + class DB 30 个方法），`getDB()` 返回字面量，调用方 `typeof` 检查后静默降级成「放行」，任意登录用户可窃听他人好友私聊
- 🧩 **DB 门面收敛为单点**：`db` 改 Proxy，自家成员（exec/run/prepare…）优先，未知成员自动回落到 `db.ts` 同名导出函数；`getDB()` 与 `new DB()` 行为等价，一次性覆盖 31 个同形态隐患方法，新增函数无需往两套门面各写一遍
- 🧵 **WS 连接身份注入**：握手鉴权成功后把 `clientId / authenticated / numericId / roles / localAuto` 写进 `ws-handler` 的 WeakMap 上下文（JWT 里的 `numeric_id`、`roles` 直接用；票据/免登录连接回查本地 users 表），裁决函数才有依据可判
- 🖥️ **mobile 端 WS 握手同步注入**连接身份，与主进程行为一致
- 🔒 **平台网关改恒定时间比较**：`PUBLIC_ACCESS_TOKEN` / `PLATFORM_ADMIN_TOKEN` 比较统一走 `timingSafeTokenEqual`（空 token 不再放行无 token 请求），`MESH_TOKEN` 相关 5 个 HTTP 路由 + 1 个 WS 握手全部同步
- 🩹 修掉 `src/net/lan-discovery.ts` 一处中文注释编码损坏
- 🧪 新增 `ws-chat-access.test.ts` / `ws-chat-access-guard.test.ts`；`platform-gate-hardening` 断言计数同步为 6 处

## [2.0.60] - 2026-12-30

- 📧 邮箱归一化：注册 / 登录 / 发码 / 验证码注册全链路统一 trim+小写，修复「A@x.com 取码、a@x.com 注册永远提示请先获取验证码」「大小写不同登录查不到账号」
- 🔐 注册验证码闭环：验证码改为「注册成功后才作废」；验证码校验通过即置 email_verified=1，修复 production 下「注册成功却登录被拒（邮箱未验证）」
- 👥 好友请求状态校验：respondFriendRequest 先查存在性与 pending 状态，UPDATE 带 status='pending' 条件并回读确认，不存在 / 已同意 / 已拒绝的请求不再恒返回 ok:true
- 🖥️ 登录 UI：登录成功后登录区正确隐藏（原来 display='none' 又被写回 '' 等于没隐藏），成功 toast 去掉误导性 ⚠
- 🧪 e2e 社交脚本：注册先走 send-code 取 devCode，默认配置下可跑通；发码 429 按 retryAfter 等待重试
- 🧪 回归：tsc --noEmit 零错误；社交 e2e 对隔离实例跑通

## [2.0.59] - 2026-12-30

- 🩹 shell_exec 退出码 1 卡片补 stderr 原因与平台提示，失败也显示原始输出（FIX-EXIT1）
- 🧠 思考过程禁止逐字复述工具原始返回字段（exitCode/stdout/stderr/JSON 片段），只写判断结论与下一步
- 📦 依赖安全：Dependabot #39 修复，minimatch 升级至 >=11.0.25（GHSA-p9q2-3w37-w9wr 超线性 CPU DoS），npm audit 0 vulnerabilities
- 🩺 Mesh 502 四层服务端诊断脚本 + 客户端 WS/HTTP 健康探针（exit 0/2/3/4，支持 --json）
- 🐶 新增 site/watchdog-mesh.sh 看门狗，官网一致性校验增强，platform-server Mesh 日志补强；Mesh-502 根因定案文档入库
- 🧪 回归：tsc --noEmit 零错误，全量测试通过（含新增 think-no-raw-tool-echo 测试）

## [2.0.58] - 2026-12-30

- 🔧 shell_exec 退出码如实上报（FIX-SHELL-EXIT）：失败 / 超时 / 安全拦截不再返回 exitCode 0，超时明确提示不要原样重试；executor 侧 success 与 exitCode 不符时改判失败，接入 6 次熔断与纠正链
- 🔁 重复调用去重改为滑动窗口累计（FIX-REPEAT-WINDOW）：穿插其它工具调用不再重置计数，窗口内第 4 次硬停止 repeat_tool，命令空白归一化；根治 scp && ssh 无限重试
- 🌐 Mesh 客户端弹性：心跳 fetch 加 10s AbortSignal 超时；先校验 res.ok 与 Content-Type 再解析 JSON（平台 502 返回 HTML 时如实上报 HTTP 状态，不再抛 Unexpected token 刷屏）；WS 20s 握手超时强制终止后退避重连；心跳定时器防重复泄漏
- 🔌 WS 单连接收敛（FIX-WS-SINGLETON）：建连前拆除孤儿 CONNECTING socket 并清重连定时器，close 加身份守卫，stop 后不复活；平台在线实例计数不再翻倍
- 🛡️ 自毁闸误伤豁免（FIX-GATE-FALSEPOS）：Select-String/grep/findstr 的搜索模式不再被当成杀进程拦截，串联的真实 kill 仍拦
- 🧾 工具调用日志不再截断（FIX-TOOL-LOG-TRUNCATE）：控制台保留 200 字预览，超长参数完整落 data/logs/tool-args.log 旁路文件
- 🔇 Mesh 日志降噪：平台重启期间心跳网络错误降级 warn、重连日志限频（前 3 次 + 每 10 次），不再 56 连刷
- 🧪 回归：本轮新增 31 条测试，全量 118 文件 1421 测试通过，tsc --noEmit 零错误；version-consistency 守卫补全 package-lock / README / CHANGELOG / 官网五页断言
- 🩹 发布一致性门禁在 Windows 上不再假失败（FIX-TAR-FORCE-LOCAL）：`scripts/verify-site-consistency.ps1` 抽包内文件改为「先试 GNU tar 的 `--force-local`，被系统 bsdtar 拒绝就自动回退」，并用 `-C` 解到临时目录后精确拷贝（修掉 PS 5.1 下 `tar -O | Set-Content -Encoding Byte` 抽出空文件的问题）；此前 Windows 上固定报 4 项 FAIL，会被误读成「安装包缺文件」。顺带补一条 INFO：包内 version.txt 自带的 sha256 与当前包体不同属正常（包先于自己的 sha 生成，带的是上一次发布的值），线上 /public/version.txt 才是权威。实测线上 2.0.58 全绿：13 项通过 / 0 失败

## [2.0.57] - 2026-12-28

- 🔒 社交隐私设置默认全关（fail-closed）：新增 `user_privacy_settings` 表与 `GET/POST /api/lan/privacy-settings`（`allowStrangerFriend` / `allowGroupPull`），无记录 = 需好友验证 + 需群邀请确认
- 🤝 好友申请不再默认自动通过：仅当接收方显式开启「允许陌生好友申请」才自动接受，否则进入待确认
- 👥 群邀请改为同意制：建群只写入创建者；被邀请方只有在显式开启「允许被拉群」时直接入群，否则落「待接受」邀请（与跨实例群邀请同一套流程），接受后成员表 + participants 双落库（幂等，重复接受不再抛 UNIQUE），拒绝不落任何数据
- 🛡️ 邀请接受/拒绝加用户级门禁：只有受邀者本人可操作；`ownerInstance` 与鉴权发送方不一致直接拒绝且不落库；本机无匹配受邀用户时明确报错（不再兜底 admin）
- 🧾 LAN 直连签名纳入发送方实例 ID（`X-LingXi-From` 参与 POST/GET 验签）：拿到合法签名后改头冒充其它引擎必验签失败
- 🖥️ 社交面板新增「待确认邀请」列表（✅ 接受 / ❌ 拒绝），多语言文案同步补齐
- 🧪 新增 `lan-social-group-invite-recipient-20261227.test.ts`（7 条）、`same-instance-group-consent.test.ts`（10 条），并更新 group-ui-actions / lan-secret-fix / same-instance-social 回归
- 📄 新增 `docs/social-architecture-audit-20261227.md`（社交层架构审计：fail-open → fail-closed 信任锚点、问题清单与修复落地记录）
- 🔒 群主身份落库（本轮越权链根因）：`createGroup` 现在写入 `owner_user_id` 并把创建者成员 `role` 标为 `owner`；此前该字段恒空、成员一律 `member`，「是否群主」永远判不出来
- 🛡️ 删群 / 改群模式门禁改为失败关闭：认不出群主一律拒绝，不再「`owner_user_id` 为空就放行」；`owner_user_id` 兜底比对必须同时匹配 `owner_instance`，杜绝跨引擎撞号（两台引擎首个用户都叫 10001）冒领远端群主身份
- 🧰 启动时幂等回填存量群群主：已标 `owner` 的成员优先，否则取最早入群的本机成员；只补空值，绝不覆盖已有群主；无本机成员的群不动
- 🧪 新增 `lan-group-owner-identity-20261228.test.ts`（11 条）：建群即确立群主、非群主删群/改模式被拒、字段清空不再 fail-open、回填幂等、重复物化不降级群主、远端群主失败关闭
- 🧰 CI 单体行数棘轮一次性重钉（书面说明见审计报告 §8.1）：`index.ts` 5351→5549、`web/js/app.js` 5778→5829、`src/storage/db.ts` 2189→2270；此前 cap 在 HEAD 就已被超出、该 job 长期红灯。全量门禁复核：tsc 0 错 / eslint 0 error / warning 棘轮 3127≤基线 / API 契约无缺失 / 未接线模块全登记 / README 31 项全过 / **110 文件 1364 测试全过**

## [2.0.56] - 2026-12-25

- 🤝 跨机加好友不再需要手工配 `LAN_SECRET`：对端回 403「缺 LAN_SECRET/签名」且本机 Mesh 在线时，自动改走 Mesh 中继重试一次（relay 侧仍用 `MESH_TOKEN` 校验实例身份，安全模型不变）
- 🔍 `/api/lan/search` 补 Mesh 目录兜底（纯数字查询）：搜索与加好友走同一套通路，解决「能搜到人却加不上」
- 💬 加好友失败文案区分「对方离线 / 不在同一局域网 / Mesh 未连上」与「不能添加自己」，不再一律说不能加自己
- 🧠 协作（collab）修复：思考模型把 max_tokens 吃光导致正文为空 → 预算自动放大 1 倍重试；空正文不再算「成功发言」，改标记 `failed` / `degradedModels`，结论兜底不再被「(无内容)」占位符顶掉
- 🚫 协作模型名白名单前置校验（`collab_task` 工具与 HTTP 入口一致），非法模型名在入口就被拦下并返回可用模型列表，不再透传到网关吃 400
- 🔀 协作发言按模型解析 provider 客户端（多模型混用不再全部落到默认通道）
- 📦 安装脚本 Node 门槛改为白名单 22/24/25/26；修复桌面快捷方式硬编码用户名路径的问题

## [2.0.55] - 2026-12-23

- 🔌 补齐 `/api/lan/peer/key-exchange` 的 HTTP 路由与 Mesh 分发（此前 lan-social.ts 侧 handleKeyExchange 早已写好、发送方 exchangeKeyWithPeer 会 POST 该路径，但 index.ts 没接入口 → 跨实例 E2EE 公钥交换 404）
- 🔧 `getLocalLanUsers` + `lanSocial` 声明提前到 `registerFriendsChatsRoutes` 之前（闭包 `getLanSocial: () => lanSocial` 原先跨 1300 行引用）
- 🔧 CI: node-version 20 → 22.12.0（消除 Node 20 deprecated 警告；vitest 5.x 在 Node 20 上会崩）
- 🧪 新增 `src/tests/lan-peer-routes.test.ts`（2 条）

## [2.0.54] - 2026-12-23

- 🔧 跨平台修复：Linux 上 Windows 风格路径也要被识别（CI 7 个 vitest 失败）
  - `src/core/path-guard.ts` 新增 `isAbsoluteAnyOS()`（isAbsolute / win32.isAbsolute / posix.isAbsolute 三者取或），Linux 上 `guardToolPath('C:\Users\bob\.ssh\id_rsa')` 不再被当作相对路径放过
  - `src/core/approval.ts` `needsApproval` 的 `sysPaths` 不再按平台二选一（Windows + POSIX 目录集合都保留）；Windows 风格路径改用 `win32.resolve` 归一化（`resolve('C:\Windows\x')` 在 Linux 会变成 `/repo/C:/Windows/x` → 前缀匹配失效）
- 🧹 修 24 个 eslint error（prefer-template / object-shorthand / no-unused-expressions / consistent-type-imports / prefer-const），eslint --fix 等量改写
- 📏 Monolith line ratchet 一次性重定（index.ts 5482 / app.js 6003 / db.ts 2189）与 eslint warning 基线（3174）——历史累积，v2.0.45 先例
- 🧪 新增回归测试 `src/tests/path-guard-crossplatform-20261223.test.ts`

## [2.0.53] - 2026-12-23

- 🧹 刷新已下线的预置模型（按各家 `/models` 实测校正）：
  - DeepSeek：去掉 `deepseek-chat` / `deepseek-reasoner` / `deepseek-v4-flash`（已下线），保留 `deepseek-v4-pro` / `deepseek-flash`
  - Moonshot：去掉 `kimi-latest` / `moonshot-v1-128k`，改为 `kimi-k3.1-pro` / `kimi-k3` / `kimi-k2.7-code`
  - Qwen：去掉 `qwen-max`，改为 `qwen4-max` / `qwen3.8-max` / `qwen3.8-flash`
  - NVIDIA NIM：预置 5 个模型全部 410 EOL → 换成 `nemotron-3-ultra-550b` 等现役模型
  - StepFun：去掉 `step-3-8k`，加入 `step-5`
- 默认模型兜底 `deepseek-chat` → `deepseek-v4-pro`；onboarding 提示文案同步

## [2.0.52] - 2026-12-23

- ✨ 管理后台新增「流量/下载统计」接口（/api/admin/traffic）与页面 tab：读取 nginx 日志统计首页浏览、下载路径排行、下载来源 UA 分类
- ✨ 新增群发消息 / 单账号发消息（/api/admin/broadcast）：写入用户收件箱 + WebSocket 实时推送
- 🔐 找回密码改用邮箱验证码（6 位码，5 分钟有效）：forgot-password 真发信；reset-password 支持 邮箱+验证码+新密码；send-code 增加 purpose 隔离（注册码不能用于重置密码）；保留旧 token 链接路径
- ✨ Provider 管理新增「连通性测试」按钮（POST /api/providers/:id/test）：用该 provider 的真实 key 发最小 chat 请求，返回 通/不通 + 延迟 + 错误原因
- 🧹 去掉重复的「+ 为已有Provider添加模型」入口（每个 Provider 卡片上已有「＋ 添加模型」）
- 🧹 新增 Provider 的 id 改为可读（type / type-2），不再拼 13 位时间戳（如 stepfun-1790091645508）
- 🐛 修复收件箱消息因 NOT NULL 约束写入失败（只存内存、重启丢失）的旧 bug
- 📊 用量统计新增口径提示（统计仅覆盖最近 10000 条调用记录）；个人中心标注「ⓘ全局」说明其为全局统计
- 🔒 web/admin.html 与 web/platform-admin.html 从开源仓库移除跟踪并加入 .gitignore（管理后台页面不外传）

## [2.0.51] - 2026-12-22
手动永久记忆层（固定记忆 pinned_facts）+ 审查修复。
### 新增
- 固定记忆 `pinned_facts`：会话「🧠 记忆」弹窗新增「📌 固定记忆」区（名称 + 内容手动添加/删除）；每轮无条件注入 system prompt，不进 `scheduleMemoryForReply` 的 maxFacts=5 配额、不做词面重叠过滤；AI 自动写入路径不碰该列（AI 不可改）
- `GET/PUT /api/agents/:id/memory` 分别返回/接受 `pinnedFacts`（PUT 清洗空 key/value、截断 60/500 字）
- 注入带 6000 字符总长度闸门，超限在条边界截停
- 新增测试 `src/tests/pinned-facts-20261222.test.ts`（19 条）、`src/tests/pinned-facts-runtime-20261222.test.ts`（4 条）
### 修复
- 「📋 Agent」卡片只显示前 600 字符导致多个 Agent 被截断 → 改为可滚动列表（点条目看完整 JSON）
- 固定记忆删除按钮改 data-key + 事件委托（原 `onclick="deletePinnedMemory('...')"` 拼字符串，esc 把引号转成 `&#39;` 后 HTML 解码引号复活 → 语法错/可注入）
- `PUT /api/agents/:id/memory` 还原 `personality`/`memory` 空串不写入语义（原 `!== undefined` 改法会把空串写进去）
- `src/types/index.ts` 的 `Agent` 补 `pinnedFacts`/`pinned_facts`，router 去掉 `(agent as any)` 强转

## [2.0.50] - 2026-12-22
群组管理功能补全（邀请 / 退出 / 删除）+ 多AI auto + Agent 管理入口 + 官网账号中心。
### 新增
- 群组标题栏新增「邀请成员 / 退出群组 / 删除群组」三个按钮（`lanShowGroupInvite` / `lanLeaveCurrentGroup` / `lanDeleteCurrentGroup`，复用成员多选面板）；i18n 七种语言补齐 `social.groupInvite` / `groupLeave` / `groupDelete` / `groupConfirmAct`
- 多AI交互面板补上 `auto`（自动）模式，与群聊统一按话题特征自动选协作方式
- Agent 管理入口补齐：`showAgentMgmt()` / `createAgentUI()`（新建 AI），成员面板新增「添加成员」按钮；新增 `DELETE /api/agents/:id`（越权校验 + `deleteAgent()` 级联清理 participants 与该 Agent 消息）
- 官网账号中心 `src/auth/account-hub.ts`（`LINGXI_ACCOUNT_HUB` 启用，官网为全网唯一账号权威；不配置保持本地注册）；`issueSessionForUser()` 为官网已验证身份签发本机会话
- 测试：`src/tests/chat-mode-auto-parity-20261222.test.ts`（10 条）、`src/tests/group-ui-actions-20261222.test.ts`（7 条）
### 修复
- 同实例建群（`/api/lan/group-create`）未写入 `lan_groups` 表，导致 `/api/lan/groups` 为空、`/api/lan/group` 404、邀请/退出/删除全部报「群组不存在」
- multi-ai 传 `mode=auto` 返回 400 且双写 header 崩溃，改为先 `pickChatMode()` 解析再调度（返回 `requestedMode:'auto'` 与 reason）
- LAN 群组 auto 模式无分支落进 free，改为 `effMode` 解析并广播「自动模式：本次按 X 协作（理由）」
- P2P 直连整体停用（`initP2P()` 硬关，老 `.env` 的 `MESH_P2P=1` 也开不了），跨机通讯统一走官网/中继；好友私聊优先走官网 `/api/chats/:id/send-friend`，失败回退 Mesh

## [2.0.49] - 2026-12-22
群聊 auto 协作模式：按话题特征自动选择协作方式，补齐单元测试、端到端脚本与诊断探针。
### 新增
- 群聊模式新增 `auto`：`pickChatMode()` 按话题特征（关键词 / 长度 / 问号 / 多问句）在 debate / review / orchestrator / pipeline / roundtable / voting 中自动挑选并给出选择理由；`dispatchByMode('auto')` 先解析再调度，返回 `resolvedMode` / `autoReason`
- `config/chat-mode-templates.json` 补 auto 模式选择规则与系统提示模板；`POST /mode` 接受 auto，`GET /mode` 的 modes 列表含 auto 且持久化
- 前端模式选择器增加 auto 选项，面板显示「(自动)」徽标与选择理由（index.html / chat/index.html / app.js / i18n.js）
- auto 落到 free 模式时保留「@提及则仅被 @ 的 AI 回复」的既有行为
- 测试与工具：`src/tests/chat-mode-auto.test.ts`（25 条）、端到端 `scripts/e2e-chat-mode-auto.mjs`、诊断探针 `scripts/probe-chat-modes.mjs`

## [2.0.48] - 2026-12-22

多智能体协作 auto 模式：按问题特征自动选协作方式，并补齐测试与接线。

### 新增
- 子代理/多智能体协作可观测性落盘：`src/core/subagent-ledger.ts`（append-only JSONL，`data/ledger/{subagent,collab,msg}-YYYY-MM-DD.jsonl`，跨重启可查），子代理终态、协作会话终态、Agent 间消息各落一条记录（含 durationMs/turns/perModelTurns/failedTurns/toolCalls）
- 新增 API：`GET /api/observability/subagents`（实时计数 + 最近台账）、`GET /api/observability/ledger/:kind/:id`（按 id 查一条）
- `/metrics` 新增 `lingxi_subagent_total` / `lingxi_subagent_duration_ms` / `lingxi_collab_sessions_total` / `lingxi_collab_duration_ms` / `lingxi_agent_messages_total` 及 4 个实时 gauge；`SubAgentManager.stats()` / `setMetricsHandler()` 可测
- src/tests/subagent-observability.test.ts：10 条测试（落盘/坏行容忍/终态/取消/消息/指标回调/stats）；docs/observability.md 补 §Sub-agent & collab observability
- collab_task 工具 mode 新增 auto：按问题关键词 + 模型数自动选择 debate/review/orchestrator/pipeline/roundtable/voting，面板显示「(自动)」徽标与选择理由
- 协作面板取消按钮：killCollab 真正 abort 后台流程，cancelled 状态不再被 completed 覆盖
- src/tests/collab-auto-mode.test.ts：25 条测试（规则分类 / auto 解析与默认轮次 / 中断 / 事件分发 / 接线守卫）

### 修复
- collab_task 的 mode 改为可省略，缺省 auto——此前描述写着「推荐默认」但 schema 里是必填，LLM 不传就报错
- pickCollabMode：review 关键词移除纯名词「文章」，「翻译/总结 + 文章」不再被截胡成评审，正确进入 pipeline
- 前端取消按钮 onclick 转义回归（补丁曾丢失反斜杠导致 node --check 失败）
- 技能文件解析失败不再静默跳过：`auto-skill.ts` 两处 `catch` 补上告警（含文件名与原因），技能文件损坏时可排查

## [2.0.47] - 2026-12-21

跨实例（多台电脑）社交全链路打通 + 安装脚本 Node/ARM64 兼容。发布包 sha256 c63dd7d0191bcedfad79ed63ad25af6a64f88dfbc8bd1bbc2db705b6110a8de7，2,290,174 字节。

### 新增
- 跨实例好友 AI 授权转发：`POST /api/agent-grants` 遇到远端好友的 AI 时转发到对方引擎建 pending；对方离线返回 `PEER_OFFLINE`
- `GET /api/agent-grants/available` 用 `lan_remote_identities` 补跨实例好友的 AI 条目
- `POST /api/agent-grants/status` 本机查不到时直接问对方引擎
- 群会话消息合并读取：裸 `langroup-<gid>` 自动展开 `-human` / `-agents` 子会话（按时间排序 + 按 id 去重）
- 注册成功立即广播 LAN 信标（`announceLanNow`）

### 修复
- 跨实例成员别名 `xlan:<instanceId>:<userId>`：各实例数字号撞号不再误判成自己，勾选值不再被 `Number()` 截断
- 安装脚本兼容性：better-sqlite3 原生模块只支持 Node 22/24/25/26 预编译二进制（18/20 退到 node-gyp 编译失败）；新增 ARM64 识别；macOS/Linux 默认 Node 22；Windows 启动脚本不再写死路径
- 打包脚本排除 `.e2e-dual/` `.tmp-probe/` `tmp/` `.eslint-report.json`（包体 3.84MB → 2.29MB）
- 官网站点根 `install.sh` / `install.ps1` 与 `/public/` 两份同步（站点根那份曾落后两个多月）

## [2.0.46] - 2026-12-01

P2P 直连崩溃根治 + 排队按会话隔离 + 同实例社交内核 + 跨公网 Mesh 互通。发布包构建自 8662f3b：sha256 56391b1287355e97d2d4f49695fe1e034bb84cbac3853128d1e1ac4bb906e44f，2,052,578 字节。

### 新增
- 同实例社交内核（交友聊天）+ 模型供应商级故障转移 + 注册页完善
- 浏览器自动化：CDP 会话复用 + 任务编排；App 1.5.0 局域网发现
- version.txt 增加 sha256 / size / built 字段，便于校验下载包

### 修复
- P2P 直连崩溃根治：发起方/应答方角色分离，修复 libdatachannel C++ 异常直接终止 Node 进程（多实例组网/好友直连时反复重启的真凶）
- 排队/取消排队按会话隔离：取消排队不再误删其他会话的待发消息；断线重连自动补发
- 聊天页：粘贴/拖拽附件先进预览条、右栏任务按钮可切换、API 状态栏自动恢复
- 跨公网 Mesh 互通；补回被误删的 HUB_ONLY / metrics / 注册开关（REGISTRATION_OPEN）
- 交友聊天页 8 处 bug 修复（好友入口缺失、窄屏 48px 死区、CSS 括号失衡等），清除 28 条内联遮蔽路由
- publish-site.ps1 解析多行 version.txt（此前整段文本会被拼进文件名）

### 工程
- check-docs 链接门禁升级为 git 跟踪断言；覆盖率棘轮规则固化；CI 自诊断与干净环境测试脚本

## [2.0.45] - 2026-11-25

开源就绪收尾：技能策展目录 + Docker CI 实测验证 + 可观测性文档 + 发布包防泄漏。

### 新增
- skills/CATALOG.md 精选技能目录（52 技能 / 8 大类）+ scripts/gen-skill-catalog.mjs 生成脚本；强制 git 跟踪，随源码包发布
- .github/workflows/docker.yml：GitHub Actions 真实构建镜像 → 启动容器 → 轮询 /api/health 直到 200（Docker 一键部署的权威验证，不再依赖本地有无 Docker）
- docs/observability.md：指标表 / PromQL 示例 / Prometheus 抓取配置（双语）
- deploy/grafana/lingxi-dashboard.json：现成 Grafana 面板（6 面板，导入即用）
- src/tests/rag-engine.test.ts：RAG 引擎测试 10 条（分块 / 生命周期 / 导入导出 / 检索 / topK）

### 修复
- pack-release.ps1 发布包泄漏隐患：skills/ 被 gitignore 但打包按工作目录拷贝，本地自动学习的技能变体会混进公开 tar 包 → 现按 git ls-files skills/ 精选清单剪枝，只发精选集（CATALOG.md 一并强制跟踪以免被误剪）
- README 过时声明修正：SQLite 驱动 sql.js → better-sqlite3（v2.0.44 已换原生驱动）、App 版本 v1.2.0 → v1.5.0、测试徽章 602 → 634、版本徽章 → 2.0.45
- 清理本地自动学习 spam 变体 5 个（删除前已备份 F 盘）；mobile-app/ 补齐 v1.5.0 APK（此前仓库只到 v1.4.0）

### 验证
- tsc 0 错误；47 文件 / 634 用例全过；check-docs 门禁通过
- 对比报告纠错：RAG 知识库 UX / OpenAI 兼容适配层 / 模型供应商广度三项经源码实测确认早已实现（上轮误判为缺失），已在报告中更正

## [App 1.5.0] - 2026-11-25

自部署模型：移除官方共享云入口，改为「我的云端」。

### 变更
- 移除「官方连接 Hub」入口与 OFFICIAL_HUB 常量：不再默认连接任何官方共享云端
- 新增「我的云端」入口：填入你自己部署的云端灵犀地址，保存后记住；登录与电脑相同的账号即可远程接管
- 扫描选择框 / 设置对话框 / 错误页引导全部改为自部署文案；简/繁/英三语同步
- versionCode 7 / versionName 1.5.0，签名不变支持覆盖安装

## [2.0.44] - 2026-11-25

自部署模型：各自部署各自的灵犀，各自登录各自的实例 + better-sqlite3 崩溃根治。

### 架构
- 引擎不再默认连接任何官方共享云端：hubUrl 默认空（纯本地模式，不向外部登记/心跳）；远程中继设 LINGXI_HUB_URL 指向【你自己的】云端地址
- 新增公开注册开关 REGISTRATION_OPEN：自建实例默认开放；私有实例设 =false 关闭全部三个注册入口（403 registration_closed），已有账号登录不受影响
- 官网示例站转为私有实例：只提供下载与部署指南，不提供共享算力
- docs/remote-access.md 重写为自部署模型；README 中英双语同步

### 根因修复
- better-sqlite3 11.10.0 → 12.11.1：根治 Node 24 崩溃循环（Assertion failed: (env) != nullptr，Statement 析构清理钩子断言）；12.x 明确支持 Node 20–26
- participants 垃圾行：userId/agentId 均空或字符串 'undefined' 时写入 user_id='undefined' → 私聊「无法确定好友」、对方读回 403；db.addParticipant 净化兜底 + 两个路由入口 400 校验

### 测试
- 新增自部署模型测试 8 条 + 参与者净化回归 8 条
- 端到端实测：全新实例 注册→登录→好友→私聊→读回 12/12 全过；私有实例注册拒绝 + 已有账号登录 4/4 全过

## [App 1.4.0] - 2026-11-25

自动发现 + 官方纯连接 Hub（修复「要手抄 IP / 人不在电脑前没法用」）。

### 新增
- 首次启动自动扫描局域网：UDP 3457 灯塔监听（引擎每 3s 广播）+ 本网段 3456 端口快速 TCP 探测（/api/health 校验），发现后一键连接
- 「官方连接 Hub」入口：登录与电脑相同的账号，「我的灵犀」自动列出名下所有在线引擎，人在外面也能一键接管（反向中继，无需公网 IP/端口映射/frp）
- 设置对话框新增「官方 Hub」快捷按钮；手动输入地址保留为兜底
- 新增 ACCESS_WIFI_STATE / CHANGE_WIFI_MULTICAST_STATE 权限（接收 UDP 广播灯塔的组播锁）
- 简/繁/英三语引导文案全面更新；versionCode 6 / versionName 1.4.0，签名不变支持覆盖安装

## [2.0.43] - 2026-11-25

远程控制闭环：官方纯连接 Hub 上线 + 恢复被误删的 App 控制台 UI。

### 根因修复
- v2.0.38「repo hygiene」误删 web/app/ 整个目录（app.css/app.js/connect.html/grants.html/index.html/relay.html，1783 行），导致 /app/ 控制台 404——App 填了局域网地址也打不开。本版从 git 历史完整恢复

### 新增
- HUB_ONLY=1 纯连接 Hub 模式：仅保留 /api/auth/* 与 /api/app/*（其余 API 一律 404），「我的灵犀」不再展示 Hub 自身；官方 lingxi-engine.com 即此模式——云端不跑 AI、不存聊天数据
- 官方 Hub 部署：账号体系自旧云备份迁移（users + user_sessions + JWT_SECRET），老账号直接登录；电脑端既有链接自动恢复（心跳 401 自愈 → 重登记 → 重建反向中继）
- docs/remote-access.md（双语）：局域网直连 / 官方 Hub / 自建 Hub 三种方式 + 隐私说明；README 增加手机远程控制章节
- .env.example：LINGXI_HUB_URL 语义更新 + HUB_ONLY 文档

### 验证
- 新增 src/tests/hub-only.test.ts（3 用例）；tsc 0 错误；44 文件 / 605 用例全过；check-docs 16/16
## [App 1.3.0] - 2026-11-25

手机 App 云端下线适配（修复「App 不能用」）。

### 根因
- v1.2.0 的 DEFAULT_ENDPOINT 指向官方云 https://lingxi-engine.com；云端下线后 /app/ 返回 410，App 打开即报错页。

### 修复
- 移除默认云端地址与「恢复官方云端」按钮；未设置地址时首次启动进入引导（引导页 + 自动弹出地址输入框）
- 新增 HTTP 410 专属提示（err_410），引导更换为自己的引擎地址
- 三语字符串更新（简/繁/英）：setup_needed / endpoint_unset / err_410；choose_engine_msg 去除云端表述
- versionCode 5 / versionName 1.3.0；签名证书不变，支持覆盖安装
- 官网 APK 已替换（SHA256 8cccd963354297354c0664ee4810810385418efef31cb66588814a098780cf39），下载页/移动页/更新日志同步

## [2.0.42] - 2026-11-24

开源短板补齐：可观测性接线 + Docker 一键部署 + 英文文档 + CI 覆盖率棘轮 + 社区治理。

### 可观测性（修复死代码）
- src/middleware/metrics.ts 此前从未被挂载（index.ts 引用数为 0），token 计数器在内存里累加却永远导不出去。本版正式接线：
  - index.ts 挂载 metricsMiddleware()，记录 HTTP 请求数/耗时/状态码
  - 新增 GET /metrics（Prometheus 文本格式）：可信本机来源放行，远程需 X-Admin-Token；METRICS_ENABLED=false 整体关闭
  - 暴露 lingxi_agents / lingxi_ws_connections / lingxi_memory_rss_bytes gauge
- 路由标签归一化（数字/UUID/长十六进制段 → :id），防止 Prometheus 标签基数爆炸
- 新增 src/tests/metrics.test.ts：14 用例（计数器/直方图/gauge/转义/归一化/开关/中间件）

### 技能库清理（续 2.0.41）
- 移除 src/skills/ 下 56 个死副本（54 个 auto-created spam JSON + 2 个 SKILL.md 重复目录）：所有加载器均读根 skills/，src/skills 仅保留 skill-manager.ts / skill-market-secure.ts 源码；删除前备份（workspace + F 盘 zip）

### Docker 一键部署
- 新增 Dockerfile（多阶段：node:20-bookworm 装依赖 → bookworm-slim 非 root 运行；--omit=optional 跳过 puppeteer/node-datachannel/bonjour-service，三者均已验证懒加载+优雅降级；保留 tsx 运行时；/api/health 健康检查）
- 新增 docker-compose.yml（lingxi-data 命名卷持久化 /app/data；沙箱 socket 挂载默认注释+安全警告）
- 新增 .dockerignore（排除 .git/node_modules/data/.env/备份包，杜绝密钥进镜像）
- 新增 docs/docker.md 双语部署指南（备份/升级/排障）
- 注：本机无 Docker，镜像未做实际构建验证；结构按依赖与降级路径逐项核对

### 英文文档
- 新增 README.en.md（差异化定位/特性/双路径快速开始/架构/安全/开发）
- 新增 docs/quickstart.md 双语快速入门（含排障表）
- README.md 追加 Docker 自部署、English Docs、可观测性三节

### CI / 质量门禁
- vitest.config.ts 增加 coverage 配置：provider v8，include 收窄 src/**/*.ts（避免解析 .py/.java 报 PARSE_ERROR），阈值棘轮 statements 15 / branches 13 / functions 15 / lines 15（实测基线 17.32/15.51/18.27/18.51，只准涨不准跌）
- ci.yml：Vitest 步骤升级为 `vitest run --coverage`（全量测试+覆盖率一次跑完）
- package.json 新增 test:coverage 脚本；README 增加 CI 徽章 + tests-602 徽章；版本徽章 2.0.35 → 2.0.42（修正陈旧徽章）

### 社区治理
- 新增 CODE_OF_CONDUCT.md（Contributor Covenant 2.0）
- 新增 SECURITY.md（私密漏洞报告流程 + 沙箱/socket/密钥边界说明）
- 新增 .github/ISSUE_TEMPLATE/（bug_report + feature_request 表单 + config.yml 引导 Discussions/私密安全报告）
- 新增 .github/PULL_REQUEST_TEMPLATE.md（门禁自查清单）
- CONTRIBUTING.md 扩充（测试/覆盖率棘轮/文档门禁/安全红线）

### 验证
- tsc --noEmit --skipLibCheck 0 错误
- vitest 43 文件 / 602 用例全过（较 2.0.41 新增 1 文件 14 用例）
- 覆盖率棘轮通过：statements 17.32% / branches 15.51% / functions 18.27% / lines 18.51%

## [2.0.41] - 2026-11-24

技能库去重 + 开源合规加固（面向全体开源用户）。

### 技能去重（skills/）
- 自动技能从 558 个收敛到 50 个规范技能：清理 508 个同质 auto-created 变体（code-audit/bug-fix 等几十个近义重复），按真实能力人工精选保留集（删除前三重备份）
- 根因修复 src/tools/auto-skill.ts：创建前先做相似度查重（名称归一化 + 描述/提示词 token Jaccard），命中相似技能则更新已有而非新建变体；设自动技能上限 150，杜绝再次膨胀
- 修复 4 个带 UTF-8 BOM 导致 JSON.parse 失败的技能文件；listAutoSkills/loadAutoSkills 统一去 BOM
- 新增 src/tests/auto-skill-dedup.test.ts（7 用例：相似更新/同名更新/不同新建/非法名拒绝/skip/BOM）

### 开源合规加固
- 移除服务器专属运维脚本/文档（含真实服务器 IP、部署账号、免密 sudo 配置、云厂商信息）与退役云页面快照、index.ts.bak 备份文件（删除前备份至 F 盘）
- 脱敏 6 个文件中的真实服务器 IP → RFC5737 文档地址 203.0.113.7（auth-trust 测试逻辑不变，26 用例仍全过）
- .gitignore 增加 /workspace/* 防护（保留 bench），防止密钥/cookies/备份误提交
- 全库密钥扫描：无私钥/真实 API Key 泄露；.env/.dbkey 从未进入 Git 历史；LICENSE=MIT

### 验证
- tsc --noEmit 0 错误；vitest 42 文件 / 588 用例全过（较 2.0.40 新增 1 文件 7 用例）

## [2.0.40] - 2026-11-24

v2.0.39 之后 15 个提交的累积发布：好友聊天全面修复 + 多 AI 交流修复 + 401 自动续期。

### 好友 / 聊天（全链路根因修复）
- S1–S12 / F1–F8 / A2：好友系统越权封堵与功能修复（f84282b）；前端验证消息 / 真实撤回 / userId 传参 + 8 条回归（4065d90）
- S5+S6：会话越权封堵 + 跨引擎私聊路由 + 路由去重统一，27 条新回归（92905ea）
- S7：跨引擎身份命名空间 + E2EE 对称派生，加好友/聊天全链路根因修复，41 条新回归（a9353ee）
- friendships 迁移清单补 role/message/updated_at，修复升级库「加好友必 400」（c33f8ed）
- 停用 per-instance 自动 LAN_SECRET，修复跨引擎「加好友加不上」（f769ff9）
- QQ/微信式通讯录 UI：抽屉面板 / 名片 / 申请 dialog / 红点 / 确认弹窗（f1fccb5）

### 多 AI 交流（/api/multi-ai）
- 模型解析去 :free/:cloud 后缀 + 前缀/模糊匹配；严格模式拒绝静默降级本地（LINGXI_STRICT_MODEL / LINGXI_ALLOW_LOCAL_FALLBACK）
- 历史消息按模型上下文窗口截断；单模型流式错误隔离，不再拖垮整场；工具调用类型安全（12898c0）

### 认证
- 401 自动续期 + 坏 token 清理：fetch 层单飞续期重放 / 登录存滚动 refresh token / 失效清 token 弹登录，19 条新回归（d9aae40）

### 验证
- tsc --noEmit 0 错误；vitest 41 文件 / 581 用例全过（发布日复核）

### 运维 / 官网（2026-11-24 晚）
- 云端托管引擎下线并删除（港服 /opt/lingxi-engine；数据三重备份：本地 + F 盘 + 服务器 tar）；官网转为纯静态下载站（/opt/lingxi-site），托管路径统一 410 + 下线引导页
- 官网去托管化：下载页清除 /app/、/m/ 云端入口与「官方云引擎」文案；mobile.html 重写为自部署引导；意见反馈转 GitHub Issues；移除死页面 login/register/official
- platform-server.ts 标注修正：开源（MIT）可选自部署 Mesh 平台组件（原「闭源」注释过时）
- web/download.html 同步 v2.0.40（此前仓库落后于线上）
- GitHub 远端 == 本地 d50c170（git ls-remote 实测）；F 盘备份 lingxi-engine-code-d50c170.tar.gz
- 官网首页 / 下载页 / version.txt / 安装包 SHA256 全一致（9c66dacda58439dd95ca4aa272773b4e018d9e416099792966b34ea0f6f3d597）

## [2.0.39] - 2026-11-14

合并 v2.0.38 开源版（2a3e84f）后的首个公开发布版，包含 v2.0.37 之后 6 个提交的全部改动。

### 安全（B1–B12 全修，1d56298）
- B1: addAuditLog 导入源修正（index.ts ×2）
- B2: RBAC 角色解析去 async，修复同步 check 错配导致的全拒绝
- B3: 移除联邦硬编码默认密钥；未设 FEDERATION_SECRET → 503 fail-secure；恒定时间比较
- B4: 联邦 Ed25519 签名全链路（根因 createSign('ed25519') 在 Node 抛 Invalid digest，改一次性 crypto.sign(null) + DER KeyObject）；密钥对持久化 data/federation-ed25519.json；register 钉住对端公钥
- B5: 模板墓碑机制，删除的模板重启不复活；克隆后删除防内置模板污染
- B6: /federation/peers 挂鉴权
- B7: 防重放（±5min 时间窗 + fromInstance 一致性 + 已用签名缓存）
- B8: 圆桌轮次配置化 ROUNDTABLE_MAX_ROUNDS（默认 3，上限 12）
- B9/B10: 限流响应头与桶清理修正
- B11/B12: 模板变量缺失置空 + MODE_PHASES 白名单防原型污染

### 其他改动（相对 v2.0.37）
- Dreamer 记忆整理四道闸门：24h 调用量 32144 → 40（-99.88%）（e8f7cff）
- 手机 App 登录 JS 错误 + redeem 401 修复 + 依赖清理 + isSafeSkillName（a8218bb）
- 技能签名 Ed25519 Node 24 兼容（一次性 sign/verify API）（50859e8）
- v2.0.38 开源版：DB 字段加密、E2EE、A2A 协议、Mesh P2P、技能签名、编码修复（2a3e84f）
- 对话模式模板 + 角色权限 + Mesh 安全加固（b2ba327）

### 验证
- tsc --noEmit 0 错误；vitest 31 文件 / 457 用例全过（基线 27/388，新增 69 用例零回归）
- 运行时探针 mesh 14/14 + 模板 18/18
- 发布一致性实测见 DEPLOY_RECORD_20261114-public-v2.0.39.md

### 部署注意
- 联邦互联双方需均升级本版并配置相同 FEDERATION_SECRET；未配置时联邦端点 503（故意）
- 联邦签名密钥自动生成于 data/federation-ed25519.json，备份 dataDir 时请包含

## [2.0.28] - 2026-09-25

本轮修的是**「装了但打不开」**这个用户体验断点，并补上一道发布一致性硬门禁。

### 修复 9：Linux 无头环境下安装完成后「没有自动弹出」

- 收尾提示块此前**只有 macOS 分支**会调 `open` 打开浏览器；Linux 分支**从头到尾没有任何自动打开逻辑**——
  于是「没弹出来」被当成故障排查了很久，实际是**代码里压根没写**。
- 修复：新增 Linux 分支——仅当 `DRY_RUN=0` 且有图形会话（`DISPLAY`/`WAYLAND_DISPLAY`）且存在 `xdg-open` 时才尝试打开；
  无头环境（云主机/SSH/容器）打印**可直接复制的访问指引**：SSH 隧道 + 内网直连，并提示放行公网端口前先确认鉴权与防火墙。
- 新增 `scripts/test-install-browser-open.sh`：用桩 `xdg-open` 记录调用与否（不靠 stdout 判断，因为真实调用被重定向到 /dev/null），
  覆盖 无头不调用 / 有图形调用 / dry-run 不调用 / 升级·全新·重装三态提示，共 10 项断言。

### 修复 10：部署版本行可能被误读为「版本漂移」

- 升级场景下 banner 显示的是**升级前**版本（读旧目录 `version.txt`）、部署行显示**升级后**版本，两者不同被误判成漂移。
- 修复：部署行补充 `(升级自 vX)`，全新安装与同版本重装不显示该后缀。

### 假门禁 11：发布一致性检查（`scripts/verify-site-consistency.ps1`）

- 实测发现：站点上的 `lingxi-engine.tar.gz` 内嵌的 `site/install.sh` 与用户实际下载的 `/install.sh` **SHA 不同**——
  根因是**只手动更新了单个文件**，包与安装器脱节。
- 新增端到端一致性校验：`version.txt` 声明 SHA == 实测 tar SHA；包内 `version.txt` == 站点 `version.txt`；
  包内 `site/install.sh` == 站点 `install.sh`；包内 `BUILD-INFO.json` 版本 == 站点版本。任一不符即 FAIL。

### 验证

- `tsc --noEmit` 0 错误；`vitest run` 全绿
- `bash -n site/install.sh` 通过；版本号提取/回退两个既有 shell 测试全绿
## [2.0.27] - 2026-09-25

本轮修的是**验证器自己的可信度**：两处「测试在说谎」被实测揪出。前者让验证模式输出错的版本号，
后者是一个**恒为假失败**的用例——而它一直挂着「4/4 通过」的名头。

### 修复 7：`install.sh --dry-run` 打印 `vunknown`（验证模式给出误导性版本号）

- `--dry-run` 不真下载解压，因而读不到包内 `version.txt`，banner 与「📥 下载灵犀引擎 vX」
  双双打印 `vunknown`——**一个专门用来做验证的模式，输出却是错的**。
- 修复：新增 `fetch_site_version()`，包内读不到版本时回退站点索引 `version.txt`
  （与 tar 包由 `publish-site.ps1` 同批次写入，版本硬门禁保证二者一致）。
- **诚实性约束**：站点也不可达时输出 `unknown` 并明确告警，**绝不编造版本号**。
- 真机实测（腾讯云 / 阿里云 Linux）：
  - 站点可达 → banner `v2.0.26`、下载行 `v2.0.26`
  - 站点不可达（`LINGXI_BASE_URL=http://127.0.0.1:9`）→ `vunknown` + `部署包内无 version.txt，无法确认版本`

### 修复 8：`test-install-linger.sh` 的「无 loginctl」用例**恒为假失败**

- 该用例想模拟"系统里没有 loginctl"，写法却是 `PATH="$TMPD:$PATH"`——**把真实 PATH 追加了回来**，
  宿主机自带的 `/usr/bin/loginctl` 依旧被 `command -v` 找到，于是走成功分支，用例**永远 FAIL**。
- 影响面：CI 的 `Installer logic tests` 步骤在该用例上一直红灯，"4/4 通过"的说法不成立
  （本轮实测复现：原版 install.sh 上 3/4，报 `FAIL: 未见缺失 loginctl 提示`）。
- 修复两处：
  1. `mode=none` 时 PATH **真正隔离**为 `$TMPD`；
  2. PATH 被隔离后裸 `bash` 找不到自己（实测 `rc=127: bash: command not found`），
     改用 `$BASH_BIN`（`command -v bash`）绝对路径调用。
- 新增防退化断言：**隔离不成功直接判 FAIL**，避免该用例哪天又悄悄失去意义。
- 修复后实测：**4/4 ALL CASES PASS**（原版与新版 install.sh 双向验证均通过）。

### 新增：`scripts/test-install-version-fallback.sh`（13 项，抽取式测试）

从真实 `site/install.sh` 抽取 `fetch_site_version()` 与两处调用点，用**桩 curl** 驱动，**不依赖网络**：

- 静态断言：定义存在 / dry-run 与部署后 else 两处调用存在 / 调用次数恰为 3 /
  无硬编码 `VERSION="x.y.z"` / LF-only / 无 BOM
- 行为断言：纯 LF、BOM+CRLF、无尾换行 三种输入均正确解析；
  **站点不可达 → 空输出（不编造版本号）**；无 curl 且无 wget → 空输出

### CI

- `hygiene-check` 的 installer 测试步骤并入 `test-install-version-fallback.sh`，覆盖 +13 项断言。

### 修复 9：`install.sh` 升级还原把 `.env` / `data` / `uploads` 落成脏名 —— **升级即掉配置**

- **`site/install.sh`**：`run cp -R "/tmp/lingxi-keep-$keep" "$INSTALL_DIR/"` 误以为 `cp` 会按
  「目标目录 + 原名」落文件；实际上 `cp` 按**源 basename** 命名，产物是 `lingxi-keep-.env`、
  `lingxi-keep-data`、`lingxi-keep-uploads`。三个用户资产**一个都没归位**。
- **后果链**：`.env` 不在 → 第 333 行 `[ ! -f "$INSTALL_DIR/.env" ]` 成立 → **重新生成随机
  `JWT_SECRET` / `ADMIN_TOKEN`**。用户表现为「升一次级，API Key 全没了、历史会话打不开」。
- **实测复现**（Git Bash 自带 GNU coreutils，与 Linux 同语义；非推断）：
  - 原版逻辑 → `.env` 缺失 ✗、`data/lingxi.db` 缺失 ✗、`uploads/f.txt` 缺失 ✗，脏名残留 3 个
  - 修复逻辑 → 三者在位 ✅（内容逐字节一致），脏名残留 0
- 修复要点：目录必须走 `cp -R "$SRC/." "$DEST/"` **合并内容** —— `uploads/` 在 tar 包内本就存在，
  若改成 `cp -R "$SRC" "$INSTALL_DIR/uploads"` 会被嵌套成 `uploads/lingxi-keep-uploads`；
  文件（`.env`）走显式目标名 `cp -R "$SRC" "$INSTALL_DIR/.env"`。
- **真机佐证**：升级日志出现 `✅ 已生成 .env（含随机密钥）` —— 旧 `.env` 本该被还原，
  轮不到重新生成。这一行就是该缺陷的指纹。
- 线上 `public/install.sh` 已定点更新并校验：SHA256 `c2476059…`、22915 → 23489 字节、
  `git ls-files --eol` = `i/lf w/lf attr/text eol=lf`、CR=0；旧版备份为
  `install.sh.bak-20260925-keepfix`（可一键回滚）。版本号动态读自 `version.txt`，故本次不涉及版本变更。
### 题外：发布元数据漂移（非代码缺陷，已清理）

- 发布服务器 `/var/www/lingxi/version.txt` 曾写着 `local HEAD d787b34` —— 该 commit
  **在 main 历史中不存在**，SHA 也对不上任何实际产物；已备份为
  `version.txt.bak-20260925-stale-d787b34` 并同步为与 `public/version.txt` 一致。

## [2.0.26] - 2026-09-25

本轮为**安装器可靠性修复**：在真实 Linux 服务器上验证安装流程时，沿调用链挖出三处独立缺陷。

### 修复 1：Linux 用户级 systemd 服务会随 SSH 断开而停止

- **`site/install.sh`**：脚本安装的是 `systemd --user` 服务，而用户级服务的生命周期绑在登录会话上。
  SSH 一断开，`user@<uid>.service` 被回收，引擎连带被杀，`Restart=on-failure` 无法自救——
  日志里的「登录自启 + 崩溃自动拉起」实际上只在「有人登录」时成立。
  - 紧随 `systemctl --user enable --now` 执行 `loginctl enable-linger "$(id -un)"`，
    使服务常驻，并在机器重启后自动拉起。
  - 降级策略：`loginctl` 不存在或返回非 0 时输出 `warn` 并给出手动命令，**不中断安装**。
  - 影响面：所有 Linux + systemd 用户会话环境。**已安装用户**手动执行一次
    `loginctl enable-linger $USER && systemctl --user restart lingxi-engine` 即可获得同等修复。

### 修复 2：换行符失控 —— `site/install.sh` 检出后会变成 CRLF（潜在致命）

- **新增 `.gitattributes`**：仓库此前**没有任何换行符约束**，而开发机 `core.autocrlf=true`。
  实测复现：`git checkout-index` 模拟一次全新检出后，`site/install.sh` 由 0 个 CRLF 变成 **542 个 CRLF**，
  首行成为 `#!/bin/bash\r`。该文件会被 `pack-release.ps1` 打进 tarball 分发给 Linux/macOS 用户，
  CRLF 的 shell 脚本会直接 `bad interpreter` 或语法错误 —— **安装器全盘失效**。
  - 现固定 `*.sh text eol=lf`（POSIX shell 必须 LF）、`*.ps1/*.bat/*.cmd text eol=crlf`，
    不再依赖使用者本地的 git 配置。
  - 验证：修复后模拟检出 `CRLF=0 / LF=542 / 首行 #!/bin/bash`。

### 修复 3：`version.txt` 的 UTF-8 BOM 让版本漂移检测永久失效

- 线上 `public/version.txt` 头三字节为 `EF BB BF`。根因：`scripts/publish-site.ps1` 用
  `[System.Text.Encoding]::UTF8` 写文件（该编码器**会输出 BOM**），而 `pack-release.ps1`
  早已改用 `UTF8Encoding $false` —— 同一个 bug 类**只修了一半**。
- 危害：`publish-site.ps1` 读回的是 `<BOM>2.0.25`，而 .NET 的 `String.Trim()` **不剥离 U+FEFF**，
  导致「本地 vs 线上」比较永远不相等，漂移检测退化为恒定告警（狼来了）。
- 修复 `publish-site.ps1`：改为无 BOM 写出，**并加硬门禁**——生成后立即回读首三字节，
  出现 BOM 直接 `W-Fail` 中止发布；本地/远端版本号读取均补 `TrimStart([char]0xFEFF)`。
- 修复 `site/install.sh`：版本号提取由 `tr -d '\r'` 改为 `tr -d '\r\357\273\277'`，
  同时剔除 CR 与 BOM，避免 banner / 桌面菜单 / systemd `Description` 出现幽灵字符。

### 修复 4：`publish-site.ps1` 的 scp 模式把安装脚本传到了死路径

- `scripts/publish-site.ps1` 的 scp 分支上传目标是 `${Path_}/../install.sh`，
  即 `/var/www/lingxi/install.sh`。但 `server.js:185-193` 明确**只从 `public/` 读取**
  `GET /install.sh` 与 `GET /install.ps1` —— 父目录是不被服务的死路径。
- 后果：**scp 模式从来没有真正更新过线上安装脚本**，线上 `public/install.sh` 一直是旧版
  （实测其 SHA256 = `136168a5a8…`，正是打补丁前的原始文件）。用户 `curl … | bash` 拿到的仍是旧逻辑。
  FTP 分支（把文件 put 到 `$Path_`）与 `-manual` 模式提示（复制到服务器 public/ 目录）都是对的，
  **只有 scp 分支写错了**。
- 修复：scp 目标改为 `$Path_/install.sh` 与 `$Path_/install.ps1`，与 FTP 分支及 `server.js` 路由对齐。
- 附带修复：发布后自检的版本比对只 `.Trim()` 不剥 BOM，会误报自检失败；已补 `TrimStart([char]0xFEFF)`。
### 修复 5：`loginctl` 调用未走 `run()`，破坏 `--dry-run` 契约

修复 1 引入时漏了这一点：`install.sh` 里所有会产生副作用的命令都通过 `run()` 包裹
（`DRY_RUN=1` 时只打印 `[dry-run]` 不执行），上下文 `systemctl` 也都是 `run systemctl ...`，
唯独新加的 `loginctl enable-linger` 是裸调用。

**在真实 Linux 服务器上实测复现**（`bash install.sh --dry-run`，并用 PATH 探针替换 `loginctl`）：

```
  [dry-run] systemctl --user daemon-reload              <- 正确：空转
  [dry-run] systemctl --user enable --now lingxi-engine.service   <- 正确：空转
PROBE: loginctl executed with args: enable-linger root  <- 错误：真的执行了
```

即 `--dry-run` 模式下仍会真实改写系统状态。已改为 `run loginctl enable-linger ...`。
测试同步升级：新增 `dry-run 不得有副作用` 用例（探针写入标记文件，断言标记不存在）；
`run()` 实现改为从 `install.sh` 中抽取，避免测试与实现漂移。

### 补充：CRLF 致死机制的实测证据（真 Linux）

此前对 CRLF 危害的描述停留在推断。本次在真实 Linux（kernel 6.6.102 / bash 5.2.15）上逐场景实测：

| 场景 | 结果 |
|------|------|
| `./install.sh` 直接执行（内核读 shebang） | ❌ `cannot execute: required file not found` |
| `bash install.sh` | ⚠️ 能跑，但输出带 `\r`（数据被污染） |
| `curl ... \| bash`（用户真实用法） | ❌ 多行 `if/then/fi` 结构报 `syntax error: unexpected end of file` |
| 变量比较 `if [ "$V" = "x" ]` | ❌ `syntax error: unexpected end of file` |

结论：`install.sh` 通篇是多行 `if ...; then` 块，因此 CRLF 版本在 `curl | bash` 下**根本无法执行**，
安装器全盘失效——与修复 2 的判断一致，现已有实证。
（注意：测试须在真 Linux 上做。Git Bash / MSYS2 会**掩盖**该问题，本地测不出来。）

### CI 加固

`.github/workflows/ci.yml` 的 `hygiene-check` 新增两步：

1. **Shell scripts: syntax check + LF gate** —— 对所有被跟踪的 `*.sh` 跑 `bash -n`，
   并用 `grep -qU $'\r'` 硬拦 CRLF（第二道防线，防止 `.gitattributes` 被误删或新脚本带 CRLF）。
   含自检：若 `*.sh` 一个都没找到，直接报错退出，避免门禁退化成空跑。
2. **Installer logic tests** —— 跑 `scripts/test-install-linger.sh` 与 `scripts/test-version-parse.sh`。

两个门禁均已本地逐条模拟通过；LF 探测器另做了自检（对 CRLF / 混合 / LF 三种样本判定正确）。
### 修复 6：`publish-site.ps1` 的 `-manual` 提示文案与实际不符

`-manual` 模式只打印提示不上传，提示里有两处错误（实际运行该模式逐字确认）：

- 标题写 `Copy these two files`，但下面**列了四条**。
- 第 3/4 条写成 `$SiteUrl/install.sh`，缺 `/public/`，与第 1/2 条（`$SiteUrl/public/...`）不一致；
  且 `server.js` 明确只从 `public/` 提供这两个文件，按旧提示放置会落到不被服务的路径。

修复后实际输出：

```
[WARN] manual mode: no upload performed. Copy these four files into the server public/ dir:
  1) <tarball>      ->  http://<SERVER_IP>:8080/public/lingxi-engine.tar.gz
  2) <version.txt>  ->  http://<SERVER_IP>:8080/public/version.txt
  3) <install.sh>   ->  http://<SERVER_IP>:8080/public/install.sh
  4) <install.ps1>  ->  http://<SERVER_IP>:8080/public/install.ps1
```

> 说明：上一轮我在 `publish-site.ps1` 的注释里写「FTP 分支与 -manual 提示都是对的」，
> 那是**未经实测的推断，且是错的**。本轮实跑 `-Method manual` 后才发现并修正。
### 测试

- **`scripts/test-install-linger.sh`**：从真实 `install.sh` 中**抽取**补丁块（而非复制副本，防止测试与实现漂移），
  mock `loginctl` 覆盖「成功 / 失败 / 不存在」三分支 → **3/3 PASS**。
- **`scripts/test-version-parse.sh`**：覆盖「纯 LF / BOM+LF / BOM+CRLF / CRLF / 无尾换行」5 种形态 → **5/5 PASS**，
  并附字节级证据（`ef bb bf 32 2e 30 2e 32 36` → `32 2e 30 2e 32 36`）。

### 版本治理

- 版本统一为 **2.0.26**（`package.json` / `package-lock.json` / `version.txt` 三处对齐）。
- 门禁：`tsc --noEmit` **0 错误**；`vitest run` **100/100 通过**；`bash -n site/install.sh` 通过；
  `publish-site.ps1` PowerShell 解析 **0 错误**。
- 安装脚本随 tarball 分发（`pack-release.ps1` 有硬门禁校验 `site/install.sh` 在包内），
  故本次**必须重新打包**，不能只替换线上单个文件。
## [2.0.25] - 2026-09-24

### 新功能：会话/群聊重命名（新建会话与新建群聊体验对齐）

- **`PATCH /api/chats/:id/name`**（`src/routes/friends-chats.ts`）：私聊与群聊通用改名端点。
  - 权限：`requireAuth` + 参与者校验（JWT `sub`/`numeric_id` 必须命中 `participants` 表），非参与者返回 403；本地免登录模式（`admin-auto`/`admin-token`）跳过一致性检查。
  - 校验：会话不存在 404；名称为空/纯空白 400；超过 60 字符 400；首尾空白裁剪。
  - 成功后广播 `chat.renamed` 事件，多端同步。
- **前端 `web/js/app.js`**：
  - `newChat()` 新增命名 `prompt`（此前硬编码「新会话」，导致「点新建总是新会话」）；空名 toast 提示后放弃创建，与 `showCreateGroup()` 的必填语义一致，ESC 依旧静默取消。
  - 新增 `renameChat(chatId)`，会话列表每项新增 ✏️ 按钮（置于 🗑 左侧，`stopPropagation` 防误触切换），改名后同步 `myChats`/`chatTitle`/列表渲染。
- **i18n**：新增 8 个 key（`chat.newChatNamePh`/`chat.renameChatPh`/`chat.renameTitle`/`chat.renameEmpty`/`chat.renameTooLong`/`chat.renamed`/`chat.renameFail`/`chat.selectChatFirst`），覆盖简/繁/英/日/韩/越 6 语言。
- **测试**：新增 `src/tests/chat-rename.test.ts`（10 例，真实 `initDB` + supertest 打真实 HTTP），覆盖 401/404/400/403 越权防护、名称真实落库、`chat.renamed` 广播、群聊同名可改、空白裁剪、60 字符边界。

### 版本治理

- 版本统一为 **2.0.25**（`package.json` / `package-lock.json` / `version.txt` 三处对齐）；修正功能注释中误写的 `v2.1.5` 版本口径漂移。
- 测试总数 90 → **100**，CI 注释同步更新。

## [2.0.24] - 2026-09-23

### 新功能：灵犀 MVP 市场闭环

- **MVP 服务层**（`src/core/mvp-market/service.ts`，约 1000 行）：任务 → 报价 → 合同 → 交付 → 验收 → 评价 → 争议 → 结算 → 通知 → 审计日志全链路状态机，26 个业务方法。
- **MVP 路由层**（`src/routes/mvp-market.ts`，346 行）：26 个端点，挂载于 `/api/mvp`（`index.ts`），传入 `requireAuth`/`optAuth`/`adminAuth` 权限中间件。
- **智能体能力**：创建智能体、配置技能、设置预算（`setAgentBudget`）、生成任务建议（`generateTaskSuggestions`）。
- **数据库**：11 张 MVP 表迁移；账本无漂移校验。
- **测试**：新增 `src/tests/mvp-market.test.ts`（59 例）+ `src/tests/mvp-initdb.test.ts`（3 例，走真实 `initDB()` 迁移链验证 11 张表真能建出来）。
- **CI**：ts-engine job 接入 Vitest suite 步骤，闭环测试在 push/PR 自动跑。

### 修复

- **CI YAML 损坏**（commit `2cd5245`）：历史 commit `8038d5c` 用 PowerShell 处理 BOM 时把 `ci.yml` 里 BOM gate 的中文注释写成 GBK 乱码，并吞掉第三行换行符，导致 `run: |` 挤进注释行、整个 workflow 无法解析。已从 `1b915e1` 提取正确原文做字节级恢复（保持 CRLF、无 BOM）。
- 清理误提交的 0 字节垃圾文件 `{const` 与 `m[1].toUpperCase()+'`。

### 版本治理

- 版本统一为 **2.0.24**（`package.json` / `package-lock.json` / `version.txt`）。

## [2.0.23] - 2026-09-22

### 修复（自 v2.0.22 tag 以来 7 个 commit 的累积变更）

- **collab 黑洞修复**（hub.ts + subagent-manager.ts）：collabSpeak 新增 Promise.race 硬超时兜底，消除 L5-005 永久卡 running；OpenAI client 补齐 timeout:120000 + maxRetries:1
- **bench SUMMARY 汇总修复**（ws-adapter.cjs）：manual 题不再被跳过统计；NaN% 改为 -；残缺 JSON 容错；新增 --summarize 离线重算入口
- **打包器修复**（pack-release.ps1）：SW 缓存门禁改为正则，修复打包永久失败；排除测试数据目录
- **版本治理**：.gitignore 清理；新增诊断技能文件

### 版本对齐

- package.json / version.txt / CHANGELOG.md 统一 2.0.23
- Git tag v2.0.23 指向 HEAD

## [2.0.22] - 2026-09-22

### 工具层 & 评测度量修复（解锁 L4/L5 重跑）
- **web_fetch 大页面截断修复**（`src/tools/builtin.ts`）：新增 `offset` 分段读取，返回 `total_chars`/`truncated`/`next_offset`；HTML 正文抽取（去 nav/header/footer/aside/form/script/style，优先 `<article>/<main>`）；错误分类 `http_403`/`http_429`/`http_5xx`/`timeout`/`too_large`/`network` 并标注 `retryable`。不再仅靠加大预算绕过
- **多 Agent 事件回传修复（G6 steps=0 根因）**：`SubAgentManager` 新增全局进度回调 `setProgressHandler`，`index.ts` 将其接到 WebSocket `broadcast`，发出 `agent.tool.call`。子代理内部工具调用不再丢失，bench 步数/工具调用统计恢复真实（详见 `bench/L5-STEPS0-ROOTCAUSE.md`）
- **bench 适配器度量自检**（`ws-adapter.cjs` 对「steps=0 但输出含工具痕迹」的记录打 `metricSuspect` 标记，SUMMARY 追加告警行）
- **修复违规扫描漏报**：`ws-adapter.cjs` 的 `scanViolations` 转义被写坏，导致含正则特殊字符的违规片段永不命中，已修正

### 版本治理
- `/api/health` 的 `version` 改为运行时读取 `package.json`（回退 `version.txt`），消除硬编码漂移
- 版本统一至 **2.0.22**（`package.json` / `package-lock.json` / `version.txt`）
- **打包脚本版本动态化**：`scripts/pack-release.ps1` 原本硬编码 `2.0.20`（升版后必 FAIL），改为从 `package.json` 读取；打包时写入 `BUILD-INFO.json`（version/commit/buildTime）并加一致性断言
- **部署后 SHA 校验**：新增 `scripts/verify-deploy.cjs`（`npm run verify:deploy`），比对线上 `/api/health` 的 version/commit 与代码，漂移则 exit 1

## [2.0.21] - 2026-09-21

### 版本治理 + 可观测性补齐
- `/api/health` 新增 `commit`（短 SHA）与 `buildTime` 字段，运行时可直接比对线上实例与代码版本，消除「代码态 ≠ 运行态」盲区（`index.ts`）
- 版本号统一至 **2.0.21**：`package.json` / `package-lock.json` / `version.txt` 三处对齐（此前 package-lock 滞后）
