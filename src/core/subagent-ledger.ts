/**
 * subagent-ledger.ts — 子代理 / 多智能体协作 可观测性落盘
 *
 * 背景（2026-12-22）：子代理（SubAgentManager.tasks）与协作会话（collabSessions）
 * 之前只存在进程内存 Map 里，并且有 24h / 30min 的定时清理：
 *   - 服务一重启，全部执行记录消失；
 *   - 清理后无法回答「昨天那次辩论花了多少 token、哪个模型失败了、耗时多久」。
 * 本模块把这些「一次性、易失」的运行记录落成磁盘 JSONL，按天分文件，同时提供
 * 跨重启的只读查询（给 /api/observability/* 用）。
 *
 * 落盘位置：
 *   ${LEDGER_DIR || data/ledger}/subagent-YYYY-MM-DD.jsonl
 *   ${LEDGER_DIR || data/ledger}/collab-YYYY-MM-DD.jsonl
 * 每行一条 JSON，文件 8MB 上限（超出丢弃并计数），启动/查询时才创建目录。
 *
 * 设计约束：
 *  - 纯拼接写文件（不读回、不重写），append-only，崩溃最多丢最后一行；
 *  - 落盘失败绝不能影响主流程（全部 try/catch 吞掉并计数）；
 *  - 只增不删（由运维按天清理），查询支持 limit / 按 id 过滤。
 *
 * 2027-01-01 EVOLVE-AUTONOMY 新增：collab 检查点快照（collab-checkpoints/<id>.json）。
 * 与 append-only 账本不同，检查点是【可变快照】：每轮发言后原子覆盖（tmp+rename），
 * 存完整 transcript，供 resumeCollab 跨重启续跑。账本管审计，检查点管恢复，各司其职。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'fs';
import * as path from 'path';

export type LedgerKind = 'subagent' | 'collab' | 'msg';

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_READ_LINES = 20000;

let writeErrors = 0;
let dropped = 0;

function ledgerDir(): string {
  const base = process.env.LEDGER_DIR || path.join(process.cwd(), 'data', 'ledger');
  if (!existsSync(base)) mkdirSync(base, { recursive: true });
  return base;
}

/** 本地日期 YYYY-MM-DD（不用 toISOString，避免时区把凌晨记录写到前一天） */
export function ledgerDay(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function filePath(kind: LedgerKind, day: string): string {
  return path.join(ledgerDir(), `${kind}-${day}.jsonl`);
}

/** 追加一条记录。失败返回 false，绝不抛。 */
export function appendLedger(kind: LedgerKind, record: Record<string, any>): boolean {
  try {
    const p = filePath(kind, ledgerDay());
    try {
      if (existsSync(p) && statSync(p).size > MAX_FILE_BYTES) {
        dropped++;
        return false;
      }
    } catch { /* ignore */ }
    const line = `${JSON.stringify(record)}\n`;
    appendFileSync(p, line, 'utf8');
    return true;
  } catch {
    writeErrors++;
    return false;
  }
}

/** 读某天的所有记录（坏行跳过）。 */
export function readLedgerDay(kind: LedgerKind, day: string, limit = 500): any[] {
  const p = filePath(kind, day);
  if (!existsSync(p)) return [];
  try {
    const raw = readFileSync(p, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    const tail = lines.slice(-Math.min(limit, MAX_READ_LINES));
    const out: any[] = [];
    for (const l of tail) {
      try { out.push(JSON.parse(l)); } catch { /* skip bad line */ }
    }
    return out;
  } catch { return []; }
}

/** 列出有记录的日期（倒序，最多 30 天）。 */
export function listLedgerDays(kind: LedgerKind): string[] {
  try {
    const dir = ledgerDir();
    return readdirSync(dir)
      .filter(f => f.startsWith(`${kind}-`) && f.endsWith('.jsonl'))
      .map(f => f.replace(`${kind}-`, '').replace('.jsonl', ''))
      .sort()
      .reverse()
      .slice(0, 30);
  } catch { return []; }
}

/** 跨日期聚合（从新到旧翻，凑满 limit 为止）。 */
export function listLedger(kind: LedgerKind, opts?: { limit?: number; day?: string }): any[] {
  const limit = opts?.limit || 100;
  if (opts?.day) return readLedgerDay(kind, opts.day, limit).slice(-limit).reverse();
  const out: any[] = [];
  for (const d of listLedgerDays(kind)) {
    const rows = readLedgerDay(kind, d, limit);
    for (let i = rows.length - 1; i >= 0 && out.length < limit; i--) out.push(rows[i]);
    if (out.length >= limit) break;
  }
  return out;
}

/** 按 id 找一条（跨所有日期）。 */
export function findLedger(kind: LedgerKind, id: string): any | null {
  if (!id) return null;
  for (const d of listLedgerDays(kind)) {
    const rows = readLedgerDay(kind, d, MAX_READ_LINES);
    for (const r of rows) if (r && r.id === id) return r;
  }
  return null;
}

export function ledgerStats(): { writeErrors: number; dropped: number; dir: string } {
  return { writeErrors, dropped, dir: ledgerDir() };
}

// ═══════════════════════════════════════════════
// 2027-01-01 EVOLVE-AUTONOMY: collab 检查点快照（续跑用）
// 账本是 append-only 审计流（只有摘要），检查点是可变全量快照（含完整 transcript）。
// 每轮发言后覆盖写；进程重启 / 内存清理后仍可凭 id 恢复会话继续讨论。
// ═══════════════════════════════════════════════

/** id 白名单校验：collab id 形如 collab-<ts>-<n>，杜绝路径穿越 */
function safeCheckpointId(id: string): boolean {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(id);
}

function checkpointDir(): string {
  const dir = path.join(ledgerDir(), 'collab-checkpoints');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

/** 原子覆盖写检查点（tmp+rename）。失败返回 false，绝不抛、绝不影响主流程。 */
export function saveCollabCheckpoint(id: string, snapshot: Record<string, unknown>): boolean {
  if (!safeCheckpointId(id)) return false;
  try {
    const dir = checkpointDir();
    const finalPath = path.join(dir, `${id}.json`);
    const tmpPath = path.join(dir, `${id}.json.tmp`);
    writeFileSync(tmpPath, JSON.stringify(snapshot), 'utf8');
    renameSync(tmpPath, finalPath);
    return true;
  } catch {
    writeErrors++;
    return false;
  }
}

/** 读检查点。不存在 / 坏文件 / 非法 id → null。 */
export function loadCollabCheckpoint(id: string): Record<string, unknown> | null {
  if (!safeCheckpointId(id)) return null;
  try {
    const p = path.join(checkpointDir(), `${id}.json`);
    if (!existsSync(p)) return null;
    const obj = JSON.parse(readFileSync(p, 'utf8'));
    return obj && typeof obj === 'object' ? obj : null;
  } catch { return null; }
}
