/**
 * 身份候选集（唯一来源）
 * ================================================================
 * 背景（2026-12-31 架构修复）：
 *   灵犀里「一个人」有多个等价标识：
 *     - 内部用户 ID（users.id，形如 user-xxxx，JWT 的 sub）
 *     - 数字 ID（users.numeric_id，形如 10001，好友/私聊/前端口径）
 *     - 连接 ID（clientId，WS 侧口径，可能带 user- 前缀）
 *   而会话参与者表 participants.user_id 有两种写法：
 *     - 好友私聊：前端 openChatFriend() 与 same-instance-social.safeChatId()
 *       写的是「数字 ID」
 *     - 群聊：服务端 createSameInstanceGroup() 写的是「内部用户 ID」
 *   历史 bug：各路由各自取 uid，写法五花八门（有的只取 sub，有的取
 *   sub||numeric_id —— 后者在 sub 有值时永远拿不到数字 ID），于是
 *   「自己建的私聊自己打不开消息（403）」，好友聊天整条链路断掉。
 *
 *   现在：所有「我是谁」的判断统一走这里，返回候选集合，成员校验用
 *   「集合有交集」而不是「单值相等」。
 */

export interface JwtLikeUser {
  sub?: unknown;
  id?: unknown;
  userId?: unknown;
  numeric_id?: unknown;
  numericId?: unknown;
  clientId?: unknown;
  [k: string]: unknown;
}

function push(out: Set<string>, v: unknown): void {
  if (v === null || v === undefined) return;
  const s = String(v).trim();
  if (!s || s === 'null' || s === 'undefined') return;
  out.add(s);
  // clientId 口径差异：'user-10001' ↔ '10001'
  if (/^user-/i.test(s)) out.add(s.replace(/^user-/i, ''));
  if (/^u_/i.test(s)) out.add(s.replace(/^u_/i, ''));
}

/**
 * 给定 JWT / 会话身份对象，返回该用户的全部等价标识（去重、非空）。
 * sub（内部 ID）与 numeric_id（数字 ID）会同时出现 —— 这是本模块存在的意义。
 */
export function identityCandidates(user?: JwtLikeUser | null, ...extra: unknown[]): string[] {
  const out = new Set<string>();
  if (user) {
    push(out, user.sub);
    push(out, user.id);
    push(out, user.userId);
    push(out, user.numeric_id);
    push(out, user.numericId);
    push(out, user.clientId);
  }
  for (const e of extra) push(out, e);
  return [...out];
}

/** 主标识（用于日志/落库 single-value 场景）：sub 优先，退化到 numeric_id */
export function primaryIdentity(user?: JwtLikeUser | null): string {
  if (!user) return '';
  const sub = String(user.sub ?? user.id ?? user.userId ?? '').trim();
  if (sub) return sub;
  return String(user.numeric_id ?? user.numericId ?? user.clientId ?? '').trim();
}

/** 成员列表命中判断：只要有一个候选标识出现在成员里即视为成员 */
export function isMemberOf(memberIds: Iterable<unknown>, candidates: string[]): boolean {
  const want = new Set(candidates.filter(Boolean).map(String));
  if (want.size === 0) return false;
  for (const m of memberIds) {
    const s = String(m ?? '').trim();
    if (s && want.has(s)) return true;
  }
  return false;
}
