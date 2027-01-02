/**
 * 局域网社交中枢 (LAN Social Hub)
 *
 * 把「发现层 + 传输层 + 本地 DB + 消息编排」粘合成完整的局域网社交能力：
 *   1. 按数字 ID 搜索邻居 / 加好友（跨引擎双向同步 friendships + 私聊）
 *   2. 局域网群组：每个群 = 两个确定性聊天
 *        - langroup-{id}-human  成员聊天（纯人类，跨引擎同步落库）
 *        - langroup-{id}-agents 智能体交互（各方灵犀引擎多智能体编排）
 *   3. 群消息在所有成员引擎间复制，保证每台引擎都持有完整历史，
 *      从而任意引擎都能用自己的本地 Agent 读取共享上下文进行回复。
 *
 * 关键不变量：群组两个聊天里的每条消息都会在「每个成员引擎」上各落一份，
 * 且使用同一个 msgId，前端按 msgId 去重。
 */

import { pickChatMode } from '../core/chat-modes.js';
import { findMeshUserByNumericId, getInstanceId, isMeshConnected } from '../core/instance-mesh.js';
import type { MessageRouter } from '../core/router.js';
import { encryptForPeer, decryptFromPeer, getPeerPublicKey, setPeerPublicKey, getIdentityPublicKeyB64, isE2EE } from '../security/e2ee.js';
import { createChat, addParticipant, addMessage, setChatMode, getChatById, listMessages, messageExists, sendFriendRequest, respondFriendRequest, getFriendRequests, listFriends, getFriendshipById, getFriendshipByPair, createLanGroup, getLanGroup, listLanGroups, setLanGroupMode, addLanGroupMember, getLanGroupMembers, upsertLanRemoteIdentity, getLanRemoteIdentity, getLanRemoteIdentityByNumericId, getAgentByUserId, getUser, getUserByNumericId, saveLanGroupInvite, getLanGroupInvite, listLanGroupInvites, updateLanGroupInviteStatus, getDB, deleteFriendshipByPair, deleteLanGroup, removeLanGroupMember, makePrivateChatId, setLanGroupMemberAgentId, setLanGroupOwnerUserId } from '../storage/db.js';
import {
  getLanPeers, getLanPeer, findPeerByNumericId, getLanInstanceId, registerMeshPeer, getMeshPeer, resolveMeshRouteToLanId,
  type LanPeer, type LanUser,
} from './lan-discovery.js';
import { xlanAlias, parseXlanAlias, isXlanAlias, makeCrossEnginePrivateChatId } from './lan-identity.js';
import { sendToPeer } from './lan-transport.js';

/** 社交面板订阅的专用频道（WS chatId） */
export const LAN_SOCIAL_CHANNEL = '__lan_social__';

/** 群组两个人类/智能体聊天 ID 的确定性生成 */
export function humanChatId(groupId: string): string { return `langroup-${groupId}-human`; }
export function agentChatId(groupId: string): string { return `langroup-${groupId}-agents`; }

export interface LanSocialDeps {
  router: MessageRouter;
  manager: any; // AgentManager
  broadcast: (event: any) => void;
  /** 返回本机用户列表（含 numericId / agentId），与发现层灯塔共用 */
  getLocalUsers: () => LanUser[];
}

/** 群成员在编排时的视图 */
interface AgentRosterEntry {
  userId: string;
  numericId?: number;
  displayName: string;
  agentId?: string;
  instanceId: string;
  isLocal: boolean;
}

export class LanSocialHub {
  private router: MessageRouter;
  private manager: any;
  private broadcast: (event: any) => void;
  private getLocalUsers: () => LanUser[];
  /** per-chatId 编排串行锁：同一群的并发话题排队执行，避免回复交错/回读串号 */
  private orchLocks = new Map<string, Promise<void>>();
  /** 离线邻居待补发队列：instanceId -> 待重发的群同步负载（peer 上线后自动补发） */
  private outbox = new Map<string, Array<{ path: string; body: any; ts: number }>>();
  private outboxTimer?: ReturnType<typeof setInterval>;

  constructor(deps: LanSocialDeps) {
    this.router = deps.router;
    this.manager = deps.manager;
    this.broadcast = deps.broadcast;
    this.getLocalUsers = deps.getLocalUsers;
    // P1-6: 启动时从数据库恢复离线队列
    this.loadOutboxFromDB();
    // [安全 2026-12-28 P1] 存量群群主回填（幂等）：老库 owner_user_id 恒空、成员 role 恒 member，
    // 「是否群主」判不出来 → 删群门禁空转、改群模式把真群主也挡在外面。
    this.repairLegacyGroupOwners();
    // 每 10 秒尝试把离线队列补发给已上线的邻居
    this.outboxTimer = setInterval(() => { this.flushOutbox().catch(() => {}); }, 10000);
    if (this.outboxTimer && typeof (this.outboxTimer as unknown as { unref?: unknown }).unref === 'function') (this.outboxTimer as unknown as { unref: () => void }).unref();
  }

  // ════════════════════════════════════════════
  // 基础：本机身份 / 邻居 / 搜索
  // ════════════════════════════════════════════

  /** 本机所有用户（带 agent） */
  localUsers(): LanUser[] {
    return this.getLocalUsers();
  }

  /** 取本机主用户（默认第一个有 numericId 的） */
  primaryLocalUser(): LanUser | undefined {
    const users = this.localUsers();
    return users.find((u) => u.numericId) || users[0];
  }

  /** 在线邻居（含各自用户） */
  peers(): LanPeer[] {
    return getLanPeers();
  }

  /**
   * 按数字 ID 或昵称搜索：先查本机用户，再查在线邻居。
   * 返回可被「加好友/拉群」的目标列表。
   */
  search(q: string): Array<{ numericId: number; displayName: string; userId: string; agentId?: string; instanceId: string; local: boolean }> {
    const kw = String(q || '').trim();
    const results: Array<any> = [];
    const asNum = Number(kw);

    // 本机用户
    for (const u of this.localUsers()) {
      const hit = (kw && u.displayName.toLowerCase().includes(kw.toLowerCase())) ||
        (Number.isFinite(asNum) && u.numericId === asNum);
      // 2026-12-25 修复：本机条目的 instanceId 必须是非空真实实例 ID——
      // LAN_DISCOVERY=off（纯 Mesh 部署，服务器/默认）时 getLanInstanceId() 返回空串，
      // 前端拿它拼别名会得到 `xlan::10001`（非法），且「自己」判定也会失真。
      if (hit) results.push({ numericId: u.numericId, displayName: u.displayName, userId: u.id, agentId: u.agentId, instanceId: getLanInstanceId() || getInstanceId(), local: true });
    }
    // 在线邻居
    for (const peer of getLanPeers()) {
      for (const u of peer.users) {
        const hit = (kw && u.displayName.toLowerCase().includes(kw.toLowerCase())) ||
          (Number.isFinite(asNum) && u.numericId === asNum);
        if (hit) results.push({ numericId: u.numericId, displayName: u.displayName, userId: u.id, agentId: u.agentId, instanceId: peer.instanceId, local: false });
      }
    }
    return results;
  }

  // ════════════════════════════════════════════
  // 好友（跨引擎）
  // ════════════════════════════════════════════

  /**
   * 向某个数字 ID 发起好友请求。
   * @param fromUserId 本机发起用户 id
   * @param toNumericId 目标数字 ID
   */
  async sendFriendRequest(fromUserId: string, toNumericId: number, message: string, toInstanceId?: string): Promise<any> {
    const fromUser = this.localUsers().find((u) => u.id === fromUserId) || this.primaryLocalUser();
    if (!fromUser) throw new Error('本机没有可用用户');
    // 修复（审查）：不能在此处用 fromUser.numericId === toNumericId 直接拒绝——
    // 各引擎 numeric_id 均从 10000 起独立分配，跨引擎同号是常态（两台引擎的首个用户都是 10000），
    // 同号的在线邻居是另一个人，必须允许走 LAN 转发。
    // “不能添加自己”的判定推迟到确认没有同号在线邻居之后。

    // 先检查目标用户是否在本机数据库中（同实例用户互相添加好友）
    const localTarget = getUserByNumericId(toNumericId);
    // S6：显式指定远端实例时（搜索结果带 instanceId），跳过本机同号捷径，直连目标实例，
    // 避免跨引擎 numeric_id 同号把好友请求误发给本机或错误邻居。
    const targetRemoteInstance = !!toInstanceId && toInstanceId !== getLanInstanceId();
    // 本机命中自己时绝不能走本地路径（否则请求被本机吞掉，对方引擎永远收不到），
    // 必须继续走 LAN 把请求转发给邻居引擎。
    if (localTarget && localTarget.id !== fromUser.id && !targetRemoteInstance) {
      // 目标用户在本机，直接创建好友关系，无需 LAN 传输
      const result = sendFriendRequest(fromUser.id, localTarget.id, message);
      if (result.error) return { ok: false, error: result.error };
      // 广播通知目标用户（如果在线）
      this.broadcast({
        type: 'lan.friend.request', chatId: LAN_SOCIAL_CHANNEL,
        from: { userId: fromUser.id, numericId: fromUser.numericId, displayName: fromUser.displayName },
        toUserId: localTarget.id, message: message || '', requestId: result.id,
        timestamp: Date.now(),
      });
      return { ok: true, local: true, ...result };
    }

    // 目标用户不在本机（或本机命中是自己——数字 ID 与邻居冲突），尝试通过 LAN 发现找到对方
    let found = targetRemoteInstance
      ? (() => { const p = getLanPeer(toInstanceId!); return p ? { peer: p, user: p.users.find((u) => u.numericId === toNumericId) || p.users[0] } : undefined; })()
      : findPeerByNumericId(toNumericId);
    if (!found) {
      // P3: LAN 未发现 → 经 Mesh 平台目录跨公网查找（配置 MESH_PLATFORM_URL 后自动兜底）
      const meshUser = await findMeshUserByNumericId(toNumericId);
      if (meshUser) {
        // 2026-11-30 修复：目录里的 lanIp/port 是**对端自己上报的内网地址**，
        // 跨公网/跨网络时本机根本连不上。旧代码把它原样塞进 registerMeshPeer，
        // 于是 sendToPeer 的「纯 Mesh 路由」判定 `(!lanIp || lanIp==='mesh' || !port)` 不成立
        // → 先尝试 HTTP 直连对端内网 IP（必然失败），再兜底 relay，
        // 且部分路径直连失败后直接把错误抛给用户（表现为「邻居 x.x.x.x 直连与 Mesh 兜底均失败」）。
        // 经 Mesh 目录发现的对端一律标记为纯 relay 路由（lanIp='mesh', port=0），
        // 是否同网段由 LAN 发现（findPeerByNumericId）负责，不走这里。
        registerMeshPeer({
          lanInstanceId: meshUser.instanceId,
          meshInstanceId: meshUser.instanceId,
          lanIp: 'mesh',
          port: 0,
          users: [{ id: meshUser.userId, numericId: meshUser.numericId, displayName: meshUser.displayName }],
        });
        const mp = getLanPeer(meshUser.instanceId);
        if (mp) found = { peer: mp, user: { id: meshUser.userId, numericId: meshUser.numericId, displayName: meshUser.displayName } as LanUser };
      }
    }
    if (!found) {
      if (localTarget) {
        // 诊断（2026-12-25）：本机恰好有一个同号用户，但 LAN 与 Mesh 都没找到别的实例上的同号人。
        // 旧报错一律说「不能添加自己」，但跨实例时更常见的是对方不在线/不在同一局域网/未配 Mesh，
        // 用户会误以为是自己点错了。先探测 Mesh 目录是否在线，再决定措辞。
        const meshOnline = !!process.env.MESH_PLATFORM_URL;
        // 2026-12-25 补充：哪怕配了 MESH_PLATFORM_URL，Mesh 也可能此刻没连上（平台重启/网络抖动）。
        // 这时提示「对方离线」会误导，直接说明通道状态更准确。
        const advice = !meshOnline
          ? '对方引擎可能不在同一局域网，或未配置 Mesh 跨公网中继（MESH_PLATFORM_URL）'
          : (!isMeshConnected()
            ? '本机 Mesh 中继当前未连接（稍等几秒重试，或检查 MESH_PLATFORM_URL/MESH_TOKEN）'
            : '对方可能离线或未开启引擎');
        throw new Error(`未找到数字 ID 为 ${toNumericId} 的在线邻居（LAN 与 Mesh 均未发现；本机已有一个同号用户「${localTarget.displayName}」，如果你要加的是另一台引擎上的同号用户：${advice}）。如你确实是在添加自己：不能添加自己为好友`);
      }
      throw new Error(`未找到数字 ID 为 ${toNumericId} 的在线邻居（LAN 与 Mesh 均未发现，请确认对方引擎已启动、在同一局域网，或已配置 MESH_PLATFORM_URL）`);
    }
    const fromInfo = {
      userId: fromUser.id, numericId: fromUser.numericId,
      displayName: fromUser.displayName, agentId: fromUser.agentId,
      // 2026-11-30 修复：LAN_DISCOVERY=off（纯公网/Mesh 部署，服务器常见配置）时
      // getLanInstanceId() 返回空串，导致跨实例好友申请在对端被判「缺少来源用户信息」直接 400。
      // Mesh 实例 ID 始终存在（startInstanceMesh 生成），用它兜底。
      instanceId: getLanInstanceId() || getInstanceId(),
    };

    // S7: 占位行用目标真实别名 xlan:<instance>:<userId>，不再用 remote-{numericId}——
    // 后者在不同引擎同号时互相碰撞，且接受回执无法精确定位；别名全局唯一。
    const targetAlias = xlanAlias(found.peer.instanceId, found.user.id);
    upsertLanRemoteIdentity({
      userId: targetAlias, instanceId: found.peer.instanceId,
      numericId: found.user.numericId, displayName: found.user.displayName, agentId: found.user.agentId,
    });
    // 本地先记一条 pending（ outgoing ）；若已存在 pending/accepted 则短路，避免重复通知对方
    const localPending = sendFriendRequest(fromUser.id, targetAlias, message) as { id?: string; error?: string };
    if (localPending && localPending.error) {
      // 2026-12-18 修复：本地已存在 pending 行时不再直接返回错误。
      // 典型场景：上次发给对方时对方引擎拒收/网络失败，但本地回滚漏删或对方其实没收到 →
      // 用户看到「等待验证」，对方却永远收不到申请，且重试被「好友请求已发送」短路。
      // 只要本地是 pending（未 accepted），就继续把申请发给对方引擎，由对方去重。
      const msg = String(localPending.error || '');
      if (msg.includes('已经是好友') || msg.includes('无法添加')) {
        return { ok: false, error: msg };
      }
      // pending / 其他可重试情况：放行，继续转发给对方引擎
    }

    // 发给对方引擎
    // 修复（审查）：sendToPeer 失败（对方引擎拒绝/网络不通等）时必须回滚本地 pending，
    // 否则残留的 remote-{id} 记录会永久阻塞重试（DB 查重短路为“好友申请已发送”）。
    try {
      const resp = await sendToPeer(found.peer, '/api/lan/peer/friend-request', {
        from: fromInfo,
        toNumericId,
        message,
      });
      // 2026-12-18 修复：对端返回 { error } 时，sendToPeer 可能 resolve 而非 reject，
      // 旧代码直接 spread 后返回 ok:true → 前端显示「等待验证」但对方根本没收到。
      if (resp && (resp as any).error) {
        // 2026-12-18 fix: rollback local outgoing pending when peer returned error
        try { deleteFriendshipByPair(fromUser.id, targetAlias); } catch {}
        return { ok: false, error: String((resp as any).error) };
      }
      return { ok: true, ...resp };
    } catch (e) {
      deleteFriendshipByPair(fromUser.id, targetAlias);
      throw e;
    }
  }

  /** 收到好友请求（对方引擎调用） */
  handleIncomingFriendRequest(body: any): any {
    const { from, toNumericId, message } = body || {};
    if (!from || !from.userId || !from.instanceId) return { error: '缺少来源用户信息' };
    // S7: 同实例回环拒绝（防止经 LAN 中继添加自己）
    if (from.instanceId === getLanInstanceId()) return { error: '不能添加自己为好友' };
    // S7: 远端身份按实例命名空间落库，避免与本机同号用户撞主键/互相覆盖
    // （各引擎 userId 独立分配，两台引擎的首个用户 ID 相同是常态）
    const fromAlias = xlanAlias(from.instanceId, from.userId);
    upsertLanRemoteIdentity({
      userId: fromAlias, instanceId: from.instanceId,
      numericId: from.numericId, displayName: from.displayName, agentId: from.agentId,
    });
    // 找到本机目标用户
    // 2026-12-18 修复：不再静默回退到主用户——数字 ID 对不上时把申请塞给 primaryLocalUser，
    // 会表现为「对方收不到/收到的是别人的申请」。先按 numericId 精确匹配，再按数字字符串兜底，
    // 都找不到就返回明确错误（发送方 sendToPeer 会抛错并回滚本地 pending）。
    const _nid = Number(toNumericId);
    const target = this.localUsers().find((u) => Number(u.numericId) === _nid)
      || this.localUsers().find((u) => String(u.numericId) === String(toNumericId));
    if (!target) return { error: `本机没有数字 ID 为 ${toNumericId} 的用户（请确认对方在本引擎注册且数字 ID 正确）` };
    const result = sendFriendRequest(fromAlias, target.id, message || '');
    // 2026-12-18 修复：对方引擎已收到过同一申请（本地已有 pending 行）时，
    // sendFriendRequest 会返回 error「好友请求已发送，等待对方确认」→ 旧代码原样返回 error →
    // 发送方 sendToPeer 抛错并回滚本地 pending → 发送方界面「等待验证」消失/对方明明有申请。
    // 这里把「已存在 pending」视为幂等成功，直接返回已有 requestId，并重发一次社交面板广播。
    let reqId = (result as any).id as string | undefined;
    const errMsg = String((result as any).error || '');
    if (errMsg) {
      if (errMsg.includes('已经是好友')) return { ok: true, alreadyFriends: true };
      if (errMsg.includes('等待') || errMsg.includes('已发送')) {
        const row = getFriendshipByPair(fromAlias, target.id) as any;
        // 2026-12-18 fix: row may be undefined if the pending row is keyed by numeric/alias variant;
        // fall back to scanning getFriendRequests so the broadcast still carries a valid requestId.
        reqId = (row && row.id) || (() => { try { const fr: any = getFriendRequests(target.id); const hit = [...(fr.incoming||[]), ...(fr.pendingIncoming||[])].find((x) => String(x.from_user_id||x.fromUserId||'') === String(fromAlias)); return hit && (hit.id || hit.requestId); } catch { return undefined; } })();
      } else {
        return { error: errMsg };
      }
    }
    // 通知本机社交面板
    this.broadcast({
      type: 'lan.friend.request', chatId: LAN_SOCIAL_CHANNEL,
      from: { ...from, userId: fromAlias }, toUserId: target.id, message: message || '', requestId: reqId,
      timestamp: Date.now(),
    });
    return { ok: true, requestId: reqId };
  }

  /** 本机用户处理好友请求（accept/reject） */
  async respondFriendRequest(requestId: string, action: 'accept' | 'reject'): Promise<any> {
    const result = respondFriendRequest(requestId, action);
    // db.respondFriendRequest 只返回 {ok,status}（无 error 字段）：原来的 result.error 判定永不触发，
    // DB 未初始化时 ok:false 会被当成成功继续往下走。改为检查 !result.ok（与 routes/friends-chats.ts 一致）。
    if (!result.ok) throw new Error(`respondFriendRequest failed: ${result.status}`);
    if (action !== 'accept') return { ok: true, status: 'denied' };

    // 查出这条申请的双方（直接读 friendship 行）
    const row = this.findFriendshipById(requestId);
    if (!row) return { ok: true, status: 'accepted' };
    const fromUserId = row.from_user_id;   // 发起者
    const toUserId = row.to_user_id;       // 本机用户

    // 先检查发起者是否是本地用户
    const localFrom = getUser(fromUserId);
    if (localFrom) {
      // 本地用户之间的好友申请，直接建私聊
      const chatId = this.ensurePrivateChat(fromUserId, toUserId, localFrom.agent_id);
      this.broadcast({ type: 'lan.friend.accepted', chatId: LAN_SOCIAL_CHANNEL, friendUserId: fromUserId, chatId2: chatId, timestamp: Date.now() });
      return { ok: true, status: 'accepted', chatId, local: true };
    }

    // 远程用户（LAN 邻居）
    // S7: getLanRemoteIdentity 返回 snake_case 数据库行，此前按 camelCase 访问
    // （remote.instanceId / remote.agentId）恒为 undefined → 回执查不到 peer，从未发出。
    const remote = getLanRemoteIdentity(fromUserId) as any;
    if (!remote) return { ok: true, status: 'accepted', note: '远程身份缺失，仅本地生效' };
    const remoteInstanceId = String(remote.instance_id || '');
    const remoteAgentId = remote.agent_id || undefined;

    // S7: 跨引擎私聊用四元组规范 ID（两侧必然一致）；历史 raw-ID 好友行保持旧 ID 向后兼容
    const parsedFrom = parseXlanAlias(fromUserId);
    const chatId = parsedFrom && remoteInstanceId
      ? this.ensurePrivateChat(toUserId, fromUserId, remoteAgentId,
          makeCrossEnginePrivateChatId(getLanInstanceId(), toUserId, remoteInstanceId, parsedFrom.rawUserId))
      : this.ensurePrivateChat(fromUserId, toUserId, remoteAgentId);

    // 回调对方引擎，让对方也建关系 + 私聊
    const toUser = this.localUsers().find((u) => u.id === toUserId);
    const toInfo = {
      userId: toUserId, numericId: toUser?.numericId, displayName: toUser?.displayName || '用户',
      agentId: toUser?.agentId,
      // 2026-11-30 修复：与 friend-request 同源问题——LAN_DISCOVERY=off 时
      // getLanInstanceId() 返回空串，导致对端 isRemoteAccept=false，把跨实例好友
      // 误当本地用户落库（instanceId:'' / numericId 错成对方本机值 / 私聊 ID 退化）。
      // Mesh 实例 ID 始终存在，用它兜底。
      instanceId: getLanInstanceId() || getInstanceId(),
    };
    // S7: to 必须是 camelCase 信息对象（对端解构 to.userId）；
    // 此前直接传 snake_case 数据库行 → 对端 to.userId 恒 undefined，回执处理必失败。
    const toOriginal = parsedFrom
      ? { userId: parsedFrom.rawUserId, instanceId: parsedFrom.instanceId, numericId: remote.numeric_id, displayName: remote.display_name }
      : { userId: String(remote.user_id || fromUserId), instanceId: remoteInstanceId, numericId: remote.numeric_id, displayName: remote.display_name };
    const acceptPayload = { from: toInfo, to: toOriginal, chatId };
    const peer = getLanPeer(remoteInstanceId);
    if (peer) {
      try {
        await sendToPeer(peer, '/api/lan/peer/friend-accept', acceptPayload);
      } catch (e) {
        console.error('[LAN] 回调好友接受失败:', (e as Error).message);
        this.enqueueForPeer(remoteInstanceId, '/api/lan/peer/friend-accept', acceptPayload);
      }
    } else if (remoteInstanceId) {
      // S7: 对方离线时入离线队列待补发，此前回执直接丢失
      this.enqueueForPeer(remoteInstanceId, '/api/lan/peer/friend-accept', acceptPayload);
    }
    this.broadcast({ type: 'lan.friend.accepted', chatId: LAN_SOCIAL_CHANNEL, friendUserId: fromUserId, chatId2: chatId, timestamp: Date.now() });
    return { ok: true, status: 'accepted', chatId };
  }

  /** 对方接受后的回调（对方引擎调用）：本机补建关系 + 私聊 */
  handleFriendAccept(body: any): any {
    const { from, to, chatId } = body || {};
    if (!from || !from.userId || !to || !to.userId) return { error: '缺少信息' };
    // from = 对方（接受者），to = 本机发起者
    // S7: 接受者身份按实例命名空间落库，避免与本机同号用户碰撞；同实例回调保持 raw ID
    const isRemoteAccept = !!from.instanceId && from.instanceId !== getLanInstanceId();
    const fromAlias = isRemoteAccept ? xlanAlias(from.instanceId, String(from.userId)) : String(from.userId);
    if (isRemoteAccept) {
      upsertLanRemoteIdentity({
        userId: fromAlias, instanceId: from.instanceId,
        numericId: from.numericId, displayName: from.displayName, agentId: from.agentId,
      });
    }
    // S7: to.userId 是本机发起者 raw ID；兼容别名形态（指向本实例时剥掉命名空间）
    let localTo = String(to.userId);
    const toParsed = parseXlanAlias(localTo);
    if (toParsed && toParsed.instanceId === getLanInstanceId()) localTo = toParsed.rawUserId;
    // 把之前 pending 的申请置为 accepted
    // 尝试多种方式找到 pending 的好友申请记录（S7 别名行 / 历史 raw ID 行 / remote-% 占位行）
    let row = this.findFriendshipByPair(localTo, fromAlias);
    if (!row && fromAlias !== String(from.userId)) row = this.findFriendshipByPair(localTo, String(from.userId));
    // 2026-12-18 修复：发送方 /api/lan/friend-request 兜底在本机记的 outgoing pending 行是
    // to_user_id = 对方本机 user id（数字 ID 形态），与 fromAlias 对不上 → 这里补一轮
    // 「数字 ID / 别名」匹配，否则接受回执到发送方后找不到 pending 行，会补建一条新行，
    // 旧 pending 行永远卡在「等待验证」。
    if (!row && from.numericId != null) {
      const _cands = [String(from.numericId), String(from.userId)];
      for (const c of _cands) {
        if (c && c !== fromAlias) { row = this.findFriendshipByPair(localTo, c); if (row) break; }
      }
    }
    if (!row && from.numericId != null) {
      try {
        const raw = getDB();
        const stmt = raw.prepare("SELECT * FROM friendships WHERE from_user_id = ? AND to_user_id = ? AND status = 'pending' LIMIT 1");
        stmt.bind([localTo, String(from.numericId)]);
        if (stmt.step()) row = stmt.getAsObject();
        stmt.free();
      } catch { /* 忽略 */ }
    }
    if (!row) {
      // 旧版发请求时用 remote-{numericId} 占位，直接搜 from_user_id + to_user_id LIKE 'remote-%'
      try {
        const raw = getDB();
        const stmt = raw.prepare("SELECT * FROM friendships WHERE from_user_id = ? AND to_user_id LIKE 'remote-%' AND status = 'pending' LIMIT 1");
        stmt.bind([localTo]);
        if (stmt.step()) {
          row = stmt.getAsObject();
        }
        stmt.free();
      } catch { /* 忽略查询错误 */ }
    }
    if (row) {
      // S7: 占位/历史行转正为命名空间别名，保证后续 friends()/私聊路由命中
      if (row.to_user_id !== fromAlias && row.from_user_id === localTo) {
        try { getDB().run('UPDATE friendships SET to_user_id = ? WHERE id = ?', [fromAlias, row.id]); } catch {}
      }
      respondFriendRequest(row.id, 'accept');
    } else {
      // S7: 无 pending 行时补建并立即接受（此前只建 pending 不接受，关系卡在半途）
      const created = sendFriendRequest(localTo, fromAlias, '') as { id?: string; error?: string };
      if (created && created.id) respondFriendRequest(created.id, 'accept');
    }
    // 建私聊：优先用回执携带的规范 ID（双方同一四元组计算）；缺失时本地计算；历史回执保持旧 chatId
    const canonical = isRemoteAccept
      ? makeCrossEnginePrivateChatId(getLanInstanceId(), localTo, from.instanceId, String(from.userId))
      : undefined;
    const finalChatId = chatId || canonical || makePrivateChatId(localTo, fromAlias);
    this.ensurePrivateChat(localTo, fromAlias, from.agentId, finalChatId);
    this.broadcast({ type: 'lan.friend.accepted', chatId: LAN_SOCIAL_CHANNEL, friendUserId: fromAlias, chatId2: finalChatId, timestamp: Date.now() });
    return { ok: true, chatId: finalChatId };
  }

  /** 好友列表（合并本地 friendships 与远程身份解析） */
  friends(userId: string) {
    const friends = listFriends(userId);
    return friends.map((f) => {
      // 先检查是否是本地用户
      const localFriend = getUser(f.friendId);
      if (localFriend) {
        return {
          friendId: f.friendId,
          displayName: localFriend.display_name || f.friendName || f.friendId,
          numericId: localFriend.numeric_id,
          agentId: localFriend.agent_id || f.friendAgentId,
          instanceId: getLanInstanceId(),
          online: localFriend.status === 'online',
          chatId: makePrivateChatId(f.fromUserId, f.toUserId),
          isLocal: true,
        };
      }
      // S7: snake_case 数据库行 + 跨引擎规范私聊 ID（双侧对称）
      const remote = getLanRemoteIdentity(f.friendId) as any;
      const parsed = parseXlanAlias(f.friendId);
      const localSide = String(f.fromUserId) === String(f.friendId) ? String(f.toUserId) : String(f.fromUserId);
      const chatId = parsed && remote?.instance_id
        ? makeCrossEnginePrivateChatId(getLanInstanceId(), localSide, String(remote.instance_id), parsed.rawUserId)
        : makePrivateChatId(f.fromUserId, f.toUserId);
      return {
        friendId: f.friendId,
        displayName: remote?.display_name || f.friendName || f.friendId,
        numericId: remote?.numeric_id,
        agentId: remote?.agent_id || f.friendAgentId,
        instanceId: remote?.instance_id,
        online: remote ? !!getLanPeer(String(remote.instance_id)) : false,
        chatId,
        isLocal: false,
      };
    });
  }

  friendRequests(userId: string) {
    // FIX-ALL(2026-11-04): userId 可能是 numeric_id 字符串，getFriendRequests 内部已做双形态匹配
    const { incoming, outgoing, pendingIncoming } = getFriendRequests(userId);
    // 2026-12-18 修复：本机用户给「跨实例/同站其他用户」发申请时，本机 friendships 里也可能落一条
    // to_user_id = 对方真实本地 user id 的 pending 行（见 index.ts /api/lan/friend-request 兜底记录）。
    // 这种行不会出现在 outgoing（from=本机用户）里，但会出现在 incoming（to=本机用户）里 → 自己收到自己的申请，
    // 前端「新朋友」红点误报。这里按 fromUserId===本机用户 的 incoming 过滤掉。
    const _selfIds = new Set<string>([String(userId)]);
    { const _u = getUser(userId); if (_u) { _selfIds.add(String(_u.id)); if (_u.numeric_id != null) _selfIds.add(String(_u.numeric_id)); } }
    const _selfIncoming = incoming.filter((r) => _selfIds.has(String(r.fromUserId)));
    const _incoming = incoming.filter((r) => !_selfIds.has(String(r.fromUserId)));
    const _outgoing = [...outgoing, ..._selfIncoming];
    const resolve = (uid: string) => {
      const local = this.localUsers().find((u) => u.id === uid || String(u.numericId) === String(uid));
      if (local) return { displayName: local.displayName, numericId: local.numericId };
      const r = (getLanRemoteIdentity(uid)
        || (uid.startsWith('remote-') ? getLanRemoteIdentityByNumericId(parseInt(uid.slice(7), 10)) : undefined)) as any;
      if (r) return { displayName: r.display_name, numericId: r.numeric_id };
      const n = parseInt(String(uid), 10);
      if (!isNaN(n)) {
        const byNid = getUserByNumericId(n);
        if (byNid) return { displayName: byNid.display_name || String(uid), numericId: n };
      }
      return { displayName: uid };
    };
    return {
      incoming: _incoming.map((r) => ({ ...r, fromName: resolve(r.fromUserId).displayName, fromNumericId: resolve(r.fromUserId).numericId })),
      // v2.1.7: 红点专用 —— 只含待处理(pending)申请，历史 accepted/denied 不参与计数
      pendingIncoming: (pendingIncoming || []).filter((r) => !_selfIds.has(String(r.fromUserId))).map((r) => ({ ...r, fromName: resolve(r.fromUserId).displayName, fromNumericId: resolve(r.fromUserId).numericId })),
      // ★ FIX-PENDING-UI(2026-12-17): 只回 toName 时，前端只有内部 userId（u-a/u-b）和数字号，
      // 跨实例申请的 toUserId 是 remote-xxx、同实例是 u-xxx，两侧都对不上 → 永远显示「加好友」。
      // 统一补 toNumericId，前端按数字号即可命中。
      outgoing: _outgoing.map((r) => {
        const to = resolve(r.toUserId);
        return { ...r, toName: to.displayName, toNumericId: to.numericId };
      }),
    };
  }

  // ════════════════════════════════════════════
  // 群组
  // ════════════════════════════════════════════

  /**
   * 创建局域网群组并邀请成员。
   * @param ownerUserId 本机创建者
   * @param name 群名
   * @param memberRefs 成员标识列表：
   *   - number | '数字号'              → 数字 ID（本机优先，其次邻居；与创建者同号时视为创建者本人）
   *   - 'xlan:<instanceId>:<userId>'   → 跨实例别名，按实例精确定位
   *     （各实例数字号/用户号都自 10000 起自增，跨实例必然撞号，远端成员必须用别名）
   */
  async createGroup(ownerUserId: string, name: string, memberRefs: Array<string | number>, chatMode = 'free'): Promise<any> {
    const owner = this.localUsers().find((u) => u.id === ownerUserId) || this.primaryLocalUser();
    if (!owner) throw new Error('本机没有可用用户');
    const selfInstanceId = String(getLanInstanceId());

    const groupId = `lg-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    // [安全 2026-12-28 P1] 建群必须把群主 userId 落库：owner_instance 只能定位「哪台机器」，
    // 多用户实例下分不清是谁建的群，删群/改模式的门禁会静默空转。
    createLanGroup(groupId, name, getLanInstanceId(), chatMode, String(owner.id));

    // 收集成员：创建者 + 各成员标识对应的用户
    // FIX-20261220-group-member-alias:
    //   1) 去重键改成 instanceId+userId —— 跨实例 userId 同样会撞号（各实例首个用户都是 10001），
    //      只按 userId 去重会把远端成员当成本机成员吞掉，建群结果只剩 1 人。
    //   2) 成员标识支持跨实例别名 xlan:<instanceId>:<userId> —— 否则对方数字号与创建者相同时，
    //      会被 "nid === owner.numericId" 直接 continue 掉，对方永远收不到群邀请。
    const members: AgentRosterEntry[] = [];
    const memberKey = (instanceId: string, userId: string) => `${instanceId}|${userId}`;
    const addMember = (u: { id: string; numericId: number; displayName: string; agentId?: string }, instanceId: string, isLocal: boolean) => {
      const key = memberKey(String(instanceId), String(u.id));
      if (members.some((m) => memberKey(String(m.instanceId || ''), String(m.userId)) === key)) return;
      members.push({ userId: u.id, numericId: u.numericId, displayName: u.displayName, agentId: u.agentId, instanceId, isLocal });
    };
    addMember(owner as any, getLanInstanceId(), true);

    const invitedPeers: LanPeer[] = [];
    for (const raw of (memberRefs || [])) {
      const alias = typeof raw === 'string' ? parseXlanAlias(raw) : null;

      // ① 跨实例别名：按 instanceId + 原始 userId 精确定位，绝不与本机同号用户混淆
      if (alias) {
        if (alias.instanceId === selfInstanceId) {
          // 指向本机：创建者自己跳过，其他本机用户按 userId 落成本机成员
          const self = this.localUsers().find((u) => String(u.id) === alias.rawUserId);
          if (self && String(self.id) !== String(owner.id)) addMember(self as any, selfInstanceId, true);
          continue;
        }
        const foundAlias = await this.resolvePeerByAlias(alias.instanceId, alias.rawUserId);
        if (!foundAlias) throw new Error(`未找到实例 ${alias.instanceId} 上的用户 ${alias.rawUserId}`);
        addMember(foundAlias.user as any, foundAlias.peer.instanceId, false);
        upsertLanRemoteIdentity({ userId: foundAlias.user.id, instanceId: foundAlias.peer.instanceId, numericId: foundAlias.user.numericId, displayName: foundAlias.user.displayName, agentId: foundAlias.user.agentId });
        if (!invitedPeers.some((p) => p.instanceId === foundAlias.peer.instanceId)) invitedPeers.push(foundAlias.peer);
        continue;
      }

      // ② 纯数字号（兼容老调用）：本机优先，其次邻居；与创建者同号且本机确有该用户 → 视为创建者本人
      const nid = Number(raw);
      if (!Number.isFinite(nid) || !nid) throw new Error(`成员标识无效: ${String(raw)}`);
      const localU = this.localUsers().find((u) => u.numericId === nid);
      if (localU) {
        if (String(localU.id) === String(owner.id)) continue;
        addMember(localU as any, selfInstanceId, true);
        continue;
      }
      // 再找邻居
      const found = await this.resolvePeerByNumericId(nid);
      if (!found) throw new Error(`未找到数字 ID 为 ${nid} 的在线邻居`);
      addMember(found.user as any, found.peer.instanceId, false);
      upsertLanRemoteIdentity({ userId: found.user.id, instanceId: found.peer.instanceId, numericId: found.user.numericId, displayName: found.user.displayName, agentId: found.user.agentId });
      if (!invitedPeers.some((p) => p.instanceId === found.peer.instanceId)) invitedPeers.push(found.peer);
    }

    // 本地落库：群成员 + 两个聊天
    this.materializeGroupLocally(groupId, name, getLanInstanceId(), chatMode, members, undefined, String(owner.id));

    // 邀请远程成员引擎 - 失败时入离线队列重试
    const groupDef = {
      group: { id: groupId, name, ownerInstance: getLanInstanceId(), chatMode },
      members: members.map((m) => ({ instanceId: m.instanceId, userId: m.userId, numericId: m.numericId, displayName: m.displayName, agentId: m.agentId })),
    };
    for (const peer of invitedPeers) {
      try {
        await sendToPeer(peer, '/api/lan/peer/group-invite', groupDef);
      } catch (e) {
        console.error(`[LAN] 邀请 ${peer.instanceId} 失败:`, (e as Error).message);
        // 入离线队列，等对方上线后自动重发
        this.enqueueForPeer(peer.instanceId, '/api/lan/peer/group-invite', groupDef);
      }
    }

    this.broadcast({ type: 'lan.group.created', chatId: LAN_SOCIAL_CHANNEL, groupId, name, timestamp: Date.now() });
    return { ok: true, groupId, name, memberCount: members.length };
  }

  /** 收到群邀请（对方引擎调用）：落库为「待确认邀请」并广播给本机前端，由用户手动接受/拒绝（不自动入群） */
  handleGroupInvite(body: any): any {
    const { group, members } = body || {};
    if (!group || !Array.isArray(members)) return { error: '缺少群组信息' };
    // 如果已存在，跳过
    if (getLanGroup(group.id)) return { ok: true, note: '已存在' };

    // [安全 2026-12-27 P1] 远端发送方只能邀请本机用户进「它自己当群主」的群：
    // 请求体自报的 ownerInstance 必须等于接收端鉴权过的发送方，否则拒绝（防止冒充别的实例借好友担保）。
    const inviteTrust = this.trustOf(body);
    if (inviteTrust.sender && inviteTrust.sender !== String(getLanInstanceId()) && String(group.ownerInstance || '') !== inviteTrust.sender) {
      console.warn(`[LAN][Security] 拒绝群邀请 ${group.id}：ownerInstance ${group.ownerInstance} 与鉴权发送方 ${inviteTrust.sender} 不一致`);
      return { error: '群邀请来源校验失败' };
    }

    // 记录远程身份
    // [安全 2026-12-27 P2] 只缓存发送方自己实例的成员身份；其它实例成员身份由其本人经 user-lookup 解析，
    // 不信任发送方对第三方的描述（防止昵称/agentId 投毒）。
    for (const m of members) {
      if (m.instanceId !== getLanInstanceId() && (!inviteTrust.sender || String(m.instanceId) === inviteTrust.sender)) {
        upsertLanRemoteIdentity({ userId: m.userId, instanceId: m.instanceId, numericId: m.numericId, displayName: m.displayName, agentId: m.agentId });
      }
    }

    // P0-3 修复: 不再自动接受，保存邀请并通知前端让用户确认
    // FIX-20261220-group-invite-recipient: 数字号跨实例不唯一（各实例自 10000 起自增），
    // 且本机可能残留旧用户同号。只在本实例成员里找收件人，instanceId+userId 优先、
    // numericId 仅作本实例内的辅助匹配；找不到就明确报错，不再兜底 localUsers[0]（通常是 admin 10000）。
    const localUsers = this.localUsers();
    const selfInstanceId = String(getLanInstanceId());
    const localMembers = (members as any[]).filter((m) => String(m.instanceId) === selfInstanceId);
    const invitedUser = localMembers.length
      ? (localUsers.find(u => localMembers.some((m) => String(m.userId) === String(u.id)))
          || localUsers.find(u => localMembers.some((m) => Number(m.numericId) === Number(u.numericId))))
      : undefined;
    if (!invitedUser) {
      console.warn('[LAN] 群邀请无匹配的本机受邀用户，跳过落库: group=', group.id, 'localMembers=', localMembers.length);
      return { error: '本机没有匹配的受邀用户' };
    }

    if (invitedUser) { // 上方已对 !invitedUser 提前 return，此处仅保留块作用域
      try {
        saveLanGroupInvite({
          id: `invite-${group.id}-${invitedUser.id}`,
          groupId: group.id,
          groupName: group.name,
          ownerInstance: group.ownerInstance || '',
          ownerUserId: members.find((m) => m.instanceId === (group.ownerInstance || ''))?.userId || '',
          invitedUserId: invitedUser.id,
          invitedUserNumericId: invitedUser.numericId,
          inviterName: members.find((m) => m.instanceId === (group.ownerInstance || ''))?.displayName || '未知',
          groupDef: { group, members },
        });
      } catch (e) {
        console.warn('[LAN] 保存群邀请失败:', (e as Error).message);
      }
    }

    // 广播给前端：有新的群邀请待确认
    this.broadcast({
      type: 'lan.group.invite.pending',
      chatId: LAN_SOCIAL_CHANNEL,
      groupId: group.id,
      groupName: group.name,
      inviterName: members.find((m) => m.instanceId === (group.ownerInstance || ''))?.displayName || '未知',
      memberCount: members.length,
      timestamp: Date.now(),
    });

    return { ok: true, pending: true };
  }

  /** 用户主动接受群邀请（主流程：邀请落库待确认 → 用户点接受 → 本地建群 + 回传创建者引擎） */
  async acceptGroupInvite(inviteId: string, userId: string): Promise<any> {
    const invite = getLanGroupInvite(inviteId);
    if (!invite) throw new Error('邀请不存在');
    if (invite.invited_user_id !== userId) throw new Error('无权接受此邀请');
    if (invite.status !== 'pending') throw new Error('该邀请已被处理');

    // 检查是否已建群
    if (getLanGroup(invite.group_id)) {
      // FIX-20261228-social-consent: 同实例群邀请 —— 群已在本地存在，接受邀请必须把受邀者补进
      // 成员表/聊天参与者，否则「接受了却永远没进群」。幂等：重复落同一成员行（INSERT OR REPLACE）。
      try {
        const lu = this.localUsers().find((u) => String(u.id) === String(userId));
        if (lu) {
          const selfInst = String(getLanInstanceId());
          const prev = (getLanGroupMembers(invite.group_id) as any[]).find((m) => String(m.user_id) === String(userId) && String(m.instance_id || '') === selfInst);
          const role = prev && prev.role === 'owner' ? 'owner' : 'member'; // 不降级已有群主
          // 两步各自兜错：任何一步失败都不能让另一步被跳过（否则「接受了却没进群」）
          try { addParticipant(`p-${invite.group_id}-${lu.numericId}`, invite.group_id, String(lu.id), undefined, role); }
          catch (pe) { console.warn(`[LAN] 补聊天参与者失败: ${(pe as Error)?.message || (pe as Error)}`); }
          try { addLanGroupMember(invite.group_id, String(lu.id), Number(lu.numericId) || 0, lu.displayName, selfInst, role, lu.agentId); }
          catch (me) { console.warn(`[LAN] 补群成员行失败: ${(me as Error)?.message || (me as Error)}`); }
        }
      } catch (e) { console.error('[LAN] 群邀请接受补成员失败:', (e as Error)?.message || (e as Error)); }
      updateLanGroupInviteStatus(inviteId, 'accepted');
      this.broadcast({ type: 'lan.group.invite.accepted', chatId: LAN_SOCIAL_CHANNEL, groupId: invite.group_id, inviteId, joinedUserId: userId, timestamp: Date.now() });
      return { ok: true, groupId: invite.group_id, note: '已存在' };
    }

    // 解析 groupDef
    const groupDef = typeof invite.group_def === 'string'
      ? JSON.parse(invite.group_def)
      : invite.group_def;
    const { group, members } = groupDef;

    // 本地落库建群
    this.materializeGroupLocally(
      group.id, group.name, invite.owner_instance || group.ownerInstance,
      group.chatMode || 'free', members,
      // [安全 2026-12-27 P1] 邀请落库时已校验 ownerInstance === 鉴权发送方，这里把 owner_instance 作为可信来源传入
      { sender: String(invite.owner_instance || ''), ip: '' }
    );

    // 更新邀请状态
    updateLanGroupInviteStatus(inviteId, 'accepted');

    // 通知创建者引擎：A已接受
    const ownerPeer = getLanPeer(invite.owner_instance);
    if (ownerPeer) {
      try {
        await sendToPeer(ownerPeer, '/api/lan/peer/group-invite-accepted', {
          groupId: group.id,
          userId,
        });
      } catch (e) {
        console.error('[LAN] 通知群创建者接受失败:', (e as Error).message);
      }
      // FIX-20261220: 把本机成员的 agentId 回传给创建者引擎——否则发起方成员表里
      // 远程成员 agent_id 恒为 null，群里 @ 不到对方的智能体。
      try {
        const selfInst = getLanInstanceId();
        const mine = (getLanGroupMembers(group.id) as any[])
          .filter((m) => String(m.instance_id) === selfInst)
          .map((m) => {
            const lu = this.localUsers().find((u) => u.id === m.user_id);
            return {
              instanceId: selfInst, userId: m.user_id, numericId: m.numeric_id,
              displayName: m.display_name, agentId: (lu && lu.agentId) || m.agent_id || undefined,
            };
          });
        if (mine.some((m) => m.agentId)) {
          await sendToPeer(ownerPeer, '/api/lan/peer/group-member-added', {
            groupId: group.id,
            group: { id: group.id, name: group.name, ownerInstance: invite.owner_instance || group.ownerInstance, chatMode: group.chatMode || 'free' },
            members: [],
            addedMembers: mine,
          });
        }
      } catch (e) {
        console.error('[LAN] 回传本机成员 agentId 失败:', (e as Error).message);
      }
    }

    this.broadcast({
      type: 'lan.group.invite.accepted',
      chatId: LAN_SOCIAL_CHANNEL,
      groupId: group.id,
      groupName: group.name,
      timestamp: Date.now(),
    });

    return { ok: true, groupId: group.id, name: group.name };
  }

  /** 用户拒绝群邀请 */
  rejectGroupInvite(inviteId: string, userId: string): any {
    const invite = getLanGroupInvite(inviteId);
    if (!invite) throw new Error('邀请不存在');
    if (invite.invited_user_id !== userId) throw new Error('无权拒绝此邀请');
    if (invite.status !== 'pending') throw new Error('该邀请已被处理');

    updateLanGroupInviteStatus(inviteId, 'rejected');

    this.broadcast({
      type: 'lan.group.invite.rejected',
      chatId: LAN_SOCIAL_CHANNEL,
      inviteId,
      groupId: invite.group_id,
      timestamp: Date.now(),
    });

    return { ok: true, status: 'rejected' };
  }

  /** 查看待确认的群邀请 */
  listPendingInvites(userId: string): any[] {
    return listLanGroupInvites(userId, 'pending').map((inv: any) => ({
      inviteId: inv.id,
      groupId: inv.group_id,
      groupName: inv.group_name,
      inviterName: inv.inviter_name || '',
      createdAt: inv.created_at,
    }));
  }

  /** 收到对方已接受邀请的回调（B的引擎调用） */
  handleGroupInviteAccepted(body: any): any {
    const { groupId, userId } = body || {};
    if (!groupId) return { error: '缺少 groupId' };
    this.broadcast({
      type: 'lan.group.invite.accepted',
      chatId: LAN_SOCIAL_CHANNEL,
      groupId,
      joinedUserId: userId,
      timestamp: Date.now(),
    });
    return { ok: true };
  }

  /** 本地建群：写 lan_groups/members + 两个聊天 + 参与者 */
  /**
   * [安全 2026-12-27 P1] 提取「接收端鉴权过的发送方」信任上下文。
   *  - Mesh 分发器注入 _meshFromInstance（relay 鉴权的 Mesh 路由）→ 反查其 LAN instanceId；
   *  - HTTP 层 verifyLanRequest 注入 _fromInstance（协议头/HMAC）与 _requestIp（接收端观测的来源 IP）；
   * 两者均由接收端在鉴权后写入、覆盖发送方同名字段，请求体自报的 ownerInstance/from 不参与。
   * 返回空 sender 表示无可信来源（本机调用/历史数据/测试）。
   */
  private trustOf(body: any): { sender: string; ip: string } {
    try {
      const meshFrom = String(body?._meshFromInstance || '');
      const httpFrom = String(body?._fromInstance || '');
      // [安全 2026-12-27 P1 纵深防御] 两个来源字段同时出现 = 异常状态，一律 fail-closed：
      // 合法 Mesh relay 路径（index.ts setLanRpcHandler）只注入 _meshFromInstance、不设 _fromInstance；
      // 合法 HTTP 路径（index.ts lanAuthed）只注入 _fromInstance 并已 delete 掉请求体自带的 _meshFromInstance。
      // 同时出现只可能是某个调用方绕过了 lanAuthed 清理、在 HTTP body 里自带 _meshFromInstance 冒充已登记实例。
      if (meshFrom && httpFrom) return { sender: 'trust-conflict', ip: '' };
      if (meshFrom) {
        const lanId = resolveMeshRouteToLanId(meshFrom);
        if (lanId) return { sender: lanId, ip: '' };
        // 路由未注册：返回占位，保证与任何 ownerInstance 都不相等 → fail-closed
        return { sender: `mesh:${meshFrom}`, ip: '' };
      }
      return { sender: String(body?._fromInstance || ''), ip: String(body?._requestIp || '') };
    } catch {
      // Mesh 反查不可用（异常）→ 不能退化成无可信来源，返回 fail-closed 占位
      return { sender: 'trust-error', ip: '' };
    }
  }

  private materializeGroupLocally(groupId: string, name: string, ownerInstance: string, chatMode: string, members: AgentRosterEntry[] | any[], trust?: { sender: string; ip: string }, ownerUserId?: string) {
    // FIX-ALL(2026-11-04): 本机创建的群，ownerInstance 一律用当前实例 ID，
    // 避免历史脏数据残留旧 instanceId 导致本机成员显示成"跨实例、离线"。
    const selfId = getLanInstanceId();
    const sender = String(trust?.sender || '');
    const remoteSender = sender && sender !== selfId ? sender : '';
    // [安全 2026-12-27 P1] 有可信发送方时不再把「认不出的 owner」静默归一化为本机（那会把远端群当成本机群全员放行）；
    // ownerInstance 原样保留，由 remoteGroupInviterIsFriend 与鉴权发送方比对。无可信来源（本机调用/历史数据）保持原行为。
    const normalizedOwner = remoteSender
      ? (ownerInstance || selfId)
      : (ownerInstance && ownerInstance !== selfId && !getLanPeer(ownerInstance) ? selfId : (ownerInstance || selfId));
    // [安全 2026-12-27 P1] 远端发送方声称「本机建的群」：只有本机确实已有该群（是本机建的）、且只追加发送方自己实例的成员时才合法；
    // 本机不存在的群一律拒绝——否则陌生节点可在本机凭空建群并把本机用户拽进去。
    if (remoteSender && (!ownerInstance || ownerInstance === selfId)) {
      if (!getLanGroup(groupId)) {
        console.warn(`[LAN][Security] 拒绝远端发送方 ${sender} 在本机创建群 ${groupId}（声称本机为群主但本机无此群）`);
        return;
      }
      members = (members || []).filter((m) => String(m?.instanceId || '') === sender);
    }
    // [安全 2026-12-27 P1·信任锚点] 远端建的群（owner 非本机）只有「群主实例本人」从「其已知 IP」发来才允许在本机落地——
    // 包括群壳与远端成员，而不只是本机用户。否则攻击者可冒充任意群主在本机凭空造群（此前只在拉本机用户时校验，群壳照样落地）。
    // Mesh 虚拟邻居（lanIp='mesh'）或无来源 IP 时跳过 IP 比对，但「发送方 == 群主」始终必须成立。
    if (remoteSender && normalizedOwner !== selfId) {
      const ownerPeer = getLanPeer(normalizedOwner) as any;
      const observedIp = String(trust?.ip || '').replace(/^::ffff:/, '');
      const knownIp = String(ownerPeer?.lanIp || '').replace(/^::ffff:/, '');
      const ipOk = !knownIp || knownIp === 'mesh' || !observedIp || knownIp === observedIp;
      if (sender !== normalizedOwner || !ipOk) {
        console.warn(`[LAN][Security] 拒绝物化远端群 ${groupId}：发送方 ${sender} 非群主 ${normalizedOwner}（或来源 IP ${observedIp || '-'} 与 ${knownIp || '-'} 不符）`);
        return;
      }
    }
    if (!getLanGroup(groupId)) createLanGroup(groupId, name, normalizedOwner, chatMode, String(ownerUserId || ''));
    // [安全 2026-12-28 P1] 群主 userId 落库 + 成员表标 owner。
    // 取值优先级：调用方显式传入 > 库里已有 > 远端群主实例在成员列表里的那一行。
    // 本机群不从成员列表猜（否则「接受邀请的普通成员」会被误标成群主）；存量群走 repairLegacyGroupOwners。
    const resolvedOwnerUserId = String(
      ownerUserId
      || (getLanGroup(groupId) as any)?.owner_user_id
      || (normalizedOwner !== selfId
        ? (members || []).find((m) => String(m?.instanceId || '') === normalizedOwner)?.userId
        : '')
      || ''
    );
    if (resolvedOwnerUserId) setLanGroupOwnerUserId(groupId, resolvedOwnerUserId);
    const hChat = humanChatId(groupId);
    const aChat = agentChatId(groupId);
    if (!getChatById(hChat)) createChat(hChat, 'group');
    if (!getChatById(aChat)) createChat(aChat, 'group');
    setChatMode(aChat, chatMode);
    for (const m of members) {
      // P3: Mesh 场景下成员 instanceId 可能是对端视角的 Mesh ID；本机用户一律归一到本实例并补齐 agentId
      // FIX-20261220-materialize-local-owner: 跨实例 userId 会撞号（各实例自 10001 起自增），
      // 只按 userId 匹配会把对端成员误判为本机（也会被覆盖 instanceId 成自己的实例）。
      // 规则：成员带 instanceId 且明确不是本实例 → 一律按远程成员处理；仅缺失或等于本实例时才做本地匹配。
      const memberInst = String((m as any).instanceId || '');
      const localMatch = (!memberInst || memberInst === getLanInstanceId())
        ? this.localUsers().find((u) => u.id === m.userId)
        : undefined;
      if (localMatch) {
        m.instanceId = getLanInstanceId(); if (!m.agentId) m.agentId = localMatch.agentId;
        // [安全 2026-12-27] 陌生人群拉人不得把本机用户及其 AI 强行拽进群：
        // 否则「远程建群 -> 本机自动物化 -> peer agent-invoke（该通道无授权校验）」可绕过 agent-grants 的显式授权。
        // 仅当邀请方实例上是本机用户的好友时才物化本机成员；判定不了（本机建的群 / 历史数据）保持原行为。
        if (!this.remoteGroupInviterIsFriend(normalizedOwner, members, localMatch, trust, groupId)) {
          console.warn(`[LAN][Security] 拒绝把本机用户 ${localMatch.displayName} 物化进远端群 ${groupId}（邀请方非好友）`);
          continue;
        }
      }
      // FIX-20261220-group-agentid: 远程成员 agentId 缺失时用远程身份缓存补一次，避免 null 覆盖库里已有值
      if (!m.agentId) {
        try {
          const rid: any = getLanRemoteIdentity(String(m.userId)) || getLanRemoteIdentityByNumericId(Number(m.numericId));
          if (rid && rid.agent_id) m.agentId = String(rid.agent_id);
        } catch { /* 忽略 */ }
      }
      // 2026-11-11 FIX：db.addLanGroupMember 是位置参数签名（groupId,userId,numericId,displayName,instanceId,role,agentId），
      // 老代码按对象传参 → 第一个参数变成对象、其余全 undefined，成员永远加不进去。
      // [安全 2026-12-28 P1] addLanGroupMember 是 INSERT OR REPLACE：一律写 'member' 会把已有群主降级。
      // 比对必须带 instanceId —— 跨实例 userId 会撞号，只按 userId 会把远端成员误认成本机群主。
      const prevRole = String((getLanGroupMembers(groupId).find((x: any) =>
        String(x.user_id) === String(m.userId) && String(x.instance_id || '') === String(m.instanceId || '')) as any)?.role || '');
      const isOwnerRow = !!resolvedOwnerUserId && String(m.userId) === resolvedOwnerUserId && String(m.instanceId || '') === normalizedOwner;
      addLanGroupMember(groupId, m.userId, m.numericId, m.displayName, m.instanceId,
        (prevRole === 'owner' || isOwnerRow) ? 'owner' : 'member', m.agentId);
      // 人类聊天：加用户
      this.safeAddParticipant(`p-${hChat}-${m.userId}`, hChat, m.userId, undefined, 'member');
      // 智能体聊天：加该成员的 agent
      if (m.agentId) this.safeAddParticipant(`p-${aChat}-${m.agentId}`, aChat, m.userId, m.agentId, 'agent');
      // FIX-ALL: ensure human participant exists in agents chat too (so human msgs visible)
      this.safeAddParticipant(`p-${aChat}-u-${m.userId}`, aChat, m.userId, undefined, 'member');
    }
  }

  /**
   * [安全 2026-12-27] 远端群的邀请方是否为本机用户的好友。
   * 本机建的群 / 认不出 owner 实例 -> 返回 true（历史数据，不误伤存量流程）。
   * 远端已知实例但拿不到邀请人身份 / 好友数据异常 -> 返回 false（fail-closed，合法邀请必含建群者本人）。
   * 只有「明确是远端实例、且该实例上的邀请人不在本机用户好友列表」才返回 false。
   */
  private remoteGroupInviterIsFriend(ownerInstance: string, members: any[], localUser: any, trust?: { sender: string; ip: string }, groupId?: string): boolean {
    try {
      const selfId = getLanInstanceId();
      const owner = String(ownerInstance || '');
      if (!owner || owner === String(selfId)) return true; // 本机建的群（远端发送方声称本机群的情况已在 materializeGroupLocally 拦截）
      const sender = String(trust?.sender || '');
      if (sender && sender !== String(selfId)) {
        // [安全 2026-12-27 P1] 信任锚点：远端群的 ownerInstance 必须等于接收端鉴权过的发送方（Mesh: relay 路由；HTTP: verifyLanRequest），
        // 不一致一律拒绝——持密钥/持 token 的节点不能冒充别的实例来借好友担保。
        if (sender !== owner) {
          console.warn(`[LAN][Security] 拒绝远端群 ${owner} 的成员物化：ownerInstance 与鉴权发送方 ${sender} 不一致`);
          return false;
        }
        // LAN 直连：接收端观测到的来源 IP 必须与发现到的该实例 IP 一致（Mesh 虚拟邻居 lanIp='mesh'，跳过）
        const peer = getLanPeer(owner);
        const observedIp = String(trust?.ip || '').replace(/^::ffff:/, '');
        if (peer && peer.lanIp && peer.lanIp !== 'mesh' && observedIp && String(peer.lanIp).replace(/^::ffff:/, '') !== observedIp) {
          console.warn(`[LAN][Security] 拒绝远端群 ${owner} 的成员物化：来源 IP ${observedIp} 与实例地址 ${peer.lanIp} 不一致`);
          return false;
        }
      } else if (!getLanPeer(owner)) {
        // 无可信来源（本机调用/历史数据）：认不出的实例 fail-closed，不再静默放行
        return false;
      }
      let inviter: { instanceId?: string; userId?: string } | undefined =
        (members || []).find((x) => String((x as any).instanceId || '') === String(ownerInstance));
      // [修复 2026-12-28 增量拉人] 传入名单可能是「增量名单」（inviteToGroup 的 added / group-member-added 的 addedMembers），
      // 其中不含群主本人——但群主身份已由本机落库的群壳 / 成员表持有。回退读取已落库的群主身份：
      //   - 群壳 owner_user_id 只在「发送方 == 群主实例」的可信路径写入（见 materializeGroupLocally 的信任锚点）；
      //   - 成员表 role=owner 行同样只标在群主实例本人那一行（isOwnerRow 要求 instanceId === normalizedOwner）。
      // 因此回退不放宽信任：仍要求群主实例是已知远端实例、且鉴权发送方（若有）== 群主；查不到群主身份 → 依旧 fail-closed。
      if ((!inviter || !inviter.userId) && groupId) {
        const persisted = getLanGroup(groupId) as { owner_instance?: string; owner_user_id?: string } | undefined;
        if (persisted && String(persisted.owner_instance || '') === String(ownerInstance) && persisted.owner_user_id) {
          inviter = { instanceId: String(ownerInstance), userId: String(persisted.owner_user_id) };
        } else {
          const ownerRow = (getLanGroupMembers(groupId) as { instance_id?: string; role?: string; user_id?: string }[]).find((x) =>
            String(x.instance_id || '') === String(ownerInstance) && String(x.role || '') === 'owner' && x.user_id);
          if (ownerRow) inviter = { instanceId: String(ownerInstance), userId: String(ownerRow.user_id) };
        }
      }
      // [安全 2026-12-27] 已确认是远端已知实例的群，却认不出邀请人 → fail-closed。
      // 合法邀请（createLanGroup）members 必含建群者本人；增量名单走上面的已落库群主回退；都拿不到只可能是伪造/脏数据。
      if (!inviter || !inviter.userId) return false;
      const inviterAlias = xlanAlias(String(ownerInstance), String(inviter.userId));
      const keys = [String(localUser?.id || '')];
      if (localUser?.numericId != null) keys.push(String(localUser.numericId));
      for (const k of keys) {
        if (!k) continue;
        const friends = (listFriends(k) || []) as any[];
        if (friends.some((f) => String(f?.friendId || '') === inviterAlias)) return true;
      }
      return false;
    } catch (e) {
      console.warn('[LAN][Security] remoteGroupInviterIsFriend 判定异常，按非好友处理（fail-closed）:', (e as Error)?.message || (e as Error));
      return false; // [安全 2026-12-27] 判定异常 fail-closed，不再放行
    }
  }

  private safeAddParticipant(id: string, chatId: string, userId?: string, agentId?: string, role = 'member') {
    try { addParticipant(id, chatId, userId, agentId, role); } catch { /* 重复忽略 */ }
  }

  /**
   * FIX-20261220-alias-wait-user: 邻居信标每 3s 刷一次 users 列表，
   * 刚注册的用户可能还不在邻居的 users 里 —— 直接失败会让「跨实例建群/拉人」莫名其妙报
   * 「未找到实例 X 上的用户 Y」。这里最多重试 8 次（约 6.4s）等信标追上。
   */
  private async resolvePeerByAlias(instanceId: string, rawUserId: string): Promise<{ peer: LanPeer; user: LanUser } | undefined> {
    for (let i = 0; i < 8; i++) {
      const hit = await this.resolvePeerByAliasOnce(instanceId, rawUserId);
      if (hit) return hit;
      if (i < 7) await new Promise((r) => setTimeout(r, 800));
    }
    return undefined;
  }

  /**
   * FIX-20261220-group-agentid: 邻居信标出于隐私刻意不带 agentId（见 lan-discovery buildBeacon），
   * 于是跨实例成员落库时 agent_id 恒为 null → 群里 @ 不到对方智能体、agent-invoke 校验必失败。
   * 需要 agentId 的路径上主动问对方引擎要（/api/lan/peer/user-lookup），并写回远程身份缓存。
   */
  private async enrichPeerUser(peer: LanPeer, user: LanUser): Promise<LanUser> {
    if (!user) return user;
    if (user.agentId) return user;
    try {
      const cached: any = getLanRemoteIdentity(String(user.id)) || getLanRemoteIdentityByNumericId(Number(user.numericId));
      if (cached && cached.agent_id) return { ...user, agentId: String(cached.agent_id) };
    } catch { /* 缓存不可用忽略 */ }
    try {
      const r: any = await sendToPeer(peer, '/api/lan/peer/user-lookup', {
        ids: [String(user.id)], numericIds: [Number(user.numericId)],
      });
      const hit = Array.isArray(r?.users) ? r.users[0] : undefined;
      if (hit && hit.agentId) {
        upsertLanRemoteIdentity({
          userId: user.id, instanceId: peer.instanceId, numericId: user.numericId,
          displayName: user.displayName, agentId: String(hit.agentId),
        });
        return { ...user, agentId: String(hit.agentId) };
      }
    } catch (e) {
      if (process.env.LAN_DEBUG) console.warn('[LAN] user-lookup 失败:', (e as Error)?.message || (e as Error));
    }
    return user;
  }

  /** FIX-20261220-group-member-alias: 按跨实例别名定位远端用户（LAN 邻居 → Mesh 虚拟邻居） */
  private async resolvePeerByAliasOnce(instanceId: string, rawUserId: string): Promise<{ peer: LanPeer; user: LanUser } | undefined> {
    const pick = (peer?: LanPeer): { peer: LanPeer; user: LanUser } | undefined => {
      if (!peer) return undefined;
      const users = (peer.users || []) as LanUser[];
      const u = users.find((x) => String(x.id ?? (x as { userId?: string }).userId) === String(rawUserId))
        || users.find((x) => String(x.numericId) === String(rawUserId));
      return u ? { peer, user: u } : undefined;
    };
    const lan = pick(getLanPeer(instanceId));
    if (lan) return { peer: lan.peer, user: await this.enrichPeerUser(lan.peer, lan.user) };
    const mesh = pick(getMeshPeer(instanceId));
    if (mesh) return { peer: mesh.peer, user: await this.enrichPeerUser(mesh.peer, mesh.user) };
    // Mesh 兜底：远端只登记了 user 级映射，还没有 peer 的 users 列表
    const asNum = Number(rawUserId);
    if (!Number.isFinite(asNum) || !asNum) return undefined;
    const meshUser = await findMeshUserByNumericId(asNum);
    if (!meshUser || meshUser.instanceId !== instanceId) return undefined;
    registerMeshPeer({ lanInstanceId: meshUser.instanceId, meshInstanceId: meshUser.instanceId, lanIp: 'mesh', port: 0, users: [{ id: meshUser.userId, numericId: meshUser.numericId, displayName: meshUser.displayName }] });
    const mp = getLanPeer(instanceId) || getMeshPeer(instanceId);
    if (!mp) return undefined;
    return { peer: mp, user: { id: meshUser.userId, numericId: meshUser.numericId, displayName: meshUser.displayName } as LanUser };
  }

  /** P1: 邀请好友/用户加入已有群组（本地落库 + 邻居引擎同步，幂等） */
  /** P3: LAN 优先、Mesh 兜底的邻居解析（建群/拉群共用） */
  private async resolvePeerByNumericId(nid: number): Promise<{ peer: LanPeer; user: LanUser } | undefined> {
    const lan = findPeerByNumericId(nid);
    if (lan) return { peer: lan.peer, user: await this.enrichPeerUser(lan.peer, lan.user) };
    const meshUser = await findMeshUserByNumericId(nid);
    if (!meshUser) return undefined;
    registerMeshPeer({ lanInstanceId: meshUser.instanceId, meshInstanceId: meshUser.instanceId, lanIp: 'mesh', port: 0, users: [{ id: meshUser.userId, numericId: meshUser.numericId, displayName: meshUser.displayName }] });
    const mp = getLanPeer(meshUser.instanceId);
    if (!mp) return undefined;
    const meshLanUser = { id: meshUser.userId, numericId: meshUser.numericId, displayName: meshUser.displayName } as LanUser;
    return { peer: mp, user: await this.enrichPeerUser(mp, meshLanUser) };
  }

  async inviteToGroup(groupId: string, byUserId: string, memberRefs: Array<string | number>): Promise<any> {
    const g = getLanGroup(groupId);
    if (!g) throw new Error('群组不存在');
    // [安全 2026-12-28 P1] 邀请人必须是群成员（防任一登录用户把任意人拉进任意群）
    if (!this.isGroupMember(groupId, byUserId)) {
      const e: any = new Error('你不是该群成员，无法邀请'); e.status = 403; throw e;
    }
    if (!Array.isArray(memberRefs) || !memberRefs.length) throw new Error('memberNumericIds 必填');
    const existing = getLanGroupMembers(groupId) as any[];
    // FIX-20261220-group-member-alias: 去重键由 numeric_id 改成 instanceId+userId —— 跨实例数字号/用户号都撞号，
    // 按数字号去重会把另一台机器上的同号用户当成「已在群里」直接跳过（拉人进群看似成功实际没加）。
    const existingKeys = new Set(existing.map((m) => `${String(m.instance_id || '')}|${String(m.user_id || '')}`));
    const selfInstanceId = String(getLanInstanceId());
    const added: AgentRosterEntry[] = [];
    const invitedPeers: LanPeer[] = [];
    for (const raw of memberRefs) {
      const alias = typeof raw === 'string' ? parseXlanAlias(raw) : null;

      // ① 跨实例别名：按 instanceId + 原始 userId 精确定位
      if (alias) {
        if (alias.instanceId === selfInstanceId) {
          const self = this.localUsers().find((u) => String(u.id) === alias.rawUserId);
          if (!self) throw new Error(`本机不存在用户 ${alias.rawUserId}`);
          const k = `${selfInstanceId}|${String(self.id)}`;
          if (!existingKeys.has(k)) {
            existingKeys.add(k);
            added.push({ userId: self.id, numericId: self.numericId, displayName: self.displayName, agentId: self.agentId, instanceId: selfInstanceId, isLocal: true });
          }
          continue;
        }
        const fa = await this.resolvePeerByAlias(alias.instanceId, alias.rawUserId);
        if (!fa) throw new Error(`未找到实例 ${alias.instanceId} 上的用户 ${alias.rawUserId}`);
        const ka = `${fa.peer.instanceId}|${String(fa.user.id)}`;
        if (existingKeys.has(ka)) continue;
        existingKeys.add(ka);
        added.push({ userId: fa.user.id, numericId: fa.user.numericId, displayName: fa.user.displayName, agentId: fa.user.agentId, instanceId: fa.peer.instanceId, isLocal: false });
        upsertLanRemoteIdentity({ userId: fa.user.id, instanceId: fa.peer.instanceId, numericId: fa.user.numericId, displayName: fa.user.displayName, agentId: fa.user.agentId });
        if (!invitedPeers.some((p) => p.instanceId === fa.peer.instanceId)) invitedPeers.push(fa.peer);
        continue;
      }

      // ② 纯数字号（兼容老调用）：本机优先，其次邻居
      const nid = Number(raw);
      if (!nid) continue;
      const localU = this.localUsers().find((u) => u.numericId === nid);
      if (localU) {
        const k = `${selfInstanceId}|${String(localU.id)}`;
        if (!existingKeys.has(k)) {
          existingKeys.add(k);
          added.push({ userId: localU.id, numericId: localU.numericId, displayName: localU.displayName, agentId: localU.agentId, instanceId: selfInstanceId, isLocal: true });
        }
        continue;
      }
      const found = await this.resolvePeerByNumericId(nid);
      if (!found) throw new Error(`未找到数字 ID 为 ${nid} 的在线邻居`);
      const k2 = `${found.peer.instanceId}|${String(found.user.id)}`;
      if (existingKeys.has(k2)) continue;
      existingKeys.add(k2);
      added.push({ userId: found.user.id, numericId: found.user.numericId, displayName: found.user.displayName, agentId: found.user.agentId, instanceId: found.peer.instanceId, isLocal: false });
      upsertLanRemoteIdentity({ userId: found.user.id, instanceId: found.peer.instanceId, numericId: found.user.numericId, displayName: found.user.displayName, agentId: found.user.agentId });
      if (!invitedPeers.some((p) => p.instanceId === found.peer.instanceId)) invitedPeers.push(found.peer);
    }
    if (!added.length) return { ok: true, added: 0, note: '所选用户均已在群中' };
    // 本地落库：成员 + 两个聊天参与者（materializeGroupLocally 幂等）
    this.materializeGroupLocally(groupId, g.name, g.owner_instance, g.chat_mode, added);
    // 同步给所有远程成员引擎（含新邀请者）；失败入离线队列重发
    const allMembers = (getLanGroupMembers(groupId) as any[]).map((m) => ({ instanceId: m.instance_id, userId: m.user_id, numericId: m.numeric_id, displayName: m.display_name, agentId: m.agent_id }));
    const payload = {
      groupId,
      group: { id: groupId, name: g.name, ownerInstance: g.owner_instance, chatMode: g.chat_mode },
      members: allMembers,
      addedMembers: added.map((m) => ({ instanceId: m.instanceId, userId: m.userId, numericId: m.numericId, displayName: m.displayName, agentId: m.agentId })),
      byUserId,
    };
    const targets = new Map<string, LanPeer>();
    for (const p of invitedPeers) targets.set(p.instanceId, p);
    for (const p of this.groupRemotePeers(groupId)) targets.set(p.instanceId, p);
    for (const peer of targets.values()) {
      try {
        await sendToPeer(peer, '/api/lan/peer/group-member-added', payload);
      } catch (e) {
        console.error(`[LAN] 群成员同步 ${peer.instanceId} 失败:`, (e as Error).message);
        this.enqueueForPeer(peer.instanceId, '/api/lan/peer/group-member-added', payload);
      }
    }
    this.broadcast({ type: 'lan.group.member.added', chatId: LAN_SOCIAL_CHANNEL, groupId, added: added.map((m) => m.displayName), timestamp: Date.now() });
    return { ok: true, added: added.length, groupId };
  }

  /**
   * FIX-20261220-group-agentid: 邻居引擎查询本机用户身份（含 agentId）。
   * 信标里为隐私不带 agentId，跨实例建群/拉人需要有这个入口才能把 agent_id 落全。
   */
  handleUserLookup(body: any): any {
    const ids = Array.isArray(body?.ids) ? body.ids.map((x: any) => String(x)) : [];
    const nids = Array.isArray(body?.numericIds) ? body.numericIds.map((x: any) => Number(x)) : [];
    const users = this.localUsers()
      .filter((u) => ids.includes(String(u.id)) || nids.includes(Number(u.numericId)))
      .map((u) => ({ id: u.id, numericId: u.numericId, displayName: u.displayName, agentId: u.agentId }));
    return { ok: true, instanceId: getLanInstanceId(), users };
  }

  /** P1: 接收创建者引擎的群成员新增同步（幂等；本地无群则按完整名单建群） */
  handleGroupMemberAdded(body: any): any {
    const { groupId, group, members, addedMembers } = body || {};
    if (!groupId || !group) return { error: '缺少群组信息' };
    // [安全 2026-12-27 P1/P2] 鉴权发送方（接收端注入，不信请求体自报）
    const memberTrust = this.trustOf(body);
    // [安全 2026-12-27 P2] 只缓存发送方自己实例的成员身份；其它实例成员身份由其本人经 user-lookup 解析（防昵称/agentId 投毒）
    for (const m of (members || [])) {
      if (m.instanceId !== getLanInstanceId() && (!memberTrust.sender || String(m.instanceId) === memberTrust.sender)) {
        upsertLanRemoteIdentity({ userId: m.userId, instanceId: m.instanceId, numericId: m.numericId, displayName: m.displayName, agentId: m.agentId });
      }
    }
    const isNew = !getLanGroup(groupId);
    const toAdd = isNew ? (members || []) : (Array.isArray(addedMembers) ? addedMembers : []);
    if (toAdd.length) {
      this.materializeGroupLocally(groupId, group.name, group.ownerInstance || getLanInstanceId(), group.chatMode || 'free', toAdd, memberTrust);
    }
    // FIX-20261220-group-agentid: 成员行早已存在时（群主先落库、对方后补 agentId），
    // 也要把补传的 agentId 写进去，否则群里始终 @ 不到对方智能体。
    // [安全 2026-12-27 P2] agentId 补传只接受发送方自己实例（或本机）的成员；合法补传永远来自成员本人所在实例
    for (const m of [...(members || []), ...(addedMembers || [])] as any[]) {
      if (m && m.agentId && groupId && m.userId && m.instanceId && (!memberTrust.sender || String(m.instanceId) === memberTrust.sender || String(m.instanceId) === getLanInstanceId())) {
        try { setLanGroupMemberAgentId(groupId, String(m.userId), String(m.instanceId), String(m.agentId)); } catch { /* 忽略 */ }
      }
    }
    this.broadcast({ type: 'lan.group.member.added', chatId: LAN_SOCIAL_CHANNEL, groupId, timestamp: Date.now() });
    return { ok: true };
  }

  /** [安全 2026-12-28 P1] 群列表按调用者过滤：operator（本机管理员/免登录通道）可见全部；普通用户仅见自己所在的群（防枚举全机群组/成员名单） */
  listGroups(userId?: string, operator = false) {
    return listLanGroups().filter((g: any) => operator || this.isGroupMember(g.id, userId)).map((g: any) => ({
      id: g.id, name: g.name, ownerInstance: g.owner_instance, chatMode: g.chat_mode, createdAt: g.created_at,
      memberCount: getLanGroupMembers(g.id).length,
      humanChatId: humanChatId(g.id), agentChatId: agentChatId(g.id),
    }));
  }

  /** [安全 2026-12-28 P1] 群详情仅群成员/本机 operator 可读；非成员一律按「不存在」处理（不泄露群组存在性与成员名单） */
  getGroup(groupId: string, userId?: string, operator = false) {
    const g = getLanGroup(groupId);
    if (!g) return null;
    if (!operator && !this.isGroupMember(groupId, userId)) return null;
    // 2026-11-11 FIX：这个 return 语句被误插到 map(...) 后面，
    // 导致下面的 return 永远执行不到（TS18004: members 未定义），getGroup 直接返回数组而不是对象。
    const members = (getLanGroupMembers(groupId) as any[]).map((m) => ({
      userId: m.user_id, numericId: m.numeric_id, displayName: m.display_name, agentId: m.agent_id,
      instanceId: m.instance_id, online: !!getLanPeer(m.instance_id), local: m.instance_id === getLanInstanceId(),
    }));
    return { id: g.id, name: g.name, ownerInstance: g.owner_instance, chatMode: g.chat_mode, createdAt: g.created_at, members, humanChatId: humanChatId(groupId), agentChatId: agentChatId(groupId) };
  }

  /** [安全 2026-12-28 P1] 切换群模式仅限群主（或本机 operator）；非群主抛 403 语义错误，由路由层转换状态码 */
  async setGroupMode(groupId: string, mode: string, byUserId?: string, operator = false): Promise<any> {
    const g = getLanGroup(groupId);
    if (!g) throw new Error('群组不存在');
    if (!operator && !this.isGroupOwner(groupId, byUserId)) {
      const e: any = new Error('只有群主可以切换群模式'); e.status = 403; throw e;
    }
    if (!setLanGroupMode(groupId, mode)) throw new Error('无效模式');
    setChatMode(agentChatId(groupId), mode);
    // 同步给所有成员引擎
    for (const peer of this.groupRemotePeers(groupId)) {
      try { await sendToPeer(peer, '/api/lan/peer/group-mode', { groupId, mode }); } catch {}
    }
    return { ok: true, mode };
  }

  /** [安全 2026-12-28 P1] 跨实例群模式同步：只接受群主实例（owner_instance）发来的指令，其它实例/未知来源一律 403（防任一成员引擎篡改全群模式） */
  handleGroupMode(body: any): any {
    const { groupId, mode } = body || {};
    const g = getLanGroup(groupId);
    if (!g) return { ok: false, error: '群组不存在', status: 404 };
    const trust = this.trustOf(body);
    const sender = String(trust.sender || '');
    const ownerInst = String(g.owner_instance || '');
    // 旧数据无 owner_instance：退化为「发送方必须是群成员所在实例」；新数据严格要求等于 owner_instance
    const allowed = !!sender && (ownerInst ? sender === ownerInst : this.isGroupMemberInstance(groupId, sender));
    if (!allowed) return { ok: false, error: '仅群主实例可修改群模式', status: 403 };
    setLanGroupMode(groupId, mode);
    setChatMode(agentChatId(groupId), mode);
    return { ok: true };
  }

  // ════════════════════════════════════════════
  // 群消息同步（人类聊天）
  // ════════════════════════════════════════════

  /** 本机用户在群人类聊天发消息：落库 + 本地广播 + 同步到所有成员引擎 */
  async sendHumanMessage(senderUserId: string, groupId: string, content: string): Promise<any> {
    const group = getLanGroup(groupId);
    if (!group) throw new Error('群组不存在');
    // [安全 2026-12-27 P2] 发送者必须是群成员（防本机任意用户向任意群注入消息）
    if (!this.isGroupMember(groupId, senderUserId)) {
      throw new Error('你不是该群成员，无法发言');
    }
    const chatId = humanChatId(groupId);
    const sender = this.localUsers().find((u) => u.id === senderUserId);
    const msgId = `lmsg-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const ts = Date.now();

    // 本地落库 + 广播
    addMessage({ id: msgId, chatId, senderType: 'user', senderId: senderUserId, content, type: 'text', timestamp: ts });
    // FIX-ALL: human message also mirrors into agents chat so AI sees it
    try {
      const aChat = agentChatId(groupId);
      const mirrorId = `${msgId}-mirror`;
      if (!messageExists(mirrorId)) {
        addMessage({ id: mirrorId, chatId: aChat, senderType: 'user', senderId: senderUserId, content, type: 'text', timestamp: ts });
        this.broadcast({ type: 'message.new', chatId: aChat, from: senderUserId, senderId: senderUserId, senderType: 'user', senderName: sender?.displayName, content, msgId: mirrorId, timestamp: ts });
      }
    } catch {}
    this.broadcast({ type: 'message.new', chatId, from: senderUserId, senderId: senderUserId, senderType: 'user', senderName: sender?.displayName, content, msgId, timestamp: ts });

    // 同步到其他成员引擎
    for (const peer of this.groupRemotePeers(groupId)) {
      const db = getDB();
      let wireContent = content;
      try {
        if (db && getPeerPublicKey(db, peer.instanceId)) {
          const enc = encryptForPeer(db, peer.instanceId, content);
          if (enc) wireContent = enc;
        }
      } catch {}
      const payload = { groupId, chatId, box: 'human', fromInstance: getLanInstanceId(), msg: { id: msgId, senderId: senderUserId, senderName: sender?.displayName, content: wireContent, ts } };
      sendToPeer(peer, '/api/lan/peer/group-message', payload).catch((e) => console.error('[LAN] group-message sync failed:', e.message));
    }
    return { ok: true, msgId };
  }

  /** 收到对方的公钥交换请求：保存其公钥并回传本机公钥。
   *  [安全 2026-12-27 P1] 公钥固定（pinning）：已登记公钥拒绝覆盖，防持 LAN_SECRET 的恶意邻居
   *  覆盖公钥后冒充该实例解密/伪造消息；重新配对需显式清除本地记录。
   *  来源绑定：fromInstance 必须等于接收端鉴权过的发送方（trustOf），不信请求体自报。 */
  handleKeyExchange(body: any): any {
    const { fromInstance, publicKey } = body || {};
    if (!fromInstance || !publicKey) return { error: 'missing fromInstance/publicKey' };
    const kxTrust = this.trustOf(body);
    if (kxTrust.sender && kxTrust.sender !== String(fromInstance)) {
      console.warn(`[LAN][Security] 拒绝 key-exchange：fromInstance ${fromInstance} 与鉴权发送方 ${kxTrust.sender} 不一致`);
      return { error: 'key-exchange 来源校验失败' };
    }
    try {
      const db = getDB();
      if (db) {
        const pinned = getPeerPublicKey(db, String(fromInstance));
        if (pinned && pinned !== String(publicKey)) {
          console.warn(`[LAN][Security] 拒绝覆盖 ${fromInstance} 的已固定公钥（重新配对需显式确认）`);
          return { error: 'peer public key pinned; re-pair required' };
        }
        setPeerPublicKey(db, String(fromInstance), String(publicKey));
        return { ok: true, publicKey: getIdentityPublicKeyB64(db) };
      }
    } catch (e) { return { error: (e as Error).message }; }
    return { error: 'DB not initialized' };
  }

  /** 主动向某邻居交换公钥 */
  async exchangeKeyWithPeer(peer: LanPeer): Promise<boolean> {
    try {
      const db = getDB();
      if (!db) return false;
      const resp = await sendToPeer(peer, '/api/lan/peer/key-exchange', {
        fromInstance: getLanInstanceId(),
        publicKey: getIdentityPublicKeyB64(db),
      });
      if (resp && resp.publicKey) {
        setPeerPublicKey(db, peer.instanceId, String(resp.publicKey));
        console.log('[E2EE] key exchange done with peer', peer.instanceId);
        return true;
      }
    } catch (e) { console.warn('[E2EE] key exchange failed:', (e as Error).message); }
    return false;
  }

  /** 收到群消息（对方引擎调用）：落库 + 本地广播（按 msgId 去重） */
  handleGroupMessage(body: any): any {
    const { chatId, msg } = body || {};
    if (!chatId || !msg) return { error: '缺少消息' };
    // E2EE: 加密消息用发送方实例公钥解密
    try {
      const fromInst = String(body.fromInstance || '');
      if (fromInst && msg.content && isE2EE(msg.content)) {
        const db = getDB();
        if (db) msg.content = decryptFromPeer(db, fromInst, msg.content);
      }
    } catch {}
    // 去重：已落库则直接返回，不再重复广播（否则前端会收到重复消息）
    if (msg.id && messageExists(msg.id)) return { ok: true, dedup: true };
    // FIX-20261220-group-sender-alias: 两台电脑各自第一个账号都是 10001，跨实例群里 senderId 会撞号
    // （收端 isMe 判断/昵称解析会认错人）。统一用 xlan:<instanceId>:<userId> 作 senderId，昵称进 metadata。
    const gFromInst = String(body.fromInstance || '');
    const gSelfInst = String(getLanInstanceId());
    const gRemoteSender = !!gFromInst && gFromInst !== gSelfInst;
    // [安全 2026-12-27 P2] 用户级成员校验 + chatId↔groupId 绑定：实例级 HMAC/relay 门禁不证明用户身份，
    // 发送者必须是该群已登记参与者；chatId 必须是该群双聊天之一，防借群消息通道向任意会话注入。
    const gGid = String(body.groupId || '');
    if (gGid) {
      if (!getLanGroup(gGid)) return { error: '群组不存在' };
      const gGidNorm = gGid.replace(/^langroup-/, '');
      const gOkChats = [humanChatId(gGid), agentChatId(gGid), humanChatId(gGidNorm), agentChatId(gGidNorm)];
      if (!gOkChats.includes(chatId)) return { error: 'chatId 与群组不匹配' };
      const gMembers = getLanGroupMembers(gGid) as any[];
      const gRawSid = String(msg.senderId || '');
      const gSenderAlias = gRemoteSender && gRawSid && !isXlanAlias(gRawSid) ? xlanAlias(gFromInst, gRawSid) : gRawSid;
      const gIsMember = gMembers.some((m) => String(m.user_id) === gRawSid || String(m.user_id) === gSenderAlias);
      if (!gIsMember) {
        console.warn(`[LAN][Security] 拒绝群消息：发送者 ${gSenderAlias} 不是群 ${gGid} 成员`);
        return { error: '发送者不是该群成员' };
      }
    }
    if (gRemoteSender) {
      const rawSid = String(msg.senderId || '');
      if (rawSid && !isXlanAlias(rawSid)) msg.senderId = xlanAlias(gFromInst, rawSid);
    }
    const gMeta: any = {};
    if (msg.reasoning) gMeta.reasoning = msg.reasoning;
    if (msg.senderName) gMeta.senderName = msg.senderName;
    if (gRemoteSender) gMeta.fromInstance = gFromInst;
    const gMetaOrUndef = Object.keys(gMeta).length ? gMeta : undefined;
    try {
    // FIX-ALL: route human-box messages into agents chat mirror too
    try {
      const box = body.box || '';
      if (box === 'human' && chatId.endsWith('-human')) {
        const gid = chatId.replace(/^langroup-/, '').replace(/-human$/, '');
        const aChat = agentChatId(gid);
        const mirrorId = `${msg.id || ''}-mirror`;
        if (mirrorId && !messageExists(mirrorId)) {
          addMessage({ id: mirrorId, chatId: aChat, senderType: msg.senderType || 'user', senderId: msg.senderId, content: msg.content, type: 'text', timestamp: msg.ts, metadata: gMetaOrUndef });
          this.broadcast({ type: 'message.new', chatId: aChat, from: msg.senderId, senderId: msg.senderId, senderType: msg.senderType || 'user', senderName: msg.senderName, content: msg.content, msgId: mirrorId, timestamp: msg.ts });
        }
      }
    } catch {}
      addMessage({ id: msg.id, chatId, senderType: msg.senderType || 'user', senderId: msg.senderId, content: msg.content, type: 'text', timestamp: msg.ts, metadata: gMetaOrUndef });
    } catch {
      // 并发写入触发主键冲突时兜底，视为已去重，避免向 peer 返回 500
      return { ok: true, dedup: true };
    }
    this.broadcast({ type: 'message.new', chatId, from: msg.senderId, senderId: msg.senderId, senderType: msg.senderType || 'user', senderName: msg.senderName, content: msg.content, msgId: msg.id, timestamp: msg.ts, reasoning: msg.reasoning });
    return { ok: true };
  }

  // ════════════════════════════════════════════
  // 智能体交互（多智能体编排）
  // ════════════════════════════════════════════

  /**
   * 在群智能体聊天里发起一个话题，触发各方灵犀引擎按编排模式回复。
   */
  async postAgentTopic(senderUserId: string, groupId: string, topic: string): Promise<any> {
    const group = getLanGroup(groupId);
    if (!group) throw new Error('群组不存在');
    // [安全 2026-12-27 P2] 发起者必须是群成员（防本机任意用户触发任意群的 Agent 编排）
    if (!this.isGroupMember(groupId, senderUserId)) {
      throw new Error('你不是该群成员，无法发起话题');
    }
    const chatId = agentChatId(groupId);
    const mode = (group.chat_mode as string) || 'free';
    const sender = this.localUsers().find((u) => u.id === senderUserId);
    const topicMsgId = `lmsg-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const ts = Date.now();

    // 话题作为用户消息落库 + 广播 + 同步
    addMessage({ id: topicMsgId, chatId, senderType: 'user', senderId: senderUserId, content: topic, type: 'text', timestamp: ts });
    this.broadcast({ type: 'message.new', chatId, from: senderUserId, senderId: senderUserId, senderType: 'user', senderName: sender?.displayName, content: topic, msgId: topicMsgId, timestamp: ts });
    const topicPayload = { groupId, chatId, box: 'agents', msg: { id: topicMsgId, senderId: senderUserId, senderName: sender?.displayName, content: topic, ts } };
    this.broadcastToGroup(groupId, '/api/lan/peer/group-message', topicPayload);

    // 异步编排各成员 Agent 回复
    this.orchestrateAgents(groupId, chatId, mode, topicMsgId, topic).catch((e) => {
      console.error('[LAN] 智能体编排失败:', e.message);
      this.broadcast({ type: 'error', chatId, message: `智能体编排失败: ${e.message}` });
    });
    return { ok: true, msgId: topicMsgId, mode };
  }

  // ════════════════════════════════════════════
  // 好友/群组管理（删除/退出）
  // ════════════════════════════════════════════

  /** 删除好友。notifyPeer=false 供 peer 回调入口使用——切断 A→B→A 无限乒乓通知（S7） */
  async removeFriend(userId: string, friendId: string, notifyPeer = true): Promise<any> {
    try {
      // 如果对方是远程用户，通知对方引擎删除好友关系
      // S7: snake_case 数据库行；此前 remote.instanceId 恒 undefined → 通知从未发出
      const remote = getLanRemoteIdentity(friendId) as any;
      const remoteInstanceId = remote ? String(remote.instance_id || '') : '';
      if (notifyPeer && remote && remoteInstanceId && remoteInstanceId !== getLanInstanceId()) {
        const peer = getLanPeer(remoteInstanceId);
        if (peer) {
          // S7: wire 传 raw ID + fromInstance，由接收方自行命名空间化。
          // userId = 对方本机 raw ID（从别名解析），friendId = 我的 raw ID
          const parsed = parseXlanAlias(friendId);
          try {
            await sendToPeer(peer, '/api/lan/peer/friend-remove', {
              userId: parsed ? parsed.rawUserId : friendId,
              friendId: userId,
              fromInstance: getLanInstanceId(),
            });
          } catch (e) {
            console.error('[LAN] 通知对方删除好友失败:', (e as Error).message);
          }
        }
      }

      deleteFriendshipByPair(userId, friendId);
      this.broadcast({ type: 'lan.friend.removed', chatId: LAN_SOCIAL_CHANNEL, userId, friendId, timestamp: Date.now() });
      return { ok: true };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }

  /**
   * [安全 2026-12-28 P1] 存量群群主回填（启动时跑一次，幂等）。
   * 老版本建群不写 owner_user_id、成员表一律 'member'，「是否群主」永远判不出来：
   * 删群门禁空转（谁都能删），改群模式又把真群主挡在外面。
   * 认定规则：本机实例的群 → 已标 owner 的行优先，否则取最早入群的本机成员
   * （createGroup 一直是先加创建者）。只补空值，绝不覆盖已有群主。
   */
  private repairLegacyGroupOwners() {
    try {
      const self = String(getLanInstanceId());
      for (const g of listLanGroups() as any[]) {
        if (String(g.owner_instance || '') !== self) continue;
        const local = (getLanGroupMembers(g.id) as any[]).filter((m) => !memberInst(m) || memberInst(m) === self);
        if (!local.length) continue;
        const owner = local.find((m) => String(m.role || '') === 'owner')
          || local.slice().sort((a, b) => Number(a.joined_at || 0) - Number(b.joined_at || 0))[0];
        const uid = String(owner?.user_id || '');
        if (!uid) continue;
        if (!String(g.owner_user_id || '')) setLanGroupOwnerUserId(g.id, uid);
        if (String(owner.role || '') !== 'owner') {
          addLanGroupMember(g.id, owner.user_id, owner.numeric_id, owner.display_name, owner.instance_id, 'owner', owner.agent_id);
        }
      }
    } catch (e) {
      console.warn('[LAN] 存量群群主回填失败:', (e as Error)?.message || (e as Error));
    }
  }

  /** 删除群组 */
  async deleteGroup(userId: string, groupId: string, notifyPeer = true): Promise<any> {
    try {
      const group = getLanGroup(groupId);
      if (!group) return { error: '群组不存在' };
      // [安全 2026-12-27 P1 / 2026-12-28 P1 收紧] 本机调用者必须是群主。
      // 老写法有三个空转口子：owner_instance 非本机时整段跳过、owner_user_id 为空时整段跳过、
      // 成员表 role 从不写 owner —— 结果任何本机登录用户都能删掉别人的群。
      // 现在失败关闭：认不出群主就拒绝（peer 通知路径 userId='' 已由路由层校验 owner_instance）。
      if (userId) {
        const explicitOwner = String((group as any).owner_user_id || '');
        // [安全 2026-12-28 P1] owner_user_id 只在「群主就在本机」时才可比对：跨引擎 userId 会撞号
        // （两台引擎的首个用户都叫 10001），不校验 owner_instance 等于把远端群主的身份白送给本机同号用户。
        const ownerIsLocal = String((group as any).owner_instance || '') === String(getLanInstanceId());
        const isOwner = this.isGroupOwner(groupId, userId)
          || (ownerIsLocal && !!explicitOwner && explicitOwner === String(userId));
        if (!isOwner) return { error: '只有群主可以删除群组' };
      }

      // 获取群成员中的远程实例，通知它们群组被删除
      const members = getLanGroupMembers(groupId);
      const notified = new Set<string>();
      for (const m of members) {
        const remote = getLanRemoteIdentity(m.user_id) as any;
        const rInst = remote ? String(remote.instance_id || '') : '';
        if (notifyPeer && remote && rInst && rInst !== getLanInstanceId() && !notified.has(rInst)) {
          notified.add(rInst);
          const peer = getLanPeer(rInst);
          if (peer) {
            try {
              await sendToPeer(peer, '/api/lan/peer/group-deleted', { groupId, name: group.name });
            } catch (e) {
              console.error('[LAN] 通知远程成员群组已删除失败:', (e as Error).message);
            }
          }
        }
      }

      deleteLanGroup(groupId);
      this.broadcast({ type: 'lan.group.deleted', chatId: LAN_SOCIAL_CHANNEL, groupId, timestamp: Date.now() });
      return { ok: true };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }

  /** 退出群组 */
  async leaveGroup(userId: string, groupId: string, notifyPeer = true): Promise<any> {
    try {
      const group = getLanGroup(groupId);
      if (!group) return { error: '群组不存在' };

      // 通知群内其他远程实例
      const members = getLanGroupMembers(groupId) as any[];
      // [安全 2026-12-27 P1] 退群者必须是该群已登记成员（防 peer 通知踢任意用户/本机越权退群）
      if (!members.some((m) => String(m.user_id) === String(userId))) {
        return { error: '你不是该群成员' };
      }
      const localUser = this.localUsers().find(u => u.id === userId);
      for (const m of members) {
        if (m.user_id === userId) continue;
        const remote = getLanRemoteIdentity(m.user_id) as any;
        const rInst = remote ? String(remote.instance_id || '') : '';
        if (notifyPeer && remote && rInst && rInst !== getLanInstanceId()) {
          const peer = getLanPeer(rInst);
          if (peer) {
            try {
              await sendToPeer(peer, '/api/lan/peer/group-member-left', {
                groupId, userId, displayName: localUser?.displayName || userId,
              });
            } catch { /* 静默 */ }
          }
        }
      }

      removeLanGroupMember(groupId, userId);
      this.broadcast({ type: 'lan.group.member_left', chatId: LAN_SOCIAL_CHANNEL, groupId, userId, timestamp: Date.now() });
      return { ok: true };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }

  /** 编排各成员 Agent（per-chatId 串行锁包装）。
   *  同一群的并发话题排队执行，避免回复交错、latestAgentMessage 回读串号、跨引擎重复同步。 */
  private orchestrateAgents(groupId: string, chatId: string, mode: string, triggerMsgId: string, topic: string): Promise<void> {
    const ORCH_TIMEOUT = 180_000;  // P1-11: 120秒超时，防止 Promise 永不 resolve 卡死队列
    const run = () => Promise.race([
      this.orchestrateAgentsCore(groupId, chatId, mode, triggerMsgId, topic),
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error(`编排超时(${ORCH_TIMEOUT/1000}s)`)), ORCH_TIMEOUT)),
    ]);
    const prev = this.orchLocks.get(chatId) ?? Promise.resolve();
    // 前一个无论成败，后续都继续（, run 兜底），失败的编排不会卡死队列
    const tail = prev.then(run, run);
    this.orchLocks.set(chatId, tail);
    tail.finally(() => { if (this.orchLocks.get(chatId) === tail) this.orchLocks.delete(chatId); }).catch(() => {});
    return tail;
  }

  /** 编排各成员 Agent。本机 Agent 直接 generateReply，远程 Agent 发 peer invoke。 */
  private async orchestrateAgentsCore(groupId: string, chatId: string, mode: string, triggerMsgId: string, topic: string) {
    const roster = this.buildRoster(groupId);
    const agents = roster.filter((r) => r.agentId);
    if (agents.length === 0) {
      this.broadcast({ type: 'lan.agent.note', chatId, message: '群里没有可用的灵犀引擎' });
      return;
    }

    // auto 模式：按话题特征 + 可用 Agent 数挑一个具体模式（与群聊 pickChatMode 同一套规则）
    let effMode = mode;
    if (mode === 'auto') {
      const picked = pickChatMode(String(topic || ''), agents.length);
      effMode = picked.mode;
      this.broadcast({ type: 'lan.agent.note', chatId, message: `🤖 自动模式：本次按「${effMode}」协作（${picked.reason}）` });
    }

    if (effMode === 'chain') {
      // 链式：串行，后者读前者输出
      let context = topic;
      for (let i = 0; i < agents.length; i++) {
        const a = agents[i];
        const prompt = `（链式协作第 ${i + 1}/${agents.length} 步）请基于上文继续：\n${context}`;
        const content = await this.invokeAgent(a, chatId, triggerMsgId, topic, prompt);
        if (content) context += `\n\n【${a.displayName}】${content}`;
      }
    } else if (effMode === 'route') {
      // 路由：只挑一个（轮询简化为第一个在线）
      const a = agents.find((x) => x.isLocal) || agents[0];
      await this.invokeAgent(a, chatId, triggerMsgId, topic);    } else if (effMode === 'debate') {
      // 辩论：① 各方立场并行开火 → ② 主持人总结（跨引擎多阶段）
      const stances = ['支持方', '反对方', '中立分析方', '批判性思维方'];
      const replies: string[] = [];
      await Promise.all(agents.map(async (a, i) => {
        const stance = stances[i % stances.length];
        const content = await this.invokeAgent(a, chatId, triggerMsgId, topic,
          `【辩论模式 - 你是${stance}】\n\n议题：${topic}\n\n请从「${stance}」的立场出发进行论述：1. 清晰表明立场；2. 给出 2-3 个论据；3. 引用事实或逻辑支撑；4. 避免人身攻击，针对议题不针对人。`);
        if (content) replies.push(`【${a.displayName}（${stance}）】\n${content}`);
      }));
      if (replies.length > 0) {
        await this.invokeAgent(agents[0], chatId, triggerMsgId, topic,
          `【辩论总结】\n\n以下是各方观点：\n${replies.join('\n\n').slice(0, 8000)}\n\n请作为中立的总结者，归纳各方主要观点，指出共识和分歧，给出综合评价。`);
      }
    } else if (effMode === 'roundtable') {
      // 圆桌：① 第1轮并行 → ② 第2轮（回应他人）→ ③ 主持人总结
      const maxRounds = 3;
      const round1: string[] = [];
      await Promise.all(agents.map(async (a) => {
        const content = await this.invokeAgent(a, chatId, triggerMsgId, topic,
          `【圆桌讨论 - 第 1 轮 / 共 ${maxRounds} 轮】\n\n议题：${topic}\n\n你是参与者之一。请发表你的看法：1. 对这个问题的理解；2. 你的建议或方案；3. 对其他成员可能的质疑点。稍后其他成员会回复你，保持开放态度。`);
        if (content) round1.push(`【${a.displayName}】\n${content}`);
      }));
      const round2: string[] = [];
      await Promise.all(agents.map(async (a) => {
        const content = await this.invokeAgent(a, chatId, triggerMsgId, topic,
          `【圆桌讨论 - 第 2 轮 / 共 ${maxRounds} 轮】\n\n以下是第一轮发言：\n${round1.join('\n\n').slice(0, 8000)}\n\n请基于以上内容，回应其他成员的观点，补充或修正你的看法。`);
        if (content) round2.push(`【${a.displayName}】\n${content}`);
      }));
      await this.invokeAgent(agents[0], chatId, triggerMsgId, topic,
        `【圆桌总结】\n\n以下是两轮讨论内容：\n${[...round1, ...round2].join('\n\n').slice(0, 12000)}\n\n圆桌讨论已结束。请作为主持人对本次讨论做一个简洁的总结，归纳各方达成的共识和主要分歧。`);
    } else if (effMode === 'vote') {
      // 投票：① 独立投票 → ② 开票统计（跨引擎多阶段）
      const votes: string[] = [];
      await Promise.all(agents.map(async (a) => {
        const content = await this.invokeAgent(a, chatId, triggerMsgId, topic,
          `【投票模式】\n\n议题：${topic}\n\n请投出你的一票。回复格式：\n✅ 我选择：选项X\n理由：（一句话说明为什么）`);
        if (content) votes.push(`【${a.displayName}】\n${content}`);
      }));
      if (votes.length > 0) {
        await this.invokeAgent(agents[0], chatId, triggerMsgId, topic,
          `【投票开票】\n\n以下是各位 AI 的投票结果：\n${votes.join('\n\n').slice(0, 8000)}\n\n请作为计票员：1. 统计每个选项的得票数；2. 用清单列出开票结果；3. 宣布得票最高的方案，并简述各方理由。`);
      }
    } else if (effMode === 'brainstorm') {
      // 头脑风暴：① 发散 → ② 收敛 → ③ 主持人汇总行动项（跨引擎三阶段）
      const ideas: string[] = [];
      await Promise.all(agents.map(async (a) => {
        const content = await this.invokeAgent(a, chatId, triggerMsgId, topic,
          `【头脑风暴 - 第 1 阶段：发散】\n\n议题：${topic}\n\n规则（必须遵守）：1. 只输出点子，不要解释过程；2. 禁止批评、禁止否定（包括自我否定）；3. 质大于量：给出 3-5 个具体、可执行的点子；4. 欢迎大胆、非常规的想法；5. 每个点子以「- 」开头，一句话说清。`);
        if (content) ideas.push(`【${a.displayName}】\n${content}`);
      }));
      const converged: string[] = [];
      await Promise.all(agents.map(async (a) => {
        const content = await this.invokeAgent(a, chatId, triggerMsgId, topic,
          `【头脑风暴 - 第 2 阶段：收敛】\n\n议题：${topic}\n\n以下是各成员的第一轮点子：\n${ideas.join('\n\n').slice(0, 8000)}\n\n请：1. 从【别人的点子】中挑 1-2 个最有潜力、最值得做的；2. 各用一句话说明：为什么值得做 + 怎么补全它；3. 也可以合并两个点子成一个更强的方案；4. 不要重复罗列自己的点子，不要客套。`);
        if (content) converged.push(`【${a.displayName}】\n${content}`);
      }));
      await this.invokeAgent(agents[0], chatId, triggerMsgId, topic,
        `【头脑风暴 - 第 3 阶段：汇总】\n\n议题：${topic}\n\n以下是各位成员的发散与收敛意见：\n${[...ideas, ...converged].join('\n\n').slice(0, 12000)}\n\n请作为主持人输出一份头脑风暴成果：1. 去重合并所有点子（明显重复的合并，保留表述更好的）；2. 按「可行性 × 创新性」挑出 Top 3；3. 每个入选点子给出一句落地建议（第一步做什么）；4. 最后输出「行动项」清单：编号 + 一句话。`);
    } else {
      // free：并行一轮
      await Promise.all(agents.map((a) => this.invokeAgent(a, chatId, triggerMsgId, topic)));
    }
  }

  /** 调用单个 Agent（本机直接跑，远程发 peer invoke），并把回复广播+同步给所有成员 */
  private async invokeAgent(entry: AgentRosterEntry, chatId: string, triggerMsgId: string, topic: string, customPrompt?: string): Promise<string> {
    if (entry.isLocal) {
      return this.runLocalAgent(entry, chatId, triggerMsgId, customPrompt);
    }
    // 远程：让对方引擎跑它自己的 Agent
    const peer = getLanPeer(entry.instanceId);
    if (!peer) {
      this.broadcast({ type: 'lan.agent.note', chatId, message: `${entry.displayName} 的引擎离线，跳过` });
      return '';
    }
    try {
      const resp = await sendToPeer(peer, '/api/lan/peer/agent-invoke', {
        chatId, agentId: entry.agentId, triggerMsgId, topic, customPrompt,
        groupId: chatId.replace(/^langroup-/, '').replace(/-agents$/, ''),
      }, { timeoutMs: 120000 });
      return resp?.content || '';
    } catch (e) {
      this.broadcast({ type: 'lan.agent.note', chatId, message: `${entry.displayName} 的引擎调用失败: ${(e as Error).message}` });
      return '';
    }
  }

  /** 本机 Agent 回复：流式广播 + 同步给其他成员。
   *  注意：router.generateReply 内部已把回复落库（id 形如 msg-xxx），此处不再重复 addMessage，
   *  而是回读刚落库的消息拿到权威 id，用它做最终广播与跨引擎同步，保证各成员引擎存的是同一个 msgId。 */
  private async runLocalAgent(entry: AgentRosterEntry, chatId: string, triggerMsgId: string, customPrompt?: string): Promise<string> {
    const agentId = entry.agentId!;
    const bubbleId = `lmsg-agent-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const agentSenderId = `agent:${agentId}`;
    let full = '';
    this.broadcast({ type: 'agent.streaming.start', chatId, from: agentSenderId, senderId: agentSenderId, senderType: 'agent', msgId: bubbleId, replyTo: triggerMsgId, timestamp: Date.now() });
    try {
      const reply = await this.router.generateReply(
        chatId, agentId, triggerMsgId,
        (chunk: string) => { full += chunk; this.broadcast({ type: 'agent.streaming.chunk', chatId, from: agentSenderId, senderId: agentSenderId, msgId: bubbleId, chunk }); },
        (thinkChunk: string) => { this.broadcast({ type: 'agent.streaming.think', chatId, from: agentSenderId, senderId: agentSenderId, msgId: bubbleId, think: thinkChunk }); },
        undefined,
        undefined,
        customPrompt
      );
      if (reply && !full) full = reply;
      if (reply && full !== reply) full = reply;
    } catch (e) {
      this.broadcast({ type: 'agent.streaming.end', chatId, from: agentSenderId, msgId: bubbleId, error: (e as Error).message });
      this.broadcast({ type: 'lan.agent.note', chatId, message: `${entry.displayName} 的灵犀引擎报错: ${(e as Error).message}` });
      return '';
    }
    // 关闭打字气泡
    this.broadcast({ type: 'agent.streaming.end', chatId, from: agentSenderId, msgId: bubbleId });

    // 回读 generateReply 刚落库的消息，拿到权威 id（保证跨引擎一致）
    const persisted = this.latestAgentMessage(chatId, agentId);
    const msgId = persisted?.id || bubbleId;
    const content = persisted?.content || full;
    const ts = persisted?.timestamp || Date.now();
    const reasoning = persisted?.reasoning || '';

    // 最终完整消息广播（用权威 id）
    this.broadcast({ type: 'message.new', chatId, from: agentSenderId, senderId: agentSenderId, senderType: 'agent', senderName: entry.displayName, content, msgId, replyTo: triggerMsgId, timestamp: ts, reasoning });
    // 同步给其他成员引擎（同一 msgId，落库去重）
    const groupId = chatId.replace(/^langroup-/, '').replace(/-agents$/, '');
    const payload = { groupId, chatId, box: 'agents', fromInstance: getLanInstanceId(), msg: { id: msgId, senderType: 'agent', senderId: agentId, senderName: entry.displayName, content, ts, reasoning } };
    this.broadcastToGroup(groupId, '/api/lan/peer/group-message', payload);
    return content;
  }

  /** 取某聊天里某 Agent 最新一条已落库消息 */
  private latestAgentMessage(chatId: string, agentId: string): { id: string; content: string; timestamp: number; reasoning: string } | null {
    const msgs = listMessages(chatId, 20) as any[];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.sender_id === agentId && m.sender_type === 'agent') {
        let reasoning = '';
        try {
          const md = typeof m.metadata === 'string' ? JSON.parse(m.metadata || '{}') : (m.metadata || {});
          reasoning = md.reasoning || md.reasoning_content || '';
        } catch {}
        return { id: m.id, content: m.content, timestamp: m.timestamp, reasoning };
      }
    }
    return null;
  }

  /** 收到远程引擎的 Agent 调用请求：跑本机指定 Agent，回复内容（并由 runLocalAgent 负责广播+同步） */
  async handleAgentInvoke(body: any): Promise<any> {
    const { chatId, agentId, triggerMsgId, customPrompt } = body || {};
    if (!chatId || !agentId) return { error: '缺少 chatId/agentId' };
    // 确认是本机 Agent
    const agents = this.manager.list();
    const agent = agents.find((a: any) => a.id === agentId);
    if (!agent) return { error: '该 Agent 不在本实例' };
    // 越权防护：校验该 Agent 确属此群成员，避免远程 peer 调用任意本机 Agent
    const invokeGroupId = chatId.replace(/^langroup-/, '').replace(/-agents$/, '');
    const invokeGroup = getLanGroup(invokeGroupId);
    if (!invokeGroup) return { error: '群组不存在' };
    const invokeMembers = getLanGroupMembers(invokeGroupId);
    if (!invokeMembers.some((m: any) => (m.agent_id || m.agentId) === agentId)) {
      return { error: '该 Agent 不在此群组中' };
    }
    // v5-P0-B 修复: 来源 IP 校验 fail-closed — 无来源 IP 或无法匹配群成员引擎 IP 时一律拒绝
    const reqIp = String(body._requestIp || '').replace(/^::ffff:/, ''); // P0-1: from body
    // P3: Mesh relay 来源校验 — _meshFromInstance 由本地分发器从已鉴权 relay 消息注入（远端 body 不可伪造）
    const meshFrom = String(body._meshFromInstance || '');
    const meshOk = !!meshFrom && invokeMembers.some((m: any) => {
      if (memberInst(m) === getLanInstanceId()) return false;
      const p = getLanPeer(memberInst(m)) as any;
      return !!p && p.meshRoute === meshFrom;
    });
    if (!meshOk) {
      // v5-P0-B 修复: 来源 IP 校验 fail-closed — 无来源 IP 或无法匹配群成员引擎 IP 时一律拒绝
      if (!reqIp) {
        console.warn('[LAN][Security] Agent invoke rejected: 缺少来源IP');
        return { error: '请求来源缺失，拒绝执行' };
      }
      const memberIps = new Set<string>();
      for (const m of invokeMembers) {
        if (memberInst(m) !== getLanInstanceId()) {
          const peer = getLanPeer(memberInst(m));
          if (peer?.lanIp && peer.lanIp !== 'mesh') memberIps.add(String(peer.lanIp).replace(/^::ffff:/, ''));
        }
      }
      if (memberIps.size === 0 || !memberIps.has(reqIp)) {
        console.warn('[LAN][Security] Agent invoke rejected:', reqIp, 'expected:', [...memberIps]);
        return { error: '请求来源不在群组成员中' };
      }
    }
    const entry: AgentRosterEntry = {
      userId: agent.userId || agent.user_id, displayName: agent.displayName || agent.display_name, agentId: agent.id,
      instanceId: getLanInstanceId(), isLocal: true,
    };
    const content = await this.runLocalAgent(entry, chatId, triggerMsgId || (`remote-${Date.now()}`), customPrompt);
    return { ok: true, content };
  }

  // ════════════════════════════════════════════
  // 工具方法
  // ════════════════════════════════════════════

  /** 群成员对应的远程邻居实例（去重，排除自己） */
  /**
   * P3 安全门禁：Mesh relay 调用方准入校验。
   * relay 消息由平台以 MESH_TOKEN 鉴权实例身份，但不校验业务成员关系，
   * 因此对群组类操作必须确认「调用方实例确实是该群的远程成员」，否则任意
   * 持有 MESH_TOKEN 的对端都能改写本机群配置、注入群消息。
   * 未知群（如建群同步首次到达）放行，由各 handler 自行幂等建群。
   */
  isMeshPeerAllowed(rpcPath: string, groupId: string | undefined, fromMeshInstance: string): boolean {
    if (!groupId) return false;
    const members = getLanGroupMembers(groupId);
    // [安全 2026-12-27 P1] 群尚未在本机物化时只放行「成员加入」这一条建群路径（handler 内已锚定 sender===owner），
    // 其余 gated 路径（群模式/邀请接受/agent-invoke/解散/退群）对不存在的群一律 fail-closed。
    if (!members.length) return rpcPath.endsWith('/group-member-added');
    return members.some((m: any) => {
      if (memberInst(m) === getLanInstanceId()) return false;
      const p = getLanPeer(memberInst(m)) as any;
      return !!p && p.meshRoute === fromMeshInstance;
    });
  }

  /** [安全 2026-12-28 P1] 本机用户是否为该群成员（user_id + 本机实例双匹配；跨实例同号用户不算；无 instance_id 的旧数据视为本机） */
  isGroupMember(groupId: string, userId?: string | null): boolean {
    if (!userId) return false;
    const self = getLanInstanceId();
    return (getLanGroupMembers(groupId) as any[]).some((m) =>
      String(m.user_id) === String(userId) && (!memberInst(m) || memberInst(m) === self));
  }
  /** [安全 2026-12-28 P1] 本机用户是否为该群群主 */
  isGroupOwner(groupId: string, userId?: string | null): boolean {
    if (!userId) return false;
    const self = getLanInstanceId();
    return (getLanGroupMembers(groupId) as any[]).some((m) =>
      String(m.user_id) === String(userId) && String(m.role || '') === 'owner' && (!memberInst(m) || memberInst(m) === self));
  }
  /** [安全 2026-12-28 P1] 某实例是否有成员在该群（旧数据无 owner_instance 时的退化校验） */
  isGroupMemberInstance(groupId: string, instanceId?: string): boolean {
    if (!instanceId) return false;
    return (getLanGroupMembers(groupId) as any[]).some((m) => memberInst(m) === instanceId);
  }
  private groupRemotePeers(groupId: string): LanPeer[] {
    const members = getLanGroupMembers(groupId);
    const peers: LanPeer[] = [];
    for (const m of members) {
      if (memberInst(m) === getLanInstanceId()) continue;
      const p = getLanPeer(memberInst(m));
      if (p && !peers.some((x) => x.instanceId === p.instanceId)) peers.push(p);
    }
    return peers;
  }

  /** 群成员里所有远程实例 ID（含当前离线的，去重，排除自己）——用于离线补发 */
  private groupRemoteInstanceIds(groupId: string): string[] {
    const ids = new Set<string>();
    for (const m of getLanGroupMembers(groupId)) {
      if (memberInst(m) && memberInst(m) !== getLanInstanceId()) ids.add(memberInst(m) as string);
    }
    return [...ids];
  }

  /**
   * 群消息广播同步：在线邻居立即直发，离线邻居入 outbox 待其上线后补发。
   * 替代原先只对在线 peer fire-and-forget 的同步，避免离线成员永久丢消息。
   */
  private broadcastToGroup(groupId: string, path: string, body: any): void {
    const online = this.groupRemotePeers(groupId);
    const onlineIds = new Set(online.map((p) => p.instanceId));
    for (const peer of online) {
      let wireBody = body;
      try {
        const db = getDB();
        if (db && body && body.msg && typeof body.msg.content === 'string' && !isE2EE(body.msg.content) && getPeerPublicKey(db, peer.instanceId)) {
          const enc = encryptForPeer(db, peer.instanceId, body.msg.content);
          if (enc) wireBody = { ...body, msg: { ...body.msg, content: enc } };
        }
      } catch {}
      sendToPeer(peer, path, wireBody).catch(() => {
        // 直发失败（可能刚掉线）→ 入队补发
        this.enqueueForPeer(peer.instanceId, path, wireBody);
      });
    }
    for (const instanceId of this.groupRemoteInstanceIds(groupId)) {
      if (!onlineIds.has(instanceId)) this.enqueueForPeer(instanceId, path, body);
    }
  }

  /** 入离线补发队列（每个 peer 最多保留 200 条，且丢弃超过 1 小时的旧消息） */
  private enqueueForPeer(instanceId: string, path: string, body: any): void {
    const now = Date.now();
    let q = this.outbox.get(instanceId);
    if (!q) { q = []; this.outbox.set(instanceId, q); }
    let wireBody = body;
    try {
      const db = getDB();
      if (db && body && body.msg && typeof body.msg.content === 'string' && !isE2EE(body.msg.content) && getPeerPublicKey(db, instanceId)) {
        const enc = encryptForPeer(db, instanceId, body.msg.content);
        if (enc) wireBody = { ...body, msg: { ...body.msg, content: enc }, fromInstance: body.fromInstance || getLanInstanceId() };
      }
    } catch {}
    q.push({ path, body: wireBody, ts: now });
    // 去重：同一 msg.id 只留最新（避免重复补发同一条群消息）
    const seen = new Set<string>();
    const dedup: typeof q = [];
    for (let i = q.length - 1; i >= 0; i--) {
      const mid = q[i].body?.msg?.id;
      if (mid) { if (seen.has(mid)) continue; seen.add(mid); }
      dedup.unshift(q[i]);
    }
    //  pruning: 过期 + 限量
    const pruned = dedup.filter((it) => now - it.ts < 3600_000).slice(-200);
    this.outbox.set(instanceId, pruned);
    this.persistOutbox();
  }

  /** P1-6: 从数据库加载离线队列 */
  private loadOutboxFromDB(): void {
    try {
      const db = getDB();
      if (!db) return;
      // 确保表存在
      db.run(`CREATE TABLE IF NOT EXISTS lan_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        instance_id TEXT NOT NULL,
        path TEXT NOT NULL,
        body TEXT NOT NULL,
        ts INTEGER NOT NULL
      )`);
      const stmt = db.prepare('SELECT instance_id, path, body, ts FROM lan_outbox ORDER BY ts ASC');
      stmt.bind();
      while (stmt.step()) {
        const row = stmt.getAsObject() as any;
        let q = this.outbox.get(row.instance_id);
        if (!q) { q = []; this.outbox.set(row.instance_id, q); }
        try {
          q.push({ path: row.path, body: JSON.parse(row.body), ts: row.ts });
        } catch { /* 损坏的 JSON 跳过 */ }
      }
      stmt.free();
      const total = [...this.outbox.values()].reduce((s, q) => s + q.length, 0);
      if (total > 0) console.log(`[LAN] 离线队列已加载: ${this.outbox.size} 个邻居, ${total} 条待补发`);
    } catch (e) {
      console.warn('[LAN] 加载离线队列失败:', (e as Error).message);
    }
  }

  /** P1-6: 持久化离线队列到数据库 */
  private persistOutbox(): void {
    try {
      const db = getDB();
      if (!db) return;
      db.run('DELETE FROM lan_outbox');
      for (const [instanceId, queue] of this.outbox.entries()) {
        for (const item of queue) {
          db.run('INSERT INTO lan_outbox (instance_id, path, body, ts) VALUES (?, ?, ?, ?)',
            [instanceId, item.path, JSON.stringify(item.body), item.ts]);
        }
      }
    } catch (e) {
      console.warn('[LAN] 持久化离线队列失败:', (e as Error).message);
    }
  }

  /** 把离线队列补发给已上线的邻居；成功即移除，失败保留待下次。 */
  private async flushOutbox(): Promise<void> {
    if (this.outbox.size === 0) return;
    const now = Date.now();
    for (const [instanceId, queue] of [...this.outbox.entries()]) {
      if (!queue || queue.length === 0) { this.outbox.delete(instanceId); continue; }
      const peer = getLanPeer(instanceId);
      if (!peer) {
        // 仍离线：清掉过期项
        const fresh = queue.filter((it) => now - it.ts < 3600_000);
        if (fresh.length) this.outbox.set(instanceId, fresh); else this.outbox.delete(instanceId);
        continue;
      }
      const remaining: typeof queue = [];
      for (const item of queue) {
        if (now - item.ts >= 3600_000) continue; // 过期丢弃
        try {
          await sendToPeer(peer, item.path, item.body, { retries: 0 });
        } catch {
          remaining.push(item); // 失败保留，下轮再试
        }
      }
      if (remaining.length) this.outbox.set(instanceId, remaining); else this.outbox.delete(instanceId);
    }
    // P1-6d: 同步内存变化到数据库，防止进程重启后重复补发
    this.persistOutbox();
  }

  /** 群成员编排视图 */
  private buildRoster(groupId: string): AgentRosterEntry[] {
    // FIX-20261220-group-agentid: 库里 agent_id 可能是历史 null，本机成员现算、远程成员查身份缓存兜底
    return (getLanGroupMembers(groupId) as any[]).map((m) => {
      const isLocal = m.instance_id === getLanInstanceId();
      let agentId: string | undefined = m.agent_id || undefined;
      if (!agentId && isLocal) {
        const lu = this.localUsers().find((u) => String(u.id) === String(m.user_id));
        if (lu && lu.agentId) agentId = lu.agentId;
      }
      if (!agentId) {
        try {
          const rid: any = getLanRemoteIdentity(String(m.user_id)) || getLanRemoteIdentityByNumericId(Number(m.numeric_id));
          if (rid && rid.agent_id) agentId = String(rid.agent_id);
        } catch { /* 忽略 */ }
      }
      return { userId: m.user_id, numericId: m.numeric_id, displayName: m.display_name, agentId, instanceId: m.instance_id, isLocal };
    });
  }

  // ════════════════════════════════════════════
  // 私聊（好友 1v1）消息同步 —— E2EE 加密传输
  // ════════════════════════════════════════════

  /** 本机用户给远程好友发私聊：落库 + 广播 + E2EE 加密后发给对方引擎 */
  async sendPrivateMessage(senderUserId: string, friendUserId: string, content: string): Promise<any> {
    // S7: snake_case 身份行 + 实例命名空间；四元组规范私聊 ID（双侧对称）
    const remote = getLanRemoteIdentity(friendUserId) as any;
    if (!remote) throw new Error('对方不是远程好友');
    // [安全 2026-12-27 P2] 私聊仅限好友：身份缓存存在 ≠ 好友关系（防向任意远程用户发起私聊）
    if (!(listFriends(senderUserId) as any[]).some((f) => String(f.friendId) === String(friendUserId))) {
      throw new Error('对方不是你的好友，无法发送私聊消息');
    }
    const remoteInstanceId = String(remote.instance_id || '');
    const parsed = parseXlanAlias(friendUserId);
    const remoteRawId = parsed ? parsed.rawUserId : friendUserId;
    const chatId = parsed && remoteInstanceId
      ? this.ensurePrivateChat(senderUserId, friendUserId, remote.agent_id || undefined,
          makeCrossEnginePrivateChatId(getLanInstanceId(), senderUserId, remoteInstanceId, remoteRawId))
      : this.ensurePrivateChat(senderUserId, friendUserId, remote.agent_id || undefined);
    const sender = this.localUsers().find((u) => u.id === senderUserId);
    const msgId = `lmsg-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const ts = Date.now();

    addMessage({ id: msgId, chatId, senderType: 'user', senderId: senderUserId, content, type: 'text', timestamp: ts });
    this.broadcast({ type: 'message.new', chatId, from: senderUserId, senderId: senderUserId, senderType: 'user', senderName: sender?.displayName, content, msgId, timestamp: ts });

    // S7: wire 的 toUserId 传对方本机 raw ID（而非本机给对方的别名），附 toInstance 供接收方归一
    const wireBase = { chatId, fromInstance: getLanInstanceId(), fromUserId: senderUserId, toUserId: remoteRawId, toInstance: remoteInstanceId };
    const peer = getLanPeer(remoteInstanceId);
    if (!peer) {
      this.enqueueForPeer(remoteInstanceId, '/api/lan/peer/private-message', { ...wireBase, msg: { id: msgId, content, ts } });
      return { ok: true, msgId, queued: true };
    }
    const db = getDB();
    let wireContent = content;
    try {
      if (db && getPeerPublicKey(db, remoteInstanceId)) {
        const enc = encryptForPeer(db, remoteInstanceId, content);
        if (enc) wireContent = enc;
      }
    } catch {}
    try {
      await sendToPeer(peer, '/api/lan/peer/private-message', { ...wireBase, msg: { id: msgId, content: wireContent, ts } });
    } catch {
      this.enqueueForPeer(remoteInstanceId, '/api/lan/peer/private-message', { ...wireBase, msg: { id: msgId, content: wireContent, ts } });
      return { ok: true, msgId, queued: true };
    }
    return { ok: true, msgId };
  }

  /** 收到对方引擎的私聊消息：E2EE 解密 + 落库 + 广播 */
  handlePrivateMessage(body: any): any {
    const { chatId, fromInstance, fromUserId, toUserId, msg } = body || {};
    if (!msg || !fromInstance || !fromUserId) return { error: '缺少私聊消息字段' };
    // S7: 发送方按来源实例命名空间化（与本机好友列表的 friendId 别名一致）；
    // 接收方归一：指向本实例的别名剥回 raw 本地 ID。
    const senderAlias = fromInstance !== getLanInstanceId()
      ? xlanAlias(String(fromInstance), String(fromUserId)) : String(fromUserId);
    let localTo = String(toUserId || '');
    const toParsed = parseXlanAlias(localTo);
    if (toParsed && toParsed.instanceId === getLanInstanceId()) localTo = toParsed.rawUserId;
    // [安全 2026-12-27 P2] 私聊消息必须来自收件人的好友，且收件人是本机真实用户；
    // 实例级鉴权不证明用户关系，防任意邻居向本机用户注入私聊/凭空建会话。
    if (!localTo || !this.localUsers().some((u) => String(u.id) === localTo)) {
      return { error: '收件人不是本机用户' };
    }
    if (!(listFriends(localTo) as any[]).some((f) => String(f.friendId) === senderAlias)) {
      console.warn(`[LAN][Security] 拒绝私聊消息：${senderAlias} 不是 ${localTo} 的好友`);
      return { error: '发送者不是收件人好友' };
    }
    try {
      if (msg.content && isE2EE(msg.content)) {
        const db = getDB();
        if (db) msg.content = decryptFromPeer(db, String(fromInstance), msg.content);
      }
    } catch {}
    if (msg.id && messageExists(msg.id)) return { ok: true, dedup: true };
    // S7: 优先用 wire 携带的规范 ID（双方同一四元组计算）；缺失时本地计算
    const localChatId = chatId || makeCrossEnginePrivateChatId(
      getLanInstanceId(), localTo, String(fromInstance), String(fromUserId));
    if (!getChatById(localChatId)) {
      createChat(localChatId, 'private');
      if (localTo) this.safeAddParticipant(`p-${localChatId}-1`, localChatId, localTo, undefined, 'member');
      this.safeAddParticipant(`p-${localChatId}-2`, localChatId, senderAlias, undefined, 'member');
    }
    const senderIdentity = getLanRemoteIdentity(senderAlias) as any;
    addMessage({ id: String(msg.id || (`rmt-${Date.now().toString(36)}`)), chatId: localChatId, senderType: 'user', senderId: senderAlias, content: String(msg.content || ''), type: 'text', timestamp: Number(msg.ts) || Date.now() });
    this.broadcast({ type: 'message.new', chatId: localChatId, from: senderAlias, senderId: senderAlias, senderType: 'user', senderName: senderIdentity?.display_name || undefined, content: String(msg.content || ''), msgId: String(msg.id), timestamp: Number(msg.ts) || Date.now() });
    return { ok: true };
  }

  /** 建/取私聊（双方用户 + 双方 agent） */
  private ensurePrivateChat(userA: string, userB: string, remoteAgentId?: string, forcedChatId?: string): string {
    const chatId = forcedChatId || makePrivateChatId(userA, userB);
    if (!getChatById(chatId)) {
      createChat(chatId, 'private');
      this.safeAddParticipant(`p-${chatId}-1`, chatId, userA, undefined, 'member');
      this.safeAddParticipant(`p-${chatId}-2`, chatId, userB, undefined, 'member');
      const aAgent = getAgentByUserId(userA);
      if (aAgent) this.safeAddParticipant(`p-${chatId}-a1`, chatId, undefined, aAgent.id, 'agent');
      if (remoteAgentId) this.safeAddParticipant(`p-${chatId}-a2`, chatId, undefined, remoteAgentId, 'agent');
    }
    return chatId;
  }

  private findFriendshipById(id: string): any {
    return getFriendshipById(id);
  }

  private findFriendshipByPair(fromUserId: string, toUserId: string): any {
    return getFriendshipByPair(fromUserId, toUserId);
  }
}

/** 兼容 DB 行(snake_case) 与内存对象(camelCase) 的实例 ID 取值 */
function memberInst(m: any): string { return (m && (m.instance_id ?? m.instanceId)) || ''; }
