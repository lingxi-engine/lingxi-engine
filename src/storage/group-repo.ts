/**
 * LAN 群组 / 远程身份 / 群邀请 / 社交隐私 仓储（从 storage/db.ts 按职责拆分）。
 * 纯结构性迁移：函数体逐字保留，仅把原 !_db 就绪守卫替换为等价的 isDbReady()。
 * 依赖 db.ts 导出的 cachedPrepare / markDirty / getUser / isDbReady / CHAT_MODES，
 * 由 db.ts 通过 export * 重新导出，对外 API 与全局符号不变。
 */
import { cachedPrepare, markDirty, getUser, isDbReady, CHAT_MODES, type ChatModeType } from './db.js';

// ===== LAN Groups (局域网群组) =====
export function createLanGroup(
  groupId: string,
  name: string,
  ownerInstance: string,
  chatMode: string = 'free',
  ownerUserId: string = ''
) {
  if (!isDbReady()) return;
  const now = Date.now();
  // [安全 2026-12-28 P1] owner_user_id 以前恒写空串，导致所有依赖「调用者是否群主」的门禁
  // （删群 / 改群模式）在本机建的群上静默空转（fail-open）。建群时必须把群主 userId 落库。
  cachedPrepare(
    `INSERT INTO lan_groups (id, name, owner_instance, owner_user_id, chat_mode, member_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(groupId, name, ownerInstance, String(ownerUserId || ''), chatMode, 0, now);
  markDirty();
}

/** [安全 2026-12-28] 回填群主 userId：仅当库里为空时写入，不覆盖已有群主（存量群修复用） */
export function setLanGroupOwnerUserId(groupId: string, ownerUserId: string) {
  if (!isDbReady() || !groupId || !ownerUserId) return;
  cachedPrepare(`UPDATE lan_groups SET owner_user_id = ? WHERE id = ? AND (owner_user_id IS NULL OR owner_user_id = '')`).run(String(ownerUserId), groupId);
  markDirty();
}

export function getLanGroup(groupId: string) {
  if (!isDbReady()) return undefined;
  return cachedPrepare(`SELECT * FROM lan_groups WHERE id = ?`).get(groupId);
}

export function listLanGroups() {
  if (!isDbReady()) return [];
  return cachedPrepare(`SELECT * FROM lan_groups ORDER BY created_at DESC`).all();
}

export function setLanGroupMode(groupId: string, mode: string) {
  if (!isDbReady()) return false;
  // 验证 mode 是否在允许列表中
  if (!CHAT_MODES.includes(mode as ChatModeType)) return false;
  const result = cachedPrepare(`UPDATE lan_groups SET chat_mode = ? WHERE id = ?`).run(mode, groupId);
  markDirty();
  return result.changes > 0;
}

export function deleteLanGroup(groupId: string) {
  if (!isDbReady()) return;
  cachedPrepare(`DELETE FROM lan_groups WHERE id = ?`).run(groupId);
  cachedPrepare(`DELETE FROM lan_group_members WHERE group_id = ?`).run(groupId);
  markDirty();
}



/** FIX-20261220-group-agentid: 单独补写群成员的 agent_id（成员行已存在时用，避免整行被覆盖） */
export function setLanGroupMemberAgentId(groupId: string, userId: string, instanceId: string, agentId: string): boolean {
  if (!isDbReady() || !agentId) return false;
  try {
    const id = `lgm-${groupId}-${instanceId || 'local'}-${userId}`;
    const r: any = cachedPrepare(`UPDATE lan_group_members SET agent_id = ? WHERE id = ?`).run(agentId, id);
    if (r && r.changes) { markDirty(); return true; }
  } catch { /* 忽略 */ }
  return false;
}

export function getLanGroupMembers(groupId: string) {
  if (!isDbReady()) return [];
  return cachedPrepare(`SELECT * FROM lan_group_members WHERE group_id = ?`).all(groupId);
}

export function removeLanGroupMember(groupId: string, userId: string, instanceId?: string) {
  if (!isDbReady()) return;
  // FIX-20261220: 带 instanceId 时只删该实例上的那个用户（跨实例同名 userId 不再误删）
  if (instanceId) {
    cachedPrepare(`DELETE FROM lan_group_members WHERE group_id = ? AND user_id = ? AND instance_id = ?`).run(groupId, userId, instanceId);
  } else {
    cachedPrepare(`DELETE FROM lan_group_members WHERE group_id = ? AND user_id = ?`).run(groupId, userId);
  }
  cachedPrepare(`UPDATE lan_groups SET member_count = (SELECT COUNT(*) FROM lan_group_members WHERE group_id = ?) WHERE id = ?`).run(groupId, groupId);
  markDirty();
}

// ===== LAN Remote Identities (局域网远程身份) =====
export function upsertLanRemoteIdentity(data: {
  userId: string;
  instanceId: string;
  numericId: number;
  displayName: string;
  agentId?: string;
}) {
  if (!isDbReady()) return;
  const now = Date.now();
  cachedPrepare(
    `INSERT INTO lan_remote_identities (user_id, instance_id, numeric_id, display_name, agent_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       instance_id = excluded.instance_id,
       numeric_id = excluded.numeric_id,
       display_name = excluded.display_name,
       agent_id = excluded.agent_id,
       updated_at = excluded.updated_at`
  ).run(data.userId, data.instanceId, data.numericId, data.displayName, data.agentId ?? null, now);
  markDirty();
}

export function getLanRemoteIdentity(userId: string) {
  if (!isDbReady()) return undefined;
  return cachedPrepare(`SELECT * FROM lan_remote_identities WHERE user_id = ?`).get(userId);
}

export function getLanRemoteIdentityByNumericId(numericId: number) {
  if (!isDbReady()) return undefined;
  return cachedPrepare(`SELECT * FROM lan_remote_identities WHERE numeric_id = ?`).get(numericId);
}

export function listLanRemoteIdentities() {
  if (!isDbReady()) return [];
  return cachedPrepare(`SELECT * FROM lan_remote_identities ORDER BY updated_at DESC`).all();
}

// ===== LAN Group Invites (局域网群邀请) =====
export function saveLanGroupInvite(data: {
  id: string;
  groupId: string;
  groupName: string;
  ownerInstance: string;
  ownerUserId: string;
  invitedUserId: string;
  invitedUserNumericId: number;
  inviterName: string;
  groupDef: any;
}) {
  if (!isDbReady()) return;
  const now = Date.now();
  cachedPrepare(
    `INSERT INTO lan_group_invites (id, group_id, group_name, owner_instance, owner_user_id, invited_user_id, invited_user_numeric_id, inviter_name, status, group_def, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
  ).run(
    data.id, data.groupId, data.groupName, data.ownerInstance, data.ownerUserId,
    data.invitedUserId, data.invitedUserNumericId, data.inviterName,
    JSON.stringify(data.groupDef), now, now
  );
  markDirty();
}

export function getLanGroupInvite(inviteId: string) {
  if (!isDbReady()) return undefined;
  return cachedPrepare(`SELECT * FROM lan_group_invites WHERE id = ?`).get(inviteId);
}

export function listLanGroupInvites(invitedUserId: string, status?: string) {
  if (!isDbReady()) return [];
  if (status) {
    return cachedPrepare(`SELECT * FROM lan_group_invites WHERE invited_user_id = ? AND status = ? ORDER BY created_at DESC`).all(invitedUserId, status);
  }
  return cachedPrepare(`SELECT * FROM lan_group_invites WHERE invited_user_id = ? ORDER BY created_at DESC`).all(invitedUserId);
}

export function updateLanGroupInviteStatus(inviteId: string, status: string) {
  if (!isDbReady()) return;
  cachedPrepare(`UPDATE lan_group_invites SET status = ?, updated_at = ? WHERE id = ?`).run(status, Date.now(), inviteId);
  markDirty();
}

// ===== 用户社交隐私设置 (FIX-20261228-social-consent) =====
export interface UserPrivacySettings {
  userId: string;
  /** 是否允许陌生好友申请自动通过（false = 需接收方手动验证） */
  allowStrangerFriend: boolean;
  /** 是否允许被他人直接拉进群（false = 需邀请 + 本人接受） */
  allowGroupPull: boolean;
  updatedAt: number;
}

/** 隐私键归一化：数字 ID / 用户名统一落到 users.id，避免两套身份键查不中 */
function privacyKey(userId: string): string {
  const raw = String(userId ?? '').trim();
  if (!raw) return raw;
  try {
    // getUser 已兼容 users.id 与 numeric_id 两种写法
    const u = getUser(raw) as { id?: string | number } | undefined;
    if (u && u.id) return String(u.id);
    // 用户名写法（前端「数字 ID / 邮箱 / 用户名」三入口之一）也归一到 users.id，
    // 否则同一个人按用户名写、按 ID 读会查不中 → 隐私开关看似失效。
    const byName = cachedPrepare(`SELECT id FROM users WHERE username = ?`).get(raw) as { id?: string | number } | undefined;
    if (byName && byName.id) return String(byName.id);
  } catch { /* ignore */ }
  return raw;
}

/** 读取隐私设置；无记录 = 默认全关（fail-closed：需验证 / 需邀请） */
export function getUserPrivacySettings(userId: string): UserPrivacySettings {
  const key = privacyKey(userId);
  const fallback: UserPrivacySettings = { userId: key, allowStrangerFriend: false, allowGroupPull: false, updatedAt: 0 };
  if (!isDbReady() || !userId) return fallback;
  try {
    const row = cachedPrepare(`SELECT * FROM user_privacy_settings WHERE user_id = ?`).get(key) as
      { allow_stranger_friend?: number | boolean; allow_group_pull?: number | boolean; updated_at?: number } | undefined;
    if (!row) return fallback;
    return { userId: key, allowStrangerFriend: !!row.allow_stranger_friend, allowGroupPull: !!row.allow_group_pull, updatedAt: Number(row.updated_at) || 0 };
  } catch { return fallback; }
}

/** 更新隐私设置（部分更新）；返回最新完整设置 */
export function setUserPrivacySettings(userId: string, patch: { allowStrangerFriend?: boolean; allowGroupPull?: boolean }): UserPrivacySettings {
  const key = privacyKey(userId);
  const cur = getUserPrivacySettings(key);
  const next: UserPrivacySettings = {
    userId: key,
    allowStrangerFriend: typeof patch.allowStrangerFriend === 'boolean' ? patch.allowStrangerFriend : cur.allowStrangerFriend,
    allowGroupPull: typeof patch.allowGroupPull === 'boolean' ? patch.allowGroupPull : cur.allowGroupPull,
    updatedAt: Date.now(),
  };
  if (isDbReady() && userId) {
    cachedPrepare(
      `INSERT INTO user_privacy_settings (user_id, allow_stranger_friend, allow_group_pull, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET allow_stranger_friend = excluded.allow_stranger_friend, allow_group_pull = excluded.allow_group_pull, updated_at = excluded.updated_at`
    ).run(key, next.allowStrangerFriend ? 1 : 0, next.allowGroupPull ? 1 : 0, next.updatedAt);
    markDirty();
  }
  return next;
}

export function getLanGroupInviteByGroup(groupId: string, invitedUserId?: string) {
  if (!isDbReady()) return undefined;
  if (invitedUserId) {
    return cachedPrepare(`SELECT * FROM lan_group_invites WHERE group_id = ? AND invited_user_id = ?`).get(groupId, invitedUserId);
  }
  return cachedPrepare(`SELECT * FROM lan_group_invites WHERE group_id = ?`).get(groupId);
}
