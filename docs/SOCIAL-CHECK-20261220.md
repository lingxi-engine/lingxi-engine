# 社交功能现状核对（2026-12-20 实测）

环境：本机主引擎 http://127.0.0.1:3456 ，version 2.0.46 / commit a84fe76 / 105 agents / db ok
官网 www.lingxi-engine.com：域名当前解析不到（不可访问），且官网按 `HUB_ONLY=1` 部署，社交 API 在官网模式下直接 404。
本核查脚本：
- `scripts/probe-social-routes.mjs`  只读路由探针（17 项）
- `scripts/probe-live.mjs health`    扫本机还开着哪些实例（旧 probe-ports.mjs 保留为别名壳）
- `scripts/kill-test-instances.mjs`  清理残留测试实例（保留 3456）
- `scripts/e2e-dual-instance.mjs`    双实例跨机全链路（自起自停）
- `scripts/e2e-friend-ai-grant.mjs`  同实例「好友 AI 授权」全链路

---

## 一、结论表

| 功能 | 同实例（同一台引擎） | 跨实例（两台电脑/两台引擎） | 官网 |
|---|---|---|---|
| 注册 / 登录 | ✅ 实测通过 | ✅ 各实例独立注册，实测通过 | ❓ 域名不可访问，无法验证 |
| 加好友 | ✅ 通过 | ✅ 通过（LAN 发现 + 好友申请/接受） | ❌ 404（HUB_ONLY） |
| 私聊 | ✅ 通过 | ✅ 通过（/api/lan/peer/private-message） | ❌ 404 |
| 建群 + 群聊 | ✅ 通过 | ✅ 通过（group-invite / group-message） | ❌ 404 |
| 群里用对方 AI | ✅ 通过（授权后可用） | ✅ 通过（peer agent-invoke） | ❌ 404 |
| **好友私聊里申请用对方 AI（agent-grants）** | ✅ 通过（13/13） | ❌ **未打通：404「该 AI 不存在」** | ❌ 404 |

## 二、实测数据

### 1) 主引擎路由探针（17 项，16 通 1 缺）
- 账号 4/4、好友 3/3、建群 2/2、跨实例 2/2、好友智能体 3/3 全通
- 唯一 "缺" 的 `/api/chats/:id` 是探针用了不存在的 id，正常返回 `{"code":"not_found"}`，不算问题

### 2) 双实例跨机全链路（`e2e-dual-instance.mjs`）PASS 25 / FAIL 0
覆盖：两实例互发现（LAN 邻居互通）→ A 向 B 发好友申请 → B 接受 → 双向好友列表 → 跨实例私聊 →
跨实例建群（成员含远端好友）→ B 收群邀请并接受 → 群里跨实例消息同步 → 触发群智能体
唯一不是 PASS 的一步：
```
INFO 跨实例申请使用好友AI: {"status":404,"json":{"error":"该 AI 不存在"}}
```

### 3) 同实例好友 AI 授权（`e2e-friend-ai-grant.mjs`）13 通过 / 0 失败
加好友 → 未授权时拉好友 AI 被拒（default-deny 生效）→ 申请 → 对方收件箱 → 批准 →
授权后可拉入群 → 群里 @ 好友 AI 得到真实回复 + WS 实时推送。

## 三、唯一已知缺口：agent-grants 只认本机数据库

`src/routes/agent-grants.ts`
- `POST /api/agent-grants`（第 539 行）：`getAgent(agentId)` 只查本机 `agents` 表 →
  跨实例好友的 agentId（如 `agent-10001-9cf715`）在本机不存在 → **404「该 AI 不存在」**
- `GET /api/agent-grants/available`（第 436-441 行）：按 `friendships` 里的 friendId 查本机
  `users` / `agents`，跨实例 friendId 形如 `xlan:<instanceId>:<numericId>`，本机查不到 → 好友被静默跳过
- 结果：跨实例好友的 AI 授权在 UI 上大概率"看得见好友、看不到他的 AI"

对照：跨实例**群**里用对方 AI 走的是另一条通道 `src/net/lan-social.ts:1452`
（`/api/lan/peer/agent-invoke`，远端引擎自己跑自己的 Agent），这条是通的。

修法方向（未改代码）：
1. `POST /api/agent-grants` 识别 `xlan:` 前缀的好友 → 不查本机 agents 表，改为向远端
   `/api/lan/peer/user-lookup` 取对方的 agentId/ownerId，授权记录用 `agent_id + owner_id` 落本机，
   再通过 peer 通道通知对方 owner 审批（对方需要在它本机有一条 grant 记录）。
2. `available` 里对 `xlan:` 好友改为读 `lan peers` 的 users/agents 缓存生成条目。

## 四、本次清理
- 已结束 9 个残留测试实例（端口 3461 3462 3463 3471 3472 3481 3482 3491 3492）
- 清理后本机只剩 3456 主引擎
- `e2e-dual-instance.mjs` 自身有 `SIGINT/SIGTERM/exit → killTree`，3501/3502 跑完自动退出，无残留

---

## 五、第二个缺口（代码复核后发现）：跨实例 peer agent-invoke 只认群成员

复核 `src/net/lan-social.ts:1525 handleAgentInvoke` 后发现，跨实例用对方 AI 不只是授权那一步没打通，第二层也没打通：

- 先校验 agentId 属于被调用方本机 agents，否则返回「该 Agent 不在本实例」；
- 再用 chatId 去掉 langroup- 前缀取群 ID，查不到群直接返回「群组不存在」；
- 再查群成员里有没有这个 agent，没有就返回「该 Agent 不在此群组中」；
- 最后还要来源 IP / mesh 校验（fail-closed，缺来源 IP 直接拒绝）。

也就是说：跨实例的 peer agent-invoke 通道目前只服务群聊，一对一好友私聊里调用对方 AI 没有可用的跨实例调用路径。
所以「跨实例好友私聊里用对方 AI」要补两处，不是一处：

1. 授权层（agent-grants）：xlan 前缀好友走 peer 转发 + 远端审批，见第三节；
2. 调用层（lan-social）：新增好友级 peer 通道（例如 /api/lan/peer/friend-agent-invoke），
   至少校验三件事：owner_id 在本机存在且与 grant 一致；grant 状态 approved 且未撤销；请求方 fromInstance 与 grant 的 grantee 别名一致。
   通过后复用 runLocalAgent 并回传结果。

风险提示：第 2 步等于新开一条跨实例 agent 执行入口，必须默认拒绝 + 白名单式校验，否则相当于把本机 Agent 暴露给同网段任意 peer。

## 六、回归状态（2026-12-20 21:26）

单测复跑（本地 SQLite 真库，非 mock）：

- src/tests/agent-grants.test.ts  9 passed
- src/tests/agent-grants-friend-scope.test.ts  5 passed
- src/tests/friends-chats-s6-unify.test.ts  12 passed
- src/tests/lan-social-xlan.test.ts  22 passed
- 合计 4 文件 / 48 tests 全绿，schema 迁移账本 checksum=198 无漂移

备注：本仓库 vitest 不支持 --reporter=basic（报 Failed to load custom Reporter from basic），用默认 reporter。


---

## 六、补测修订（2026-12-20 21:30，同日追加）

前面「跨实例私聊/群里调用好友 AI 未打通」这个结论**已经失效**，原因与修订如下。

### 1) 根因
A 端调用好友（B 端）的 AI 时，权限闸门 `canUseAgent()` 只查本机 `agents` 表：
`getAgent(agentId)` 查不到就直接返回 `agent_not_found`（文案「该 AI 不存在或已删除」）。
跨实例的授权记录本来就存在 B 端数据库里，A 端没有镜像，所以永远被判死。

### 2) 修复（3 个文件）
- `src/routes/agent-grants.ts`：新增异步函数 `canUseAgentRemote()`。
  本机没有该 AI 时，用 `lan_remote_identities` 找到 AI 主人所在的实例，
  经局域网问对方的 `/api/lan/peer/agent-grant-status`，按 scope / chatId 判断授权是否覆盖当前会话。
  `grantDeniedMessage()` 补了 `remote_offline`、`expired` 两条人话文案。
- `src/routes/friends-chats.ts`：`POST /api/participants` 改成 async，先 `await canUseAgentRemote(...)`，返回 null 才回落到原来的同步 `canUseAgent`。
- `src/core/ws-handler.ts`：`runResponses()` 里的授权闸门同样改为「先问远端、再问本地」。

### 3) 复测结果
- `node scripts/e2e-dual-instance.mjs` → **PASS 33 / FAIL 0**（脚本新增 [6.5] 段）
  关键链路：未授权拉好友 AI 被拒（403，安全策略仍生效）→ A 端 available 拿到好友 AI 的真实 agentId
  → 申请跨实例建单 pending → B 点「同意」→ A 端状态变 accepted
  → **A 把好友的 AI 拉进群成功** → 群里触发话题后 A 收到 B 引擎该 AI 的回复。
- `npx vitest run src/tests/agent-grants.test.ts src/tests/agent-grants-v12.test.ts src/tests/agent-grants-friend-scope.test.ts` → 29 passed（3 文件）
- `npx tsc --noEmit` → 无报错

### 4) 更新后的跨实例结论
| 功能 | 跨实例（两台电脑 / 两个引擎） |
|---|---|
| 加好友 / 私聊 / 建群 / 群聊 | ✅ 通 |
| 群里 @ 对方 AI | ✅ 通 |
| 私聊或群里用好友的 AI（申请→批准→拉进群→驱动回话） | ✅ 通 |

### 5) 没变的部分
- 官网 www.lingxi-engine.com 在本环境仍无法解析，官方部署是 `HUB_ONLY=1`，
  好友 / 聊天 / 建群 / 好友 AI 等社交 API 在官网模式下按设计返回 404 —— 这部分结论不变。
- 跨实例能力依赖两端在同一局域网、且 `LAN_SECRET` 一致。
