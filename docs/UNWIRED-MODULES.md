# 未接线模块登记册（NOT-WIRED）

> 登记日期：2026-12-09
> 判定标准：`scripts/audit-unreachable-modules.mjs` 从生产入口（单一真源 `scripts/entry-points.mjs`）做 import 图可达性分析判不可达；归档前**再**在 `src` / `index.ts` / `mobile` / `web` 范围内 `git grep`（按导出名 + 路径名）确认零生产引用。
> 「行数」列是登记时的快照（脚本不校验行数），以实际文件为准。
> 这些模块**不是死代码**：各自有独有的功能设计，但生产链路没有任何 import。**不要误以为它们已生效，也不要在未评估前直接删除。**

## 一览

| 模块 | 行数（登记时） | 主要导出 | 生产引用 | 非生产引用 |
|---|---:|---|---|---|
| `src/core/rbac.ts` | 198 | `CHAT_ACTIONS` / `FRIENDSHIP_ACTIONS` / `checkChatPermission` / `checkFriendshipPermission` / `requireChatPermission` / `requireFriendshipPermission` / `getUserChatRole` / `getUserFriendshipRole` | **0** | `src/tests/rbac.test.ts`（206 行，**全仓唯一引用者**） |
| `src/core/team-manager.ts` | 251 | `TeamManager` | **0** | `bench/tier1-contract.mts:159`（仅字符串清单条目） |
| `src/auth/platform-bind.ts` | 137 | `ensurePlatformId` / `loginPlatform` / `registerPlatform` / `getPlatformConfig` | **0** | `src/routes/profile.ts:18`（仅注释提及） |
| `src/core/onboarding.ts` | 188 | `runOnboarding` / `createOnboardingRoutes` | **0** | 无（唯一命中是文件自身） |
| `src/payments/provider.ts` | 99 | `PaymentProvider` / `isPaymentLive` | **0** | `docs/github-archive-strategy-20260927.md`（文档提及） |


## 一、`src/core/rbac.ts` —— 权限模型双轨制（重点）

`core/rbac.ts` 定义了 12 个群聊动作 + 3 个好友动作的角色要求，但生产代码**从不调用它**：

- `index.ts` 对 `src/server/rbac.ts` 只是副作用导入（`import './src/server/rbac.js'`），`rbac()` / `getParticipantRole` 在 `index.ts` 内零调用；
- 实际权限判断全部内联在 `src/routes/friends-chats.ts`，且策略比 `core/rbac.ts` **更宽松**。

| 动作 | `core/rbac.ts` 要求 | 现役 `friends-chats.ts` 实际 |
|---|---|---|
| 改群模式 `chat.change_mode` | admin+ | 任意参与者或平台 admin（598–617） |
| 移除成员 `chat.kick` | admin+ | owner / admin（490–511） |
| 删除会话 `chat.delete` | owner | 参与者或 owner（532–536） |
| 好友动作 `friend.*` | 有 `FRIENDSHIP_ACTIONS` + `getUserFriendshipRole` | 无集中实现，仅零散 403 |

`CHANGELOG.md:192` 记录「B2: RBAC 角色解析去 async，修复同步 check 错配导致的全拒绝」，与该文件 `getUserChatRole` 的「B2 修复」注释吻合 —— 说明它曾被修复但最终未接线。

**接线前必须评估**：直接启用会收紧现有权限（例如普通成员将无法修改群模式），属于行为变更，需要产品确认与回归测试。

## 二、`src/auth/platform-bind.ts` —— 功能已被现役代码部分替代

`src/routes/profile.ts:18` 的注释写「云平台地址（与前端 PLATFORM_URL、auth/platform-bind.ts 保持一致）」，但并未 import 它。`profile.ts` 自行实现了云平台账号逻辑：

- `isPlatformUserId()`（ouid-N 格式识别，第 22 行）
- 云平台账号自动建档（首次访问用 token 回云平台拉资料写入本地 users 表）

结论：`platform-bind.ts` 属于「有现役替代品的平行副本」候选，但替代是否**完整覆盖** `loginPlatform` / `registerPlatform` 尚未核实，归档前需逐函数比对。

## 三、测试与守卫的「虚高」问题

以下机制会让未接线代码在 CI / bench 中显示为「通过」，从而掩盖其未接线状态：

1. **`src/tests/rbac.test.ts`（206 行）** 是 `core/rbac.ts` 的全仓唯一引用者。1080 个全绿测试中包含它的单元测试，但**测试全绿 ≠ 权限体系已生效** —— 生产链路没有任何调用。
2. **`bench/tier1-contract.mts` 的 `modules.presence` 套件**（第 31–52 行）只检查 `fs.existsSync()` + `size > 1024`，即判定「长程子系统存在」。`team-manager.ts`（252 行、零引用）因此在 bench 中「通过」。该套件不解析 import 图，无法区分「存在」与「已接线」。

改进方向：守卫应解析生产代码的 import 图（从 `index.ts` 出发做可达性分析），而非文本扫描文件存在性。

## 四、已归档（同类问题的终态）

| 原路径 | 行数 | 归档位置 | 归档理由 |
|---|---:|---|---|
| `src/tools/n64.ts` | 49 | `archives/deadcode-20261209/tools-n64.ts` | 纯类型定义、零引用、无重复定义；文件自述为「types.ts - 工具调用系统的类型定义」，文件名与内容完全不符 |
| `src/core/plugin-manager.ts` | 274 | `archives/deadcode-20261209/core-plugin-manager.ts` | 现役为 `src/plugins/plugin-manager.ts` |
| `src/core/search-providers.ts` | 360 | `archives/deadcode-20261209/core-search-providers.ts` | 现役为 `src/tools/search-providers.ts` |
| `src/core/sandbox.ts` | 153 | `archives/deadcode-20261209/core-sandbox.ts` | 现役为 `src/core/docker-sandbox.ts` |
| `src/core/types.ts` | 163 | `archives/deadcode-20261209/core-types.ts` | 现役为 `src/types/index.ts` |
| `src/core/index.ts` | 12 | `archives/deadcode-20261209/core-index.ts` | 文件自述「旧版主入口 — 已废弃」 |

## 五、目标闭环自治执行引擎 v2.0（4 个模块，✅ 已于 2026-12-21 接线）

`goal-executor.ts` 及其三个依赖（`TaskStore` / `Watchdog` / `ContextRoller`）已于 2026-12-21 接进生产：

- `index.ts` import `GoalExecutor` / `Watchdog` / `TaskStore` / `ContextRoller`；
  `ensureGoalExecutorInited()` 注入 `router` + `broadcast`，并启动看门狗（心跳超时 → 从 checkpoint 断点续跑）。
- `GoalTracker.onGoalStarted`：`GOAL_EXECUTOR_V2=1` 时走 v2 闭环引擎（监督循环 + 验收裁判），
  否则保留 v1 单次注入行为（可回滚）。
- API：`POST /api/goals/:id/exec`（手动启动）、`GET /api/goals/:id/exec`（状态）、
  `POST /api/goals/:id/stop`（停止）、`POST /api/goals/resume-all`（批量断点续跑）。
- 顺带修复：`project_goals` 表此前缺 `exec_status/exec_round/exec_progress/exec_log` 四列
  （`initGoalTrackerTable` 只建旧列），GoalExecutor 一读就报 `no such column`。
  现在建表已带列，老库走 `PRAGMA table_info` + `ALTER TABLE` 自动补列。

> 历史记录（2026-12-09 ~ 12-21）：这 4 个模块此前带 `NOT-WIRED` 标记、零引用；
> 旧审计脚本只认 `import '../src/'` 形式的入口，且不知道 `src/platform-server.ts`、
> `src/mobile/index.ts` 等是独立进程入口，导致「未接线」判定一度失真，
> 2026-12-11 由 `audit-unreachable-modules.mjs` 补齐。
> 接线后 `audit:unreachable` 已不再把它们列为未接线模块。

## 五又半、mid-turn steering（`src/core/steer.ts`，✅ 已于 2026-12-21 接线）

`SteerManager` 已接进生产：

- 全局单例 `steerManager`（`src/core/steer.ts` 导出）；
- 写入口：WS 指令 `{ type: 'steer', chatId, steerType, message }`、HTTP `POST /api/chats/:id/steer`；
- 读入口：`src/tools/executor.ts` 的 `runToolsLoop` 每轮开头 `drain()` 一次
  （redirect/supplement → 渲染成 user 消息注入上下文；cancel → 立刻收尾）；
- 顺带新增 `drain()`（一次取走全部）和 `steerCommandsToUserMessage()` 渲染函数；
- `GET /api/chats/:id/steer` 查看待处理指令。

## 六、维护约定

1. 接线任一模块后，**必须**从本表移除并补充接线位置（文件 + 行号）。
2. 新增零引用模块时，用 `npm run audit:unreachable` 复核后登记到本表。CI 以 `--fail` 模式运行同一脚本：**未接线且未登记 = 红灯**。
3. 归档（移入 `archives/deadcode-YYYYMMDD/`）前必须三重验证：不可达判定 + 导出名全仓零引用 + 精确 import 路径零引用（**注意范围要包含 `src/tests/` 与 `bench/`**）。
4. 新增**独立进程入口**（如 `src/platform-server.ts`、`src/cli/chat.ts` 这类不被 `index.ts` import、自己起服务的文件）时，必须登记到 `scripts/entry-points.mjs`，否则会被可达性分析误判为「未接线」。
