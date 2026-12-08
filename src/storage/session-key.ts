/**
 * 会话查找加速（2026-12-04）
 *
 * 背景：`getActiveSessionByToken()` 原来是「拉出最多 1000 条活跃会话 + 逐条 bcrypt.compareSync」。
 * 两个问题：
 *   1) 性能：bcrypt.compareSync 是同步 CPU 密集操作，会话一多（例如 500 条）单次 refresh
 *      就要阻塞事件循环数百毫秒到秒级，期间所有请求（聊天、WS 心跳）全部卡住；
 *   2) 放大面：攻击者只要拿到一个无效 refresh_token，就能用极小成本换来 O(N) 次 bcrypt。
 *
 * 方案：给 user_sessions 增加一列 `refresh_token_key` = SHA-256(refresh_token)（十六进制），
 * 用它做等值查询（带索引），命中后只对 1 行做一次 bcrypt 校验：
 *   - SHA-256 不可逆，DB 泄露也无法反推 refresh_token（熵 48 字节，暴力不可行）；
 *   - 等值查询是 O(1)，配合 authRateLimit 基本消除放大面；
 *   - 仍然保留 bcrypt 校验这一层，语义与原来完全一致（key 只做候选筛选，不做最终判定）。
 *
 * 兼容：老会话（升级前创建）该列为 NULL，走一次异步兜底扫描并顺手回填 key，
 * 之后所有请求都是 O(1)。兜底扫描用 `await bcrypt.compare`（bcryptjs 的异步版本会分片让出事件循环）。
 */
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { getDB } from './db.js';

const KEY_COL = 'refresh_token_key';
/** 兜底扫描上限：老会话数量有限，超过上限说明该清理会话了 */
const LEGACY_SCAN_LIMIT = 50;

let schemaReady = false;
let schemaFailedAt = 0;

/** refresh_token → 存储用查找键（SHA-256 hex，64 字符） */
export function hashRefreshTokenKey(token: string): string {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

/**
 * 幂等地补齐 refresh_token_key 列 + 索引。
 * 失败（表不存在 / 库只读）时返回 false，调用方回退到全表扫描逻辑。
 */
export function ensureSessionKeySchema(): boolean {
  if (schemaReady) return true;
  // 失败后 30 秒内不重复尝试，避免每次 refresh 都打一条 DDL
  if (schemaFailedAt && Date.now() - schemaFailedAt < 30_000) return false;

  const d: any = getDB();
  try {
    const cols = d.prepare('PRAGMA table_info(user_sessions)').all() as any[];
    if (!Array.isArray(cols) || cols.length === 0) {
      // 表还没建（极早期启动竞态）→ 回退
      schemaFailedAt = Date.now();
      return false;
    }
    if (!cols.some((c: any) => c && c.name === KEY_COL)) {
      d.prepare(`ALTER TABLE user_sessions ADD COLUMN ${KEY_COL} TEXT`).run();
      console.log('[session-key] 已补齐 user_sessions.refresh_token_key 列');
    }
    d.prepare(`CREATE INDEX IF NOT EXISTS idx_user_sessions_rkey ON user_sessions(${KEY_COL})`).run();
    schemaReady = true;
    return true;
  } catch (e: any) {
    schemaFailedAt = Date.now();
    console.warn('[session-key] schema 准备失败，回退到全表比对:', e?.message || e);
    return false;
  }
}

/** 仅测试用：重置 schema 探测缓存 */
export function _resetSessionKeySchemaCache(): void {
  schemaReady = false;
  schemaFailedAt = 0;
}

/**
 * 通过 refresh_token 查活跃会话（未撤销、未过期）。
 * 返回 null 表示不存在/已过期/已撤销。永远不抛异常。
 */
export async function findSessionByRefreshToken(refreshToken: string): Promise<any | null> {
  if (!refreshToken || typeof refreshToken !== 'string') return null;
  const d: any = getDB();
  const now = Date.now();
  const key = hashRefreshTokenKey(refreshToken);

  if (ensureSessionKeySchema()) {
    try {
      const rows = d.prepare(
        `SELECT * FROM user_sessions
          WHERE ${KEY_COL} = ? AND revoked_at IS NULL AND expires_at > ?
          LIMIT 5`,
      ).all(key, now) as any[];
      if (Array.isArray(rows) && rows.length > 0) {
        for (const row of rows) {
          try {
            if (await bcrypt.compare(refreshToken, String(row.refresh_token_hash || ''))) return row;
          } catch { /* hash 损坏的 session 跳过 */ }
        }
        // key 命中但 bcrypt 不匹配 → 确定不是这个 token，不必全表扫
        return null;
      }
    } catch (e: any) {
      console.warn('[session-key] key 查询失败，回退全表比对:', e?.message || e);
    }
  }

  return await legacyScan(d, refreshToken, now);
}

/** 兜底：老会话（key 为 NULL）+ schema 不可用时的全表比对（异步 bcrypt，不阻塞事件循环） */
async function legacyScan(d: any, refreshToken: string, now: number): Promise<any | null> {
  let rows: any[] = [];
  try {
    rows = d.prepare(
      `SELECT * FROM user_sessions
        WHERE revoked_at IS NULL AND expires_at > ?
        ORDER BY created_at DESC
        LIMIT ?`,
    ).all(now, LEGACY_SCAN_LIMIT) as any[];
  } catch (e: any) {
    console.warn('[session-key] 会话读取失败:', e?.message || e);
    return null;
  }
  if (!Array.isArray(rows) || rows.length === 0) return null;

  for (const row of rows) {
    try {
      if (await bcrypt.compare(refreshToken, String(row.refresh_token_hash || ''))) {
        // 顺手回填 key，让该会话后续请求走 O(1)
        try {
          d.prepare(`UPDATE user_sessions SET ${KEY_COL} = ? WHERE id = ?`)
            .run(hashRefreshTokenKey(refreshToken), row.id);
        } catch { /* 回填失败不影响本次登录 */ }
        return row;
      }
    } catch { /* hash 损坏的 session 跳过 */ }
  }
  return null;
}
