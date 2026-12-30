/**
 * executor.ts - 工具调用执行器（类型安全增强版 v1.3.0 P2-1）
 *
 * P2-1: 补充工具执行器的类型守卫
 *   - 全部 any 替换为具体类型或 unknown + 守卫
 *   - AI 响应结构通过类型守卫验证
 *   - 工具参数在传入 registry.execute 前校验
 *
 * v2.7.0 韧性增强（长任务自愈，治"限流后要用户点继续"）：
 *   - AI 调用失败区分「可重试」与「致命」两类
 *   - 可重试（429/5xx/网络抖动）走指数退避 + Retry-After，原地重试，不消耗外层迭代
 *   - 连续可重试失败超过上限才置 ai_errors，且不立即放弃（由 autonomy 续跑兜底）
 *   - 致命错误（400/401/403/404/410/422）立刻停，避免无意义空转
 */
import type { OpenAI } from "openai";
import "../core/autonomy.js";
import { estimateMessagesTokens } from "../core/compaction.js";
import { runWithRetry, retryBudgetFromEnv, describeRetryEvents, classifyErrorReason } from "../core/retry-coordinator.js";
import { UsageTracker } from "../core/usage-tracker.js";
import { steerManager, steerCommandsToUserMessage } from "../core/steer.js";
import { setDelegateContext } from "./builtin.js";
import type { ToolRegistry } from "./registry.js";
import { isToolCallInMessage, safeJsonParse, type ToolDefinition, type ToolCallRequest, type ToolCallResult } from "./types.js";
import { TOOL_ARGS_PREVIEW_LIMIT, formatToolArgsRecord, previewToolArgs, writeToolArgsSidecar } from "./tool-log.js";

// ═══════════════════════════════════════════════
// 类型定义
// ═══════════════════════════════════════════════

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string;
  tool_calls?: ToolCallInMessage[];
  tool_call_id?: string;
  name?: string;
}

export interface ToolCallInMessage {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

/** OpenAI 聊天补全 API 响应（工具调用的子集） */
interface OpenAIChatResponse {
  choices: Array<{
    message: {
      role: string;
      content?: string | null;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
      function_call?: {
        name?: string;
        tool_name?: string;
        arguments?: string;
        parameters?: Record<string, unknown>;
      };
    };
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
  };
}

export interface RunToolsResult {
  finalContent: string;
  messages: ChatMessage[];
  toolResults: ToolCallResult[];
  iterations: number;
  aborted: boolean;
  consecutiveErrors?: number;
  /** 中断原因，供 router 决定是否自动续跑（v2.3.0 新增 ai_errors） */
  stopReason?:
    | 'completed'
    | 'idle_stop'
    | 'max_iterations'
    | 'aborted'
    | 'tool_failures'
    | 'ai_errors'
    | 'repeat_tool';
}

export interface ToolCallEvent {
  chatId: string;
  agentId: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, any>;
  description?: string;
  timestamp: number;
}

export interface ToolResultEvent {
  chatId: string;
  agentId: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, any>;
  success: boolean;
  result: any;
  error?: string;
  timestamp: number;
}

export interface RunToolsOptions {
  client: any;
  model: string;
  messages: ChatMessage[];
  registry: ToolRegistry;
  agentId: string;
  chatId?: string;
  maxIterations?: number;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  /** P1-6: 摘要专用模型（轻量），未设置时用主 model */
  summaryModel?: string;
  /**
   * force_complete 强制完成模式：true 时，工具连续失败不轻易放弃，迭代上限更高。
   * 由 FORCE_COMPLETE 环境变量或 GoalExecutor 传入。
   */
  forceComplete?: boolean;
  requireCompletion?: boolean;
  onChunk?: (chunk: string) => void;
  onThink?: (thinkChunk: string) => void;
  onSegmentEnd?: () => void;
  onToolCall?: (e: ToolCallEvent) => void;
  onToolResult?: (e: ToolResultEvent) => void;
  /** 是否高亮压缩工具结果 */
  highlightCompacted?: boolean;
  availableTools?: ToolDefinition[];
  /**
   * FIX-FAILOVER-STREAM (2026-12-17)：备胎 provider 解析器。
   * 传入「还有哪些 provider 也能跑这个模型」，失败时切换过去重试。
   * 旧实现里 executor 全程只拿一个 client，503/429 时只能对着同一个坏 provider
   * 死磕全部重试次数（12-17 一天内 2500+ 次 503 一次都没换过 provider）。
   */
  alternates?: (failedClient: OpenAI) => Array<{ client: OpenAI; resolvedModel?: string }>;
}

/** ─────────────────────────────────────────────
 * v2.7.0 韧性参数（全部可配，默认值面向长任务自愈）
 * ───────────────────────────────────────────── */
const AI_RETRY_BASE_MS = parseInt(process.env.AI_RETRY_BASE_MS || '1000', 10);
const AI_RETRY_MAX_MS = parseInt(process.env.AI_RETRY_MAX_MS || '32000', 10);
/** 同一轮里对"可重试错误"最多原地重试几次（不消耗外层迭代预算） */
const AI_RETRY_PER_ITER = parseInt(process.env.AI_RETRY_PER_ITER || '4', 10);
/** 连续多少轮都遇到可重试错误才判定 ai_errors（比旧版的 5 更宽松） */
const AI_ERROR_ROUNDS_LIMIT = parseInt(process.env.AI_ERROR_ROUNDS_LIMIT || '8', 10);

export function isSearchTool(name: string): boolean {
  return /search|scrape|fetch|browse|web/i.test(name);
}

/**
 * 提取"明确完成"信号。
 * 任务模式（requireCompletion）下模型必须显式声明完成，否则视为未完成。
 */
export function isCompletionSignal(text: string): boolean {
  if (!text) return false;
  const t = text.trim();
  return /任务完成|全部完成|已完成|完成了|搞定|done\b|completed/i.test(t)
    // 反向信号优先：「未完成/还差/待办」出现时不认完成
    && !/(尚未完成|未完成|还没做完|还差|待办|下一步|继续做)/.test(t);
}

/** 检测模型是否在问用户"要不要继续" */
export function isAskingUserToContinue(text: string): boolean {
  if (!text) return false;
  return /(需要我(继续|接着)|是否(需要|要)(继续|接着)|要我继续|要不要继续|请确认是否继续|需要确认)/.test(text);
}

// ═══════════════════════════════════════════════
// DSML 文本内工具调用解析
// ═══════════════════════════════════════════════

interface ParsedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/** 从纯文本里抠出 DSML 工具调用块 */
export function extractToolCallsFromText(text: string): ParsedToolCall[] {
  const out: ParsedToolCall[] = [];
  if (!text) return out;
  const blockRe = /<｜{1,2}DSML｜{1,2}tool_calls>([\s\S]*?)<\/｜{1,2}DSML｜{1,2}tool_calls>/g;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(text)) !== null) {
    const inner = m[1];
    const invokeRe = /<｜{1,2}DSML｜{1,2}invoke\s+name="([^"]+)"\s*>([\s\S]*?)<\/｜{1,2}DSML｜{1,2}invoke>/g;
    let im: RegExpExecArray | null;
    while ((im = invokeRe.exec(inner)) !== null) {
      const name = im[1];
      const body = im[2];
      const pm = body.match(/<｜{1,2}DSML｜{1,2}parameter\s+name="([^"]+)"\s*>([\s\S]*?)<\/｜{1,2}DSML｜{1,2}parameter>/g);
      const args: Record<string, unknown> = {};
      if (pm) {
        for (const p of pm) {
          const pn = p.match(/name="([^"]+)"/)?.[1];
          const pv = p.replace(/^[\s\S]*?>/, '').replace(/<\/｜{1,2}DSML｜{1,2}parameter>$/, '').trim();
          if (pn) args[pn] = pv;
        }
      }
      out.push({ id: `call-${Math.random().toString(36).slice(2)}`, name, arguments: args });
    }
  }
  return out;
}

/** 校验从文本解析出的工具调用的名字是否合法 */
export function isValidParsedToolCall(tc: ParsedToolCall): boolean {
  if (!tc || typeof tc.name !== 'string' || tc.name.length === 0) return false;
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(tc.name);
}

/** 剥离 DSML 标记（保留正常文本），避免模型看到自己的标记持续模仿 */
export function stripDsmlMarkup(text: string): string {
  if (!text) return '';
  return text
    .replace(/<｜{1,2}DSML｜{1,2}tool_calls>[\s\S]*?<\/｜{1,2}DSML｜{1,2}tool_calls>/g, '')
    .replace(/<｜{1,2}DSML｜{1,2}invoke[\s\S]*?<\/｜{1,2}DSML｜{1,2}invoke>/g, '')
    .replace(/<\/??｜{1,2}DSML｜{1,2}[^>]*>/g, '')
    .trim();
}

/**
 * 发起一次聊天补全请求（流式 / 非流式统一入口）。
 */
async function requestCompletion(
  client: any,
  params: Record<string, any>,
  signal?: AbortSignal,
  onChunk?: (c: string) => void,
  onThink?: (t: string) => void,
): Promise<any> {
  const useStream = !!onChunk;
  const finalParams = { ...params };
  if (useStream) finalParams.stream = true;
  const resp = await client.chat.completions.create(
    finalParams,
    signal ? { signal } : undefined,
  );
  if (!useStream) return resp;

  // 流式：拼装成非流式结构返回给上层统一处理
  let content = '';
  let reasoning = '';
  // 2026-12-08 FIX-RC-STREAM：流式下模型可能只给空串 reasoning_content，旧实现用 truthy 判断会
  // 把字段整个丢掉，下一轮回传时 DeepSeek thinking 直接 400（缺字段）。只要流里出现过该字段
  // （哪怕空串）就原样写回历史。
  let sawReasoningField = false;
  const toolAcc: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> = [];
  const callIdx = new Map<number, number>();
  for await (const chunk of resp) {
    const delta = chunk.choices?.[0]?.delta;
    if (!delta) continue;
    const r = (delta as any)?.reasoning_content ?? (delta as any)?.reasoning;
    if (r !== undefined && r !== null) sawReasoningField = true;
    if (r) { reasoning += r; if (onThink) onThink(r); }
    if (delta.content) { content += delta.content; if (onChunk) onChunk(delta.content); }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = typeof tc.index === 'number' ? tc.index : 0;
        if (!callIdx.has(idx)) {
          callIdx.set(idx, toolAcc.length);
          toolAcc.push({ id: tc.id || `call-${idx}-${Math.random().toString(36).slice(2)}`, type: 'function', function: { name: '', arguments: '' } });
        }
        const slot = toolAcc[callIdx.get(idx)!];
        if (tc.id) slot.id = tc.id;
        if (tc.function?.name) slot.function.name += tc.function.name;
        if (tc.function?.arguments) slot.function.arguments += tc.function.arguments;
      }
    }
  }
  return {
    choices: [{ message: { role: 'assistant', content, tool_calls: toolAcc.length ? toolAcc : undefined, ...(sawReasoningField ? { reasoning_content: reasoning } : {}) } }],
    usage: (resp as any).usage,
  };
}

// ═══════════════════════════════════════════════
// 主循环
// ═══════════════════════════════════════════════

const MAX_IDLE_ROUNDS = 4;
const REPEAT_TOOL_LIMIT = 2;
const SEARCH_CALL_LIMIT = 4;
// 2026-12-30 FIX-REPEAT-WINDOW: 签名去重窗口（最近 N 次工具调用）
const REPEAT_WINDOW = 8;
/** 上下文超预算时保留的最近消息条数（通常 = 最近几轮的 assistant/tool 对） */
const KEEP_RECENT_ON_OVERFLOW = 8;

/**
 * 修复 tool_calls / tool 消息配对（2026-12-02 修复）
 *
 * OpenAI 兼容接口的硬性约束：
 *   1) 每条 role='tool' 的消息，其 tool_call_id 必须能追溯到前面某条
 *      assistant.tool_calls 中声明的 id；
 *   2) assistant.tool_calls 中声明的每个 id，都必须有对应的 tool 结果。
 *
 * 上下文压缩/裁剪一旦切断配对，接口就会返回
 *   400 Invalid request: tool_call_id ... is not found
 * 这里做双向修复：丢弃孤儿 tool 消息、补齐缺失的工具结果。
 */
export function repairToolPairs(messages: ChatMessage[]): ChatMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) return messages;

  const out: ChatMessage[] = [];
  let pending: string[] = [];

  // id 归一化：容忍前后空格（DB 持久化 / 模型输出偶发），避免「声明与结果对不上」被误判成孤儿
  const normId = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

  const flushMissing = () => {
    for (const id of pending) {
      out.push({
        role: 'tool',
        tool_call_id: id,
        name: 'omitted',
        content: '[该工具结果已因上下文压缩省略，如需详情请重新调用工具]',
      });
    }
    pending = [];
  };

  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;

    if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length) {
      flushMissing();
      // 2026-12-08 FIX-TC-SANITIZE：id 缺失/空串/重复的 tool_call 会让接口直接 400
      // （Invalid request: tool_call_id ... is not found），旧实现只跳过登记、仍把原消息发出去。
      // 这里就地清洗：非法项剔除、重复项去重；一条都不剩就退化成普通 assistant 消息。
      const seen = new Set<string>();
      const valid = (m.tool_calls as any[]).filter(tc => {
        const id = normId(tc?.id);
        if (!id || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      if (valid.length !== m.tool_calls.length) {
        const cleaned: any = { ...m };
        if (valid.length) cleaned.tool_calls = valid;
        else delete cleaned.tool_calls;
        out.push(cleaned);
      } else {
        out.push(m);
      }
      for (const tc of valid) pending.push(tc.id);
      continue;
    }

    if (m.role === 'tool') {
      const id = normId(m.tool_call_id);
      const idx = id ? pending.findIndex(p => normId(p) === id) : -1;
      if (idx === -1) continue; // 孤儿 tool 消息 → 丢弃，否则整轮请求 400
      pending.splice(idx, 1);
      out.push(m);
      continue;
    }

    flushMissing();
    out.push(m);
  }

  flushMissing();
  return out;
}

/**
 * 思考模型回传兜底（2026-12-02，2026-12-08 扩围）
 *
 * DeepSeek thinking 模式要求「当前轮（最后一个 user 之后）的每条 assistant」都带
 * reasoning_content（实测空串可通过，缺字段或 null 会 400）。历史可能来自 DB 持久化、
 * 上下文压缩或跨模型切换导致字段丢失，这里在发送前补空串，避免整轮请求直接失败。
 *
 * 实测规则（真接口 8 组变体验证，模型 deepseek-flash）：
 *   · 最后一个 user 消息之后的任何 assistant（= 当前轮）缺 reasoning_content → 400
 *     （含带 tool_calls 的、压缩插入的 notice、以及末尾的普通 assistant）
 *   · 更早的 assistant 只要后面还有 user 就不要求该字段（补空串也无害）
 *   · 空串 '' 可通过；缺字段或 null 会 400
 * 返回补了多少条。
 */
export function patchReasoningContent(messages: ChatMessage[], model: string): number {
  if (!/deepseek/i.test(String(model))) return 0;
  let lastUserIdx = -1;
  for (let k = messages.length - 1; k >= 0; k--) {
    if ((messages[k] as any)?.role === 'user') { lastUserIdx = k; break; }
  }
  let patched = 0;
  for (let k = 0; k < messages.length; k++) {
    const mm: any = messages[k];
    if (!mm || mm.role !== 'assistant') continue;
    const hasToolCalls = Array.isArray(mm.tool_calls) && mm.tool_calls.length > 0;
    const inCurrentTurn = k > lastUserIdx;
    if ((hasToolCalls || inCurrentTurn) && mm.reasoning_content == null) {
      mm.reasoning_content = '';
      patched++;
    }
  }
  return patched;
}

/**
 * 发请求前的统一清洗：修复 tool_calls / tool 配对 + 思考模型 reasoning_content 兜底。
 *
 * 所有「把历史消息直接丢给接口」的出口（工具循环每轮、收尾兜底、回复模型重生成、
 * 异常回退）都应该走这里，否则一次悬空 tool_calls 就会让整轮请求 400，
 * 而上层往往把它吞成一句"AI 本次未返回有效内容"。
 * 返回新数组（不改入参数组的顺序/长度；reasoning 兜底会就地补字段）。
 */
export function prepareMessagesForRequest(messages: ChatMessage[], model: string): ChatMessage[] {
  const out = repairToolPairs(messages);
  try {
    const patched = patchReasoningContent(out, model);
    if (patched) {
      console.warn(`[Executor] DeepSeek 思考模式兜底：为 ${patched} 条 assistant 消息补空 reasoning_content`);
    }
  } catch (rcErr: any) {
    console.warn('[Executor] 思考模型回传兜底失败（不阻塞）:', rcErr?.message || rcErr);
  }
  return out;
}

export async function runToolsLoop(options: RunToolsOptions): Promise<any> {
  const { client, model, registry, agentId, chatId, temperature = 0.7, maxTokens = 4096, signal, forceComplete = false, requireCompletion = false, onChunk, onThink, onSegmentEnd, onToolCall, onToolResult, alternates } = options;

  const messages = (options.messages || []).slice();
  const maxIterations = options.maxIterations ?? 50;
  const availableTools = options.availableTools || registry.listToolsForAgent?.(agentId) || [];

  const result: any = {
    finalContent: '',
    messages,
    toolResults: [] as ToolCallResult[],
    iterations: 0,
    aborted: false,
    consecutiveErrors: 0,
    stopReason: undefined as
      | 'completed' | 'idle_stop' | 'max_iterations' | 'aborted'
      | 'tool_failures' | 'ai_errors' | 'repeat_tool'
      | undefined,
  };

  let idleRounds = 0;
  let consecutiveToolFailures = 0;
  // ── 备胎 provider 接管（FIX-FAILOVER-STREAM 2026-12-17）──
  // 状态放在循环外：一旦切到能用的 provider，后续轮次继续用它，不再打回原 provider。
  let activeClient: OpenAI = client;
  let activeModel: string = model;
  let alternateIdx = -1;
  let alternatesLoaded = false;
  let lastCallFailed = false;
  const alternateList: Array<{ client: OpenAI; resolvedModel: string }> = [];
  const rotateToAlternate = (): boolean => {
    if (typeof alternates !== 'function') return false;
    if (!alternatesLoaded) {
      alternatesLoaded = true;
      try {
        // FIX-FAILOVER-CROSSMODEL(2026-12-17)：去重键从「client」改为「client + model」
        // 以前同一 provider 换模型也会被当重复丢掉 → 跨模型降级在同 provider 内失效。
        const seen: Array<{ client: OpenAI; model: string }> = [{ client, model }];
        for (const c of (alternates(activeClient) || [])) {
          if (!c || !c.client) continue;
          const rm = c.resolvedModel || model;
          if (seen.some(p => p.client === c.client && p.model === rm)) continue;
          seen.push({ client: c.client, model: rm });
          alternateList.push({ client: c.client, resolvedModel: rm });
        }
        if (alternateList.length) {
          console.warn(`[Executor] 备胎候选 ${alternateList.length} 个可用（模型 ${model}）`);
        }
      } catch (e) {
        console.warn('[Executor] 备胎候选解析失败（忽略）:', e instanceof Error ? e.message : e);
      }
    }
    if (alternateIdx + 1 >= alternateList.length) return false;
    alternateIdx++;
    const next = alternateList[alternateIdx];
    activeClient = next.client;
    activeModel = next.resolvedModel;
    console.warn(`[Executor] 备胎接管 → ${activeModel}（第 ${alternateIdx + 1}/${alternateList.length} 个）`);
    return true;
  };

  let sameSignatureCount = 0;
  // 2026-12-30 FIX-REPEAT-WINDOW: 原来只比对紧邻上一次调用，模型穿插任意其他调用
  // 即重置计数 → scp+ssh 失败重试可无限循环。改为统计最近 REPEAT_WINDOW 次中同签名次数。
  const recentToolSignatures: string[] = [];
  let searchCallCount = 0;

  // 工具 schema（供 tool_choice / 请求体）
  const openaiTools = availableTools.length
    ? availableTools.map((t: ToolDefinition) => ({
        type: 'function' as const,
        function: {
          name: t.name,
          description: (t.description || '').slice(0, 1024),
          parameters: t.parameters as any,
        },
      }))
    : undefined;

  for (let i = 0; i < maxIterations; i++) {
    if (signal?.aborted) {
      result.aborted = true;
      break;
    }

    // ── 2026-12-21 追平项 5：mid-turn steering ──
    // 用户在 AI 干活中途发的指令（redirect 改方向 / supplement 补充说明 / cancel 停）：
    // 每轮开头 drain 一次，渲染成一条 user 消息追加进上下文（Hermes mid-turn steer 同思路）。
    // cancel → 立刻收尾，不再多跑一轮。
    if (chatId) {
      try {
        const steerCmds = steerManager.drain(chatId);
        if (steerCmds.length > 0) {
          const cancelCmd = steerCmds.find(c => c.type === 'cancel');
          if (cancelCmd) {
            result.finalContent = `已按你的要求中止当前任务方向。${cancelCmd.message ? `（${cancelCmd.message}）` : ''}`;
            result.stopReason = 'aborted';
            console.log(`[Executor] mid-turn steer: 用户要求停止（chat=${chatId}）`);
            break;
          }
          const steerText = steerCommandsToUserMessage(steerCmds);
          if (steerText) {
            // 用 user 角色：DeepSeek thinking 模式下 assistant 角色插话会缺 reasoning_content → 400
            messages.push({ role: 'user', content: steerText });
            console.log(`[Executor] mid-turn steer: 注入 ${steerCmds.length} 条用户指令（chat=${chatId}, types=${steerCmds.map(c => c.type).join(',')}）`);
          }
        }
      } catch (steerErr: any) {
        console.warn('[Executor] mid-turn steer 读取失败（不阻塞）:', steerErr?.message || steerErr);
      }
    }

    // ── v2.9.0 上下文预算守卫（2026-11-30 修复）──
    // 工具循环每轮都把 assistant(tool_calls) + tool 结果 push 进 messages，
    // 30 轮任务可累积到 90 万+ 字符，直接撞爆模型输入上限
    // （线上出现过 `400 Range of input length should be [1, 983616]`）。
    // 这里在每轮请求前按 token 估算做一次收敛：保留 system、首条用户消息和最近若干轮，
    // 把中间的工具交互折叠成一条摘要说明。
    // 阈值略低于常见上限，给 max_tokens 留出空间。
    try {
      const budget = parseInt(process.env.TOOL_LOOP_MAX_TOKENS || '60000', 10);
      const est = estimateMessagesTokens(messages);
      if (est > budget) {
        const head = messages.slice(0, 2);          // system + 首条用户消息
        // 边界对齐（2026-12-02 修复）：
        // 直接 slice(-N) 可能从一条 role='tool' 消息开头，它的 assistant(tool_calls)
        // 已被划入压缩区，接口就会报 tool_call_id is not found。
        // 因此把切点向后推到非 tool 消息，并把紧邻的 assistant(tool_calls) 一起带上。
        let tailStart = Math.max(head.length, messages.length - KEEP_RECENT_ON_OVERFLOW);
        while (tailStart < messages.length && messages[tailStart]?.role === 'tool') tailStart++;
        while (
          tailStart > head.length &&
          messages[tailStart - 1]?.role === 'assistant' &&
          (messages[tailStart - 1] as ChatMessage).tool_calls?.length
        ) {
          tailStart--;
        }
        const tail = messages.slice(tailStart);
        const dropped = tailStart - head.length;
        if (dropped > 0) {
          // 2026-12-08 FIX-RC-NOTICE：压缩提示过去用 role='assistant' 插进历史。实测（真接口 8 组
          // 变体）：DeepSeek thinking 下「最后一个 user 之后」任何缺 reasoning_content 的 assistant
          // 都会让整轮请求 400（The `reasoning_content` in the thinking mode must be passed back），
          // 压缩后的下一轮必挂。改用 user 角色对所有供应商都安全（实测 200），语义也更准确
          // （这不是模型自己说的话）。
          const notice = {
            role: 'user' as const,
            content: `[系统提示：上下文已压缩] 为控制在模型输入上限内，省略了中间 ${dropped} 条工具调用记录（约 ${est} tokens）。` +
              `已保留任务开头与最近步骤；如需更早的细节请重新读取对应文件或重新调用工具。`,
          };
          messages.splice(0, messages.length, ...head, notice, ...tail);
          // 兜底：压缩后统一修复配对，任何孤儿 tool 消息都剔除、缺失结果都补齐
          const repairedAfterCompact = repairToolPairs(messages);
          messages.splice(0, messages.length, ...repairedAfterCompact);
          console.warn(`[Executor] 上下文超预算(${est}>${budget})，压缩 ${dropped} 条中间消息，剩余 ${messages.length} 条`);
        }
      }

      // 2026-12-17 FIX-CTX-HARDLIMIT: 上面的压缩只保留 head + 最近 8 条。两种情况会漏：
      //   a) 最近 8 条本身就巨大（单条 tool 结果是几十万字符的文件内容）；
      //   b) messages 不足 10 条时 dropped=0，直接跳过压缩。
      // 漏掉后仍然发出上百 token 级的请求，上游回 400（今天 step-5-preview 400 共 351 次，
      // 典型报错「maximum context length is 1048576 tokens. However, you requested 1233785 tokens」）。
      // 这里补最后一道硬收敛：先按“段”丢最旧的消息（连同配对的 tool 结果，保持配对合法），
      // 仍超就把最大的那条消息正文截断（保留头尾，中间标注）。
      const hardLimit = budget + 8000;
      let guardRounds = 0;
      while (estimateMessagesTokens(messages) > hardLimit && messages.length > 4 && guardRounds++ < 200) {
        const idx = 2; // 保留 system 与首条 user 指令
        let end = idx + 1;
        const seg = messages[idx] as ChatMessage;
        if (seg?.role === 'assistant' && seg.tool_calls?.length) {
          while (end < messages.length && messages[end]?.role === 'tool') end++;
        }
        messages.splice(idx, end - idx);
      }
      if (estimateMessagesTokens(messages) > hardLimit) {
        for (let k = messages.length - 1; k >= 0; k--) {
          const cur = messages[k];
          if (typeof cur?.content === 'string' && cur.content.length > 24000) {
            const raw = cur.content as string;
            cur.content = `${raw.slice(0, 12000)}\n…[内容过长已截断，原文共 ${raw.length} 字符]…\n${raw.slice(-6000)}`;
          }
        }
      }
      const finalEst = estimateMessagesTokens(messages);
      if (finalEst > hardLimit) {
        console.warn(`[Executor] 上下文仍超硬上限(${finalEst} > ${hardLimit})，已尽力裁剪，剩余 ${messages.length} 条`);
      }
    } catch (ctxErr: any) {
      console.warn('[Executor] 上下文预算检查失败（不阻塞）:', ctxErr?.message || ctxErr);
    }

    // ── 请求前最后一道防线（2026-12-02）：修复 tool_calls / tool 配对 ──
    try {
      const repairedBeforeSend = repairToolPairs(messages);
      // 2026-12-08 FIX-TC-APPLY：旧实现只在「长度变了」时才采用修复结果。
      // 「剔除 1 条孤儿 tool + 补 1 条缺失结果」长度不变 → 修复被丢弃，400 照旧（实测踩过）。
      // 保留的消息是同一批对象引用，所以按引用比对即可识别内容变化。
      const repairedChanged =
        repairedBeforeSend.length !== messages.length ||
        repairedBeforeSend.some((m, i) => m !== messages[i]);
      if (repairedChanged) {
        console.warn(
          `[Executor] 发送前修复消息配对：${messages.length} → ${repairedBeforeSend.length} 条（剔除孤儿/补齐缺失工具结果/清洗非法 tool_call）`
        );
      }
      messages.splice(0, messages.length, ...repairedBeforeSend);
    } catch (pairErr: any) {
      console.warn('[Executor] 消息配对修复失败（不阻塞）:', pairErr?.message || pairErr);
    }

    // ── 思考模型回传兜底（2026-12-02，2026-12-08 扩围）──
    // DeepSeek thinking 下「最后一个 user 之后」的 assistant 缺 reasoning_content 会让整轮 400，
    // 规则与实测结论见 patchReasoningContent 的注释。
    try {
      const rcPatched = patchReasoningContent(messages, model);
      if (rcPatched) {
        console.warn(`[Executor] DeepSeek 思考模式兜底：为 ${rcPatched} 条 assistant 消息补空 reasoning_content`);
      }
    } catch (rcErr: any) {
      console.warn('[Executor] 思考模型回传兜底失败（不阻塞）:', rcErr?.message || rcErr);
    }

    // ── 构造请求 ──
    const requestParams: Record<string, any> = {
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
    };
    if (openaiTools) {
      requestParams.tools = openaiTools;
      requestParams.tool_choice = 'auto';
    }

    // ── v2.7.0：带韧性重试的 AI 调用 ──
    //   关键：可重试错误（429/5xx/网络）不再立刻消耗一次外层迭代，
    //   而是原地退避重试；只有真正失败才推进迭代。
    // v2.8.0：退避审计轨迹，最终会拼进 finalContent，让用户看见引擎在自愈而不是"死了"
    let lastRetryAudit: import("../core/retry-coordinator.js").RetryEvent[] = [];
    let aiResponse!: OpenAIChatResponse;   // 由下面的 aiCallOk 守卫保证已赋值
    let aiCallOk = false;
    let lastErr: unknown = undefined;
    // v2.8.0：退避编排统一交给 retry-coordinator，避免 executor/hub/router 三层各算各的
    // 导致一次 429 被叠乘放大成十几次请求。协调器负责 full jitter + Retry-After +
    // 供应商 reset 文案解析，并返回可观测的审计轨迹。
    // 2026-12-08 FIX-RC-HEAL：即便发送前兜底漏了某条消息（历史来自 DB / 中途切过模型 / 供应商
    // 规则比预期更严），接口报 reasoning_content 400 时就地自愈一次：给所有缺字段的 assistant
    // 补空串后重试，避免一次格式问题直接判死整轮任务。
    let rcHealTried = false;
    const callOnce = async (attempt = 0): Promise<OpenAIChatResponse> => {
      // FIX-FAILOVER-STREAM：上一次失败后，先换一个 provider 再重试
      if (attempt >= 1 && lastCallFailed) rotateToAlternate();
      const paramsForCall = activeModel === model ? requestParams : { ...requestParams, model: activeModel };
      try {
        const okResp = await requestCompletion(activeClient, paramsForCall, signal, onChunk, onThink) as OpenAIChatResponse;
        lastCallFailed = false;
        return okResp;
      } catch (e) {
        lastCallFailed = true;
        const emsg = e instanceof Error ? e.message : String(e);
        if (!rcHealTried && !signal?.aborted && /reasoning_content/i.test(emsg)) {
          rcHealTried = true;
          let healed = 0;
          for (const mm of paramsForCall.messages as Array<{ role?: string; reasoning_content?: string | null }>) {
            if (mm?.role === 'assistant' && mm.reasoning_content == null) { mm.reasoning_content = ''; healed++; }
          }
          console.warn(`[Executor] 检测到 reasoning_content 400，自愈重试：为 ${healed} 条 assistant 消息补空 reasoning_content`);
          return await requestCompletion(activeClient, paramsForCall, signal, onChunk, onThink) as OpenAIChatResponse;
        }
        throw e;
      }
    };
    const retryOut = await runWithRetry(
      async (attempt: number) => callOnce(attempt),
      {
        ...retryBudgetFromEnv('Executor'),
        maxAttempts: AI_RETRY_PER_ITER,
        baseMs: AI_RETRY_BASE_MS,
        capMs: AI_RETRY_MAX_MS,
      },
      signal,
    );

    if (retryOut.ok) {
      aiResponse = retryOut.value as OpenAIChatResponse;
      aiCallOk = true;
      lastRetryAudit = retryOut.events;
    } else {
      lastErr = retryOut.error;
      if (signal?.aborted) {
        result.aborted = true;
      } else if (retryOut.suggestedMode === 'stop') {
        const errMsg = lastErr instanceof Error ? lastErr.message : String(lastErr);
        const status = typeof (lastErr as any)?.status === 'number' ? (lastErr as any)?.status : undefined;
        // 2026-12-21 追平项 3：用显式 reason 枚举替代原来的大正则（只有 协议/非协议 两种答案）。
        // 现在每类错误有各自的中文说明 + 建议处置，用户拿到的提示可操作，而不是 raw 报错。
        const reasonInfo = classifyErrorReason(lastErr);
        console.error(`[Executor] AI 调用致命失败 (${status ?? 'no-status'}, reason=${reasonInfo.reason}):`, errMsg);
        result.consecutiveErrors = (result.consecutiveErrors || 0) + 1;
        {
          switch (reasonInfo.reason) {
            case 'context_overflow':
              result.finalContent = `AI 调用失败：上下文超长（${reasonInfo.summary}）。引擎已尝试压缩但当前上下文仍超出模型上限，建议开启新对话或让任务拆小后重试。原始错误：${errMsg}`;
              break;
            case 'tool_pair_broken':
            case 'reasoning_missing':
            case 'invalid_param':
              result.finalContent = `AI 调用失败（请求格式/上下文配对问题，不是 API Key 或模型名的问题）：${reasonInfo.summary}。原始错误：${errMsg}。引擎已记录可用于定位的日志，请查看 data/logs 下当天的日志。`;
              break;
            case 'auth':
              result.finalContent = `AI 调用失败：${reasonInfo.summary}。请检查引擎配置里的 API Key 是否正确/有效（模型名一般没问题）。原始错误：${errMsg}`;
              break;
            case 'billing':
              result.finalContent = `AI 调用失败：${reasonInfo.summary}。请充值或更换其他可用的 provider。原始错误：${errMsg}`;
              break;
            case 'model_not_found':
              result.finalContent = `AI 调用失败：${reasonInfo.summary}。当前配置的模型名不可用，请检查模型配置。原始错误：${errMsg}`;
              break;
            default:
              result.finalContent = `AI 调用失败（${reasonInfo.reason}）：${reasonInfo.summary}。重试无用，请检查引擎配置。原始错误：${errMsg}`;
          }
        }
        result.stopReason = 'ai_errors';
      } else {
        // 可重试但预算耗尽：记一轮连续错误，外层还有 AI_ERROR_ROUNDS_LIMIT 与 router 续跑兜底
        retryOut.events.forEach((ev) => console.warn(
          `[Executor] AI 调用失败(${ev.reason}, status=${ev.status ?? 'net'})，退避 ${ev.delayMs}ms 后以 [${ev.mode}] 模式重试（第 ${ev.attempt}/${ev.maxAttempts} 次）`
        ));
        lastRetryAudit = retryOut.events;
      }
    }

    if (result.aborted) break;
    if (!aiCallOk) {
      // 致命错误已置 stopReason；退避耗尽则记一轮连续错误
      if (!result.stopReason) {
        void (lastErr instanceof Error ? lastErr.message : String(lastErr));
        result.consecutiveErrors = (result.consecutiveErrors || 0) + 1;
        if (result.consecutiveErrors >= AI_ERROR_ROUNDS_LIMIT) {
          result.finalContent =
            `AI 服务连续 ${result.consecutiveErrors} 轮不可用（限流或网络）。` +
            `${describeRetryEvents(lastRetryAudit)}` +
            `已完成的进度全部保留，引擎会自动从断点继续，无需你点"继续"。`;
          result.stopReason = 'ai_errors';
          break;
        }
        result.messages.push({
          role: 'user',
          content:
            `系统提示：AI 接口暂时不可用（限流/网络），刚才的调用没有成功。` +
            `这不是任务失败。请保持当前进度，等会儿继续。`,
        });
        continue; // 不推进 i
      }
      break;
    }

    // 调用成功：重置连续错误计数
    result.consecutiveErrors = 0;
    result.iterations = i + 1;

    // 统计 token
    if (aiResponse.usage) {
      UsageTracker.record({
        model,
        promptTokens: aiResponse.usage.prompt_tokens,
        completionTokens: aiResponse.usage.completion_tokens,
        type: 'tool',
      });
    }

    const choice = aiResponse.choices[0];
    const assistantMsg = choice.message;

    // 提取推理/思考过程（DeepSeek-R1/o1/GPT-5 等推理模型会返回）
    const reasoningContent = (assistantMsg as any)?.reasoning_content ?? (assistantMsg as any)?.reasoning;
    if (reasoningContent && onThink && !(assistantMsg as any).__streamed) {
      onThink(reasoningContent);
    }

    // AI 回复加入历史
    const assistantEntry: ChatMessage = {
      role: 'assistant',
      content: assistantMsg.content ?? '',
    };
    // 2026-11-11 FIX-REASONING-REPLAY：DeepSeek 等思考型模型（deepseek-flash / R1 系列）
    // 多轮工具调用时**必须**把上一轮的 reasoning_content 原样回传，否则下一轮直接 400：
    //   "The `reasoning_content` in the thinking mode must be passed back to the API."
    // 老实现只存 role+content+tool_calls，reasoning 被丢掉 → 第二次工具调用必挂 →
    // executor 拿到空 content 反复判「未调工具」，idle 轮次耗尽后用户什么都看不到。
    // 2026-12-02 FIX-REASONING-EMPTY：思考型模型可能返回空字符串 reasoning_content，
    // 用 truthy 判断会把字段丢掉；而 DeepSeek 思考模式要求「紧邻 tool 结果之前的
    // assistant(tool_calls)」必须回传该字段（缺字段或为 null 都会 400：
    //   "The `reasoning_content` in the thinking mode must be passed back to the API."）
    // 所以只要响应里出现过该字段（即使为空串），就原样写回历史。
    if (reasoningContent !== undefined && reasoningContent !== null) {
      (assistantEntry as any).reasoning_content = String(reasoningContent);
    }

    // ── 提取工具调用 (3 层 fallback) ──
    let toolCalls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> = [];

    // 优先：标准 tool_calls
    if (Array.isArray(assistantMsg.tool_calls)) {
      const validCalls = assistantMsg.tool_calls.filter(isToolCallInMessage);
      if (validCalls.length > 0) {
        toolCalls = validCalls;
      }
    }

    // Fallback A: 旧格式 function_call
    if (toolCalls.length === 0 && assistantMsg.function_call) {
      const fc = assistantMsg.function_call;
      const name = fc.name || fc.tool_name || '';
      if (name.length > 0) {
        toolCalls = [{
          id: `call-${Math.random().toString(36).slice(2)}`,
          type: 'function',
          function: {
            name,
            arguments: fc.arguments || JSON.stringify(fc.parameters || {}),
          },
        }];
      }
    }

    // Fallback B: 从 content 文本里提取
    if (toolCalls.length === 0 && assistantMsg.content) {
      const parsed = extractToolCallsFromText(assistantMsg.content);
      if (parsed.length > 0) {
        toolCalls = parsed
          .filter(isValidParsedToolCall)
          .map((tc) => ({
            id: tc.id,
            type: 'function' as const,
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.arguments),
            },
          }));
        // 剥离 DSML 标记后再写入历史，避免模型下一轮看到自己的标记持续模仿
        if (assistantMsg.content.includes('DSML')) {
          assistantEntry.content = stripDsmlMarkup(assistantMsg.content);
        }
      }
    }

    // 没有工具调用，AI 给出了最终回答
    if (toolCalls.length === 0) {
      const textContent = stripDsmlMarkup(assistantMsg.content || '');
      result.messages.push(assistantEntry);

      // AGI 持续执行：任务模式（requireCompletion=true）下，AI 只出文字不调工具时，
      // 先判断是否真的"完成"——含明确完成信号才停；否则注入追问强制继续。
      // 这是解决"干一点就停"的核心：不能把"AI 这轮没调工具"当成"任务完成"。
      if (requireCompletion && !isCompletionSignal(textContent) && idleRounds < MAX_IDLE_ROUNDS) {
        idleRounds += 1;
        const isAsking = isAskingUserToContinue(textContent);
        let nudge: string;
        if (isAsking) {
          nudge = `系统提示：你刚才在问用户"要不要继续"——这是禁止的。不要问，直接调用工具继续干活。任务还没完成，立即执行下一步，不许停。`;
        } else if (idleRounds === 1) {
          nudge = "系统提示：任务还没完成，不要回复文字就停。请直接调用工具继续执行剩余步骤。不要问我要不要继续，直接做。";
        } else if (idleRounds === 2 || idleRounds % 2 === 0) {
          nudge = `系统提示：任务仍未完成（已提醒 ${idleRounds} 次）。请不要解释、不要汇报、不要问问题，直接调用工具执行下一步。如果你认为确实做完了，请明确输出"任务完成"并说明已满足的条件（声明之后不要再写"接下来/下一步"等后续计划）；否则立即调用工具。`;
        } else {
          nudge = "系统提示：继续执行任务剩余步骤，直接调用工具，不要停下。";
        }
        result.messages.push({ role: 'user', content: nudge } as ChatMessage);
        console.log(`[Executor] 持续执行：AI 未调工具且未声明完成（idleRounds=${idleRounds}/${MAX_IDLE_ROUNDS}${isAsking ? ', 检测到问用户' : ''}），注入追问继续`);
        continue;
      }
      result.finalContent = textContent;
      // 区分"确认完成"vs"提醒达上限后强停"（后者上层可触发断点续跑）
      result.stopReason = (requireCompletion && !isCompletionSignal(textContent)) ? 'idle_stop' : 'completed';
      break;
    }

    // 记录 tool_calls（已验证过的条目）
    assistantEntry.tool_calls = toolCalls.map((tc) => ({
      id: tc.id,
      type: 'function' as const,
      function: {
        name: tc.function.name,
        arguments: tc.function.arguments,
      },
    }));
    result.messages.push(assistantEntry);

    // 时序封块：本轮正文已流完且要开始调工具了，通知前端把当前气泡定稿
    if (onChunk && onSegmentEnd) onSegmentEnd();

    // ── 执行所有工具调用 ──
    if (chatId) setDelegateContext(agentId, chatId, registry);
    // 本批工具结果全部回填后要追加的系统提示（不能插在 tool 结果中间，见 FIX-NUDGE-ORDER）
    const pendingNudges: string[] = [];
    for (const tc of toolCalls) {
      // 2026-12-08 FIX-ABORT-MIDBATCH：用户点停止 / 超时后，不再继续执行同一批里剩下的工具
      // （可能包含写文件、shell_exec）。剩余的 tool_calls 会在下次发送前被补上占位结果。
      if (signal?.aborted) {
        result.aborted = true;
        break;
      }
      const toolName = tc.function.name;
      // 类型守卫：安全解包 tool arguments
      let toolArgs: Record<string, unknown> = {};
      const parsed = safeJsonParse(tc.function.arguments);
      if (parsed) {
        toolArgs = parsed;
      }
      // 2026-12-30 FIX-TOOL-LOG-TRUNCATE: 旧写法 slice(0,200) 把长命令切断在 JSON 中间
      // （12-29 部署取证时 scp && ssh 复合命令被切在 && 之后，无法还原实际执行内容）。
      // 控制台留预览，超长参数完整落 data/logs/tool-args.log 旁路文件。
      const argsJson = JSON.stringify(toolArgs) ?? '{}';
      if (argsJson.length > TOOL_ARGS_PREVIEW_LIMIT) {
        writeToolArgsSidecar(formatToolArgsRecord(tc.id, toolName, argsJson));
      }
      console.log(`[Executor] 调用工具: ${toolName}`, previewToolArgs(argsJson));
      if (onToolCall) onToolCall({
        chatId: chatId || '',
        agentId,
        toolCallId: tc.id,
        toolName,
        args: toolArgs,
        description: (availableTools.find((t) => t.name === toolName)?.description || registry.getTool(toolName)?.description || ''),
        timestamp: Date.now(),
      });
      // 构建合法的 ToolCallRequest
      // shell_exec 命令空白归一化，防止"同命令微调空格/换行"绕过签名去重
      const sigArgs = (toolName === 'shell_exec' && typeof toolArgs.command === 'string')
        ? { ...toolArgs, command: toolArgs.command.replace(/\s+/g, ' ').trim() }
        : toolArgs;
      const toolSignature = `${toolName}::${JSON.stringify(sigArgs)}`;
      recentToolSignatures.push(toolSignature);
      if (recentToolSignatures.length > REPEAT_WINDOW) recentToolSignatures.shift();
      sameSignatureCount = recentToolSignatures.filter((s) => s === toolSignature).length;
      if (isSearchTool(toolName)) searchCallCount += 1;

      const toolRequest: ToolCallRequest = {
        id: tc.id,
        name: toolName,
        arguments: toolArgs,
      };
      // 2026-12-08 FIX-EXEC-GUARD：registry.execute 本身抛异常（审批流异常 / 工具同步抛错 /
      // 自定义 registry 返回非法值）时，不能让整轮工具循环崩掉——此时历史里已经留下悬空的
      // assistant(tool_calls)，上层只能拿到一个没有结论的异常。统一降级成一条失败结果，
      // 让模型看到错误并自己换路子。
      const execStart = Date.now();
      let callResult: ToolCallResult;
      try {
        const raw: any = await registry.execute(toolRequest);
        if (raw && typeof raw === 'object' && typeof raw.success === 'boolean') {
          callResult = raw as ToolCallResult;
        } else {
          const kind = raw === null ? 'null' : typeof raw;
          console.error(`[Executor] 工具执行器返回非法结果（${kind}）: ${toolName}`);
          callResult = {
            callId: tc.id,
            toolName,
            success: false,
            result: null,
            error: `工具执行器返回了非法结果（${kind}）`,
            durationMs: Date.now() - execStart,
          };
        }
      } catch (execErr: any) {
        const execMsg = execErr instanceof Error ? execErr.message : String(execErr);
        console.error(`[Executor] 工具执行异常（已降级为失败结果）: ${toolName}`, execMsg);
        callResult = {
          callId: tc.id,
          toolName,
          success: false,
          result: null,
          error: `工具执行异常: ${execMsg}`,
          durationMs: Date.now() - execStart,
        };
      }
      // 2026-12-30 FIX-SHELL-EXIT: registry.execute 只看 handler 是否抛异常，
      // 而 shell_exec 对非零退出/超时/安全拦截都不抛异常 → success 恒 true →
      // 连续失败熔断（6次）与纠正提示（3次）对 shell_exec 完全失效。按真实退出码改判。
      if (callResult.success && toolName === 'shell_exec' && callResult.result && typeof callResult.result === 'object') {
        const sr = callResult.result as { exitCode?: number; timedOut?: boolean; error?: string };
        if (sr.timedOut || (typeof sr.exitCode === 'number' && sr.exitCode !== 0)) {
          callResult.success = false;
          callResult.error = sr.error || (sr.timedOut ? '命令超时被强制终止' : `命令退出码 ${sr.exitCode}`);
        }
      }
      result.toolResults.push(callResult);

      // 连续工具失败检测：工具连续失败达上限则停止循环，避免死循环卡住
      if (!callResult.success) {
        consecutiveToolFailures++;
        const FAIL_LIMIT = forceComplete ? 20 : 6;
        if (consecutiveToolFailures >= FAIL_LIMIT) {
          console.warn(`[Executor] 工具连续失败 ${consecutiveToolFailures} 次，停止循环`);
          result.finalContent = `工具连续失败 ${consecutiveToolFailures} 次，已停止执行。最后错误：${callResult.error || '未知'}。建议换一种方式或拆小任务重试。`;
          result.stopReason = 'tool_failures';
          i = maxIterations;
          break;
        }
        // 连续失败 3 次后注入纠正提示，给 AI 自我修复机会而非直接终止
        if (consecutiveToolFailures === 3 || (forceComplete && consecutiveToolFailures % 3 === 0)) {
          console.warn(`[Executor] 工具已连续失败 ${consecutiveToolFailures} 次，注入纠正提示`);
          // 2026-12-08 FIX-NUDGE-ORDER：提示不能插在同一条 assistant(tool_calls) 的工具结果
          // 中间（接口要求 tool 结果紧跟声明，否则 400；发送前修复还会把后面真实结果当孤儿丢掉）。
          // 先攒着，等这批工具结果全部回填后再追加。
          pendingNudges.push(
            `系统提示：最近连续 3 次工具调用失败。请分析失败原因（参数格式？路径不存在？权限不足？），换一种方式或换一个工具继续完成任务，不要放弃。`,
          );
        }
      } else {
        consecutiveToolFailures = 0;
      }

      if (onToolResult) onToolResult({
        chatId: chatId || '',
        agentId,
        toolCallId: tc.id,
        toolName,
        args: toolArgs,
        success: callResult.success,
        result: callResult.result,
        error: callResult.error,
        timestamp: Date.now(),
      });

      // 把工具结果喂回对话（超长结果自动摘要）
      // shell_exec 失败时保留 stdout/stderr/exitCode 供模型诊断（只回 error 会丢失现场）
      const resultPayload = callResult.success
        ? callResult.result
        : (toolName === 'shell_exec' && callResult.result && typeof callResult.result === 'object')
          ? { ...(callResult.result as Record<string, unknown>), error: callResult.error }
          : { error: callResult.error };
      let resultContent = JSON.stringify(resultPayload);
      // 如果结果 > 6000 字符，用 AI 摘要（但 read_file 等原样返回）
      if (
        resultContent.length > 6000 &&
        callResult.success &&
        toolName !== 'read_file' &&
        toolName !== 'list_dir' &&
        toolName !== 'shell_exec' &&
        toolName !== 'patch_file'
      ) {
        try {
          const summaryModelName = options.summaryModel || model;
          const summaryResp = await client.chat.completions.create({
            model: summaryModelName,
            messages: [{
              role: 'user',
              content: `请把以下工具返回的数据压缩成简洁摘要，保留关键信息（标题、URL、核心数据），去掉重复和冗余。限 800 字以内。\n\n工具: ${toolName}\n结果:\n${resultContent.slice(0, 4000)}`,
            }],
            temperature: 0.2,
            max_tokens: 1000,
          }, signal ? { signal } : undefined) as OpenAIChatResponse;
          const summarized = summaryResp.choices[0]?.message?.content || resultContent;
          resultContent = `[摘要] ${summarized}`;
          if (summaryResp.usage) {
            UsageTracker.record({
              model,
              promptTokens: summaryResp.usage.prompt_tokens,
              completionTokens: summaryResp.usage.completion_tokens,
              type: 'summary',
            });
          }
          console.log(`[Executor] 工具结果已摘要: ${resultContent.length} ← ${JSON.stringify(resultPayload).length} 字符`);
        } catch {
          resultContent = `${resultContent.slice(0, 4000)}\n...[结果已截断]`;
        }
      }

      const toolMessage: ChatMessage = {
        role: 'tool',
        tool_call_id: tc.id,
        name: toolName,
        content: resultContent,
      };
      result.messages.push(toolMessage);

      // 重复调用收敛：达到阈值先注入"降级作答"提示，再 +2 次则硬停止
      const degradeReason = sameSignatureCount === REPEAT_TOOL_LIMIT
        ? `已连续 ${sameSignatureCount} 次用相同参数调用「${toolName}」`
        : (isSearchTool(toolName) && searchCallCount === SEARCH_CALL_LIMIT)
          ? `已累计调用 ${searchCallCount} 次搜索工具`
          : '';
      if (degradeReason) {
        console.warn(`[Executor] 重复调用收敛：${degradeReason}，注入降级提示`);
        // 同 FIX-NUDGE-ORDER：攒到这批工具结果之后再追加
        pendingNudges.push(
          `系统提示：${degradeReason}，继续调用不会得到新信息（很可能是命中了搜索缓存或结果无更新）。请立即停止调用该工具，基于已有信息和你的知识直接给出最终答案；如信息不足，请明确说明不确定性并给出最佳估计，不要再搜索、不要再重复调用。`,
        );
      }
      if (sameSignatureCount >= REPEAT_TOOL_LIMIT + 2 || (isSearchTool(toolName) && searchCallCount >= SEARCH_CALL_LIMIT + 2)) {
        console.warn(`[Executor] 重复调用收敛：硬停止（sameSignature=${sameSignatureCount}, searchCalls=${searchCallCount}）`);
        result.stopReason = 'repeat_tool';
        i = maxIterations;
        break;
      }
      console.log(
        `[Executor] 工具结果: ${toolName}`,
        callResult.success ? 'ok' : 'FAIL',
        callResult.error || ''
      );
    }
    // 2026-12-08 FIX-NUDGE-ORDER：这批工具结果已全部回填（或因硬停止 / 中断提前收场），
    // 现在才把提示追加到末尾，保证「assistant(tool_calls) → 全部 tool 结果」连续。
    if (pendingNudges.length) {
      for (const nudge of pendingNudges) {
        result.messages.push({ role: 'user', content: nudge } as ChatMessage);
      }
      pendingNudges.length = 0;
    }
  }

  // 未显式标记终止原因时补齐（超时 / abort / 迭代上限耗尽）
  if (!result.stopReason) {
    result.stopReason = result.aborted ? 'aborted' : 'max_iterations';
  }

  // 兜底：若 finalContent 为空，强制再调一次 AI 让它给出文字回复
  if (!result.finalContent) {
    const lastAssistantText = (): string => {
      const lastAssistant = [...result.messages].reverse().find(
        (m) => m.role === 'assistant' && (m.content || '').trim().length > 0,
      );
      return stripDsmlMarkup(lastAssistant?.content || '');
    };
    const abortNote =
      '任务执行被中断（超时或手动停止），已完成的进度保留在上下文中。可输入「继续」从断点恢复执行，或把任务拆小一点再试。';

    if (result.aborted) {
      // 2026-12-08 FIX-FINAL-ABORTED：已被中断就别再打一次 AI 了——
      // 既浪费额度，又会让「已经停了」的任务在后台多跑几十秒（原来这次调用不传 signal，
      // 用户点了停止它照样跑完）。直接用最后一条有内容的 assistant 文本收尾。
      const tail = lastAssistantText();
      result.finalContent = tail ? `${tail}\n\n（${abortNote}）` : abortNote;
    } else {
      try {
        // 2026-11-11 FIX-FINAL-REPLY：这次兜底调用**绝对不能带 tools**。
        // 带 tools 时模型往往又发一轮 tool_calls（finish_reason=tool_calls、content 为空），
        // 于是 finalContent 仍是空 → 用户一个字都看不到，日志里却显示"工具调用完成"。
        // 这里直接不传 tools 字段（而不是 tools: []——部分网关会把空数组判成非法请求），
        // 强制它只用文字作答。
        //
        // 2026-12-08 FIX-FINAL-SANITIZE：硬停止（重复调用收敛 / 工具连续失败 / 中断）时
        // 历史末尾可能留下「声明了却没执行」的 tool_calls，直接发出去必 400，
        // 收尾回复就会退化成一句"AI 本次未返回有效内容"。这里统一走发送前清洗。
        const finalMessages = prepareMessagesForRequest([
          ...result.messages,
          { role: 'user', content: '请根据以上工具返回的结果，给出最终回复。直接输出文字答案，不要调用任何工具。如果工具没有返回有用信息，请说明情况。' },
        ], model);
        const finalResp = await client.chat.completions.create({
          model,
          messages: finalMessages,
          temperature,
          max_tokens: maxTokens,
        } as any, signal ? { signal } : undefined) as OpenAIChatResponse;
        const fm = finalResp.choices[0]?.message;
        result.finalContent = stripDsmlMarkup(fm?.content || '');
        if (finalResp.usage) {
          UsageTracker.record({
            model,
            promptTokens: finalResp.usage.prompt_tokens,
            completionTokens: finalResp.usage.completion_tokens,
            type: 'reply',
          });
        }
      } catch {
        result.finalContent = lastAssistantText();
      }
    }
    // 最终兜底：仍为空时给有意义的文案（而非占位符）
    if (!result.finalContent) {
      result.finalContent = result.aborted
        ? abortNote
        : 'AI 本次未返回有效内容（可能是上下文过长或模型异常），请稍后重试或简化任务后再试。';
    }
  }

  return result;
}