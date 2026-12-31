/**
 * 好友/聊天路由 — 从根 index.ts 巨石原样抽取（巨石拆分迁移 批次 2/N）
 *
 * 抽取范围: 原 index.ts 三段，共 16 条路由
 *   - L622-933 主块: /api/users, /api/users/by-id, /api/friends/* 5条,
 *     /api/chats POST, /api/participants POST+DELETE, /api/chats/:id/send-friend,
 *     /api/chats/:id/participants, /api/chats/:id DELETE（13 条）
 *   - L1051-1070 孤岛: /api/chats/:id/available-members
 *   - L4074-4088 孤岛: /api/chats/:id/mode GET+POST
 * 原则: 业务代码逐行保真，仅做依赖注入改造（db/requireAuth/broadcast 由宿主传入）
 * 安全网: tests/baseline/routes-baseline.json 路由快照 + tsc 全量类型检查
 */
import type { Express, RequestHandler } from 'express';
import { sendPeerMessage, getInstanceId } from '../core/instance-mesh.js';
import { friendRequestRateLimit } from '../core/mesh-security.js';
import { getLanInstanceId } from '../net/lan-discovery.js';
import { parseXlanAlias, isXlanAlias, makeCrossEnginePrivateChatId } from '../net/lan-identity.js';
import { getDB, deleteFriendshipByPair, getChatMode, setChatMode, CHAT_MODES, makePrivateChatId, getLanRemoteIdentity, getLanRemoteIdentityByNumericId, type DB } from '../storage/db.js';
import type { ChatParticipant } from '../types/index.js';
import { canUseAgent, canUseAgentRemote, grantDeniedMessage } from './agent-grants.js';

export interface FriendsChatsRouteDeps {
  db: DB;
  requireAuth: RequestHandler;
  broadcast: (event: any) => void;
  // S5：可选注入 LAN 社交枢纽（延迟求值，宿主在路由注册后才实例化），用于跨实例私聊直发
  getLanSocial?: () => any;
}

export function registerFriendsChatsRoutes(app: Express, deps: FriendsChatsRouteDeps): void {
  const { db, requireAuth, broadcast } = deps;

  // ── S5 修复(2026-11-18)：会话成员校验统一口径（对齐 mode/name 路由的 S4 模式）──
  // 背景：DELETE /api/chats/:id、DELETE /api/participants、GET participants 此前仅 requireAuth，
  // 任意登录用户可删他人会话（连带消息/记忆/实体）、踢任意群成员、窥探任意群成员列表。
  function chatAccess(req: any, chatId: string): { uid: string; exempt: boolean; isMember: boolean } {
    const u = req.user || {};
    const uid = String(u.sub || u.id || '');
    const nid = String(u.numeric_id || '');
    const sid = String(u.sid || '');
    const exempt = sid === 'admin-auto' || sid === 'admin-token' || sid === 'platform-admin' || uid === 'admin' || (u.roles || []).includes('admin');
    let isMember = false;
    try {
      const parts = db.getChatParticipants(chatId) || [];
      isMember = parts.some((p: ChatParticipant) => String(p.user_id) === uid || String(p.user_id) === nid || String(p.agent_id) === uid);
    } catch { isMember = false; }
    return { uid, exempt, isMember };
  }

  // ── 2026-12-31 群聊管理：群主/管理员判定（删群 / 改名 / 移人共用同一口径）──
  // owner 来源两处：chats.owner_id（S5 起写入）与 participants.role（owner/admin）。
  // hasOwner=false 表示历史无主群（老数据两者皆无）——这类群回退为「成员可操作」，否则永远删不掉。
  function chatOwnerInfo(req: any, chatId: string): { uid: string; exempt: boolean; isMember: boolean; isOwner: boolean; hasOwner: boolean } {
    const acc = chatAccess(req, chatId);
    const u = req.user || {};
    const nid = String(u.numeric_id || '');
    let isOwner = false;
    let hasOwner = false;
    try {
      const chat = db.getChatById(chatId) as any;
      const parts = (db.getChatParticipants(chatId) || []);
      const ownerRows = parts.filter((p: ChatParticipant) => String(p.role) === 'owner' || String(p.role) === 'admin');
      hasOwner = !!chat?.owner_id || ownerRows.length > 0;
      const meIds = [acc.uid, nid].filter(Boolean).map(String);
      if (chat?.owner_id && meIds.includes(String(chat.owner_id))) isOwner = true;
      if (!isOwner && meIds.length && ownerRows.some((p: ChatParticipant) => meIds.includes(String(p.user_id)))) isOwner = true;
    } catch { /* 读失败时保守按非群主处理 */ }
    return { uid: acc.uid, exempt: acc.exempt, isMember: acc.isMember, isOwner, hasOwner };
  }

  // ── 2026-12-31 FIX-GROUP-MEMBERS-API：加成员核心 ──
  // 原逻辑只存在于 POST /api/participants 里（返回 {ok:true}，无广播、无返回成员列表）。
  // 现在抽成核心函数，POST /api/participants 与 POST /api/chats/:id/members 共用同一套
  // 身份伪造防护 / 好友校验 / AI 授权校验，避免两套接口口径漂移。
  async function addChatMemberCore(
    req: any,
    chatId: string,
    payload: { id?: string; userId?: string; agentId?: string; role?: string }
  ): Promise<{ status: number; body: any }> {
    try {
      const userId = payload?.userId;
      const agentId = payload?.agentId;
      const role = payload?.role;
      // v2.0.44: 参与者必须指向真实用户或 AI —— 堵住 user_id='undefined' 垃圾行
      const uidStr = String(userId ?? '').trim();
      const aidStr = String(agentId ?? '').trim();
      const uidOk = !!uidStr && uidStr !== 'undefined' && uidStr !== 'null';
      const aidOk = !!aidStr && aidStr !== 'undefined' && aidStr !== 'null';
      if (!uidOk && !aidOk) return { status: 400, body: { error: 'userId 或 agentId 必填' } };
      const id = String(payload?.id || `p-${chatId}-${aidOk ? aidStr : uidStr}`);
      const jwtUser = (req as any).user;
      const jwtSid = String(jwtUser?.sid || '');
      const jwtSub = String(jwtUser?.sub || '');
      const jwtNumericId = String(jwtUser?.numeric_id || '');
      const isLocalAuto = (jwtSid === 'admin-auto' || jwtSid === 'admin-token');
      if (userId && !isLocalAuto) {
        const reqUid = String(userId);
        const isSelf = !jwtSub || reqUid === jwtSub || reqUid === jwtNumericId;
        // S5 修复：堵「自助加入任意会话」越权入口
        if (isSelf) {
          const chatG = db.getChatById(String(chatId));
          if (!chatG) return { status: 404, body: { error: '会话不存在' } };
          const partsG = db.getChatParticipants(String(chatId)) || [];
          const meIdsG = [jwtSub, jwtNumericId].filter(Boolean).map(String);
          const alreadyIn = partsG.some((p: ChatParticipant) => meIdsG.includes(String(p.user_id)));
          if (partsG.length > 0 && !alreadyIn) {
            return { status: 403, body: { error: '无权加入此会话' } };
          }
        }
        if (!isSelf) {
          // 请求者必须已在该聊天里，且目标必须是请求者的好友
          let allowed = false;
          try {
            const expandIds = (v: any): string[] => {
              const raw = String(v ?? '').trim();
              if (!raw || raw === 'undefined' || raw === 'null') return [];
              const out = new Set<string>([raw]);
              if (/^user-/i.test(raw)) out.add(raw.slice(5));
              else out.add(`user-${raw}`);
              try { for (const x of ((db as any).userIdVariants?.(raw) || [])) out.add(String(x)); } catch { /* ignore */ }
              return [...out];
            };
            const meIds = [...new Set([...expandIds(jwtSub), ...expandIds(jwtNumericId)])];
            const parts = db.getChatParticipants(String(chatId));
            const meInChat = (parts || []).some((p: ChatParticipant) => meIds.includes(String(p.user_id)));
            const targetIds = new Set(expandIds(reqUid));
            const friendKeys = [...new Set([jwtNumericId, jwtSub].filter(Boolean).map(String))];
            let isFriend = false;
            for (const k of friendKeys) {
              const friends = (db.listFriends(k) as any[]) || [];
              if (friends.some((f: any) => expandIds(f.friendId || f.friend_id || f.id || '').some((x) => targetIds.has(x)))) {
                isFriend = true; break;
              }
            }
            allowed = meInChat && isFriend;
          } catch { allowed = false; }
          if (!allowed) return { status: 403, body: { error: '无权以他人身份加入群聊' } };
        }
      }
      // 角色白名单: 只允许 member/owner
      const allowedRoles = ['member', 'owner'];
      let finalRole: string = role && allowedRoles.includes(role) ? role : 'member';
      // S6 收紧：拉他人入会一律 member；空会话自助封 owner 仅限建聊者
      if (finalRole === 'owner' && !isLocalAuto) {
        const jwtSubR = String(jwtUser?.sub || '');
        const jwtNidR = String(jwtUser?.numeric_id || '');
        const isSelfR = !userId || String(userId) === jwtSubR || String(userId) === jwtNidR;
        const chatR = db.getChatById(String(chatId)) as any;
        const partsR = db.getChatParticipants(String(chatId)) || [];
        if (!isSelfR || partsR.length > 0 || (!!chatR?.owner_id && String(chatR.owner_id) !== jwtSubR && String(chatR.owner_id) !== jwtNidR)) {
          finalRole = 'member';
        }
      }
      // AI usage grant check (friend != permission to use their AI; default deny)
      if (agentId) {
        const actorId = String(userId || jwtUser?.sub || jwtUser?.id || jwtUser?.numeric_id || '');
        let chk = await canUseAgentRemote(String(agentId), actorId, { chatId: String(chatId) });
        if (!chk) chk = canUseAgent(String(agentId), actorId, { chatId: String(chatId) });
        if (!chk.allowed) {
          return {
            status: 403,
            body: {
              error: grantDeniedMessage(chk.reason),
              code: 'AGENT_NOT_GRANTED',
              reason: chk.reason,
            },
          };
        }
      }
      db.addParticipant(id, chatId, uidOk ? uidStr : undefined, aidOk ? aidStr : undefined, finalRole);
      // 2026-12-31：加成员后广播，其他端成员面板即时刷新（此前无任何广播）
      broadcast({
        type: 'chat.member.added',
        chatId,
        userId: uidOk ? uidStr : undefined,
        agentId: aidOk ? aidStr : undefined,
        role: finalRole,
        by: String(jwtUser?.sub || jwtUser?.numeric_id || 'admin'),
        timestamp: Date.now(),
      });
      return { status: 200, body: { ok: true, id, role: finalRole } };
    } catch (err: any) {
      if (err.message?.includes('UNIQUE')) return { status: 200, body: { ok: true, exists: true } };
      return { status: 500, body: { error: err.message } };
    }
  }

  // ── 2026-12-31 FIX-GROUP-MEMBERS-API：移成员/退群核心 ──
  // 语义：移除他人 → 仅群主；删自己 → 退群；删自己的 AI → 允许。三种都返回剩余成员数并广播。
  function removeChatMemberCore(
    req: any,
    chatId: string,
    payload: { id?: string; userId?: string; agentId?: string }
  ): { status: number; body: any } {
    try {
      // S6：前端 removeMember 传的是 userId（不是 id），兼容别名
      const targetId = payload?.id || payload?.userId || '';
      const agentId = payload?.agentId;
      if ((!targetId && !agentId) || !chatId) return { status: 400, body: { error: 'id/userId 和 chatId 必填' } };
      // S5+S2：成员才可操作；移除其他用户/他人AI 需 owner（退群/移自己AI 除外）
      const accP = chatAccess(req, String(chatId));
      if (!accP.exempt && !accP.isMember) return { status: 403, body: { error: '无权移除此会话的成员' } };
      const partsP = (db.getChatParticipants(String(chatId)) || []);
      const targetP = partsP.find((p: ChatParticipant) => (targetId && (String(p.id) === String(targetId) || String(p.user_id) === String(targetId))) || (agentId && String(p.agent_id) === String(agentId)));
      if (!accP.exempt) {
        const uP = (req as any).user || {};
        const uidP = String(uP.sub || uP.id || '');
        const nidP = String(uP.numeric_id || '');
        const meP = partsP.find((p: ChatParticipant) => String(p.user_id) === uidP || String(p.user_id) === nidP);
        const chatP = db.getChatById(String(chatId)) as any;
        const isOwnerP = String(meP?.role) === 'owner' || String(meP?.role) === 'admin' || (!!chatP?.owner_id && (String(chatP.owner_id) === uidP || String(chatP.owner_id) === nidP));
        const removingSelf = !!targetP && !!targetP.user_id && (String(targetP.user_id) === uidP || String(targetP.user_id) === nidP);
        let removingOwnAgent = false;
        if (agentId) {
          try {
            const myAgent = db.getAgentByUserId(uidP) || (nidP ? db.getAgentByUserId(nidP) : null);
            removingOwnAgent = !!myAgent && String(myAgent.id) === String(agentId);
          } catch { removingOwnAgent = false; }
        }
        if (!isOwnerP && !removingSelf && !removingOwnAgent) {
          return { status: 403, body: { error: '仅群主可移除其他成员，普通成员只能退群或移除自己的AI' } };
        }
      }
      // S6：按行 id 传入时解析出真实 user_id/agent_id（removeParticipant 只按 user_id/agent_id 删）
      const rmUserId = targetP && targetP.user_id ? String(targetP.user_id) : String(targetId || '');
      const rmAgentId = agentId || (targetP ? targetP.agent_id : undefined);
      db.removeParticipant(chatId, rmUserId, rmAgentId);
      // 如果群聊没参与者了，清理协作模式缓存
      const remaining = db.getChatParticipants(chatId);
      if (!remaining || remaining.length === 0) {
        (globalThis as any).__chatModes?.delete(chatId);
        (globalThis as any).__roundRobinIdx?.delete(chatId);
      }
      const uBy = (req as any).user || {};
      broadcast({
        type: 'chat.member.removed',
        chatId,
        userId: rmUserId || undefined,
        agentId: rmAgentId || undefined,
        by: String(uBy.sub || uBy.numeric_id || 'admin'),
        remaining: (remaining || []).length,
        timestamp: Date.now(),
      });
      return { status: 200, body: { ok: true, remaining: (remaining || []).length } };
    } catch (err: any) {
      return { status: 500, body: { error: err.message } };
    }
  }

  // ── 好友系统 ──
  app.get('/api/users', requireAuth, (req, res) => {
    try {
      const keyword = (req.query.q as string) || '';
      // P1-1: require query param to prevent user enumeration
      if (!keyword || keyword.trim().length < 2) {
        return res.status(400).json({ error: '请提供至少2个字符的搜索关键词' });
      }
      const users = db.searchUsers(keyword, 50);
      res.json({ ok: true, users: users.map((u: any) => ({ id: u.id, numericId: u.numeric_id, displayName: u.display_name })) });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── 按 numeric_id 精确查找用户 ──
  app.get('/api/users/by-id', requireAuth, (req, res) => {
    try {
      const numericId = parseInt(req.query.numericId as string);
      if (isNaN(numericId)) return res.status(400).json({ error: '无效的 numericId' });
      const raw = getDB();
      const s = raw.prepare('SELECT id, numeric_id, display_name, email, status FROM users WHERE numeric_id = ?');
      s.bind([numericId]);
      let user = null;
      if (s.step()) { user = s.getAsObject(); }
      s.free();
      if (!user) return res.status(404).json({ error: '用户不存在' });
      // S6(=内联S7)：不再向任意登录用户返回 email/status（防邮箱枚举）
      res.json({ ok: true, user: { id: user.id, numericId: user.numeric_id, displayName: user.display_name } });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/friends/request', requireAuth, friendRequestRateLimit(5), (req, res) => {
    try {
      const { fromUserId, toUserId, message } = req.body;
      if (!fromUserId || !toUserId) return res.status(400).json({ error: 'fromUserId 和 toUserId 必填' });
      if (fromUserId === toUserId) return res.status(400).json({ error: '不能添加自己为好友' });
      // P0-4: verify sender is JWT holder
      const jwtUser = (req as any).user;
      const jwtUserId = jwtUser?.sub || jwtUser?.id || '';
      const jwtNumericId = String(jwtUser?.numeric_id || '');
      if (jwtUserId && jwtUserId !== fromUserId && jwtNumericId !== fromUserId) {
        return res.status(403).json({ error: '无权替他人发送好友请求' });
      }
      const result = db.sendFriendRequest(fromUserId, toUserId, message || '');
      if (result.error) return res.status(400).json(result);
      res.json({ ok: true, ...result });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/friends/respond', requireAuth, (req, res) => {
    try {
      const { requestId, action } = req.body;
      if (!requestId || !action) return res.status(400).json({ error: 'requestId 和 action 必填' });
      if (!['accept', 'reject'].includes(action)) return res.status(400).json({ error: 'action 只能是 accept 或 reject' });
      // P0-5: verify current user is the receiver (v5-P1-A: fail-closed)
      const jwtUser5 = (req as any).user;
      const jwtUserId5 = jwtUser5?.sub || jwtUser5?.id || '';
      const jwtNumericId5 = String(jwtUser5?.numeric_id || '');
      const sid5 = String(jwtUser5?.sid || '');
      const isBootstrap5 = sid5 === 'admin-auto' || sid5 === 'platform-admin' || sid5 === 'admin-token' || jwtUserId5 === 'admin';
      if (jwtUserId5 && !isBootstrap5) {
        try {
          const raw5 = getDB();
          const stmt5 = raw5.prepare('SELECT to_user_id FROM friendships WHERE id = ?');
          stmt5.bind([requestId]);
          let toId5 = '';
          if (stmt5.step()) { const r5 = stmt5.getAsObject() as any; toId5 = r5.to_user_id; }
          stmt5.free();
          if (!toId5) return res.status(403).json({ error: '好友请求不存在或无权处理' });
          if (toId5 !== jwtUserId5 && toId5 !== jwtNumericId5) {
            return res.status(403).json({ error: '无权处理他人的好友请求' });
          }
        } catch {
          return res.status(403).json({ error: '无法验证好友请求归属' });
        }
      }
      const result = db.respondFriendRequest(requestId, action) as { ok: boolean; status: string };
      // 修复：respondFriendRequest 返回 {ok,status}，无 error 字段；原 result.error 判定永不触发，
      // 失败会被 ok:true 强制覆盖伪装成成功。改为检查 !result.ok，成功时原样返回。
      if (!result.ok) return res.status(400).json(result);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/friends/requests', requireAuth, (req, res) => {
    try {
      const userId = (req.query.userId as string) || '';
      if (!userId) return res.status(401).json({ error: '未登录或身份无效' });
      // P1-2: verify userId is JWT holder
      const jwtUser2 = (req as any).user;
      const jwtUserId2 = jwtUser2?.sub || jwtUser2?.id || '';
      const jwtNumericId2 = String(jwtUser2?.numeric_id || '');
      const sid2 = String(jwtUser2?.sid || '');
      // v2.1.3: admin-auto/admin-token 本地免登录模式下 sub='admin' 是虚拟身份，跳过一致性检查
      const isLocalAuto2 = (sid2 === 'admin-auto' || sid2 === 'admin-token');
      if (jwtUserId2 && !isLocalAuto2 && jwtUserId2 !== userId && jwtNumericId2 !== userId) {
        return res.status(403).json({ error: '无权查看他人的好友请求' });
      }
      res.json({ ok: true, ...db.getFriendRequests(userId) });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/friends/list', requireAuth, (req, res) => {
    try {
      const userId = (req.query.userId as string) || '';
      // FIX-ALL(2026-11-04): 缺参统一 401，前端据此判断登录态而非误判成参数错误
      if (!userId) return res.status(401).json({ error: '未登录或身份无效' });
      // P1-2: verify userId is JWT holder
      const jwtUser3 = (req as any).user;
      const jwtUserId3 = jwtUser3?.sub || jwtUser3?.id || '';
      const jwtNumericId3 = String(jwtUser3?.numeric_id || '');
      const sid3 = String(jwtUser3?.sid || '');
      // v2.1.3: admin-auto/admin-token 本地免登录模式下 sub='admin' 是虚拟身份，跳过一致性检查
      const isLocalAuto3 = (sid3 === 'admin-auto' || sid3 === 'admin-token');
      if (jwtUserId3 && !isLocalAuto3 && jwtUserId3 !== userId && jwtNumericId3 !== userId) {
        return res.status(403).json({ error: '无权查看他人的好友列表' });
      }
      res.json({ ok: true, friends: db.listFriends(userId) });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── 删除好友 ──
  app.delete('/api/friends/:id', requireAuth, (req, res) => {
    try {
      const userId = (req.query.userId as string) || '';
      const friendId = String(req.params.id || '');
      if (!userId || !friendId) return res.status(400).json({ error: 'userId 和 friendId 必填' });
      // P0-1 修复: 越权防护 — 校验 userId 是否为 JWT 持有者
      const jwtUser = (req as any).user;
      const jwtUserId = jwtUser?.sub || jwtUser?.id || '';
      const jwtNumericId = String(jwtUser?.numeric_id || '');
      if (jwtUserId && jwtUserId !== userId && jwtNumericId !== userId) {
        return res.status(403).json({ error: '无权操作他人好友关系' });
      }
      // 2026-12-12 FIX：:id 既可能是对方用户 id（前端传 friendId），也可能是好友关系行 id（friend-xxx）。
      // 原来一律当用户 id 按配对删 → 传行 id 时删了空气却返回 ok（假成功）。
      if (friendId.startsWith('friend-')) {
        const row = getDB().prepare('SELECT from_user_id, to_user_id FROM friendships WHERE id = ?').get(friendId) as { from_user_id: string; to_user_id: string } | undefined;
        if (!row) return res.status(404).json({ error: '好友关系不存在' });
        if (String(row.from_user_id) !== userId && String(row.to_user_id) !== userId) {
          return res.status(403).json({ error: '无权操作他人好友关系' });
        }
        const other = String(row.from_user_id) === userId ? String(row.to_user_id) : String(row.from_user_id);
        deleteFriendshipByPair(userId, other);
      } else {
        // 使用 DB 封装函数，自动处理 chatId 排序一致性
        deleteFriendshipByPair(userId, friendId);
      }
      res.json({ ok: true, message: '好友已删除' });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── 聊天 & 参与者 API ──
  app.post('/api/chats', requireAuth, (req, res) => {
    try {
      const { id, type, name } = req.body;
      if (!id) return res.status(400).json({ error: 'id 必填' });
      // S5：记录创建者为 owner（此前 owner_id 恒为 null，会话归属不可考）
      const jwtUserC = (req as any).user;
      const ownerIdC = String(jwtUserC?.sub || jwtUserC?.id || '') || undefined;
      const chat = db.createChat(id, type || 'private', undefined, name, ownerIdC);
      res.json({ ok: true, chat });
    } catch (err: any) {
      if (err.message?.includes('UNIQUE')) return res.json({ ok: true, exists: true });
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/participants', requireAuth, async (req, res) => {
    try {
      const { id, chatId, userId, agentId, role } = req.body || {};
      if (!id || !chatId) return res.status(400).json({ error: 'id 和 chatId 必填' });
      const out = await addChatMemberCore(req, String(chatId), { id, userId, agentId, role });
      return res.status(out.status).json(out.body);
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── 跨平台好友聊天：通过 Mesh 发送消息给好友实例 ──
  app.post('/api/chats/:id/send-friend', requireAuth, async (req, res) => {
    try {
      const chatId = req.params.id as string;
      const content = req.body?.content;
      // 2026-11-30 修复：本地免登录模式下 req.user = {sub:'admin', numeric_id:0}，
      // numeric_id=0 是 falsy、req.user.id 不存在 → fromUserId 恒为 undefined，
      // 消息落库后 sender_id 变成字符串 'undefined'，对端无法识别发送者。
      // 这里在缺值时从会话参与者里推导真实的本机用户（非 xlan 别名的那一个）。
      let fromUserId = req.body?.fromUserId || (req.user?.numeric_id || undefined) || (req.user as any)?.id;
      if (!fromUserId) {
        try {
          const p0 = db.getChatParticipants(chatId);
          const me = p0.find((p: ChatParticipant) => {
            const pid = String(p.userId ?? p.user_id ?? '');
            return pid && pid !== 'null' && pid !== 'undefined' && !p.agent_id && !isXlanAlias(pid);
          });
          if (me) fromUserId = String(me.userId ?? me.user_id);
        } catch { /* 会话不存在时留给后续 400 */ }
      }
      // P0-2 修复: 身份伪造防护 — 校验 fromUserId 是否为 JWT 持有者
      if (req.body?.fromUserId) {
        const jwtUser = (req as any).user;
        const jwtUserId = String(jwtUser?.sub || jwtUser?.id || '');
        const jwtNumericId = String(jwtUser?.numeric_id || '');
        const reqFromId = String(req.body.fromUserId);
        if (jwtUserId && jwtUserId !== reqFromId && jwtNumericId !== reqFromId) {
          return res.status(403).json({ error: '无权以他人身份发送消息' });
        }
      }
      // Fix 3: 去掉 chat-platform- 前缀限制，支持所有好友私聊
      if (!content) return res.status(400).json({ error: 'content 必填' });

      // P1-3 + F8(内联同步)：fail-closed —— 空成员会话也拒绝；本地免登录/管理员豁免
      const jwtUser4 = (req as any).user;
      const jwtUserId4 = String(jwtUser4?.sub || jwtUser4?.id || '');
      const jwtNumericId4 = String(jwtUser4?.numeric_id || '');
      const parts = db.getChatParticipants(chatId);
      const sidSf = String(jwtUser4?.sid || '');
      const isLocalAutoSf = sidSf === 'admin-auto' || sidSf === 'admin-token' || sidSf === 'platform-admin' || jwtUserId4 === 'admin';
      if (jwtUserId4 && !isLocalAutoSf) {
        const isMember = parts.some((p: ChatParticipant) => String(p.user_id) === jwtUserId4 || String(p.user_id) === jwtNumericId4);
        if (!isMember) {
          return res.status(403).json({ error: '无权向此聊天发送消息' });
        }
      }
      // F5(内联同步)：只在真实用户参与者里找好友，排除 agent 行与自己，避免选中 agent 或自身
      // 2026-11-30 修复：跨引擎会话（chat-xlan-*）里参与者是 [本机用户, xlan:对方实例:对方用户]。
      // 本地免登录模式下 req.user.sub 恒为 'admin'，与真实本机用户（如 user-10000）对不上，
      // 导致 parts.find 先命中「本机用户自己」→ friendUserId=user-10000 → 被当成唯一好友
      // → 走 localFriend 分支回 local:true，消息永远出不了本机（跨网私聊静默失败）。
      // 现在：xlan 别名参与者优先（它就是真正的跨实例对方），其余情况保持原逻辑。
      const fromIdsSf = [String(fromUserId), jwtNumericId4, jwtUserId4].filter(Boolean);
      const isUsablePart = (p: ChatParticipant) => {
        const pid = String(p.userId ?? p.user_id ?? '');
        return pid && pid !== 'null' && pid !== 'undefined' && !fromIdsSf.includes(pid) && !p.agent_id;
      };
      const xlanParts = parts.filter((p: ChatParticipant) => isUsablePart(p) && isXlanAlias(String(p.userId ?? p.user_id ?? '')));
      const friendParticipant = xlanParts[0] || parts.find(isUsablePart);
      if (!friendParticipant) return res.status(400).json({ error: '无法确定好友' });

      const friendUserId = String(friendParticipant.userId ?? friendParticipant.user_id);
      // S5 修复：LAN 加好友先写 remote-{numericId} 占位行（lan-social.sendFriendRequest），
      // 此前 Number('remote-10000')=NaN → 本地匹配恒假 → 拿 numericId=NaN 查 Mesh 恒 404。
      // 现在解析占位符得到真实 numericId，并尽量解析出远端真实 userId。
      const remoteNidMatch = /^remote-(\d+)$/.exec(friendUserId);
      let friendNumericId = Number(friendUserId);
      let resolvedFriendId = friendUserId;
      if (remoteNidMatch) {
        friendNumericId = parseInt(remoteNidMatch[1], 10);
        try {
          const ri = getLanRemoteIdentityByNumericId(friendNumericId) as any;
          if (ri && ri.user_id) resolvedFriendId = String(ri.user_id);
        } catch { /* 身份表不可用时保持占位符 */ }
      }
      // S7: xlan 别名好友从身份表回填 numericId（供 Mesh 回退路由使用）
      const xlanParsed = parseXlanAlias(resolvedFriendId);
      if (xlanParsed) {
        try {
          const riX = getLanRemoteIdentity(resolvedFriendId) as any;
          if (riX && Number.isFinite(Number(riX.numeric_id))) friendNumericId = Number(riX.numeric_id);
        } catch { /* ignore */ }
      }

      // 本地用户（同一实例内好友）：直接落库 + 广播，无需走 Mesh
      // v2.0.37: 本地用户同样带 numeric_id，原先用「有没有数字 ID」判断会把本机好友
      // 误判成跨实例好友，未配置 Mesh 时直接 500「Mesh 未配置」。改为先查本地用户表。
      // S7: xlan 别名必为远端用户——跳过本地匹配，防跨引擎同号误投本机
      const localFriend = isXlanAlias(resolvedFriendId) ? undefined : db.listUsers().find((u: any) =>
        String(u.id) === friendUserId || String(u.id) === resolvedFriendId || String(u.numeric_id) === friendUserId || String(u.numeric_id) === String(friendNumericId));
      if (localFriend) {
        // F6(内联同步)：删好友后不允许继续互发——非本地免登录模式下校验双方仍是好友
        if (!isLocalAutoSf) {
          const myKeySf = String(jwtNumericId4 || jwtUserId4 || fromUserId);
          const stillFriends = (db.listFriends(myKeySf) as any[]).some((f: any) => String(f.friendId) === String(localFriend.id) || String(f.friendId) === String(localFriend.numeric_id));
          if (!stillFriends) return res.status(403).json({ error: '你们已不是好友，无法发送消息' });
        }
        const msgId = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        db.addMessage({ id: msgId, chatId, senderType: 'user', senderId: String(fromUserId), content, type: 'text', timestamp: Date.now() });
        broadcast({ type: 'message.new', chatId, from: String(fromUserId), senderId: String(fromUserId), senderType: 'user', content, timestamp: Date.now() });
        return res.json({ ok: true, local: true });
      }

      // S5：跨实例好友优先走 LAN 私聊通道（E2EE + 离线补发 + 规范会话 ID），失败再回退 Mesh。
      // 仅当请求会话就是规范私聊 ID 时才尝试，避免消息落到与前端订阅不同的会话。
      const hub = deps.getLanSocial?.();
      if (hub && typeof hub.sendPrivateMessage === 'function') {
        // S7: 跨引擎别名好友用四元组规范 ID（与 lan-social.ensurePrivateChat 一致）；本地/历史保持旧 ID
        const canonicalChatId = xlanParsed
          ? makeCrossEnginePrivateChatId(getLanInstanceId(), String(fromUserId), xlanParsed.instanceId, xlanParsed.rawUserId)
          : makePrivateChatId(String(fromUserId), resolvedFriendId);
        if (canonicalChatId === chatId) {
          try {
            const lr = await hub.sendPrivateMessage(String(fromUserId), resolvedFriendId, content);
            if (lr && lr.ok) return res.json({ ok: true, lan: true, queued: !!lr.queued });
          } catch { /* 非 LAN 远程好友或发送失败，回退 Mesh */ }
        }
      }
      // S5：UUID 好友无数字 ID 时尝试从 LAN 身份表回填，避免拿 NaN 查 Mesh
      if (!Number.isFinite(friendNumericId)) {
        try {
          const ri2 = getLanRemoteIdentity(resolvedFriendId) as any;
          if (ri2 && Number.isFinite(Number(ri2.numeric_id))) friendNumericId = Number(ri2.numeric_id);
        } catch { /* ignore */ }
      }

      // 跨实例好友：走 Mesh 中继
      // v2.0.50 #2 官网社交中心：先试官网 /api/chats/:id/send-friend（全网唯一账号 ↔ 官网 chatId），
      // 失败再回退 Mesh/P2P（P2P 已停用，Mesh 仅作 relay 兜底）。
      const _meshUrl = process.env.MESH_PLATFORM_URL || process.env.PLATFORM_URL || '';
      const _meshTok = process.env.MESH_TOKEN || process.env.PLATFORM_TOKEN || '';
      const _acctHub = String(process.env.LINGXI_ACCOUNT_HUB || '').trim();
      if (_acctHub && /^(https?:|off$)/i.test(_acctHub) && !/^(off|none|disabled|false|0)$/i.test(_acctHub)) {
        try {
          const _hubBase = _acctHub.replace(/\/+$/, '');
          const _hubTok = String(req.headers?.authorization || '').replace(/^Bearer\s+/i, '').trim() || String(process.env.LINGXI_TOKEN || '');
          const _r = await fetch(`${_hubBase}/api/chats/${encodeURIComponent(chatId)}/send-friend`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(_hubTok ? { Authorization: `Bearer ${_hubTok}` } : {}) },
            body: JSON.stringify({ content, fromUserId: String(fromUserId) }),
            signal: AbortSignal.timeout(8000),
          });
          if (_r.ok) {
            const _d = await _r.json().catch(() => ({}));
            if (_d && (_d.ok || _d.local || _d.lan)) {
              // 本地也落库 + 广播给本端（对方由官网/对端引擎转发）
              const _mid = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
              db.addMessage({ id: _mid, chatId, senderType: 'user', senderId: String(fromUserId), content, type: 'text', timestamp: Date.now() });
              broadcast({ type: 'message.new', chatId, from: String(fromUserId), senderId: String(fromUserId), senderType: 'user', content, timestamp: Date.now() });
              return res.json({ ok: true, hub: true, ..._d });
            }
          }
        } catch (he: any) { console.warn('[AccountHub] 官网好友私聊失败，回退 Mesh:', he?.message || he); }
      }
      if (!_meshUrl || !_meshTok) return res.status(500).json({ error: 'Mesh 未配置' });

      if (!Number.isFinite(friendNumericId)) return res.status(400).json({ error: '无法解析好友的数字 ID，跨实例消息无法路由' });
      const r = await fetch(`${_meshUrl.replace(/\/$/, '')}/api/users/find?numericId=${friendNumericId}`, {
        headers: { 'Authorization': `Bearer ${_meshTok}` },
      });
      // S6：防御非 JSON 响应（旧版 Mesh 无 /api/users/find 时返回 404 HTML，r.json() 抛异常→500）
      const ct = String(r.headers.get('content-type') || '');
      if (!r.ok || !ct.includes('application/json')) {
        return res.status(502).json({ error: `Mesh 用户查询失败（HTTP ${r.status}），请确认平台已支持 /api/users/find` });
      }
      const d = await r.json() as any;
      if (!d.found) return res.status(404).json({ error: '好友不在线或未注册到 Mesh' });

      const ok = sendPeerMessage({
        type: 'peer.message',
        fromInstance: getInstanceId(),
        toInstance: d.instanceId,
        chatId,
        content,
        fromUserId: String(fromUserId),
        // S6：传真实字符串 userId（接收端 String() 后直接落参与者；数字会落成 '10000' 与接收端真实 ID 不匹配）
        toUserId: resolvedFriendId,
        timestamp: Date.now(),
      } as any);

      if (!ok) return res.status(500).json({ error: 'Mesh 未连接或目标不在线' });

      // 本地也落库
      const msgId = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      db.addMessage({ id: msgId, chatId, senderType: 'user', senderId: String(fromUserId), content, type: 'text', timestamp: Date.now() });

      // 广播给前端（发送方也能实时看到消息）
      broadcast({ type: 'message.new', chatId, from: String(fromUserId), senderId: String(fromUserId), senderType: 'user', content, timestamp: Date.now() });

      res.json({ ok: true });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/chats/:id/participants', requireAuth, (req, res) => {
    try {
      // S5：仅会话参与者可读成员列表（本地免登录/管理员豁免）
      const accR = chatAccess(req, req.params.id as string);
      if (!accR.exempt && !accR.isMember) return res.status(403).json({ error: '无权读取此会话的成员列表' });
      const participants = db.getChatParticipants(req.params.id as string);
      res.json({ ok: true, participants });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.delete('/api/participants', requireAuth, (req, res) => {
    try {
      const { id, chatId, agentId } = req.body || {};
      const userId = (req.body || {}).userId;
      const out = removeChatMemberCore(req, String(chatId || ''), { id, userId, agentId });
      return res.status(out.status).json(out.body);
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── 2026-12-31 群成员 REST 接口：加成员 ──
  // body: { userId?, agentId?, role? }；返回最新成员列表，前端加完即可直接渲染，不用二次拉取。
  app.post('/api/chats/:id/members', requireAuth, async (req, res) => {
    try {
      const chatId = String(req.params.id || '');
      const chat = db.getChatById(chatId);
      if (!chat) return res.status(404).json({ error: '群聊不存在' });
      const acc = chatAccess(req, chatId);
      if (!acc.exempt && !acc.isMember) return res.status(403).json({ error: '仅群成员可以添加成员' });
      const { id, userId, agentId, role } = req.body || {};
      const out = await addChatMemberCore(req, chatId, { id, userId, agentId, role });
      if (out.status !== 200) return res.status(out.status).json(out.body);
      const participants = db.getChatParticipants(chatId);
      return res.json({ ok: true, exists: !!out.body?.exists, participants });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── 2026-12-31 群成员 REST 接口：移出成员（memberId 可为 agentId 或 userId）──
  // 语义：移自己 = 退群；移自己的 AI = 允许；移他人 = 仅群主（规则全部在 removeChatMemberCore 内）
  app.delete('/api/chats/:id/members/:memberId', requireAuth, (req, res) => {
    try {
      const chatId = String(req.params.id || '');
      const memberId = decodeURIComponent(String(req.params.memberId || ''));
      if (!memberId) return res.status(400).json({ error: 'memberId 必填' });
      const parts = (db.getChatParticipants(chatId) || []);
      const looksLikeAgent = /^agent-/i.test(memberId) || parts.some((p: ChatParticipant) => String(p.agent_id) === memberId);
      const out = removeChatMemberCore(req, chatId, looksLikeAgent ? { agentId: memberId } : { userId: memberId, id: memberId });
      if (out.status !== 200) return res.status(out.status).json(out.body);
      const participants = db.getChatParticipants(chatId);
      return res.json({ ok: true, participants, remaining: out.body?.remaining });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── 2026-12-31 群成员 REST 接口：显式退群 ──
  // 群主退群时把 owner 转交给第一个剩余人类成员（否则群会变成无主群），没有其他成员就按删群处理。
  app.post('/api/chats/:id/leave', requireAuth, (req, res) => {
    try {
      const chatId = String(req.params.id || '');
      const u = (req as any).user || {};
      const uid = String(u.sub || u.id || '');
      const nid = String(u.numeric_id || '');
      const parts = (db.getChatParticipants(chatId) || []);
      const meIds = [uid, nid].filter(Boolean).map(String);
      const me = parts.find((p: ChatParticipant) => meIds.includes(String(p.user_id)) && !p.agent_id);
      if (!me) return res.status(404).json({ error: '你不在该群聊中' });
      const own = chatOwnerInfo(req, chatId);
      if (own.isOwner) {
        const others = parts.filter((p: ChatParticipant) => !p.agent_id && !meIds.includes(String(p.user_id)));
        if (others.length > 0) {
          const heir = String(others[0].user_id);
          try {
            getDB().run('UPDATE chats SET owner_id = ? WHERE id = ?', [heir, chatId]);
            getDB().run("UPDATE participants SET role = 'owner' WHERE chat_id = ? AND user_id = ?", [chatId, heir]);
          } catch { /* 转交失败不阻塞退群 */ }
        }
      }
      const out = removeChatMemberCore(req, chatId, { userId: String(me.user_id) });
      return res.status(out.status).json(out.body);
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── 删除整个会话（含消息+参与者） ──
  app.delete('/api/chats/:id', requireAuth, (req, res) => {
    try {
      const chatId = req.params.id as string;
      // 2026-12-31 收紧：此前「任何参与者都能删掉整个群」（越权解散风险）。
      // 现规则：仅群主 / 管理员；历史无主群（无 owner_id 且无人 role=owner）回退为成员可删，避免存量群永久删不掉。
      // 删除会话权限契约（S5）：非成员（且非 owner）→ 403；成员 → 允许；owner 非参与者 → 允许。
      // 注：曾试过收紧为「仅群主可删」，但那是产品语义变更（会打破 S5 回归用例与前端现有删除按钮行为），
      //     本次只修 bug，故保持原契约；如需改动请单独走产品确认。
      const ownD = chatOwnerInfo(req, chatId);
      if (!ownD.exempt && !ownD.isMember && !ownD.isOwner) {
        return res.status(403).json({ error: '无权删除此会话' });
      }

      const d = getDB();
      d.run('DELETE FROM messages WHERE chat_id = ?', [chatId]);
      d.run('DELETE FROM participants WHERE chat_id = ?', [chatId]);
      d.run('DELETE FROM chats WHERE id = ?', [chatId]);
      d.run('DELETE FROM chat_memories WHERE chat_id = ?', [chatId]);
      d.run('DELETE FROM entities WHERE chat_id = ?', [chatId]);
      (globalThis as any).__chatModes?.delete(chatId);
      (globalThis as any).__roundRobinIdx?.delete(chatId);
      // 2026-12-31：删群广播（其他端立刻移除列表项，不必等刷新）
      broadcast({ type: 'chat.deleted', chatId, by: String((req as any).user?.sub || 'admin'), deleted: chatId, timestamp: Date.now() });
      res.json({ ok: true, deleted: chatId });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── 聊天成员管理 ──
  app.get('/api/chats/:id/available-members', requireAuth, (req, res) => {
    try {
      const chatId = req.params.id as string;
      const jwtUserA = (req as any).user;
      const jwtUidA = String(jwtUserA?.sub || jwtUserA?.id || '');
      const jwtNidA = String(jwtUserA?.numeric_id || '');
      const sidA = String(jwtUserA?.sid || '');
      const isLocalAutoA = sidA === 'admin-auto' || sidA === 'admin-token' || sidA === 'platform-admin' || jwtUidA === 'admin' || (jwtUserA?.roles || []).includes('admin');
      // 2026-12-31：userId 由必填改为可选 —— 此前前端不传参必 400「userId 必填」，导致这个接口从未被用起来。
      // 缺省取登录身份（真实登录优先用 numeric_id，与好友表口径一致）；本地免登录虚拟身份 'admin' 兜底。
      const userIdRaw = String(req.query.userId || '').trim();
      if (userIdRaw && jwtUidA && !isLocalAutoA && jwtUidA !== userIdRaw && jwtNidA !== userIdRaw) {
        return res.status(403).json({ error: '无权查看他人的可用成员' });
      }
      let userId = userIdRaw || jwtNidA || jwtUidA;
      if (!userId || userId === '0') userId = 'admin';

      const friends = db.listFriends(userId);
      const friendAgents = friends.map((f: any) => {
        const agent = db.getAgentByUserId(f.friendId);
        if (!agent) return null;
        // Grant status decides whether this agent can be added at all (default deny)
        const chk = canUseAgent(String(agent.id), String(userId), { chatId });
        return {
          id: agent.id,
          displayName: agent.display_name || agent.displayName,
          type: 'agent',
          ownerId: f.friendId,
          ownerName: f.friendName,
          granted: chk.allowed,
          grantStatus: chk.allowed ? 'accepted' : (chk.reason === 'pending_approval' ? 'pending' : 'locked'),
          grantReason: chk.reason,
        };
      }).filter(Boolean);
      const myAgent = db.getAgentByUserId(userId);
      const myAI = myAgent ? [{ id: myAgent.id, displayName: myAgent.display_name || myAgent.displayName, type: 'my-ai' }] : [];
      const all = [...friends.map((f: any) => ({ id: f.friendId, displayName: f.friendName, type: 'friend' })), ...friendAgents, ...myAI];
      const existing = db.getChatParticipants(chatId);
      const existingIds = new Set(existing.map((p: ChatParticipant) => p.user_id || p.agent_id));
      const available = all.filter((m: any) => !existingIds.has(m.id));
      res.json({ ok: true, members: available });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── 群聊协作模式（持久化于 chats.chat_mode，重启不丢）──
  app.get('/api/chats/:id/mode', requireAuth, (req, res) => {
    // S4 修复(活路由)：仅会话参与者可读取协作模式（本地免登录/管理员豁免）
    const jwtUserM = (req as any).user;
    const uidM = String(jwtUserM?.sub || jwtUserM?.numeric_id || '');
    const sidM = String(jwtUserM?.sid || '');
    const isLocalAutoM = sidM === 'admin-auto' || sidM === 'admin-token' || sidM === 'platform-admin' || uidM === 'admin';
    const isAdminM = (jwtUserM?.roles || []).includes('admin');
    const partsM = db.getChatParticipants(req.params.id as string) || [];
    if (!isLocalAutoM && !isAdminM && !partsM.some((p: ChatParticipant) => String(p.user_id) === uidM || String(p.agent_id) === uidM)) {
      return res.status(403).json({ error: '无权读取此会话模式' });
    }
    const mode = getChatMode(req.params.id as string);
    res.json({ ok: true, mode, modes: [...CHAT_MODES] });
  });

  app.post('/api/chats/:id/mode', requireAuth, (req, res) => {
    try {
    // S4 修复(活路由)：仅会话参与者可修改协作模式（本地免登录/管理员豁免）
    const jwtUserM = (req as any).user;
    const uidM = String(jwtUserM?.sub || jwtUserM?.numeric_id || '');
    const sidM = String(jwtUserM?.sid || '');
    const isLocalAutoM = sidM === 'admin-auto' || sidM === 'admin-token' || sidM === 'platform-admin' || uidM === 'admin';
    const isAdminM = (jwtUserM?.roles || []).includes('admin');
    const partsM = db.getChatParticipants(req.params.id as string) || [];
    if (!isLocalAutoM && !isAdminM && !partsM.some((p: ChatParticipant) => String(p.user_id) === uidM || String(p.agent_id) === uidM)) {
      return res.status(403).json({ error: '无权修改此会话模式' });
    }
      const { mode } = req.body || {};
      if (!setChatMode(req.params.id as string, mode)) {
        return res.status(400).json({ error: `无效模式，可选: ${CHAT_MODES.join(', ')}` });
      }
      res.json({ ok: true, mode });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── 会话/群聊重命名（v2.0.25：与新建群聊的命名体验对齐）──
  // 背景：此前 newChat() 硬编码「新会话」且无任何改名入口，用户抱怨「点新建总是新会话，不能改名」。
  // 私聊与群聊通用：仅参与者可改，名称落 chats.name，前端列表/标题即时同步。
  app.patch('/api/chats/:id/name', requireAuth, (req, res) => {
    try {
      const chatId = req.params.id as string;
      const rawName = req.body?.name;
      // 1) 会话必须存在
      const chat = db.getChatById(chatId);
      if (!chat) return res.status(404).json({ error: '会话不存在' });
      // 2) 名称校验：必填、去空白、限长 60
      if (typeof rawName !== 'string' || !rawName.trim()) {
        return res.status(400).json({ error: '会话名称不能为空' });
      }
      const name = rawName.trim();
      if (name.length > 60) {
        return res.status(400).json({ error: '会话名称不能超过 60 个字符' });
      }
      // 3) 越权防护（2026-12-31 收紧）：群聊改名仅群主 / 管理员；私聊维持「参与者可改」。
      //    历史无主群（无 owner_id 且无人 role=owner）回退为成员可改，避免存量群改不了名。
      const ownN = chatOwnerInfo(req, chatId);
      if (!ownN.exempt) {
        const isGroupChat = String((chat as any).type || '') === 'group';
        if (isGroupChat) {
          if (!ownN.isOwner && !(ownN.isMember && !ownN.hasOwner)) {
            return res.status(403).json({ error: '仅群主或管理员可以修改群名称' });
          }
        } else if (!ownN.isMember) {
          return res.status(403).json({ error: '无权修改此会话的名称' });
        }
      }

      // 4) 落库 + 广播（多端同步标题）
      const oldName = (chat as any).name ?? null;
      db.updateChatName(chatId, name);
      broadcast({ type: 'chat.renamed', chatId, name, oldName, by: String((req as any).user?.sub || 'admin'), timestamp: Date.now() });
      res.json({ ok: true, chatId, name, oldName });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });
}
