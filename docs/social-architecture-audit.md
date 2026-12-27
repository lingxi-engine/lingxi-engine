# 社交模块架构审计报告（修订版 v3）

日期：2026-12-27 · 范围：好友 / 群聊 / 跨实例（LAN + Mesh 中继）/ AI 调用授权
状态：本报告所列修复**已全部本地提交**（第一批 `a4c43f6`、第二批 `33a9011`），完整测试 1332 条全过；推送 GitHub 与发版见第六节。

## 一、总体结论
架构**整体健康、分层自洽**，未发现结构性缺陷。访问控制分两层：
1. **会话操作层**（删除会话、改协作模式、改名、读/踢成员）：统一「参与者成员校验 + 管理员/本地豁免」（friends-chats.ts chatAccess / S4）。
2. **AI 调用层**（让某 AI 在会话里回复/被拉入群）：统一走 `canUseAgent`（本机）/ `canUseAgentRemote`（跨实例），默认拒绝、显式同意。

enforcement 点覆盖完整：ws-handler runResponses 逐个鉴权、friends-chats 加成员路由预检、agent-grants /check /check-batch 前端预检、会话模式/改名/删除成员校验。
判定顺序：系统身份豁免 → 主人本人 → 显式授权(未过期+scope) → 好友 friend 级授权 → 默认拒绝。远程判定失败回退本机，远程 AI 本机查无 → 拒绝（fail-closed）。
跨实例信任锚点（第二批起）：**公钥 pinning + 来源绑定 + 用户级成员校验**，三条缺一即拒绝。

## 二、第一批修复（已提交 `a4c43f6`）
1. **P0 空身份 fail-open**：`canUseAgent`/`canUseAgentRemote` 原 `if (!granteeId || BYPASS...)` 无条件放行 → 改为空身份显式拒绝 `no_identity`，且不得借 already_participant 旁路。新增 6 条回归测试。
2. **grantCovers fail-closed**：group/friend/task scope 缺对应上下文一律不覆盖；friend 授权仅在与 owner 的 1:1 场景生效（必须显式 peerUserId === owner）。堵「无 chatId/peerUserId 即放行」的跨群越权。
3. **already_participant 旁路加固**：远程 owner 的 AI 还要求 owner 本人也在群参与者中，堵「陌生人 inviteToGroup 把别人 AI 拉进群 → 永久白嫖」；本机/共享 Agent 保持历史行为。新增 3 条回归测试。
4. **/available ?userId= 枚举**：userId 绑定 JWT 持有者，查他人 → 403（本机免登录豁免）。
5. **身份只认 JWT**：/status、/check-tool、POST /api/agent-grants 三处去掉 `body.userId/granteeId` 回退。
6. **撤销授权踢出收紧**：仅「owner 主动撤销 accepted 授权 + 该 (agent,chat) 无其它 accepted 授权 + owner 不在群」才踢 AI，修复误踢/连带作废。
7. **LAN 物化守卫**：远端群邀请仅当邀请方实例上的邀请人是本机用户好友时才物化本机成员；已知远端实例但认不出邀请人 / 判定异常 → fail-closed。堵「远程建群 → 本机自动物化 → peer agent-invoke 绕过授权」。

## 三、第二批修复（已提交 `33a9011`，14 项新回归）
针对第一节之外仍存在的跨实例信任缺口，补齐用户级 / 关系级门禁：
1. **公钥交换 pinning + 来源绑定**：`handleKeyExchange` 不再无条件 `setPeerPublicKey` 覆盖；已有公钥拒绝被陌生来源覆盖（重新配对需显式确认）；relay 路径校验 `body.fromInstance` 与服务端映射一致。
2. **群消息成员校验 + chatId 绑定**：`handleGroupMessage` 要求 sender ∈ 该群已登记参与者（用户级，而非仅实例级 HMAC）；chatId 与群绑定，堵跨群串线。
3. **私聊好友校验**：跨实例私聊要求双方为已登记好友关系。
4. **删群群主校验 / 退群成员校验**：仅群主可删群；退群者必须是该群成员。
5. **Mesh 映射固定**：中继实例映射不再可由请求体改写。
6. **通知路由门禁**：通知仅投递到目标用户所在实例。

### 补记：`_meshFromInstance` 来源伪造绕过（随 `33a9011` 一并提交，提交信息未单列）
- **问题**：`_meshFromInstance` 本应只由 Mesh 分发器在服务端写入、用于标识中继来源实例；但 LAN 直连入口 `lanAuthed` 与 Mesh 分发器两处都直接信任了请求体里的同名字段。攻击者只需在直连请求体里塞一个 `_meshFromInstance`（无需 `_fromInstance`），即可让信任判定把请求当成来自可信 mesh 对端，**凭空让本机以为自己是某群群主**，绕过第二批的群主校验。
- **修复**（3 处）：
  1. `src/index.ts` `lanAuthed`：进入即 `delete body._meshFromInstance`，直连请求永远无法携带该字段；
  2. `src/index.ts` Mesh 分发器：转发前同样剥离，保证字段只能由分发器在剥离后重新写入；
  3. `src/net/lan-social.ts` `trustOf`：`_meshFromInstance` 与 `_fromInstance` 同时出现 → 返回 `trust-conflict`（ip 置空），视为异常来源拒绝，而不是二选一放行。
- **回归**：`src/tests/lan-social-trust-anchor-20261227.test.ts` 用例 6b「仅凭 `_meshFromInstance`（无 `_fromInstance`）也不能凭空建『本机为群主』的群」。

## 四、对上一版（14:12）描述的更正（已闭环）
上一版声称已落地「公钥 pinning」与「群消息 sender ∈ participants」——当时**代码中确实未实现**（`handleKeyExchange` 无条件覆盖、`handleGroupMessage` 无成员校验）。该两项已在第二批（第三节 1、2）真正落地并有回归覆盖。上一版引用的 `src/core/lan-social.ts` 路径不存在，实际文件为 `src/net/lan-social.ts`。

**实际存在的保护**（已核实）：
- `verifyLanRequest`（lan-transport.ts）：LAN_SECRET HMAC + 时间戳 ±5min + nonce 防重放；未配置 LAN_SECRET 默认 fail-closed（仅显式 `LAN_ALLOW_INSECURE=1` 放行）。
- `mesh-security.verifyMeshSignature`：未知实例/公钥不可用 → 403；ed25519 验签 + ±5min 时间窗 + fromInstance 一致性 + 已用签名缓存。
- Mesh 中继群 RPC 门禁（index.ts）：group-message / group-mode / group-member-added / group-invite-accepted / agent-invoke / group-deleted / group-member-left 七条路径必须由该群成员实例发起（`isMeshPeerAllowed`）。
- peer agent-invoke 来源 IP 校验 fail-closed（v5-P0-B）。
- LAN 物化好友守卫（第二节 7）。

## 五、剩余观察项（非阻断）
1. **P2 观察项**：主人本人跳过自设 scope 限制——runResponses 已要求发送者是会话参与者，不构成跨用户越权，属设计取舍，保留现状仅记录。
2. **共享 LAN_SECRET 的信任边界**：持共享密钥的邻居仍可发起 LAN 请求；第二批的 pinning + 用户级校验已把危害限制在「无法冒充他人、无法跨群」，但密钥本身的轮换与分发不在本报告范围。

## 六、验证（2026-12-27 实测）
- `npx tsc --noEmit`：**0 错误**。
- `npx vitest run`：**107 个测试文件 / 1332 个测试全部通过，0 失败**。
- 含第一批 agent-grants-empty-identity（6 条）、agent-grants-already-participant（3 条），第二批 14 条，以及 `_meshFromInstance` 回归（6b）；社交核心（lan-social、relay-trust-guard、same-instance-friend-request-e2e、search-messages-authz 等）零回归。

## 七、发布阻断项
修复已全部本地提交（`a4c43f6`、`33a9011`）。GitHub main、官网 build、v2.0.56 安装包**尚未包含这些修复**；自部署 v2.0.56 用户仍暴露于 P0 空身份放行、grantCovers 跨群越权、撤销误踢、枚举与 body 身份回退、LAN 强拉进群、`_meshFromInstance` 来源伪造。
**必须**：push → 发 v2.0.57 → 重建下载包 → 重部署官网。
