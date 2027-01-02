/**
 * session-token-budget.ts — 会话级 token 预算（软告警 + 硬停）
 *
 * 背景：usage-tracker 只按「模型」累计 token，没有按「会话（chatId）」累计的预算上限。
 * 一个长对话/长任务会无限制地把 token 烧下去，直到烧穿余额或让用户肉疼。
 *
 * 这里补上一道「让 AI 自己管自己」的闸门（从 omnigent 借鉴，2027-01-01 落地）：
 *   - 软告警（soft）：会话累计 token 超过 SOFT 阈值时，往 system prompt 注入「注意收敛」，
 *     提醒模型别再铺开，优先给结论、收尾。
 *   - 硬停（hard）：超过 HARD 阈值时，generateReply 直接拒绝再发起 LLM 调用，
 *     返回一段「已达预算上限」的说明，不再烧钱。
 *
 * 阈值通过环境变量可调，部署方/用户不用改代码就能放宽或收紧：
 *   SESSION_TOKEN_SOFT_LIMIT  默认 200_000（正常对话几十轮才碰得到，不会误伤）
 *   SESSION_TOKEN_HARD_LIMIT  默认 400_000
 *
 * 累计口径：只统计 reply（最终回复/正文）与 tool（工具调用模型）两类真正花钱的调用；
 * compaction/summary/reflection 等内部整理默认不并入会话预算（避免后台任务把主会话顶爆）。
 *
 * 持久化：内存 Map 为主，30 秒落盘 data/session-token-budget.json，启动加载；
 * 只保留最近 7 天有活动的会话，防止文件无限增长。
 */
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'fs';
import { join } from 'path';
import { getDataDir } from '../storage/db.js';

const BUDGET_FILE = join(getDataDir(), 'session-token-budget.json');

/** 会话存活窗口：超过 7 天没活动就清理（重启加载时生效） */
const TTL_MS = 7 * 24 * 3600 * 1000;

interface SessionBudget {
  totalTokens: number;
  updatedAt: number;
}

function envInt(name: string, def: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : def;
}

export interface BudgetCheck {
  status: 'ok' | 'warn' | 'stop';
  total: number;
  soft: number;
  hard: number;
  /** 已用占比 0~1+，方便前端展示进度条 */
  ratio: number;
  /** 软告警时注入 system prompt 的提示语；ok/stop 时为空 */
  hint: string;
}

class SessionTokenBudgetClass {
  private map = new Map<string, SessionBudget>();
  private dirty = false;

  private soft = envInt('SESSION_TOKEN_SOFT_LIMIT', 200_000);
  private hard = envInt('SESSION_TOKEN_HARD_LIMIT', 400_000);

  /** 累计一次调用消耗（由 UsageTracker 在带 chatId 时同步调用） */
  add(chatId: string, tokens: number): void {
    if (!chatId || !Number.isFinite(tokens) || tokens <= 0) return;
    const cur = this.map.get(chatId) || { totalTokens: 0, updatedAt: Date.now() };
    cur.totalTokens += tokens;
    cur.updatedAt = Date.now();
    this.map.set(chatId, cur);
    this.dirty = true;
  }

  /** 检查某个会话的预算状态；generateReply 入口调用 */
  check(chatId: string): BudgetCheck {
    const cur = this.map.get(chatId) || { totalTokens: 0, updatedAt: Date.now() };
    const total = cur.totalTokens;
    const ratio = this.hard > 0 ? total / this.hard : 0;
    if (total >= this.hard) {
      return { status: 'stop', total, soft: this.soft, hard: this.hard, ratio, hint: '' };
    }
    if (total >= this.soft) {
      return {
        status: 'warn', total, soft: this.soft, hard: this.hard, ratio,
        hint:
          `【token 预算提示】本会话已累计消耗约 ${Math.round(total / 1000)}k tokens（软上限 ${Math.round(this.soft / 1000)}k，` +
          `硬上限 ${Math.round(this.hard / 1000)}k）。请收敛：不要再铺开新任务或大段展开，优先给出结论、` +
          `完成收尾；若还有未做完的子任务，用最简短的方式交付或明确告知剩余步骤即可。`,
      };
    }
    return { status: 'ok', total, soft: this.soft, hard: this.hard, ratio, hint: '' };
  }

  getTotal(chatId: string): number {
    return this.map.get(chatId)?.totalTokens ?? 0;
  }

  /** 用户手动重置某会话预算（/reset-budget 之类入口可调用） */
  reset(chatId: string): void {
    if (this.map.delete(chatId)) this.dirty = true;
  }

  /** 供 /metrics 或前端展示 */
  snapshot(): { sessions: number; totalTokens: number; soft: number; hard: number } {
    let sessions = 0, total = 0;
    for (const v of this.map.values()) { sessions++; total += v.totalTokens; }
    return { sessions, totalTokens: total, soft: this.soft, hard: this.hard };
  }

  /** @internal 仅供持久化层：取出快照并清脏标记 */
  _snapshot(): { map: Record<string, SessionBudget>; dirty: boolean } {
    const dirty = this.dirty;
    this.dirty = false;
    return { map: Object.fromEntries(this.map), dirty };
  }

  /** @internal 仅供持久化层：写盘失败时恢复脏标记，保证下次重试 */
  _markDirty(): void {
    this.dirty = true;
  }

  /** @internal 仅供持久化层：注入历史数据（过期会话会被过滤） */
  _hydrate(raw: Record<string, SessionBudget>): number {
    const now = Date.now();
    let kept = 0;
    for (const [chatId, v] of Object.entries(raw || {})) {
      if (!v || typeof v.totalTokens !== 'number') continue;
      if (now - (v.updatedAt || 0) > TTL_MS) continue;
      this.map.set(chatId, { totalTokens: v.totalTokens, updatedAt: v.updatedAt || now });
      kept++;
    }
    this.dirty = false;
    return kept;
  }
}

export const SessionTokenBudget = new SessionTokenBudgetClass();

function loadBudget(): void {
  try {
    if (existsSync(BUDGET_FILE)) {
      const data = JSON.parse(readFileSync(BUDGET_FILE, 'utf8'));
      const kept = SessionTokenBudget._hydrate(data?.sessions || {});
      if (kept > 0) console.log(`[SessionBudget] 已恢复 ${kept} 个活跃会话的 token 预算`);
    }
  } catch (e: any) {
    console.warn('[SessionBudget] 读取预算文件失败，按空预算启动:', e?.message ?? e);
  }
}

function saveBudget(map: Record<string, SessionBudget>): boolean {
  try {
    const dir = getDataDir();
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(BUDGET_FILE, JSON.stringify({ sessions: map, savedAt: Date.now() }), 'utf8');
    return true;
  } catch (e: any) {
    console.warn('[SessionBudget] 写入预算文件失败:', e?.message ?? e);
    return false;
  }
}

loadBudget();

const _saveTimer = setInterval(() => {
  const { map, dirty } = SessionTokenBudget._snapshot();
  if (dirty && !saveBudget(map)) SessionTokenBudget._markDirty();
}, 30000);
if (typeof (_saveTimer as unknown as { unref?: unknown })?.unref === 'function') (_saveTimer as unknown as { unref: () => void }).unref();
