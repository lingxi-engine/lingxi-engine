/**
 * 官网账号中心（LingXi Account Hub）
 * ================================================================
 * 设计（v2.0.50）：
 *   - 「灵犀官网」是全网**唯一账号权威**：邮箱 → 唯一 numeric_id（号段全网唯一，不再各引擎各分各的）
 *   - 任意一台引擎（本机/别的电脑）注册或登录，都先向官网换取账号，再把账号镜像到本地 users 表
 *     （local id = 'ouid-<nid>'，numeric_id = nid），保证跨机器聊同一号时永远指向同一个人
 *   - 官网不可达/未配置 LINGXI_ACCOUNT_HUB 时，保持 100% 旧行为（本地注册），不破坏离线可用
 *
 * 配置：
 *   LINGXI_ACCOUNT_HUB   官网根地址（如 https://www.lingxi-engine.com）；留空=不启用
 *   LINGXI_HUB_TOKEN     可选：访问官网时额外带的 Bearer（当前官网 /api/auth/* 匿名可调，不需要）
 *   LINGXI_HUB_INSECURE=1 允许自签证书（自建面板时用）
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

export interface HubAccountUser {
  id: string;
  numeric_id: number;
  numericId: number;
  email: string;
  display_name: string;
  username?: string;
  avatar_url?: string;
  bio?: string;
  status?: string;
}
export interface HubAccountResult {
  ok: boolean;
  user?: HubAccountUser;
  accessToken?: string;
  refreshToken?: string;
  error?: string;
  code?: string;
}

/** 官网根地址（去尾斜杠）；未配置返回 '' */
export function accountHubUrl(): string {
  const raw = String(process.env.LINGXI_ACCOUNT_HUB || '').trim();
  if (!raw) return '';
  if (/^(off|none|disabled|false|0)$/i.test(raw)) return '';
  return raw.replace(/\/+$/, '');
}

export function accountHubEnabled(): boolean {
  return !!accountHubUrl();
}

function hubToken(): string {
  return String(process.env.LINGXI_HUB_TOKEN || '').trim();
}

/** 允许自签证书（自建官网时） */
function insecureTls(): boolean {
  return /^(1|true|on|yes)$/i.test(String(process.env.LINGXI_HUB_INSECURE || '').trim());
}

async function hubFetch(path: string, init: RequestInit, timeoutMs = 8000): Promise<Response> {
  const url = accountHubUrl() + path;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(init.headers as Record<string, string> | undefined),
  };
  const ht = hubToken();
  if (ht && !headers.Authorization) headers.Authorization = `Bearer ${ht}`;

  const doFetch = async () => fetch(url, { ...init, headers, signal: AbortSignal.timeout(timeoutMs) });

  // Node 18+ fetch（undici）对自签证书默认拒绝；需要时临时放开（仅影响本次进程）
  if (insecureTls() && typeof process !== 'undefined') {
    const prev = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      return await doFetch();
    } finally {
      if (prev === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prev;
    }
  }
  return doFetch();
}

/** 把官网返回的 user 归一成统一形状 */
function normalizeHubUser(raw: any): HubAccountUser | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const nid = Number(raw.numericId ?? raw.numeric_id ?? 0) || 0;
  const id = String(raw.id ?? raw.userId ?? raw.sub ?? (nid ? `ouid-${nid}` : ''));
  if (!id && !nid) return undefined;
  return {
    id: id || `ouid-${nid}`,
    numeric_id: nid,
    numericId: nid,
    email: String(raw.email || ''),
    display_name: String(raw.display_name ?? raw.displayName ?? raw.username ?? (nid ? `用户${nid}` : '用户')),
    username: raw.username ? String(raw.username) : undefined,
    avatar_url: String(raw.avatar_url ?? raw.avatarUrl ?? ''),
    bio: String(raw.bio ?? ''),
    status: raw.status ? String(raw.status) : undefined,
  };
}

function normalizeHubResult(d: any): HubAccountResult {
  const user = normalizeHubUser(d?.user || d?.profile || d);
  const accessToken = String(d?.accessToken || d?.token || '');
  const refreshToken = String(d?.refreshToken || d?.refresh_token || '');
  if (d?.ok === false || (!user && !accessToken)) {
    const err = typeof d?.error === 'string' ? d.error
      : (d?.error?.message || d?.message || 'account_hub_failed');
    return { ok: false, error: String(err), code: String(d?.code || d?.error?.code || '') };
  }
  return { ok: true, user, accessToken: accessToken || undefined, refreshToken: refreshToken || undefined };
}

/** 官网注册（邮箱 + 密码 + 昵称） */
export async function hubRegister(email: string, password: string, displayName?: string, inviteCode?: string): Promise<HubAccountResult> {
  if (!accountHubEnabled()) return { ok: false, error: 'account_hub_off', code: 'account_hub_off' };
  try {
    const body: any = { email, password };
    if (displayName) { body.display_name = displayName; body.displayName = displayName; body.username = displayName; }
    if (inviteCode) body.invite_code = inviteCode;
    const r = await hubFetch('/api/auth/register', { method: 'POST', body: JSON.stringify(body) });
    let d: any = null;
    try { d = await r.json(); } catch { d = null; }
    if (!r.ok && (!d || d.ok !== true)) {
      if (r.status === 403 && d?.code === 'registration_closed') {
        return { ok: false, error: d?.error || '官网已关闭公开注册', code: 'registration_closed' };
      }
      const e = d?.error;
      return { ok: false, error: String(typeof e === 'string' ? e : (e?.message || `HTTP ${r.status}`)), code: String(d?.code || e?.code || '') };
    }
    return normalizeHubResult(d);
  } catch (e: any) {
    return { ok: false, error: `官网账号服务不可达: ${e?.message || e}`, code: 'account_hub_unreachable' };
  }
}

/** 官网登录（邮箱 + 密码） */
export async function hubLogin(email: string, password: string): Promise<HubAccountResult> {
  if (!accountHubEnabled()) return { ok: false, error: 'account_hub_off', code: 'account_hub_off' };
  try {
    const r = await hubFetch('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) });
    let d: any = null;
    try { d = await r.json(); } catch { d = null; }
    if (!r.ok) {
      const e = d?.error;
      return { ok: false, error: String(typeof e === 'string' ? e : (e?.message || '邮箱或密码错误')), code: String(d?.code || '') };
    }
    return normalizeHubResult(d);
  } catch (e: any) {
    return { ok: false, error: `官网账号服务不可达: ${e?.message || e}`, code: 'account_hub_unreachable' };
  }
}

/** 官网登录（数字 ID + 密码） */
export async function hubLoginByNumericId(numericId: number, password: string): Promise<HubAccountResult> {
  if (!accountHubEnabled()) return { ok: false, error: 'account_hub_off', code: 'account_hub_off' };
  try {
    const r = await hubFetch('/api/auth/login-by-id', { method: 'POST', body: JSON.stringify({ numeric_id: numericId, password }) });
    let d: any = null;
    try { d = await r.json(); } catch { d = null; }
    if (!r.ok) {
      const e = d?.error;
      return { ok: false, error: String(typeof e === 'string' ? e : (e?.message || 'ID或密码错误')), code: String(d?.code || '') };
    }
    return normalizeHubResult(d);
  } catch (e: any) {
    return { ok: false, error: `官网账号服务不可达: ${e?.message || e}`, code: 'account_hub_unreachable' };
  }
}

/** 官网刷新 access token */
export async function hubRefresh(refreshToken: string): Promise<HubAccountResult> {
  if (!accountHubEnabled() || !refreshToken) return { ok: false, error: 'account_hub_off' };
  try {
    const r = await hubFetch('/api/auth/refresh', { method: 'POST', body: JSON.stringify({ refresh_token: refreshToken }) });
    let d: any = null;
    try { d = await r.json(); } catch { d = null; }
    if (!r.ok || !(d?.accessToken || d?.token)) {
      const e = d?.error;
      return { ok: false, error: String(typeof e === 'string' ? e : (e?.message || 'refresh_failed')) };
    }
    return {
      ok: true,
      accessToken: String(d.accessToken || d.token),
      refreshToken: String(d.refreshToken || d.refresh_token || refreshToken),
    };
  } catch (e: any) {
    return { ok: false, error: e?.message || 'refresh_failed' };
  }
}

/** 官网账号资料（按 token） */
export async function hubMe(accessToken: string): Promise<HubAccountResult> {
  if (!accountHubEnabled() || !accessToken) return { ok: false, error: 'account_hub_off' };
  try {
    const r = await hubFetch('/api/user/me', { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` } });
    let d: any = null;
    try { d = await r.json(); } catch { d = null; }
    if (!r.ok) return { ok: false, error: String(d?.error?.message || d?.error || `HTTP ${r.status}`) };
    return normalizeHubResult(d);
  } catch (e: any) {
    return { ok: false, error: e?.message || 'me_failed' };
  }
}

/**
 * 官网注册（任意引擎都调这一个入口，拿到全网唯一账号）。
 * 说明：官网把 /api/auth/register 用于「官网用户」；本引擎的账号中心用它给所有客户端统一发号。
 * 若官网关闭了公开注册（REGISTRATION_OPEN=false），返回 code=registration_closed，调用方应回退本地注册。
 */

// ── 本地镜像：把官网账号落进本机 users 表 ──────────────────────────────
// 约定：官网账号本地 id = 'ouid-<numeric_id>'（与 profile.ts 的 isPlatformUserId 一致），
//       本地 numeric_id = 官网 numeric_id（全局唯一，不再本地自增）。
export const PLATFORM_USER_PREFIX = 'ouid-';

export function isHubUserId(id: string): boolean {
  return /^ouid-\d+$/.test(String(id || ''));
}

/**
 * 确保官网账号在本机 users 表有镜像行（幂等）。
 * 返回本地 userId（'ouid-N'）。
 */
export function mirrorHubUser(db: any, u: HubAccountUser): string {
  const nid = Number(u.numeric_id || u.numericId || 0);
  const localId = u.id && isHubUserId(u.id) ? u.id : `${PLATFORM_USER_PREFIX}${nid}`;
  const dn = u.display_name || u.username || `用户${nid}`;
  const em = u.email || '';
  try {
    const raw = db.raw || db.getRaw?.() || null;
    // 优先走 db 的封装
    let existing = null;
    try { existing = db.getUser(localId); } catch { existing = null; }
    if (!existing) {
      try { existing = (db as any).getUserByNumericId?.(nid); } catch { existing = null; }
      // 防撞：已有别人占着这个 numeric_id（本地老库）→ 不覆盖，直接按 localId 建
    }
    if (existing && String(existing.id) === localId) {
      try {
        const r = db.raw || raw;
        if (r) r.run('UPDATE users SET display_name = ?, email = ?, avatar_url = ?, numeric_id = ? WHERE id = ?',
          [dn, em || existing.email || null, u.avatar_url || existing.avatar_url || '', nid, localId]);
      } catch { /* ignore */ }
      return localId;
    }
    // 新建镜像行（密码为空：官网账号登录由官网校验，这里只做资料镜像）
    try {
      db.createFullUser?.({
        id: localId, numericId: nid, email: em || `${localId}@hub.local`,
        passwordHash: '', displayName: dn, inviteCode: undefined,
      });
    } catch {
      try {
        const r = db.raw;
        if (r) r.run(
          `INSERT OR IGNORE INTO users (id, numeric_id, email, display_name, avatar_url, bio, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'online', ?, ?)`,
          [localId, nid, em || null, dn, u.avatar_url || '', u.bio || '', Date.now(), Date.now()]
        );
      } catch { /* ignore */ }
    }
    return localId;
  } catch {
    return localId;
  }
}

/** 本地是否已有该官网账号（按 numeric_id 或邮箱） */
export function findLocalMirror(db: any, numericId?: number, email?: string): any {
  try {
    if (numericId) {
      const hit = db.getUserByNumericId?.(numericId);
      if (hit) return hit;
    }
    if (email) {
      const hit = db.getUserByEmail?.(email);
      if (hit && (hit.id?.startsWith(PLATFORM_USER_PREFIX) || hit.numeric_id)) return hit;
    }
  } catch { /* ignore */ }
  return null;
}

// ── 本机「登录态 = 官网账号」的持久化（.env 里的 LINGXI_ID/LINGXI_TOKEN 沿用旧键，兼容老流程）──
export function persistHubBinding(userId: string, numericId: number, token: string) {
  try {
    const envPath = join(process.cwd(), '.env');
    if (!existsSync(envPath)) return;
    let content = readFileSync(envPath, 'utf-8');
    const setVar = (k: string, v: string) => {
      const re = new RegExp(`^${k}=.*$`, 'm');
      if (re.test(content)) content = content.replace(re, `${k}=${v}`);
      else content += `${content.endsWith('\n') ? '' : '\n'}${k}=${v}\n`;
    };
    setVar('LINGXI_ID', String(numericId));
    setVar('LINGXI_TOKEN', token);
    setVar('LINGXI_USER_ID', userId);
    writeFileSync(envPath, content, 'utf-8');
  } catch { /* ignore */ }
}

// ────────────────────────────────────────────────────────────────
// 官网社交中心客户端（v2.0.50 #2：#2：统一好友/聊天规则，全部走官网）
// 设计：好友关系、好友请求、私聊消息都在官网库（全网唯一账号 → 好友关系不再逐机各存一份）。
// 引擎本地只做「轻量镜像」：好友列表每次从官网拉、加好友/同意/删除全部打官网。
// ────────────────────────────────────────────────────────────────

/** 官网账号 token：优先用本请求带来的官网 token，其次 .env 里绑定的 LINGXI_TOKEN */
export function hubUserToken(reqToken?: string): string {
  if (reqToken) return String(reqToken);
  return String(process.env.LINGXI_TOKEN || '').trim();
}

interface HubSocialOpts { token: string; timeoutMs?: number }

async function hubSocialFetch(path: string, init: RequestInit, opts: HubSocialOpts): Promise<any> {
  if (!accountHubEnabled()) return { ok: false, error: 'account_hub_off' };
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(init.headers as Record<string, string> | undefined),
    Authorization: `Bearer ${opts.token}`,
  };
  try {
    const r = await hubFetch(path, { ...init, headers }, opts.timeoutMs || 8000);
    let d: any = null;
    try { d = await r.json(); } catch { d = null; }
    if (!r.ok) {
      const e = d?.error;
      const msg = typeof e === 'string' ? e : (e?.message || `HTTP ${r.status}`);
      return { ok: false, error: msg, code: String(d?.code || e?.code || ''), status: r.status };
    }
    return (d && typeof d === 'object') ? d : { ok: true };
  } catch (e: any) {
    return { ok: false, error: `官网社交服务不可达: ${e?.message || e}`, code: 'hub_unreachable' };
  }
}

/** 官网搜人（按数字 ID / 昵称）——全网唯一账号，不会同号多结果 */
export async function hubSearchUsers(q: string, opts: HubSocialOpts): Promise<{ ok: boolean; results?: any[]; error?: string }> {
  const d = await hubSocialFetch(`/api/lan/search?q=${encodeURIComponent(q)}`, { method: 'GET' }, opts);
  if (d.ok === false) return { ok: false, error: d.error };
  return { ok: true, results: Array.isArray(d.results) ? d.results : [] };
}

/** 官网按数字 ID 精确定位唯一账号（统一 ID：不返回同名/多号） */
export async function hubUserByNumericId(numericId: number, opts: HubSocialOpts): Promise<{ ok: boolean; user?: any; error?: string }> {
  const d = await hubSocialFetch(`/api/lan/user-by-id?numericId=${encodeURIComponent(String(numericId))}`, { method: 'GET' }, opts);
  if (d.ok === false) return { ok: false, error: d.error };
  const u = d.user || (Array.isArray(d.results) ? d.results.find((x: any) => Number(x.numericId ?? x.numeric_id) === Number(numericId)) : null);
  if (!u) return { ok: false, error: '用户不存在' };
  return { ok: true, user: u };
}

/** 官网按邮箱定位唯一账号（统一 ID：加好友可用邮箱找，但落地仍是唯一 numeric_id） */
export async function hubUserByEmail(email: string, opts: HubSocialOpts): Promise<{ ok: boolean; user?: any; error?: string }> {
  const d = await hubSocialFetch(`/api/lan/user-by-email?email=${encodeURIComponent(email)}`, { method: 'GET' }, opts);
  if (d.ok === false) return { ok: false, error: d.error };
  if (!d.user) return { ok: false, error: '用户不存在' };
  return { ok: true, user: d.user };
}

/** 官网发好友申请（toNumericId 是官网唯一号） */
export async function hubFriendRequest(fromUserId: string, toNumericId: number, message: string, opts: HubSocialOpts): Promise<any> {
  return hubSocialFetch('/api/lan/friend-request', {
    method: 'POST', body: JSON.stringify({ fromUserId, toNumericId, message: message || '' }),
  }, opts);
}

/** 官网好友列表 */
export async function hubFriendList(userId: string, opts: HubSocialOpts): Promise<any> {
  const d = await hubSocialFetch(`/api/lan/friends?userId=${encodeURIComponent(userId)}`, { method: 'GET' }, opts);
  if (d.ok === false) return d;
  return { ok: true, friends: Array.isArray(d.friends) ? d.friends : [] };
}

/** 官网好友申请（收到的/发出的） */
export async function hubFriendRequests(userId: string, opts: HubSocialOpts): Promise<any> {
  const d = await hubSocialFetch(`/api/lan/friend-requests?userId=${encodeURIComponent(userId)}`, { method: 'GET' }, opts);
  if (d.ok === false) return d;
  return { ok: true, incoming: d.incoming || [], outgoing: d.outgoing || [], pendingIncoming: d.pendingIncoming || [] };
}

/** 官网处理好友申请（accept/reject） */
export async function hubFriendRespond(requestId: string, action: 'accept' | 'reject', userId: string, opts: HubSocialOpts): Promise<any> {
  return hubSocialFetch('/api/lan/friend-respond', {
    method: 'POST', body: JSON.stringify({ requestId, action, userId }),
  }, opts);
}

/** 官网删好友 */
export async function hubFriendDelete(friendId: string, userId: string, opts: HubSocialOpts): Promise<any> {
  return hubSocialFetch(`/api/lan/friends/${encodeURIComponent(friendId)}?userId=${encodeURIComponent(userId)}`, { method: 'DELETE' }, opts);
}
