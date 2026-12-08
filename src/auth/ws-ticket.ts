/**
 * WebSocket 一次性票据（2026-12-09 · P2-11）
 *
 * 背景：浏览器无法给 WebSocket 握手设置自定义请求头，所以此前前端只能把 JWT
 * 放在 `ws://host/ws?id=...&token=<JWT>` 的 query 里。这带来两个问题：
 *   1) URL 会进入 Nginx/网关 access log、浏览器历史、崩溃上报、代理缓存；
 *      access_token 有效期通常以小时计，一次泄露可持续冒用；
 *   2) 重连日志、异常上报里一旦打印完整 URL，等于把凭证写进磁盘。
 *
 * 方案：前端先用 `Authorization: Bearer <JWT>` 调 `POST /api/ws-ticket`（普通 HTTP，
 * 走标准鉴权中间件）换一张票据，再用 `?ticket=` 升级连接。票据特性：
 *   - 单次消费：consume 时无论成败立即从表里删除，重放无效；
 *   - 短寿命：默认 30s（WS_TICKET_TTL_MS 可调），过期即失效；
 *   - 不落盘：纯内存 Map，进程重启全部作废；
 *   - 容量上限：最多同时挂 2000 张，满了先清过期再淘汰最早的一半，避免被刷爆内存。
 *
 * 兼容：升级入口仍然接受 `?token=`（手机中继桥接、已安装的旧版客户端无法立刻升级），
 * 但 Web 前端已全部改走票据。
 */
import crypto from 'crypto';

export const WS_TICKET_TTL_MS = Math.max(
  1_000,
  Number(process.env.WS_TICKET_TTL_MS || 30_000) || 30_000,
);
const MAX_PENDING = 2_000;

interface TicketRecord {
  userId: string;
  exp: number;
}

const store = new Map<string, TicketRecord>();

function sweep(now: number): void {
  for (const [key, rec] of store) {
    if (rec.exp <= now) store.delete(key);
  }
}

/** 为已通过 HTTP 鉴权的用户签发票据，返回 base64url 字符串（256bit 随机） */
export function issueWsTicket(userId: string, ttlMs: number = WS_TICKET_TTL_MS): string {
  const uid = String(userId || '').trim();
  if (!uid) throw new Error('ws_ticket_requires_user');
  const now = Date.now();
  sweep(now);
  if (store.size >= MAX_PENDING) {
    // Map 保持插入顺序：淘汰最早签发的一半，防止被无限刷票撑爆内存
    const oldest = [...store.keys()].slice(0, Math.ceil(MAX_PENDING / 2));
    for (const k of oldest) store.delete(k);
  }
  const ticket = crypto.randomBytes(32).toString('base64url');
  store.set(ticket, { userId: uid, exp: now + Math.max(1_000, ttlMs) });
  return ticket;
}

/**
 * 消费票据：命中且未过期返回 userId，否则返回 null。
 * 单次消费 —— 即使命中也立刻删除，所以同一张票据第二次使用必然失败。
 */
export function consumeWsTicket(ticket: string | null | undefined): string | null {
  if (!ticket || typeof ticket !== 'string') return null;
  const rec = store.get(ticket);
  if (!rec) return null;
  store.delete(ticket);
  if (rec.exp <= Date.now()) return null;
  return rec.userId;
}

/** 观测用：当前挂起票据数（可打点进 /api/metrics） */
export function wsTicketStats(): { pending: number; ttlMs: number } {
  return { pending: store.size, ttlMs: WS_TICKET_TTL_MS };
}

/** 仅测试使用 */
export function _resetWsTicketsForTest(): void {
  store.clear();
}
