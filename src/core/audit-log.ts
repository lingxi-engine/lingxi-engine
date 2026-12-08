/**
 * 管理操作审计日志（2026-12-05 新增）
 * ─────────────────────────────────────────────────────────────────────────────
 * 背景：管理后台的封禁/解封/删除用户/发放邀请码等高危操作此前**完全没有留痕**，
 *   出了事故无法回溯「谁在什么时候对谁做了什么」。项目里虽已存在
 *   `src/core/inbox.ts#addAuditLog()`，但它需要 InboxManager 实例，而全项目
 *   只有 src/mobile/index.ts 创建了该实例 —— 主服务从未调用，审计实际为零。
 *
 * 设计取舍：
 *   - 不复用 InboxManager（它会把每条审计同时写一份 JSON 文件到磁盘，
 *     高频管理操作下是双写放大），改为自己一张表 `audit_logs`。
 *   - 懒建表（首次写入时 CREATE TABLE IF NOT EXISTS），不侵入 db.ts 的 schema，
 *     老库升级无需迁移脚本。
 *   - 任何异常都吞掉并打 warn：审计写失败不能让「封禁用户」这种操作返回 500。
 *
 * 两个踩过的坑（测试锁定）：
 *   1. 排序：`created_at` 是毫秒时间戳，同一毫秒内的多条记录 `ORDER BY created_at DESC`
 *      顺序不确定 → 事故回溯时「谁先谁后」会错乱。追加 `rowid DESC` 作 tiebreaker
 *      （rowid 随插入顺序单调递增，表未声明 WITHOUT ROWID 故必然存在）。
 *   2. 假成功：`getDB()` 返回的是 src/storage/db.ts 里的**兼容包装对象**，
 *      其 run()/prepare() 在底层连接为 null 时**静默 no-op / 返回空**而不抛错。
 *      因此 INSERT 之后必须按主键回读校验，否则「连接已关」会被当成审计成功，
 *      返回值不诚实、丢数据还不报警。
 */
import { randomUUID } from 'crypto';
import { getDB } from '../storage/db.js';

/** 需要审计的动作（便于前端筛选与类型约束） */
export type AuditAction =
  | 'user.ban'
  | 'user.unban'
  | 'user.delete'
  | 'invite.create'
  | 'admin.access';

export interface AuditRecordInput {
  action: AuditAction | string;
  /** 操作者标识：优先 adminAuth 注入的账号，否则退化为 IP */
  actor?: string;
  /** 被操作对象（userId / 邀请码等） */
  target?: string;
  /** 附加细节，禁止放入密码哈希、token 等敏感值 */
  details?: Record<string, unknown>;
  ip?: string;
}

export interface AuditRecord {
  id: string;
  action: string;
  actor: string | null;
  target: string | null;
  details: string;
  ip: string | null;
  created_at: number;
}

/** 单表最大保留条数，防止无限增长撑爆 SQLite 文件 */
const MAX_ROWS = 5000;
/** 单次写入后触发裁剪的概率（1/N），避免每次都 COUNT */
const PRUNE_EVERY = 50;

let tableEnsured = false;
let writeCounter = 0;

/**
 * 懒建表。放在 try 里：若 DB 尚未 initDB() 或处于只读状态，静默降级为「不审计」。
 */
function ensureTable(): boolean {
  if (tableEnsured) return true;
  try {
    const d = getDB();
    d.run(
      `CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        actor TEXT,
        target TEXT,
        details TEXT NOT NULL DEFAULT '{}',
        ip TEXT,
        created_at INTEGER NOT NULL
      )`
    );
    d.run(`CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at DESC)`);
    d.run(`CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action)`);
    // 建表在连接为 null 时同样是静默 no-op，所以回读确认表真的存在
    const row: any = d
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='audit_logs'`)
      .get();
    if (!row) {
      console.warn('[AuditLog] 建表未生效（DB 可能未初始化），本次操作不审计');
      return false;
    }
    tableEnsured = true;
    return true;
  } catch (err: any) {
    console.warn('[AuditLog] 建表失败，本次操作不审计（不影响业务）:', err?.message ?? err);
    return false;
  }
}

/**
 * 记录一条审计日志。
 * 永不抛出：返回值仅表示是否**确认落库**，调用方无需 await / try-catch。
 */
export function recordAudit(input: AuditRecordInput): boolean {
  try {
    if (!ensureTable()) return false;
    const d = getDB();
    const now = Date.now();
    const id = randomUUID();
    const details = JSON.stringify(input.details ?? {}).slice(0, 4000);
    d.run(
      `INSERT INTO audit_logs (id, action, actor, target, details, ip, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        String(input.action),
        input.actor ? String(input.actor) : null,
        input.target ? String(input.target) : null,
        details,
        input.ip ? String(input.ip) : null,
        now,
      ]
    );

    // 回读校验：包装层在连接不可用时会静默 no-op，不校验就会「假成功」
    const check: any = d.prepare(`SELECT id FROM audit_logs WHERE id = ?`).get(id);
    if (!check) {
      console.warn(`[AuditLog] 写入未生效（action=${input.action}），可能 DB 不可用`);
      return false;
    }

    // 低频裁剪：只保留最近 MAX_ROWS 条
    if (++writeCounter % PRUNE_EVERY === 0) prune();
    return true;
  } catch (err: any) {
    console.warn('[AuditLog] 写入失败（不影响业务）:', err?.message ?? err);
    return false;
  }
}

/** 保留最近 maxRows 条，删掉更早的；返回删除行数 */
export function prune(maxRows: number = MAX_ROWS): number {
  try {
    const d = getDB();
    // 注意：必须与 listAudit 用同样的排序键（created_at DESC, rowid DESC），
    // 否则裁剪边界会和查询顺序不一致，可能误删「看起来更新」的行。
    const row: any = d
      .prepare(
        `SELECT created_at, rowid AS _rid FROM audit_logs
         ORDER BY created_at DESC, rowid DESC LIMIT 1 OFFSET ?`
      )
      .get(maxRows);
    if (!row || row.created_at === undefined) return 0; // 未超限
    // 同毫秒内可能有并列行：保留 rowid 更大的（更新的），删掉 <= 该 created_at 且 rowid 更小的
    const info: any = d.run(
      `DELETE FROM audit_logs
       WHERE created_at < ?
          OR (created_at = ? AND rowid <= ?)`,
      [row.created_at, row.created_at, row._rid]
    );
    return Number(info?.changes ?? 0) || 0;
  } catch {
    return 0;
  }
}

/** 供管理后台查询：按时间倒序（rowid 兜底保证稳定），可选按动作过滤 */
export function listAudit(opts: { limit?: number; action?: string } = {}): AuditRecord[] {
  try {
    if (!ensureTable()) return [];
    const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 500);
    const d = getDB();
    const rows: any[] = opts.action
      ? d
          .prepare(
            `SELECT * FROM audit_logs WHERE action = ?
             ORDER BY created_at DESC, rowid DESC LIMIT ?`
          )
          .all(opts.action, limit)
      : d
          .prepare(`SELECT * FROM audit_logs ORDER BY created_at DESC, rowid DESC LIMIT ?`)
          .all(limit);
    return rows.map(r => ({
      id: String(r.id),
      action: String(r.action),
      actor: r.actor ?? null,
      target: r.target ?? null,
      details: String(r.details ?? '{}'),
      ip: r.ip ?? null,
      created_at: Number(r.created_at) || 0,
    }));
  } catch (err: any) {
    console.warn('[AuditLog] 查询失败:', err?.message ?? err);
    return [];
  }
}

/** 从 Express 请求里提取操作者与 IP，避免各处重复写 */
export function actorFromReq(req: any): { actor: string; ip: string } {
  const u = req?.user ?? {};
  const actor = u.username || u.email || u.id || u.sub || 'unknown';
  const ip = String(
    req?.headers?.['x-forwarded-for']?.toString().split(',')[0]?.trim() ||
      req?.ip ||
      req?.socket?.remoteAddress ||
      'unknown'
  );
  return { actor: String(actor), ip };
}
