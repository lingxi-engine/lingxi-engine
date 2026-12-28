# 社交层架构审计报告 — 2026-12-27

> 审计方式：直接阅读 `src/net/lan-transport.ts`、`src/social/same-instance-social.ts`、`index.ts` 社交端点，并执行相关回归测试。
> 结论基于第一手代码与测试结果，非推测。

## 一、总体结论

**安全骨架健康，之前的 fail-open 硬伤已修复并有回归测试兜底。**
**真正的遗留问题在「社交产品设计」而非「安全」：公开部署场景缺少好友/进群的同意门禁，且不存在任何用户级隐私设置。**

## 二、已验证通过的项目

| 检查项 | 证据 | 状态 |
|---|------|---|
| 跨引擎鉴权 fail-closed | `src/net/lan-transport.ts:232-240`：未配置 `LAN_SECRET` 时直接 403 拒绝，仅显式 `LAN_ALLOW_INSECURE=1` 时放行 | ✅ |
| 请求签名与防重放 | `lan-transport.ts:268` HMAC-SHA256，覆盖 `timestamp:nonce:path:body`；时间戳 5 分钟窗口（`:254`）；nonce 一次性校验（`:259`）；`timingSafeTokenEqual` 防时序攻击（`:269`） | ✅ |
| nonce 缓存清理 | `lan-transport.ts:62-63` 按 TTL 清理，无内存无限增长风险 | ✅ |
| 身份来源 | 社交层身份一律由 JWT（`req.user` / `u.sub`）推导；`index.ts` 中不存在 `const me = body.userId` 这类信任客户端自报身份的写法 | ✅ |
| admin-auto 回退身份 | `index.ts:4543` 明确在 auto-admin 回退模式下不把 `admin` 当作 `fromUserId`，已考虑冒用风险 | ✅ |
| 跨实例身份绑定 | 回归测试「`fromInstance` 与鉴权发送方不一致被拒绝」通过；存在公钥交换 pinning | ✅ |
| 回归测试 | `lan-social-gates-20261227` / `lan-social-trust-anchor-20261227` / `lan-social-group-invite-recipient-20261227` / `lan-secret-fix`：**4 文件 42 测试全部通过** | ✅ |

## 三、发现的问题

### 问题 1：同实例好友关系无同意门禁（严重度：中）

- 位置：`index.ts:4631`，`pairAndCreateRoom(..., { autoAccept: true })`
- 行为：A 向 B 发起好友申请，服务端**替 B 直接接受**，B 立即成为 A 的好友并可被 A 私聊。`index.ts:4633` 注释为「通知被加的一方」——B 只被通知，从未被询问。
- 设计意图：`index.ts:4604-4606` 注释说明该路径是为「公开部署、几万用户」设计，`autoAccept` 用于避免「加了没反应」的困惑。
- 影响：在公开站上，任何用户可强行将任意用户设为好友并立即发送私信，构成垃圾信息与骚扰的标准入口。
- 备注：同意流程的管道已经存在（`index.ts:4626` `respondFriendRequest`），仅被 `autoAccept` 绕过。
- 建议：`autoAccept` 改为 `false`，或新增用户级隐私设置「允许陌生人直接添加」（默认关闭），让对方走接受/拒绝流程。

### 问题 2：同实例建群拉人无同意门禁（严重度：中）

- 位置：`index.ts:4768-4800`，`createSameInstanceGroup(...)`
- 行为：群主传入任意数字 ID 列表，服务端直接 `addParticipant` 与 `addLanGroupMember` 将对应用户加入群组，**被拉者既未被询问也未被通知**。
- 影响：公开站上任何用户可将任意用户拽入任意群组，与问题 1 同类，且对被拉者更具侵入性。
- 建议：改为邀请制——建群时仅加入群主，其余成员通过邀请 + 接受流程加入；或至少向被拉者发送入群通知并允许其立即退出。

### 问题 3：不存在任何用户级隐私设置（严重度：中，放大问题 1、2）

- 证据：`index.ts` 中检索 `allowStranger` / `陌生人` / `privacy` / `隐私设置` / `friendRequestMode` / `autoAcceptFriend` 均无结果。
- 影响：用户无法自主关闭陌生人添加或陌生人拉群，问题 1、2 无法由用户侧规避。
- 建议：新增用户隐私设置项，至少包含「允许陌生人添加好友」「允许被拉入群组」两个开关，默认关闭。

### 问题 4：`from` 头不在签名范围内（严重度：低，架构固有局限）

- 位置：`src/net/lan-transport.ts:268`（签名内容）与 `:277`（直接读取 `req.headers[FROM_HEADER]`）
- 说明：签名覆盖 `timestamp:nonce:path:body`，不覆盖 `from` 头。共享密钥模型下，任何持有密钥的对端理论上可自称任意实例 ID。
- 缓解：社交层已通过 `fromInstance` 与鉴权发送方绑定校验（有回归测试）兜住，实际影响低。
- 建议：如后续引入非对称密钥（已有公钥交换基础），可将 `from` 纳入签名或改用每对端独立密钥，彻底消除该局限。

## 四、修复优先级

1. **问题 1 + 问题 2**：改为同意/邀请制（管道已存在，改动集中在 `index.ts` 两处调用）。
2. **问题 3**：新增隐私设置并接入问题 1、2 的判断。
3. **问题 4**：可延后，待非对称密钥体系成熟后处理。

## 五、说明

本次审计的子代理深度逐路由审计未能及时返回结果，以上结论全部基于直接代码阅读与测试执行。如需对 `index.ts` 全部社交路由做逐条审计，可另行安排。

## 六、2026-12-28 修复落地（v2.0.57）

| 审计项 | 落地情况 | 位置 / 标记 |
| --- | --- | --- |
| 问题 1 + 问题 2（同意/邀请制） | 建群只写创建者；未开启「允许被拉群」的成员改落「待接受」邀请，接受后成员表 + participants 双落库（幂等），拒绝不落库；跨实例邀请接收方挂起待确认，接受后才建群 | `index.ts`、`src/net/lan-social.ts`（FIX-20261228-social-consent） |
| 问题 3（隐私设置） | 新表 `user_privacy_settings` + `GET/POST /api/lan/privacy-settings`（`allowStrangerFriend` / `allowGroupPull`），无记录 = 全关（fail-closed） | `src/storage/db.ts`、`index.ts` |
| 问题 4（from 头未签名） | `X-LingXi-From` 纳入 POST/GET 签名载荷，改头冒充其它引擎必验签失败（原计划延后，本轮一并落地） | `src/net/lan-transport.ts`（FIX-20261228-lan-sig-from） |
| 用户级门禁 | 接受/拒绝仅受邀者本人；`ownerInstance` 与鉴权发送方不一致拒绝且不落库；本机无匹配用户明确报错，不兜底 admin | `index.ts` |

回归：`lan-social-group-invite-recipient-20261227.test.ts`（7 条）、`same-instance-group-consent.test.ts`（10 条），并更新 group-ui-actions / lan-secret-fix / same-instance-social。前端：社交面板「待确认邀请」列表 + 多语言文案。

## 七、2026-12-28 第三批：群主身份链（越权根因）

同意制落地后复查发现，**群主身份本身从未被正确建立**，导致上一批加的群主门禁大面积空转。

### 7.1 根因

| 环节 | 修复前 | 后果 |
| --- | --- | --- |
| `createGroup` | 只把创建者写进成员表，`role` 一律 `member`，从不写 `lan_groups.owner_user_id` | 「是否群主」恒判不出来 |
| `deleteGroup` | 门禁写成「`owner_user_id` 非空才校验」，且 `owner_instance` 非本机时整段跳过 | 空串直接放行 → **任何本机登录用户都能删掉别人的群** |
| `setGroupMode` | 依赖同一个恒 false 的群主判定 | 反向失效：真群主被挡在外面 |
| 存量数据 | 老库所有群 `owner_user_id` 为空 | 即便修好判定，历史群仍无群主 |

### 7.2 修复

- **建群即确立群主**：`createGroup` 落库 `owner_user_id`，创建者成员行 `role='owner'`；重复物化不降级群主。
- **失败关闭**：`isGroupOwner` 要求「成员行 `role='owner'` + 实例为本机」；删群/改模式认不出群主一律拒绝，不再因字段为空而放行。
- **跨引擎撞号口子**（本轮新发现，回归测试先红后绿）：`deleteGroup` 的 `owner_user_id` 兜底比对原先只比 `userId`。两台引擎的首个用户都叫 `10001`，于是本机同号用户可直接冒领**远端群主**身份删群。现要求 `owner_instance` 同时等于本机实例才可比对。
- **存量回填**：启动时幂等跑一次 `repairLegacyGroupOwners()`——已标 `owner` 的成员优先，否则取最早入群的本机成员；只补空值，绝不覆盖已有群主；无本机成员的群不动（留给远端群主流程）。

### 7.3 回归

`src/tests/lan-group-owner-identity-20261228.test.ts`（11 条，真实 better-sqlite3 临时库）：

1. 建群落库 `owner_user_id` + 成员 `role='owner'`
2. 非群主删群被拒（无需手工 UPDATE 即生效）
3. 群主本人可删群（对照）
4. 非群主改群模式被拒 / 群主可改
5. 重复物化不降级群主
6. `owner_user_id` 被清空时靠成员表 `role` 兜底，不再 fail-open
7. 存量群回填后门禁生效
8. 回填幂等且绝不覆盖已有群主
9. 成员表 `role='owner'` 优先于 `joined_at` 顺序
10. 无本机成员的群不动
11. 远端群主：本机同号用户删群/改模式一律拒绝

### 7.4 验证

- `npx tsc --noEmit`：0 错误
- `npx vitest run`：**110 文件 / 1364 测试全部通过**

## 八、2026-12-28 全量门禁复核（提交前）

本轮「全修」收尾时把 CI 的每一道门禁在本地逐条跑了一遍，结果如下：

| 门禁 | 命令 | 结果 |
| --- | --- | --- |
| TypeScript 类型 | `npx tsc --noEmit` | ✅ 0 错误 |
| ESLint（仅 error） | `npx eslint . --quiet` | ✅ 0 error |
| ESLint warning 棘轮 | `node scripts/eslint-warning-ratchet.mjs` | ✅ 3127 条 ≤ 基线（any 2489 / console 460 / import 92 / require-await 71 / unused 15） |
| API 契约（前端调用 vs 后端路由） | `node scripts/api-contract-scan.mjs` | ✅ 无缺失端点 |
| 未接线模块登记册 | `node scripts/audit-unreachable-modules.mjs --fail` | ✅ 5 个故意保留模块均已登记，无「没人管」的死代码 |
| README 一致性 | `npx tsx scripts/check-docs.mts` | ✅ 31 passed / 0 failed |
| 源码目录垃圾文件 | `node scripts/check-junk.cjs` | ✅ src/ 与 web/ 均干净 |
| Vitest 全量 + 覆盖率棘轮 | `npx vitest run --coverage` | ✅ **110 文件 / 1364 测试全过**，0 失败；覆盖率 31.24 / 27.68 / 32.67 / 33.02（阈值 15 / 13 / 15 / 15） |
| 单体行数棘轮 | `.github/workflows/ci.yml` | ⚠️ 见下 |

### 8.1 单体行数棘轮：一次性重钉（按门禁自身规则）

本轮安全加固代码落在三个单体里，相对 HEAD 净增 `index.ts` +120 / `web/js/app.js` +51 / `src/storage/db.ts` +81。
且 cap 5351 在 HEAD（`index.ts` 5429）时就已被上一轮提交超出——该 job 自那时起一直是红的。
现按门禁自己的「ONE-TIME RE-BASELINE（须书面说明）」规则重钉到当前实测值：

| 文件 | 旧 cap | HEAD 实测 | 本轮实测 = 新 cap |
| --- | --- | --- | --- |
| `index.ts` | 5351 | 5429 | **5549** |
| `web/js/app.js` | 5778 | 5778 | **5829** |
| `src/storage/db.ts` | 2189 | 2189 | **2270** |

任何进一步增长仍然红灯。重构计划不变，并新增一项：把 `index.ts` 里重复出现两处的「落待接受群邀请 + broadcast」逻辑抽到 `src/social/group-invites.ts` 去重。
