/**
 * AI 调用观测存储（2026-12-04 新增）
 *
 * 背景：此前全工程 25+ 处 `chat.completions.create` 调用点没有任何统一的
 * 耗时 / token / 失败率记录，"哪个模型慢、哪个场景烧 token、失败集中在哪"
 * 只能靠翻控制台日志猜。本模块提供：
 *   - ai_calls 表（懒创建，30 天自动清理）；
 *   - recordAiCall()：写入一条调用记录，永不抛错（观测不能影响主链路）；
 *   - 内存环形缓冲（最近 500 条）：DB 不可用时仍可统计；
 *   - getAiCallStats() / listAiCalls()：供管理端接口聚合查询。
 *
 * 设计约束：
 *   - 全部操作 try/catch 包裹，任何失败只打 warn，绝不向上抛；
 *   - 表结构用 CREATE TABLE IF NOT EXISTS，不改动既有迁移逻辑；
 *   - 保留期默认 30 天，可用 AI_CALLS_RETENTION_DAYS 覆盖。
 */
import { getDB } from './db.js';

export type AiCallStatus = 'ok' | 'error' | 'aborted';

export interface AiCallRecord {
  /** 本次调用唯一 ID（用于串联重试 / 故障转移） */
  requestId: string;
  /** 调用场景：由调用栈推断（如 core/compaction、tools/executor）或显式指定 */
  scene: string;
  model: string;
  /** provider 主机名（如 integrate.api.nvidia.com），用于区分同名模型 */
  provider?: string;
  streaming: boolean;
  status: AiCallStatus;
  httpStatus?: number;
  error?: string;
  durationMs: number;
  /** 首字节延迟（仅流式，能拿到时才有） */
  ttfbMs?: number;
  /** 流式返回的 chunk 数（仅流式） */
  chunks?: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  createdAt: number;
}

export interface AiCallStatsOptions {
  /** 统计窗口（毫秒），默认 1 小时 */
  windowMs?: number;
  /** 是否把健康探针（scene=probe）计入统计，默认 false */
  includeProbes?: boolean;
  /** 参与分位数计算的样本上限，默认 2000 */
  sampleLimit?: number;
}

export interface AiCallGroupStat {
  key: string;
  count: number;
  errors: number;
  errorRate: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface AiCallStats {
  windowMs: number;
  since: number;
  source: 'db' | 'memory';
  total: number;
  succeeded: number;
  errors: number;
  aborted: number;
  errorRate: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  byModel: AiCallGroupStat[];
  byScene: AiCallGroupStat[];
  recent: AiCallRecord[];
}

const RING_MAX = 500;
const ring: AiCallRecord[] = [];
let tableReady = false;
let tableFailedAt = 0;
let writeCount = 0;

const RETENTION_MS = (() => {
  const days = Number(process.env.AI_CALLS_RETENTION_DAYS || 30);
  return (Number.isFinite(days) && days > 0 ? days : 30) * 24 * 3600 * 1000;
})();

/** 每写入 N 条顺手清理一次过期数据（避免额外定时器） */
const PRUNE_EVERY = 200;
/** 清理失败后至少隔 10 分钟再试，避免每次写入都打日志 */
const PRUNE_RETRY_MS = 10 * 60_000;
let lastPruneAt = 0;

const CREATE_SQL = `
CREATE TABLE IF NOT EXISTS ai_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL,
  scene TEXT NOT NULL DEFAULT 'unknown',
  model TEXT NOT NULL DEFAULT 'unknown',
  provider TEXT,
  streaming INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ok',
  http_status INTEGER,
  error TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  ttfb_ms INTEGER,
  chunks INTEGER,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  total_tokens INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_calls_created ON ai_calls(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_calls_model ON ai_calls(model, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_calls_scene ON ai_calls(scene, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_calls_status ON ai_calls(status, created_at DESC);
`;

function dbOrNull(): any {
  try {
    const d: any = getDB();
    return d || null;
  } catch {
    return null;
  }
}

/** 懒建表：成功返回 true；失败返回 false（下次再试，最少间隔 30s） */
function ensureTable(): boolean {
  if (tableReady) return true;
  if (tableFailedAt && Date.now() - tableFailedAt < 30_000) return false;
  const d = dbOrNull();
  if (!d) return false;
  try {
    d.exec(CREATE_SQL);
    // 探一下确认真的建好了（DB 未初始化时 compat 层会静默返回空）
    d.prepare('SELECT COUNT(*) AS n FROM ai_calls').get();
    tableReady = true;
    tableFailedAt = 0;
    return true;
  } catch (e: any) {
    tableFailedAt = Date.now();
    console.warn('[AI-Calls] 建表失败，观测降级为内存模式:', e?.message || e);
    return false;
  }
}

/** 观测模块初始化（可选调用；recordAiCall 内部也会懒建表） */
export function initAiCallsTable(): boolean {
  return ensureTable();
}

function pruneIfNeeded(d: any): void {
  const now = Date.now();
  if (writeCount % PRUNE_EVERY !== 0) return;
  if (now - lastPruneAt < PRUNE_RETRY_MS) return;
  lastPruneAt = now;
  try {
    const cutoff = now - RETENTION_MS;
    const r = d.run('DELETE FROM ai_calls WHERE created_at < ?', [cutoff]);
    if (r && r.changes > 0) console.log(`[AI-Calls] 清理过期观测记录 ${r.changes} 条`);
  } catch (e: any) {
    console.warn('[AI-Calls] 清理失败:', e?.message || e);
  }
}

/**
 * 记录一次 AI 调用。永不抛错。
 * 写入顺序：先内存环形缓冲（保底），再落库。
 */
export function recordAiCall(rec: AiCallRecord): void {
  try {
    const safe: AiCallRecord = {
      requestId: String(rec.requestId || ''),
      scene: String(rec.scene || 'unknown').slice(0, 120),
      model: String(rec.model || 'unknown').slice(0, 200),
      provider: rec.provider ? String(rec.provider).slice(0, 200) : undefined,
      streaming: !!rec.streaming,
      status: rec.status === 'error' || rec.status === 'aborted' ? rec.status : 'ok',
      httpStatus: typeof rec.httpStatus === 'number' ? rec.httpStatus : undefined,
      error: rec.error ? String(rec.error).slice(0, 500) : undefined,
      durationMs: Math.max(0, Math.round(Number(rec.durationMs) || 0)),
      ttfbMs: typeof rec.ttfbMs === 'number' ? Math.max(0, Math.round(rec.ttfbMs)) : undefined,
      chunks: typeof rec.chunks === 'number' ? rec.chunks : undefined,
      promptTokens: numOrUndef(rec.promptTokens),
      completionTokens: numOrUndef(rec.completionTokens),
      totalTokens: numOrUndef(rec.totalTokens),
      createdAt: Number(rec.createdAt) || Date.now(),
    };

    ring.push(safe);
    if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);

    if (!ensureTable()) return;
    const d = dbOrNull();
    if (!d) return;
    d.run(
      `INSERT INTO ai_calls
        (request_id, scene, model, provider, streaming, status, http_status, error,
         duration_ms, ttfb_ms, chunks, prompt_tokens, completion_tokens, total_tokens, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        safe.requestId, safe.scene, safe.model, safe.provider ?? null,
        safe.streaming ? 1 : 0, safe.status, safe.httpStatus ?? null, safe.error ?? null,
        safe.durationMs, safe.ttfbMs ?? null, safe.chunks ?? null,
        safe.promptTokens ?? null, safe.completionTokens ?? null, safe.totalTokens ?? null,
        safe.createdAt,
      ],
    );
    writeCount++;
    pruneIfNeeded(d);
  } catch (e: any) {
    // 观测失败绝不能影响主链路
    try { console.warn('[AI-Calls] 记录失败:', e?.message || e); } catch { /* noop */ }
  }
}

function numOrUndef(v: unknown): number | undefined {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined;
}

function rowToRecord(r: any): AiCallRecord {
  return {
    requestId: String(r.request_id ?? ''),
    scene: String(r.scene ?? 'unknown'),
    model: String(r.model ?? 'unknown'),
    provider: r.provider ? String(r.provider) : undefined,
    streaming: !!r.streaming,
    status: (r.status === 'error' || r.status === 'aborted' ? r.status : 'ok') as AiCallStatus,
    httpStatus: r.http_status == null ? undefined : Number(r.http_status),
    error: r.error ? String(r.error) : undefined,
    durationMs: Number(r.duration_ms) || 0,
    ttfbMs: r.ttfb_ms == null ? undefined : Number(r.ttfb_ms),
    chunks: r.chunks == null ? undefined : Number(r.chunks),
    promptTokens: r.prompt_tokens == null ? undefined : Number(r.prompt_tokens),
    completionTokens: r.completion_tokens == null ? undefined : Number(r.completion_tokens),
    totalTokens: r.total_tokens == null ? undefined : Number(r.total_tokens),
    createdAt: Number(r.created_at) || 0,
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function groupStats(records: AiCallRecord[], keyOf: (r: AiCallRecord) => string): AiCallGroupStat[] {
  const map = new Map<string, AiCallRecord[]>();
  for (const r of records) {
    const k = keyOf(r) || 'unknown';
    const arr = map.get(k);
    if (arr) arr.push(r); else map.set(k, [r]);
  }
  const out: AiCallGroupStat[] = [];
  for (const [key, list] of map) {
    const durs = list.map(r => r.durationMs).sort((a, b) => a - b);
    const sum = durs.reduce((a, b) => a + b, 0);
    const errors = list.filter(r => r.status === 'error').length;
    out.push({
      key,
      count: list.length,
      errors,
      errorRate: list.length ? errors / list.length : 0,
      avgMs: list.length ? Math.round(sum / list.length) : 0,
      p50Ms: percentile(durs, 50),
      p95Ms: percentile(durs, 95),
      maxMs: durs.length ? durs[durs.length - 1] : 0,
      promptTokens: list.reduce((a, r) => a + (r.promptTokens || 0), 0),
      completionTokens: list.reduce((a, r) => a + (r.completionTokens || 0), 0),
      totalTokens: list.reduce((a, r) => a + (r.totalTokens || 0), 0),
    });
  }
  return out.sort((a, b) => b.count - a.count);
}

/** 读窗口内的记录：优先 DB，DB 不可用时回退内存环形缓冲 */
function loadWindow(opts: AiCallStatsOptions): { records: AiCallRecord[]; source: 'db' | 'memory' } {
  const windowMs = opts.windowMs && opts.windowMs > 0 ? opts.windowMs : 3600_000;
  const since = Date.now() - windowMs;
  const sampleLimit = opts.sampleLimit && opts.sampleLimit > 0 ? Math.min(opts.sampleLimit, 20_000) : 2000;

  if (ensureTable()) {
    try {
      const d = dbOrNull();
      const rows = d
        .prepare(
          `SELECT * FROM ai_calls
            WHERE created_at >= ?
              ${opts.includeProbes ? '' : "AND scene <> 'probe'"}
            ORDER BY created_at DESC
            LIMIT ?`,
        )
        .all(since, sampleLimit) as any[];
      return { records: rows.map(rowToRecord), source: 'db' };
    } catch (e: any) {
      console.warn('[AI-Calls] 统计查询失败，回退内存:', e?.message || e);
    }
  }
  const records = ring
    .filter(r => r.createdAt >= since && (opts.includeProbes || r.scene !== 'probe'))
    .slice(-sampleLimit)
    .reverse();
  return { records, source: 'memory' };
}

/** 聚合统计：整体 + 按模型 + 按场景 + 最近若干条 */
export function getAiCallStats(opts: AiCallStatsOptions = {}): AiCallStats {
  const windowMs = opts.windowMs && opts.windowMs > 0 ? opts.windowMs : 3600_000;
  const { records, source } = loadWindow(opts);
  const durs = records.map(r => r.durationMs).sort((a, b) => a - b);
  const sum = durs.reduce((a, b) => a + b, 0);
  const errors = records.filter(r => r.status === 'error').length;
  const aborted = records.filter(r => r.status === 'aborted').length;
  return {
    windowMs,
    since: Date.now() - windowMs,
    source,
    total: records.length,
    succeeded: records.length - errors - aborted,
    errors,
    aborted,
    errorRate: records.length ? errors / records.length : 0,
    avgMs: records.length ? Math.round(sum / records.length) : 0,
    p50Ms: percentile(durs, 50),
    p95Ms: percentile(durs, 95),
    maxMs: durs.length ? durs[durs.length - 1] : 0,
    promptTokens: records.reduce((a, r) => a + (r.promptTokens || 0), 0),
    completionTokens: records.reduce((a, r) => a + (r.completionTokens || 0), 0),
    totalTokens: records.reduce((a, r) => a + (r.totalTokens || 0), 0),
    byModel: groupStats(records, r => r.model),
    byScene: groupStats(records, r => r.scene),
    recent: records.slice(0, 50),
  };
}

export interface ListAiCallsOptions {
  limit?: number;
  offset?: number;
  model?: string;
  scene?: string;
  status?: AiCallStatus;
  since?: number;
}

/** 明细查询（管理端排查用），默认按时间倒序 */
export function listAiCalls(opts: ListAiCallsOptions = {}): { rows: AiCallRecord[]; total: number; source: 'db' | 'memory' } {
  const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 500);
  const offset = Math.max(Number(opts.offset) || 0, 0);

  if (ensureTable()) {
    try {
      const d = dbOrNull();
      const where: string[] = [];
      const params: any[] = [];
      if (opts.model) { where.push('model = ?'); params.push(opts.model); }
      if (opts.scene) { where.push('scene = ?'); params.push(opts.scene); }
      if (opts.status) { where.push('status = ?'); params.push(opts.status); }
      if (opts.since) { where.push('created_at >= ?'); params.push(Number(opts.since)); }
      const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const totalRow = d.prepare(`SELECT COUNT(*) AS n FROM ai_calls ${clause}`).get(...params) as any;
      const rows = d
        .prepare(`SELECT * FROM ai_calls ${clause} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
        .all(...params, limit, offset) as any[];
      return { rows: rows.map(rowToRecord), total: Number(totalRow?.n || 0), source: 'db' };
    } catch (e: any) {
      console.warn('[AI-Calls] 明细查询失败，回退内存:', e?.message || e);
    }
  }

  let rows = [...ring].reverse();
  if (opts.model) rows = rows.filter(r => r.model === opts.model);
  if (opts.scene) rows = rows.filter(r => r.scene === opts.scene);
  if (opts.status) rows = rows.filter(r => r.status === opts.status);
  if (opts.since) rows = rows.filter(r => r.createdAt >= Number(opts.since));
  return { rows: rows.slice(offset, offset + limit), total: rows.length, source: 'memory' };
}

/** 内存环形缓冲快照（测试 / 调试用） */
export function getRecentAiCallsFromMemory(): AiCallRecord[] {
  return [...ring].reverse();
}

/** 清空内存缓冲（测试用） */
export function resetAiCallsMemory(): void {
  ring.length = 0;
}
