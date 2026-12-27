# 社交模块架构审计报告（修订版）

日期：2026-12-27 · 范围：好友 / 群聊 / 跨实例（LAN + Mesh 中继）/ AI 调用授权
状态：本报告所列修复均在**本地工作区，尚未 commit/push**（HEAD `e4dd879` 不含这些修复）。

## 一、总体结论
架构**整体健康、分层自洽**，未发现结构性缺陷。访问控制分两层：
1. **会话操作层**（删除会话、改协作模式、改名、读/踢成员）：统一「参与者成员校验 + 管理员/本地豁免」（friends-chats.ts chatAccess / S4）。
2. **AI 调用层**（让某 AI 在会话里回复/被拉入群）：统一走 `canUseAgent`（本机）/ `canUseAgentRemote`（跨实例），默认拒绝、显式同意。

enforcement 点覆盖完整：ws-handler runResponses 逐个鉴权、friends-chats 加成员路由预检、agent-grants /check /check-batch 前端预检、会话模式/改名/删除成员校验。
判定顺序：系统身份豁免 → 主人本人 → 显式授权(未过期+scope) → 好友 friend 级授权 → 默认拒绝。远程判定失败回退本机，远程 AI 本机查无 → 拒绝（fail-closed）。

## 二、已修复（本地工作区，待提交）
1. **P0 空身份 fail-open**：`canUseAgent`/`canUseAgentRemote` 原 `if (!granteeId || BYPASS...)` 无条件放行 → 改为空身份显式拒绝 `no_identity`，且不得借 already_participant 旁路。新增 6 条回归测试。
2. **grantCovers fail-closed**：group/friend/task scope 缺对应上下文一律不覆盖；friend 授权仅在与 owner 的 1:1 场景生效（必须显式 peerUserId === owner）。堵「无 chatId/peerUserId 即放行」的跨群越权。
3. **already_participant 旁路加固**：远程 owner 的 AI 还要求 owner 本人也在群参与者中，堵「陌生人 inviteToGroup 把别人 AI 拉进群 → 永久白嫖」；本机/共享 Agent 保持历史行为。新增 3 条回归测试。
4. **/available ?userId= 枚举**：userId 绑定 JWT 持有者，查他人 → 403（本机免登录豁免）。
5. **身份只认 JWT**：/status、/check-tool、POST /api/agent-grants 三处去掉 `body.userId/granteeId` 回退。
6. **撤销授权踢出收紧**：仅「owner 主动撤销 accepted 授权 + 该 (agent,chat) 无其它 accepted 授权 + owner 不在群」才踢 AI，修复误踢/连带作废。
7. **LAN 物化守卫**：远端群邀请仅当邀请方实例上的邀请人是本机用户好友时才物化本机成员；已知远端实例但认不出邀请人 / 判定异常 → fail-closed。堵「远程建群 → 本机自动物化 → peer agent-invoke 绕过授权」。

## 三、对上一版（14:12）不准确描述的更正
上一版声称已落地「远程实例公钥必须与本地信任记录一致（不再 TOFU）」与「远程群消息发送者必须是该群已登记参与者（senderId ∈ participants）」——**当前代码中均未实现**：
- `handleKeyExchange`（src/net/lan-social.ts:1176）无条件 `setPeerPublicKey` 覆盖，无 pinning；
- `handleGroupMessage`（:1208）无 sender ∈ participants 校验；
- 上一版引用的 `src/core/lan-social.ts` 路径已不存在，实际文件为 `src/net/lan-social.ts`。

**实际存在的保护**（已核实）：
- `verifyLanRequest`（lan-transport.ts:224）：LAN_SECRET HMAC + 时间戳 ±5min + nonce 防重放；未配置 LAN_SECRET 默认 fail-closed（仅显式 `LAN_ALLOW_INSECURE=1` 放行）。
- `mesh-security.verifyMeshSignature`：未知实例/公钥不可用 → 403；ed25519 验签 + ±5min 时间窗 + fromInstance 一致性 + 已用签名缓存。
- Mesh 中继群 RPC 门禁（index.ts:4140-4155）：group-message / group-mode / group-member-added / group-invite-accepted / agent-invoke / group-deleted / group-member-left 七条路径必须由该群成员实例发起（`isMeshPeerAllowed`）。
- peer agent-invoke 来源 IP 校验 fail-closed（v5-P0-B，lan-social.ts:1601）。
- 本轮新增的 LAN 物化好友守卫（见二.7）。

## 四、剩余缺口（建议项，本轮未改）
1. **公钥交换无 pinning**：持共享 LAN_SECRET 的恶意邻居（或恶意注册 mesh 实例经 relay）可覆盖已登记实例公钥后冒充。建议：已有公钥拒绝覆盖（重新配对需显式确认）；relay 路径校验 `body.fromInstance` 与 `_meshFromInstance` 映射一致。风险中低（需先持有共享密钥/平台注册身份）。
2. **LAN 直连群消息无用户级成员校验**：依赖实例级 HMAC 信任；relay 路径已有实例级门禁。建议补 sender ∈ participants（用户级）。
3. **P2 观察项**：主人本人跳过自设 scope 限制——runResponses 已要求发送者是会话参与者，不构成跨用户越权，属设计取舍，保留现状仅记录。

## 五、验证（2026-12-27 实测）
- `npx tsc --noEmit`：**0 错误**。
- `npx vitest run`：**105 个测试文件 / 1309 个测试全部通过，0 失败**（5.87s）。日志：`workspace/full-verify-20261227.log`。
- 含新增 agent-grants-empty-identity（6 条）、agent-grants-already-participant（3 条）回归；社交核心（lan-social、relay-trust-guard、same-instance-friend-request-e2e、search-messages-authz 等）零回归。

## 六、发布阻断项
修复未提交 → GitHub HEAD、官网 build（2026-12-26T14:50:54Z）、v2.0.56 安装包（12-25 构建）**均不含这些修复**。自部署 v2.0.56 用户暴露于 P0 空身份放行、grantCovers 跨群越权、撤销误踢、枚举与 body 身份回退、LAN 强拉进群。官网自身因 HUB_ONLY=1 屏蔽 grants 路由（404）不受直接影响。
**必须**：commit → push → 发 v2.0.57 → 重建下载包 → 重部署官网。
