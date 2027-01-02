import { inc } from '../middleware/metrics.js';
import { SessionTokenBudget } from './session-token-budget.js';
/**
 * Token 使用统计
 *
 * 记录每次 AI 调用的 token 消耗和 API 调用次数，
 * 按模型/类型分类统计，给前端展示。
 *
 * ── 2026-12-05 容量与性能加固 ──────────────────────────────────────────────
 * 修复 4 个问题：
 *   1. 加载无上限：loadUsage() 把 usage.json 里的 records 全量塞进内存，
 *      若文件被写坏/手工编辑/历史遗留超大（几十万条），启动即内存暴涨，
 *      而 saveUsage() 那边却有 slice(-10000) —— 读写路径不对称。
 *   2. totals 死数据：private totals 以 `model::type` 为 key 累积，
 *      但**全项目没有任何地方读取它**（外部只用 getStats/getRecentRecords/reset/record），
 *      却在 record() 里每次更新、saveUsage() 里每次全量 JSON 序列化落盘。
 *      一旦 model 名带随机后缀（自定义 provider 常见），Map 与文件都会无限增长。
 *      → 直接删除，getStats() 本来就是从 records 全量重算的，不依赖 totals。
 *   3. 逐条 O(n) 裁剪：原实现每 push 一条就 slice(-10000) 拷贝 1 万元素数组，
 *      高频调用下每次 record() 都是 O(n) 内存拷贝 → 改为超额 20% 才批量裁剪（摊还 O(1)）。
 *   4. 无条件定时写盘：每 30 秒把 ~1.5MB JSON 全量 stringify + 写盘，
 *      且 setInterval 未 unref() 会阻止进程退出（测试进程难以正常收尾）。
 *      → 加脏标记（无新记录就不写盘）+ unref()。
 */

interface UsageRecord {
  timestamp: number;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  type: 'tool' | 'reply' | 'compaction' | 'summary' | 'reflection';
  chatId?: string;
}

/** 内存中最多保留的记录条数 */
const MAX_RECORDS = 10000;
/** 超出 MAX_RECORDS 达到该比例才触发一次批量裁剪，避免逐条拷贝 */
const PRUNE_SLACK = 1.2;

class UsageTrackerClass {
  private records: UsageRecord[] = [];
  private maxRecords: number = MAX_RECORDS; // 最多保留 1 万条
  /** 自上次落盘以来是否有新记录（避免无变化也全量写盘） */
  private dirty: boolean = false;

  /** 记录一次 AI 调用的 token 使用 */
  record(usage: {
    model: string;
    promptTokens?: number;
    completionTokens?: number;
    type: 'tool' | 'reply' | 'compaction' | 'summary' | 'reflection';
    chatId?: string;
  }) {
    const promptTokens = usage.promptTokens || 0;
    const completionTokens = usage.completionTokens || 0;
    const totalTokens = promptTokens + completionTokens;

    const record: UsageRecord = {
      timestamp: Date.now(),
      model: usage.model,
      promptTokens,
      completionTokens,
      totalTokens,
      type: usage.type,
      chatId: usage.chatId,
    };

    this.records.push(record);
    this.dirty = true;

    // 会话级预算：只统计真正花钱的 reply/tool 两类（2027-01-01 落地）
    if (usage.chatId && (usage.type === 'reply' || usage.type === 'tool')) {
      SessionTokenBudget.add(usage.chatId, totalTokens);
    }

    // 批量裁剪：超额 20% 才一次性截断，把均摊成本降到 O(1)
    if (this.records.length > this.maxRecords * PRUNE_SLACK) {
      this.records = this.records.slice(-this.maxRecords);
    }

    // 同步到 Prometheus 指标
    try {
      inc('lingxi_ai_calls_total', { model: usage.model, type: usage.type });
      inc('lingxi_ai_prompt_tokens_total', { model: usage.model });
      inc('lingxi_ai_completion_tokens_total', { model: usage.model });
      inc('lingxi_ai_tokens_total', { model: usage.model });
    } catch { /* 指标失败不影响主流程 */ }
  }

  /** 获取统计概览 */
  getStats(): {
    total: { calls: number; promptTokens: number; completionTokens: number; totalTokens: number };
    byModel: Record<string, { calls: number; promptTokens: number; completionTokens: number; totalTokens: number }>;
    byType: Record<string, { calls: number; promptTokens: number; completionTokens: number; totalTokens: number }>;
    recent24h: { calls: number; totalTokens: number };
    recent1h: { calls: number; totalTokens: number };
    /** 20261222: 统计口径提示 —— records 达到上限被裁剪过，累计数只覆盖最近 N 条 */
    truncated: boolean;
    maxRecords: number;
    daily: { date: string; calls: number; totalTokens: number }[];
    hourly: { hour: string; calls: number; totalTokens: number }[];
  } {
    const total = { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const byModel: Record<string, any> = {};
    const byType: Record<string, any> = {};
    const now = Date.now();
    const recent24h = { calls: 0, totalTokens: 0 };
    const recent1h = { calls: 0, totalTokens: 0 };

    // 时间序列：30天 + 24小时分桶
    const dailyMap = new Map<string, { calls: number; totalTokens: number }>();
    const hourlyMap = new Map<string, { calls: number; totalTokens: number }>();

    for (const r of this.records) {
      total.calls++;
      total.promptTokens += r.promptTokens;
      total.completionTokens += r.completionTokens;
      total.totalTokens += r.totalTokens;

      // 按模型汇总
      if (!byModel[r.model]) byModel[r.model] = { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
      byModel[r.model].calls++;
      byModel[r.model].promptTokens += r.promptTokens;
      byModel[r.model].completionTokens += r.completionTokens;
      byModel[r.model].totalTokens += r.totalTokens;

      // 按类型汇总
      if (!byType[r.type]) byType[r.type] = { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
      byType[r.type].calls++;
      byType[r.type].promptTokens += r.promptTokens;
      byType[r.type].completionTokens += r.completionTokens;
      byType[r.type].totalTokens += r.totalTokens;

      // 时间维度
      const age = now - r.timestamp;
      if (age < 3600000) { recent1h.calls++; recent1h.totalTokens += r.totalTokens; }
      if (age < 86400000) { recent24h.calls++; recent24h.totalTokens += r.totalTokens; }

      // 按天分桶（最近30天）
      const d = new Date(r.timestamp);
      const dayKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const dm = dailyMap.get(dayKey) || { calls: 0, totalTokens: 0 };
      dm.calls++; dm.totalTokens += r.totalTokens;
      dailyMap.set(dayKey, dm);

      // 按小时分桶（最近24小时）
      const hourKey = `${dayKey} ${String(d.getHours()).padStart(2, '0')}:00`;
      const hm = hourlyMap.get(hourKey) || { calls: 0, totalTokens: 0 };
      hm.calls++; hm.totalTokens += r.totalTokens;
      hourlyMap.set(hourKey, hm);
    }

    // 补全最近30天（缺失填0）
    const daily: { date: string; calls: number; totalTokens: number }[] = [];
    for (let i = 29; i >= 0; i--) {
      const d = new Date(now - i * 86400000);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const v = dailyMap.get(key) || { calls: 0, totalTokens: 0 };
      daily.push({ date: key, calls: v.calls, totalTokens: v.totalTokens });
    }
    // 补全最近24小时（缺失填0）
    const hourly: { hour: string; calls: number; totalTokens: number }[] = [];
    for (let i = 23; i >= 0; i--) {
      const d = new Date(now - i * 3600000);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:00`;
      const v = hourlyMap.get(key) || { calls: 0, totalTokens: 0 };
      hourly.push({ hour: key, calls: v.calls, totalTokens: v.totalTokens });
    }
    return { total, byModel, byType, recent24h, recent1h, daily, hourly, truncated: this.records.length >= this.maxRecords, maxRecords: this.maxRecords };
  }

  /** 获取最近 N 条记录 */
  getRecentRecords(limit: number = 50): UsageRecord[] {
    // 负数/NaN 会让 slice(-limit) 变成「从尾部往前取全部」，这里夹一下

    // 注意：Math.floor(-5) 仍是 -5 且负数是 truthy，`|| 50` 兜不住，必须显式判非有限/非正
    let n = Math.floor(Number(limit));
    if (!Number.isFinite(n) || n <= 0) n = 50;
    n = Math.min(n, this.maxRecords);
    return this.records.slice(-n).reverse();
  }

  /** 当前内存中的记录条数（供测试/监控用） */
  size(): number {
    return this.records.length;
  }

  /** 清空统计 */
  reset() {
    this.records = [];
    this.dirty = false;
    try { writeFileSync(USAGE_FILE, '{"records":[],"savedAt":0}'); } catch {}
  }

  /** 仅供持久化层使用：写盘失败时把脏标记补回来，保证下次重试 */
  /** @internal */
  _markDirty(): void {
    this.dirty = true;
  }

  /** 仅供持久化层使用：取出内部记录并清脏标记 */
  /** @internal */
  _snapshot(): { records: UsageRecord[]; dirty: boolean } {
    const dirty = this.dirty;
    this.dirty = false;
    return { records: this.records, dirty };
  }

  /** 仅供持久化层使用：注入历史记录（会截断到上限） */
  /** @internal */
  _hydrate(records: UsageRecord[]): number {
    const valid = (Array.isArray(records) ? records : []).filter(
      r => r && typeof r.timestamp === 'number' && typeof r.model === 'string'
    );
    this.records = valid.slice(-this.maxRecords);
    this.dirty = false;
    return this.records.length;
  }
}

// 持久化到 data/usage.json
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'fs';
import { join } from 'path';

// P2-4 修复：使用 getDataDir() 保持路径一致
import { getDataDir } from '../storage/db.js';
const USAGE_FILE = join(getDataDir(), 'usage.json');

/** 读取时也截断到上限，避免坏文件把内存打爆（与 saveUsage 的截断对称） */
function loadUsage(): { records: UsageRecord[]; dropped: number } {
  try {
    if (existsSync(USAGE_FILE)) {
      const data = JSON.parse(readFileSync(USAGE_FILE, 'utf8'));
      const raw: any[] = Array.isArray(data?.records) ? data.records : [];
      // 只保留形状合法的记录，防止脏数据让 getStats() 抛错
      const valid = raw.filter(
        r => r && typeof r.timestamp === 'number' && typeof r.model === 'string'
      );
      const kept = valid.slice(-MAX_RECORDS);
      return { records: kept, dropped: raw.length - kept.length };
    }
  } catch (e: any) {
    console.warn('[Usage] 读取 usage.json 失败，按空记录启动:', e?.message ?? e);
  }
  return { records: [], dropped: 0 };
}

function saveUsage(records: UsageRecord[]): boolean {
  try {
    const dir = join(getDataDir());
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(USAGE_FILE, JSON.stringify({
      records: records.slice(-MAX_RECORDS),
      savedAt: Date.now(),
    }), 'utf8');
  } catch (e: any) {
    console.warn('[Usage] 写入 usage.json 失败:', e?.message ?? e);
    return false;
  }
  return true;
}

export const UsageTracker = new UsageTrackerClass();

// 加载持久化数据（截断到上限）
const _loaded = loadUsage();
if (_loaded.records.length > 0) {
  const n = UsageTracker._hydrate(_loaded.records);
  console.log(`[Usage] 已加载 ${n} 条历史记录${_loaded.dropped > 0 ? `（丢弃 ${_loaded.dropped} 条超限/脏记录）` : ''}`);
}

// 定时保存：仅在有新记录时写盘，且 unref() 不阻止进程退出
const _saveTimer = setInterval(() => {
  const { records, dirty } = UsageTracker._snapshot();
  if (dirty && !saveUsage(records)) UsageTracker._markDirty();
}, 30000); // 每30秒检查一次
if (typeof (_saveTimer as unknown as { unref?: unknown })?.unref === 'function') (_saveTimer as unknown as { unref: () => void }).unref();
