/**
 * 公开实例社交：同实例内用户互相加好友 / 建群（不依赖 LAN 发现）
 * ================================================================
 * 背景（几万用户的公开部署）：
 *   线上单个引擎实例内可能有几千到几万注册用户，他们大多数不在同一局域网、
 *   也没有配 MESH_PLATFORM_URL。旧的社交链路是「LAN 邻居发现 + Mesh 目录」，
 *   在这种场景下 `lanSocial.search()` 只能搜到本机用户，`sendFriendRequest()`
 *   找不到「在线邻居」就直接抛错 —— 表现为「加不了好友」。
 *
 * 本模块提供与网络无关的纯逻辑（便于单测）：
 *   - resolveSameInstanceTarget(): 判断目标数字 ID 是否就是本实例的某个真实用户
 *   - pairAndCreateRoom():       同实例直接落库好友关系 + 建私聊（不走 LAN 传输）
 * 由 index.ts 的 /api/lan/friend-request 与 /api/lan/group-create 调用。
 */

export interface SocialUserRow {
  id: string;
  numeric_id?: number | null;
  display_name?: string | null;
  [k: string]: any;
}

/** 目标数字 ID 是否指向本实例真实用户（排除发起者自己） */
export function resolveSameInstanceTarget(
  users: SocialUserRow[],
  fromUserId: string,
  toNumericId: number,
): { sameInstance: boolean; target?: SocialUserRow; isSelf: boolean } {
  const nid = Number(toNumericId);
  if (!Number.isFinite(nid)) return { sameInstance: false, isSelf: false };
  const target = users.find((u) => Number(u.numeric_id) === nid);
  if (!target) return { sameInstance: false, isSelf: false };
  const isSelf = String(target.id) === String(fromUserId);
  return { sameInstance: !isSelf, target, isSelf };
}

export interface PairDeps {
  /** db.sendFriendRequest(fromUserId, toUserId, message) */
  sendFriendRequest: (fromUserId: string, toUserId: string, message: string) => { ok?: boolean; error?: string; id?: string; status?: string; [k: string]: any };
  /** db.respondFriendRequest(requestId, action) */
  respondFriendRequest?: (requestId: string, action: 'accept' | 'reject') => any;
  /** db.getUser(userId) */
  getUser: (userId: string) => SocialUserRow | undefined | null;
  /** db.createChat(id, type, workspace, name, ownerId?) */
  createChat?: (id: string, type: 'private' | 'group', sharedWorkspace?: string, name?: string, ownerId?: string) => any;
  /** db.addParticipant(id, chatId, userId?, agentId?, role?) */
  addParticipant?: (id: string, chatId: string, userId?: string, agentId?: string, role?: string) => any;
  /** db.getFriendshipByPair(userA, userB) —— 可选，用于重复申请时回填 requestId */
  getFriendshipByPair?: (userId1: string, userId2: string) => any;
}

/** 私聊 chatId 口径：与前端 openChatFriend() 完全一致（数字 ID 排序后拼接） */
export function privateChatIdFor(a: string, b: string): string {
  return `chat-platform-${[String(a), String(b)].sort().join('-')}`;
}

/**
 * 同实例好友申请：直接创建关系（autoAccept=true 时立即成为好友）。
 * 旧实现只 sendFriendRequest 一条 pending，接收方要在「新朋友」里点同意；
 * 单实例内双方都在这台服务器上，直接建立关系可避免「加了没反应」的困惑。
 * 返回 { ok, status:'accepted'|'pending', requestId, chatId }
 */
export function pairAndCreateRoom(
  deps: PairDeps,
  fromUser: SocialUserRow,
  toUser: SocialUserRow,
  message: string,
  opts: { autoAccept?: boolean } = {},
): { ok: boolean; error?: string; status: string; requestId?: string; chatId?: string } {
  const fromId = String(fromUser.id);
  const toId = String(toUser.id);
  if (fromId === toId) return { ok: false, error: '不能添加自己为好友', status: 'error' };

  const fromNid = Number(fromUser.numeric_id);
  const toNid = Number(toUser.numeric_id);

  const r = deps.sendFriendRequest(fromId, toId, String(message || '').slice(0, 200));
  if (r && r.error) {
    // 已是好友 / 已有待处理申请：不再报错，按现状返回，前端提示更友好
    const dup = /已|重复|exist/i.test(String(r.error));
    if (!dup) return { ok: false, error: String(r.error), status: 'error' };
    // 2026-12-20 修：db.sendFriendRequest 在「已存在 pending 行」时只返回 { error }（不带 id/status），
    // 旧代码直接返回 requestId=undefined → 前端「等待验证」点同意时拿不到 requestId。
    // 这里补查一次已有关系行，把真实的 id/status 带回去。
    let dupId = r.id;
    let dupStatus = r.status;
    try {
      const anyDeps = deps as any;
      if (!dupId && typeof anyDeps.getFriendshipByPair === 'function') {
        const g = anyDeps.getFriendshipByPair(fromId, toId);
        if (g) { dupId = g.id; dupStatus = g.status; }
      }
    } catch { /* ignore */ }
    const finalStatus = dupStatus === 'accepted' ? 'accepted' : 'pending';
    return { ok: true, status: finalStatus, requestId: dupId, chatId: finalStatus === 'accepted' ? safeChatId(deps, fromNid, toNid) : undefined };
  }

  let status = String((r && (r as any).status) || 'pending');
  const requestId = r && r.id;
  if (opts.autoAccept && status !== 'accepted' && requestId && deps.respondFriendRequest) {
    try { deps.respondFriendRequest(requestId, 'accept'); status = 'accepted'; } catch { /* ignore */ }
  }
  const chatId = status === 'accepted' ? ensurePrivateChat(deps, fromUser, toUser) : undefined;
  return { ok: true, status, requestId, chatId };
}

/** 已建立好友关系时，保证双方私聊存在（前端按需建，这里被动补一次，避免「找不到会话」） */
function ensurePrivateChat(deps: PairDeps, a: SocialUserRow, b: SocialUserRow): string | undefined {
  const aid = String(a.numeric_id || a.id);
  const bid = String(b.numeric_id || b.id);
  const chatId = privateChatIdFor(aid, bid);
  return safeChatId(deps, Number(a.numeric_id), Number(b.numeric_id), chatId);
}

function safeChatId(deps: PairDeps, aNid: number, bNid: number, preset?: string): string | undefined {
  const chatId = preset || privateChatIdFor(String(aNid), String(bNid));
  if (!deps.createChat || !deps.addParticipant) return chatId;
  try { deps.createChat(chatId, 'private', undefined, undefined); } catch { /* 已存在 */ }
  try { deps.addParticipant(`p-${chatId}-1`, chatId, String(aNid), undefined, 'member'); } catch { /* ignore */ }
  try { deps.addParticipant(`p-${chatId}-2`, chatId, String(bNid), undefined, 'member'); } catch { /* ignore */ }
  return chatId;
}

/**
 * 同实例建群：owner + 成员全部是本实例真实用户时，直接在服务端建群并加入成员。
 * 返回 null 表示「不是纯同实例成员」，调用方应回退到 lanSocial.createGroup()。
 */
export function createSameInstanceGroup(
  deps: Pick<PairDeps, 'createChat' | 'addParticipant' | 'getUser'>,
  ownerUser: SocialUserRow,
  name: string,
  memberNumericIds: number[],
  allUsers: SocialUserRow[],
  // FIX-20261228-social-consent: 只有 directAddNids 里的数字 ID 才直接入群（用户显式开启「允许被拉群」）；
  // 其余成员经 invitedMembers 返回，由调用方落「待接受」邀请。缺省为空 = 仅群主入群（fail-closed）。
  opts: { directAddNids?: number[] } = {},
): { ok: true; groupId: string; chatId: string; name: string; memberCount: number; mode: 'server'; invitedMembers: SocialUserRow[] } | null {
  const ownerNid = Number(ownerUser.numeric_id);
  if (!Number.isFinite(ownerNid)) return null;
  const wanted = new Set<number>([ownerNid]);
  for (const raw of memberNumericIds || []) {
    const n = Number(raw);
    if (Number.isFinite(n)) wanted.add(n);
  }
  // 每一个数字 ID 都必须能在本实例找到，否则交给 LAN/Mesh 路径处理
  const members: SocialUserRow[] = [];
  for (const nid of Array.from(wanted)) {
    const u = allUsers.find((x) => Number(x.numeric_id) === nid);
    if (!u) return null;
    members.push(u);
  }
  if (members.length < 1) return null;
  if (!deps.createChat || !deps.addParticipant) return null;

  const chatId = `team-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  try { deps.createChat(chatId, 'group', undefined, String(name || '群聊').slice(0, 60)); } catch { return null; }
  const directSet = new Set<number>((opts.directAddNids || []).map(Number).filter((n) => Number.isFinite(n)));
  const invitedMembers: SocialUserRow[] = [];
  let joined = 0;
  for (const m of members) {
    const isOwner = Number(m.numeric_id) === ownerNid;
    if (!isOwner && !directSet.has(Number(m.numeric_id))) { invitedMembers.push(m); continue; }
    const role = isOwner ? 'owner' : 'member';
    try { deps.addParticipant(`p-${chatId}-${String(m.numeric_id)}`, chatId, String(m.id), undefined, role); joined++; } catch { /* ignore */ }
  }
  return { ok: true, groupId: chatId, chatId, name: String(name || '群聊'), memberCount: joined, mode: 'server', invitedMembers };
}
