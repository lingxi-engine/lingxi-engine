/**
 * 子代理系统 - SubAgent Spawn + Inter-Agent Communication
 * 
 * v2.0 新增：
 *   - Agent 间消息传递（requestHelp / sendMessage）
 *   - 子代理可以主动请求其他 Agent 协助
 *   - 消息队列 + 事件通知
 * 
 * 对标 CrewAI delegation + AutoGen GroupChat
 */

import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import { streamChat } from "../ai/stream-chat.js";
import { runToolsLoop } from "../tools/executor.js";
import { appendLedger, loadCollabCheckpoint, saveCollabCheckpoint } from './subagent-ledger.js';


export interface SubAgentTask {
  id: string;
  parentAgentId: string;
  parentChatId: string;
  objective: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'timeout';
  model?: string;
  result?: string;
  reasoning?: string;  // v2.8.x FIX-SUBAGENT-THINK: 思考过程累积（与主回复 metadata.reasoning 对齐），刷新后仍可见
  error?: string;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  timeoutSeconds: number;
  toolRegistry?: any;
  agentIdForTools?: string;
  skills?: string[];        // v2.0.24: 子代理独立技能集（优先于父 Agent 技能）
  role?: string;            // v2.0.24: 子代理角色/persona 描述
  toolCallCount?: number;   // 2026-12-22: 本任务工具调用次数（可观测）
  onProgress?: (step: string, status: string, output?: string) => void;
  // v2.0: 子代理间消息历史
  messageHistory?: AgentMessage[];
}

export interface SpawnOptions {
  objective: string;
  parentId: string;
  chatId: string;
  model?: string;
  timeoutSeconds?: number;
  taskName?: string;
  toolRegistry?: any;
  agentIdForTools?: string;
  skills?: string[];        // v2.0.24: 子代理独立技能集
  role?: string;            // v2.0.24: 子代理角色描述
  onProgress?: (step: string, status: string, output?: string) => void;
}

// v2.0: Agent 间消息
export interface AgentMessage {
  id: string;
  fromAgentId: string;
  toAgentId: string;
  content: string;
  type: 'request' | 'response' | 'broadcast' | 'steer';
  taskId?: string;        // 关联的子任务 ID
  replyTo?: string;       // 回复哪条消息
  timestamp: number;
  status: 'pending' | 'delivered' | 'read';
}

// v2.0: Agent 间消息处理器（由外部注入，用于触发目标 Agent 回复）
type AgentMessageHandler = (msg: AgentMessage) => Promise<string>;

// v2.1: 多智能体协作编排
export type CollabMode = 'voting' | 'debate' | 'roundtable' | 'pipeline' | 'review' | 'orchestrator';
/** v2.8.x: 调用方可传 'auto'，由 pickCollabMode 按问题特征 + 模型数解析为具体模式 */
export type CollabModeInput = CollabMode | 'auto';

/**
 * v2.8.x auto 模式：纯规则分类（零额外模型调用、可测、可预期、无延迟）。
 * 顺序 = 优先级：争议/对比 > 产出修订 > 择优 > 复杂拆解 > 串行转换 > 开放讨论 > 长问题 > 兜底表决。
 * 单模型时多角色模式没有对手（裁判 = 选手），统一退化为「初稿 → 自审 → 修订」。
 */
export function pickCollabMode(question: string, modelCount: number): { mode: CollabMode; reason: string } {
  const q = (question || '').toLowerCase();
  const has = (words: string[]) => words.some((w) => q.includes(w));
  if (modelCount <= 1) return { mode: 'review', reason: '单模型：初稿 → 自审 → 修订' };
  if (has(['辩论', '争议', '哪个更好', '谁更好', '优缺点', '利弊', '该不该', '要不要', '是否应该', '对比', 'vs', 'versus', 'debate', 'pros and cons', 'should i', 'should we']))
    return { mode: 'debate', reason: '对比/争议类问题 → 辩论' };
  if (has(['方案', '草稿', '文案', '润色', '改写', '审阅', '评审', '修改', '优化', '初稿', 'review', 'polish', 'rewrite', 'draft', 'proofread', 'revise', 'critique']))
    return { mode: 'review', reason: '产出/修订类任务 → 评审' };
  if (has(['最佳', '最优', '选哪个', '选择哪个', '推荐一个', '投票', '选一个', '最好的', 'best', 'vote', 'pick the', 'which one']))
    return { mode: 'voting', reason: '择优类问题 → 表决' };
  if (has(['拆解', '分步', '步骤', '计划', '项目', '调研', '研究', '实现', '构建', '搭建', '复杂', '多步', 'plan', 'step by step', 'step-by-step', 'research', 'analyze', 'analyse', 'build', 'implement', 'roadmap', 'architecture']))
    return { mode: 'orchestrator', reason: '复杂/可拆解任务 → 总裁编排' };
  if (has(['翻译', '总结', '提炼', '提取', '转换', '概括', 'translate', 'summarize', 'summarise', 'extract', 'convert', 'condense']))
    return { mode: 'pipeline', reason: '串行转换类任务 → 流水线' };
  if (has(['头脑风暴', '讨论', '想法', '创意', '观点', '看法', '怎么看', 'brainstorm', 'ideas', 'opinion', 'thoughts on', 'discuss']))
    return { mode: 'roundtable', reason: '开放讨论类问题 → 圆桌' };
  if (q.length > 400) return { mode: 'orchestrator', reason: '问题较长（>400 字）→ 总裁编排' };
  return { mode: 'voting', reason: '通用问题 → 独立作答 + 裁判表决' };
}

/** 2026-12-26 FIX-COLLAB-LEDGER-USAGE: 单次/累计 token 用量（此前账本只记轮次，不记成本） */
export interface CollabUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  byModel?: Record<string, { promptTokens: number; completionTokens: number; totalTokens: number }>;
}

export interface CollabTurn {
  round: number;
  model: string;
  role: 'speak' | 'judge' | 'summary';
  content: string;
  reasoning?: string; // v2.8.x: 该轮发言的思考过程
  failed?: boolean;
  // 2026-12-24 FIX-COLLAB-CIRCUIT: 账户级错误（欠费/停用/鉴权/模型不存在）→ 本会话后续轮次熔断跳过
  skippedByCircuit?: boolean;
  /** 2026-12-26 FIX-COLLAB-EVIDENCE: 本轮发言中 file:line 引用的校验结果（bad = 文件不存在的假引用） */
  citations?: { total: number; bad: string[] };
  ts: number;
}

export interface CollabSession {
  id: string;
  mode: CollabMode;                 // 实际执行的模式（auto 已解析）
  requestedMode?: CollabModeInput;  // 调用方请求的模式
  autoReason?: string;              // auto 模式下的选择理由（面板展示用）
  question: string;
  models: string[];
  rounds: number;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  createdAt: number;
  updatedAt: number;
  transcript: CollabTurn[];
  conclusion?: string;
  error?: string;
  chatId?: string;
  // 2026-12-24 FIX-COLLAB-LEDGER: 有效发言记账，不再「有 turn 就算成功」
  expectedSpeaks?: number;   // transcript 总条数（含失败/熔断轮次）
  validSpeaks?: number;      // 真正产出非空正文的次数
  speakingModels?: string[];
  /** 2026-12-26 FIX-COLLAB-LEDGER-USAGE: 按会话归因的 token 用量 */
  usage?: CollabUsage; // 真正产出过正文的模型
  degradedModels?: string[]; // 计划内但一条有效正文都没产出的模型
  effectiveRounds?: number;  // 实际跑到的最大轮号（rounds 是「阶段1 之后的追加轮数」）

  /** 2027-01-01 EVOLVE-AUTONOMY: 断点续跑计数与最近恢复时间 */
  resumeCount?: number;
  resumedAt?: number;

  /** 2027-01-01 EVOLVE-COLLAB: 业界对齐三项增强（AutoGen 动态选人 / 辩论分边 / 发言权转移） */
  speakerSelection?: 'fixed' | 'moderator';   // P1 圆桌发言人选择策略
  assignedStances?: Record<string, 'pro' | 'con'>; // P2 debate 各模型立场
}

export interface CollabOptions {
  mode: CollabModeInput;
  question: string;
  models?: string[];
  rounds?: number;
  parentId?: string;
  chatId?: string;
  maxSpeakSeconds?: number;
  onEvent?: (evt: any) => void;
  /** 2027-01-01 EVOLVE-COLLAB: 业界对齐三项增强 */
  speakerSelection?: 'fixed' | 'moderator'; // P1 圆桌动态选人（AutoGen GroupChatManager 思想）
  assignStances?: boolean;                   // P2 辩论强制分边（避免观点趋同）
  handoff?: boolean;                         // P3 发言权显式转移（@next:模型名）
}


/**
 * 子代理管理器 v2.0
 */
export class SubAgentManager {
  private tasks = new Map<string, SubAgentTask>();
  private running = new Map<string, AbortController>();
  private aiClient: any;
  private aiModel: string;
  // FIX-SUBAGENT-MODEL(2026-11-14): 按任务模型动态解析客户端（与主回复路径同走 AIHub），
  // 避免钉死启动时 DEFAULT_MODEL 客户端——该通道欠费/故障时子代理必挂。
  private clientResolver: ((model?: string) => { client: any; resolvedModel: string } | null) | null = null;
  private onResult: ((task: SubAgentTask) => void) | null = null;
  // v2.0.22: 全局进度回调（用于把子代理内部工具调用回传父级，修 G6 steps=0）
  private onGlobalProgress: ((task: SubAgentTask, step: string, status: string, output?: string) => void) | null = null;

  // 2026-12-22: 可观测计数（给 /metrics 用；进程内累计，重启归零）
  private statSpawned = 0;
  private statRunning = 0;
  private statCompleted = 0;
  private statFailed = 0;
  private statCancelled = 0;
  private collabStatRunning = 0;
  private collabStatCompleted = 0;
  private collabStatFailed = 0;
  private collabStatCancelled = 0;
  // 2026-12-22: 终态计数去重（同 id 只记一次）+ 可选的指标回调（index.ts 注入，写 Prometheus）
  private countedResults = new Set<string>();
  private onMetrics: ((kind: string, labels?: Record<string, string>, durationMs?: number) => void) | null = null;

  /** 2026-12-22: 注入指标回调（index.ts 用 metrics.ts 的 inc/observe 实现） */
  setMetricsHandler(fn: ((kind: string, labels?: Record<string, string>, durationMs?: number) => void) | null): void {
    this.onMetrics = fn;
  }

  // v2.0: Agent 间消息系统
  private agentMessages = new Map<string, AgentMessage[]>();  // agentId -> 消息队列
  private messageHandlers = new Map<string, AgentMessageHandler>();  // agentId -> 处理器
  private messageListeners = new Map<string, (msg: AgentMessage) => void>();

  // v2.1: 协作会话存储 + 事件回调
  private collabSessions = new Map<string, CollabSession>();
  private collabCounter = 0;
  private collabOnEvent: ((evt: any) => void) | null = null;
  private collabListeners = new Map<string, (evt: any) => void>();   // v2.8.x: 每会话独立 onEvent
  private collabControllers = new Map<string, AbortController>();     // v2.8.x: killCollab 真正 abort


  constructor(aiClient: any, aiModel: string) {
    this.aiClient = aiClient;
    this.aiModel = aiModel;
    // 每小时清理一次超过24h的已完成任务记录，避免内存泄漏
    // v2.0.14: 间隔缩短为 5 分钟，失败任务按 SUBAGENT_FAIL_RETAIN_MS（默认10分钟）分级清理
    const cleaner = setInterval(() => { try { this.cleanup(24 * 60 * 60 * 1000); } catch { /* ignore */ } }, 5 * 60 * 1000);
    if (cleaner.unref) cleaner.unref();
  }

  /** 设置结果回调 */
  setResultHandler(handler: (task: SubAgentTask) => void): void {
    this.onResult = handler;
  }

  /** FIX-SUBAGENT-MODEL: 注入按模型解析客户端的回调（index.ts 用 AIHub.getClient 实现，与主回复路径一致）。 */
  setClientResolver(fn: (model?: string) => { client: any; resolvedModel: string } | null): void {
    this.clientResolver = fn;
  }

  /** 解析本次执行用的客户端+模型：优先 resolver（AIHub 路由），异常/空结果回退构造时默认客户端。 */
  private resolveExecutionClient(task: SubAgentTask): { client: any; model: string } {
    if (this.clientResolver) {
      try {
        const r = this.clientResolver(task.model);
        if (r && r.client) return { client: r.client, model: r.resolvedModel || task.model || this.aiModel };
      } catch (e: any) {
        console.warn('[SubAgent] clientResolver 异常，回退默认客户端:', e?.message || e);
      }
    }
    return { client: this.aiClient, model: task.model || this.aiModel };
  }

  /**
   * FIX-COLLAB-MODEL-ROUTE(2026-12-24): collab 发言按模型解析客户端。
   * 之前 collabSpeak 直接用构造时的默认 aiClient（多为 deepseek），
   * 请求别家模型（kimi/qwen/minimax…）会全被发到默认 provider → 100% 400。
   */
  private resolveCollabClient(model: string): { client: any; model: string } {
    if (this.clientResolver) {
      try {
        const r = this.clientResolver(model);
        if (r && r.client) return { client: r.client, model: r.resolvedModel || model };
      } catch (e) {
        console.warn('[collab] clientResolver 异常，回退默认客户端:', e instanceof Error ? e.message : e);
      }
    }
    return { client: this.aiClient, model };
  }

  /** v2.0.22: 全局进度回调 —— 子代理每次工具调用/结果都会触发，供上层（WebSocket）广播。 */
  setProgressHandler(handler: (task: SubAgentTask, step: string, status: string, output?: string) => void): void {
    this.onGlobalProgress = handler;
  }

  /** v2.8.x: 全局协作事件回调（think / turn / round / done），供 WebSocket 广播。工具路径与 HTTP 路径统一走这里。 */
  setCollabEventHandler(handler: ((evt: any) => void) | null): void {
    this.collabOnEvent = handler;
  }

  // ═══════════════════════════════════════════════
  // 子代理任务管理（原有功能）
  // ═══════════════════════════════════════════════

  async spawn(opts: SpawnOptions): Promise<string> {
    const taskId = `subagent-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    const task: SubAgentTask = {
      id: taskId,
      parentAgentId: opts.parentId,
      parentChatId: opts.chatId,
      objective: opts.objective,
      status: 'pending',
      model: opts.model || this.aiModel,
      createdAt: Date.now(),
      timeoutSeconds: opts.timeoutSeconds || parseInt(process.env.SUBAGENT_TIMEOUT_SECONDS || '1800', 10),
      toolRegistry: opts.toolRegistry,
      agentIdForTools: opts.agentIdForTools || opts.parentId,
      skills: opts.skills,
      role: opts.role,
      onProgress: undefined,
      messageHistory: [],
    };

    const _userProgress = opts.onProgress;
    task.onProgress = (step: string, status: string, output?: string) => {
      // 2026-12-22: 工具调用次数计数（可观测：每个子代理调了几次工具）
      if (step === 'tool_call') task.toolCallCount = (task.toolCallCount || 0) + 1;
      // v2.8.x FIX-SUBAGENT-THINK: 思考过程累积到 task.reasoning —— 之前子代理的 reasoning_content
      //   被直接丢弃（runToolsLoop 没传 onThink、纯文本模式只取 content），前端完全看不到子代理在想什么
      if (step === 'think' && output) task.reasoning = (task.reasoning || '') + output;
      try { if (_userProgress) _userProgress(step, status, output); } catch { /* ignore */ }
      try { if (this.onGlobalProgress) this.onGlobalProgress(task, step, status, output); } catch { /* ignore */ }
    };
    this.tasks.set(taskId, task);
    this.statSpawned++;
    this.statRunning++;
    this.executeTask(task).catch(err => {
      console.error(`[SubAgent] ${taskId} 执行异常:`, err.message);
    });
    return taskId;
  }

  // v2.0.24: 供 get_subagent_result 工具查询异步子代理状态
  getTask(taskId: string): SubAgentTask | null {
    return this.tasks.get(taskId) || null;
  }

  async awaitResult(taskId: string, timeoutMs?: number): Promise<SubAgentTask | null> {
    const task = this.tasks.get(taskId);
    if (!task) return null;
    const deadline = Date.now() + (timeoutMs || task.timeoutSeconds * 1000);
    return new Promise((resolve) => {
      const check = () => {
        const t = this.tasks.get(taskId);
        if (!t) { resolve(null); return; }
        if (t.status === 'completed' || t.status === 'failed' || t.status === 'timeout') {
          resolve(t); return;
        }
        if (Date.now() > deadline) {
          t.status = 'timeout';
          t.error = '等待超时';
          t.completedAt = Date.now();
          const ctrl = this.running.get(taskId);
          if (ctrl) ctrl.abort();
          resolve(t); return;
        }
        setTimeout(check, 500);
      };
      check();
    });
  }

  steer(taskId: string, message: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task || task.status !== 'running') return false;
    task.objective += `\n\n补充指令: ${message}`;
    return true;
  }

  kill(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task) return false;
    const ctrl = this.running.get(taskId);
    if (ctrl) ctrl.abort();
    task.status = 'failed';
    task.error = '被手动取消';
    task.completedAt = Date.now();
    return true;
  }

  list(parentAgentId?: string): SubAgentTask[] {
    const tasks = Array.from(this.tasks.values());
    if (parentAgentId) return tasks.filter(t => t.parentAgentId === parentAgentId);
    return tasks.sort((a, b) => b.createdAt - a.createdAt);
  }

  cleanup(maxAgeMs: number = 3600000): number {
    // v2.0.14: 默认保留期与 notifyResult 对齐（失败任务短保留）；调用方可传 24h 清理已完成任务
    const FAIL_RETAIN_MS = parseInt(process.env.SUBAGENT_FAIL_RETAIN_MS || '600000', 10);
    const cutoff = Date.now() - maxAgeMs;
    const failCutoff = Date.now() - FAIL_RETAIN_MS;
    let removed = 0;
    for (const [id, task] of this.tasks) {
      const isFail = task.status === 'failed' || task.status === 'timeout';
      if ((task.status === 'completed' || isFail) &&
          task.completedAt && task.completedAt < (isFail ? failCutoff : cutoff)) {
        this.tasks.delete(id);
        removed++;
      }
    }
    return removed;
  }

  // ═══════════════════════════════════════════════
  // v2.0: Agent 间消息传递系统
  // ═══════════════════════════════════════════════

  /**
   * 注册 Agent 消息处理器（当该 Agent 收到消息时调用）
   * 处理器应返回 Agent 的回复内容
   */
  registerAgentMessageHandler(agentId: string, handler: AgentMessageHandler): void {
    if (this.messageHandlers.has(agentId)) {
      console.warn(`[SubAgent] Agent ${agentId} 消息处理器已存在，跳过重复注册`);
      return;
    }
    this.messageHandlers.set(agentId, handler);
    console.log(`[SubAgent] Agent ${agentId} 消息处理器已注册`);
  }

  /** 注销 Agent 消息处理器 */
  unregisterAgentMessageHandler(agentId: string): void {
    this.messageHandlers.delete(agentId);
  }

  /**
   * Agent A 向 Agent B 发送消息（请求协助/对话）
   * @returns Agent B 的回复内容
   */
  async sendAgentMessage(
    fromAgentId: string,
    toAgentId: string,
    content: string,
    opts?: { type?: 'request' | 'response' | 'broadcast'; taskId?: string; replyTo?: string; timeoutMs?: number }
  ): Promise<{ ok: boolean; reply?: string; error?: string; messageId: string }> {
    const msgId = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const msg: AgentMessage = {
      id: msgId,
      fromAgentId,
      toAgentId,
      content,
      type: opts?.type || 'request',
      taskId: opts?.taskId,
      replyTo: opts?.replyTo,
      timestamp: Date.now(),
      status: 'pending',
    };

    // 存入目标 Agent 的消息队列
    if (!this.agentMessages.has(toAgentId)) {
      this.agentMessages.set(toAgentId, []);
    }
    this.agentMessages.get(toAgentId)!.push(msg);
    msg.status = 'delivered';

    // 2026-12-22 可观测：Agent 间协作消息落盘（who 问 who 什么、耗时多少、成没成）
    const startedAt = Date.now();
    const writeMsgRecord = (ok: boolean, error?: string) => {
      try {
        appendLedger('msg', {
          id: msgId,
          from: fromAgentId,
          to: toAgentId,
          type: msg.type,
          contentPreview: (content || '').slice(0, 300),
          taskId: opts?.taskId,
          replyTo: opts?.replyTo,
          ok,
          error: error || undefined,
          durationMs: Date.now() - startedAt,
          timestamp: msg.timestamp,
        });
      } catch { /* ignore */ }
    };
    if (this.onMetrics) {
      try { this.onMetrics('agent.msg', { from: fromAgentId, to: toAgentId, type: msg.type }); } catch { /* ignore */ }
    }

    // 通知监听器
    const listener = this.messageListeners.get(toAgentId);
    if (listener) {
      try { listener(msg); } catch { /* ignore */ }
    }

    // 调用目标 Agent 的消息处理器
    const handler = this.messageHandlers.get(toAgentId);
    if (!handler) {
      writeMsgRecord(false, `Agent ${toAgentId} 未注册消息处理器`);
      return { ok: false, error: `Agent ${toAgentId} 未注册消息处理器`, messageId: msgId };
    }

    try {
      const timeoutMs = opts?.timeoutMs || parseInt(process.env.SUBAGENT_MSG_TIMEOUT_MS || '300000', 10);
      const reply = await Promise.race([
        handler(msg),
        new Promise<string>((_, reject) =>
          setTimeout(() => reject(new Error('Agent 消息回复超时')), timeoutMs)
        ),
      ]);

      // 存入回复消息
      const replyMsg: AgentMessage = {
        id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        fromAgentId: toAgentId,
        toAgentId: fromAgentId,
        content: reply,
        type: 'response',
        replyTo: msgId,
        taskId: opts?.taskId,
        timestamp: Date.now(),
        status: 'delivered',
      };
      if (!this.agentMessages.has(fromAgentId)) {
        this.agentMessages.set(fromAgentId, []);
      }
      this.agentMessages.get(fromAgentId)!.push(replyMsg);
      writeMsgRecord(true);

      return { ok: true, reply, messageId: msgId };
    } catch (err) {
      writeMsgRecord(false, err instanceof Error ? err.message : String(err));
      return { ok: false, error: err instanceof Error ? err.message : String(err), messageId: msgId };
    }
  }

  /**
   * 获取 Agent 的消息队列
   */
  getAgentMessages(agentId: string, limit?: number): AgentMessage[] {
    const msgs = this.agentMessages.get(agentId) || [];
    return limit ? msgs.slice(-limit) : msgs;
  }

  /**
   * 注册消息监听器（实时通知）
   */
  onAgentMessage(agentId: string, listener: (msg: AgentMessage) => void): void {
    this.messageListeners.set(agentId, listener);
  }

  /**
   * 清理 Agent 消息队列
   */
  clearAgentMessages(agentId: string, maxAgeMs: number = 3600000): number {
    const msgs = this.agentMessages.get(agentId);
    if (!msgs) return 0;
    const cutoff = Date.now() - maxAgeMs;
    const before = msgs.length;
    const filtered = msgs.filter(m => m.timestamp > cutoff);
    this.agentMessages.set(agentId, filtered);
    return before - filtered.length;
  }

  // ═══════════════════════════════════════════════
  // 内部执行
  // ═══════════════════════════════════════════════

  private async executeTask(task: SubAgentTask): Promise<void> {
    const controller = new AbortController();
    this.running.set(task.id, controller);
    task.status = 'running';
    task.startedAt = Date.now();

    const timeoutTimer = setTimeout(() => {
      if (task.status === 'running') {
        task.status = 'timeout';
        task.error = `执行超时 (${task.timeoutSeconds}s)`;
        task.completedAt = Date.now();
        controller.abort();
        this.notifyResult(task);
      }
    }, task.timeoutSeconds * 1000);

    try {
      if (task.onProgress) task.onProgress('execute', 'running');
      const exec = this.resolveExecutionClient(task);
      console.log(`[SubAgent] ${task.id} 执行模型: ${exec.model}`);

      if (task.toolRegistry && task.agentIdForTools) {
        // v2.0.24: 子代理有独立技能集时优先使用，否则回落到父 Agent 技能
        const tools = (task.skills && task.skills.length > 0 && task.toolRegistry.listToolsForSkills)
          ? task.toolRegistry.listToolsForSkills(task.skills)
          : task.toolRegistry.listToolsForAgent(task.agentIdForTools);
        if (tools && tools.length > 0) {
          if (task.onProgress) task.onProgress('execute', 'running', `使用 ${tools.length} 个工具`);

          const rolePrefix = task.role ? (`【角色】${task.role}\n`) : '';
          const toolPrompt = `${rolePrefix}你是一个独立子任务执行器，拥有工具调用能力。请完成以下任务。\n\n任务目标：${task.objective}\n\n规则：\n- 主动调用工具完成任务（搜索、读写文件、执行代码等）\n- 如果需要其他 Agent 的协助，可以使用 request_agent_help 工具\n- 完成后给出简洁的结果总结\n- 不要有多余解释`;

          const systemPrompt = task.role
            ? (`你是灵犀引擎的子任务执行器，当前角色：${task.role}。拥有工具调用能力，可以通过 request_agent_help 工具请求其他 Agent 协助。`)
            : '你是灵犀引擎的子任务执行器，拥有工具调用能力。你可以通过 request_agent_help 工具请求其他 Agent 协助。';

          const result = await runToolsLoop({
            client: exec.client,
            model: exec.model,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: toolPrompt },
            ],
            registry: task.toolRegistry,
            agentId: task.agentIdForTools,
            chatId: task.parentChatId,
            maxIterations: parseInt(process.env.SUBAGENT_MAX_ITERATIONS || '50', 10),
            temperature: 0.5,
            maxTokens: 8192,
            signal: controller.signal,
            onToolCall: task.onProgress ? (e: any) => task.onProgress!('tool_call', 'running', e.toolName) : undefined,
            onToolResult: task.onProgress ? (e: any) => task.onProgress!('tool_result', e.success ? 'done' : 'failed', e.toolName) : undefined,
            // v2.8.x: 接住推理模型的 reasoning_content（executor 非流式下每轮模型调用触发一次）
            onThink: (chunk: string) => { if (task.onProgress) task.onProgress('think', 'running', chunk); },
          });

          task.result = result.finalContent || '(无结果)';
          // 2026-12-08 FIX-SUBAGENT-STATUS：只在仍是 running 时落终态。
          //   · 超时 / 手动取消已经写过 timeout / failed，旧实现无条件覆盖成 completed（实测误报）
          //   · 工具循环以「AI 调用失败」收场（stopReason='ai_errors'）时不能算 completed，
          //     否则父 Agent 会把「AI 调用失败：400 …」当成子代理的正式结论（实测 3 个子代理都这样误报）
          if (task.status === 'running') {
            const loopFailed = result.stopReason === 'ai_errors' || result.aborted === true;
            if (loopFailed) {
              task.status = 'failed';
              task.error = String(result.finalContent || 'AI 调用失败').slice(0, 500);
            } else {
              task.status = 'completed';
            }
            task.completedAt = Date.now();
          }
          if (task.onProgress) {
            task.onProgress('execute', task.status === 'completed' ? 'done' : 'failed', (task.result || '').slice(0, 200));
          }
          return;
        }
      }

      // 无工具时走纯文本模式
      const roleLine = task.role ? (`当前角色：${task.role}\n\n`) : '';
      const prompt = `你是一个独立子任务执行器。${roleLine}请完成以下任务，直接给出结果，不要有多余解释。

任务目标：${task.objective}

完成结果：`;

      // FIX-TIMEOUT: 纯文本模式也走流式层 —— 思考实时上抛、空闲超时 + 总时长上限，
      // 不再被 SDK client 的固定 timeout 掐断
      const r = await streamChat({
        client: exec.client,
        params: {
          model: exec.model,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.5,
          max_tokens: 8192,
        },
        signal: controller.signal,
        hardTimeoutMs: task.timeoutSeconds * 1000,
        onThink: (chunk) => { if (task.onProgress) task.onProgress('think', 'running', chunk); },
      });
      task.result = r.content || '(无结果)';
      task.status = 'completed';
      task.completedAt = Date.now();
      if (task.onProgress) task.onProgress('execute', 'done', (task.result || '').slice(0, 200));
    } catch (err: any) {
      if (err.name === 'AbortError') return;
      task.status = 'failed';
      task.error = err.message;
      task.completedAt = Date.now();
    } finally {
      clearTimeout(timeoutTimer);
      this.running.delete(task.id);
      this.notifyResult(task);
    }
  }

  private notifyResult(task: SubAgentTask): void {
    // 2026-12-22 可观测：状态迁移计数 + 落盘一条终态记录（跨重启可查询）
    const done = task.status === 'completed' || task.status === 'failed' || task.status === 'timeout';
    if (done && !this.countedResults.has(task.id)) {
      this.countedResults.add(task.id);
      this.statRunning = Math.max(0, this.statRunning - 1);
      if (task.status === 'completed') this.statCompleted++;
      else if (task.status === 'failed') this.statFailed++;
      else this.statFailed++; // timeout 计入失败
      try {
        appendLedger('subagent', {
          id: task.id,
          parentAgentId: task.parentAgentId,
          parentChatId: task.parentChatId,
          objective: (task.objective || '').slice(0, 500),
          status: task.status,
          model: task.model,
          error: task.error || undefined,
          resultPreview: (task.result || '').slice(0, 300) || undefined,
          reasoningLen: task.reasoning ? task.reasoning.length : 0,
          toolCalls: task.toolCallCount || 0,
          createdAt: task.createdAt,
          startedAt: task.startedAt,
          completedAt: task.completedAt,
          durationMs: task.completedAt && task.startedAt ? task.completedAt - task.startedAt : undefined,
          timeoutSeconds: task.timeoutSeconds,
          skillCount: task.skills?.length || 0,
          role: task.role,
        });
      } catch { /* ledger 失败绝不影响主流程 */ }
      try {
        // 指标层：有 onResult 时由 index.ts 另行写 subagent.done 计时器；这里写终态计数与耗时
        const dur = task.completedAt && task.startedAt ? task.completedAt - task.startedAt : 0;
        if (this.onMetrics) this.onMetrics('subagent.done', { model: task.model || '', status: task.status }, dur);
      } catch { /* ignore */ }
    }
    if (this.onResult) {
      try { this.onResult(task); } catch { /* ignore */ }
    }
    if (task.status === 'completed' || task.status === 'failed' || task.status === 'timeout') {
      const tid = task.id;
      // v2.0.14: 失败/超时任务保留期 24h → 10 分钟（env SUBAGENT_FAIL_RETAIN_MS 可调），避免面板长期残留失败任务
      const FAIL_RETAIN_MS = parseInt(process.env.SUBAGENT_FAIL_RETAIN_MS || '600000', 10);
      const retainMs = task.status === 'completed' ? (24 * 60 * 60 * 1000) : FAIL_RETAIN_MS;
      const t = setTimeout(() => { this.tasks.delete(tid); this.running.delete(tid); }, retainMs);
      if (t.unref) t.unref();
    }
  }


  // ═══════════════════════════════════════════════
  // v2.1: 多智能体协作编排（表决/辩论/圆桌/流水线/评审/总裁）
  // 防卡死设计：单次发言超时 + 整体超时 + 失败跳过 + 可取消 + TTL 清理
  // ═══════════════════════════════════════════════

  /** 创建协作会话（异步执行，立即返回 sessionId） */
  async collab(opts: CollabOptions): Promise<string> {
    const id = `collab-${Date.now()}-${++this.collabCounter}`;
    const models = (opts.models || []).filter((m: string) => typeof m === 'string' && m.trim());
    const finalModels = models.length > 0 ? models : [this.aiModel];
    // v2.8.x auto：按问题特征 + 模型数解析模式；辩论/评审默认 2 轮（单轮辩不出火花、审不出深度）
    const requested: CollabModeInput = opts.mode;
    const picked = requested === 'auto' ? pickCollabMode(opts.question, finalModels.length) : null;
    const mode: CollabMode = picked ? picked.mode : requested as CollabMode;
    const autoRounds = picked && (mode === 'debate' || mode === 'review') ? 2 : 1;
    const session: CollabSession = {
      id, mode, requestedMode: requested, autoReason: picked?.reason, question: opts.question,
      // 2026-12-24 FIX-COLLAB-ROUNDS: rounds 封顶 5（之前传 100 也照跑，只能靠 10 分钟整体超时兜底）
      models: finalModels, rounds: Math.min(5, Math.max(1, opts.rounds || autoRounds)),
      status: 'running', createdAt: Date.now(), updatedAt: Date.now(),
      transcript: [], chatId: opts.chatId,
      // 2027-01-01 EVOLVE-COLLAB: 业界对齐三项增强
      speakerSelection: opts.speakerSelection || 'fixed',
      assignedStances: (opts.assignStances && mode === 'debate' && finalModels.length >= 2)
        ? this.assignDebateStances(finalModels)
        : undefined,
    };
    // 2026-12-22 可观测：开跑即落一条 running 快照（进程若中途被杀，磁盘上仍有这次协作的起点）
    this.collabStatRunning++;
    this.ledgerCollab(session, 'running');
    if (this.onMetrics) {
      try { this.onMetrics('collab.start', { mode, models: String(finalModels.length) }); } catch { /* ignore */ }
    }
    // v2.8.x: onEvent 只挂到本会话。之前 `opts.onEvent || this.collabOnEvent` 会让 HTTP 路径的闭包覆盖全局回调，
    //   LLM 走 collab_task 工具触发时事件全部发到虚空
    if (opts.onEvent) this.collabListeners.set(id, opts.onEvent);
    this.collabSessions.set(id, session);
    this.runCollab(session, opts, finalModels).catch((err: any) => {
      if (session.status === 'running') {
        session.status = 'failed';
        session.error = err.message || '协作失败';
        session.updatedAt = Date.now();
        this.collabStatRunning = Math.max(0, this.collabStatRunning - 1);
        this.collabStatFailed++;
        this.ledgerCollab(session, 'failed');
        if (this.onMetrics) {
          try { this.onMetrics('collab.done', { mode: session.mode, status: 'failed' }, Date.now() - session.createdAt); } catch { }
        }
        this.emitCollabEvent(session, 'done');
      }
    });
    return id;
  }

  /** 2027-01-01 EVOLVE-AUTONOMY: 会话快照落盘（原子覆盖）。失败静默，绝不影响协作主流程。 */
  private checkpointCollab(session: CollabSession): void {
    saveCollabCheckpoint(session.id, {
      id: session.id, mode: session.mode, requestedMode: session.requestedMode,
      autoReason: session.autoReason, question: session.question, models: session.models,
      rounds: session.rounds, status: session.status, createdAt: session.createdAt,
      updatedAt: Date.now(), transcript: session.transcript, conclusion: session.conclusion,
      error: session.error, chatId: session.chatId, usage: session.usage,
      expectedSpeaks: session.expectedSpeaks, validSpeaks: session.validSpeaks,
      speakingModels: session.speakingModels, degradedModels: session.degradedModels,
      effectiveRounds: session.effectiveRounds, resumeCount: session.resumeCount, resumedAt: session.resumedAt,
    });
  }

  /**
   * 2027-01-01 EVOLVE-AUTONOMY: 断点续跑。
   * 会话中断（引擎重启/失败/取消）后，凭 id 从内存或磁盘检查点恢复 transcript，
   * 继续讨论直至产出最终结论——不再「重启即失忆、失败即作废」。
   * 非阻塞：立即返回 id，后台续跑，进度走原有 GET /api/subagents/collab/:id。
   */
  resumeCollab(id: string, opts?: { maxSpeakSeconds?: number; chatId?: string; parentId?: string; onEvent?: (evt: unknown) => void }): { id: string; resumed: boolean; alreadyRunning?: boolean; mode?: CollabMode; turnsSoFar?: number; error?: string } {
    const live = this.collabSessions.get(id);
    if (live && live.status === 'running') return { id, resumed: false, alreadyRunning: true, mode: live.mode, turnsSoFar: live.transcript.length };
    if (live && live.status === 'completed') return { id, resumed: false, error: '会话已完成，无需续跑', mode: live.mode, turnsSoFar: live.transcript.length };
    const snap = live ? null : loadCollabCheckpoint(id);
    if (!live && snap && snap.status === 'completed') return { id, resumed: false, error: '会话已完成，无需续跑', mode: snap.mode as CollabMode, turnsSoFar: Array.isArray(snap.transcript) ? snap.transcript.length : 0 };
    const base: CollabSession | null = live || (snap && snap.id === id && Array.isArray(snap.transcript) && Array.isArray(snap.models) ? (snap as unknown as CollabSession) : null);
    if (!base) return { id, resumed: false, error: `找不到会话 ${id}：内存与磁盘检查点均无记录` };
    const session: CollabSession = {
      ...base, status: 'running', error: undefined, updatedAt: Date.now(),
      resumeCount: (base.resumeCount || 0) + 1, resumedAt: Date.now(),
      ...(opts?.chatId ? { chatId: opts.chatId } : {}),
    };
    this.collabSessions.set(id, session);
    this.collabStatRunning++;
    this.ledgerCollab(session, 'running');
    if (opts?.onEvent) this.collabListeners.set(id, opts.onEvent);
    this.emitCollabEvent(session, 'resumed', { resumeCount: session.resumeCount });
    const models = session.models.length ? session.models : [this.aiModel];
    const runOpts: CollabOptions = { mode: session.mode, question: session.question, models, rounds: session.rounds, chatId: session.chatId, maxSpeakSeconds: opts?.maxSpeakSeconds, parentId: opts?.parentId };
    // 已有有效发言 → 续讨论+总结；一条有效发言都没有 → 视同全新重跑
    const hasValid = session.transcript.some((t) => !t.failed && !!t.content && !!t.content.trim());
    const runner = hasValid ? this.runCollabResume(session, runOpts, models) : this.runCollab(session, runOpts, models);
    runner.catch((err: unknown) => {
      if (session.status === 'running') {
        session.status = 'failed';
        session.error = (err instanceof Error && err.message) || '续跑失败';
        session.updatedAt = Date.now();
        this.collabStatRunning = Math.max(0, this.collabStatRunning - 1);
        this.collabStatFailed++;
        this.ledgerCollab(session, 'failed');
        this.emitCollabEvent(session, 'done');
      }
    });
    return { id, resumed: true, mode: session.mode, turnsSoFar: session.transcript.length };
  }

  /** 续跑主流程：全员基于已有记录补完 → 主持人整合出最终结论（各模式通用，不重跑已完成阶段） */
  private async runCollabResume(session: CollabSession, opts: CollabOptions, models: string[]): Promise<void> {
    const maxSpeakMs = Math.max(15, Math.min(opts.maxSpeakSeconds || 300, 1800)) * 1000;
    const overallMs = Math.min(30 * 1000 + (models.length + 2) * maxSpeakMs, parseInt(process.env.COLLAB_OVERALL_TIMEOUT_MIN || '60', 10) * 60 * 1000);
    const overall = new AbortController();
    const overallTimer = setTimeout(() => { try { overall.abort(); } catch { /* ignore */ } }, overallMs);
    if (overallTimer.unref) overallTimer.unref();
    this.collabControllers.set(session.id, overall);
    try {
      const q = session.question;
      const record = this.collabTranscriptText(session);
      const round = session.transcript.reduce((mx, t) => Math.max(mx, t.round), 0) + 1;
      await Promise.all(models.map(async (m) => {
        const p = `问题：${q}\n\n此前讨论记录（会话曾中断，现已恢复续跑）：\n${record}\n\n请基于已有记录继续完成你的部分：补充缺失内容、修正错误、推进结论，不要重复已有内容。`;
        await this.collabTurn(session, m, 'speak', round, p, maxSpeakMs, overall.signal);
      }));
      this.emitCollabEvent(session, 'round', { round });
      const host = this.collabLiveFirst(session, models);
      const c = await this.collabTurn(session, host, 'summary', round + 1, `问题：${q}\n\n完整讨论记录：\n${this.collabTranscriptText(session)}\n\n该会话曾中断后恢复。请整合全部讨论，输出最终完整结论。`, maxSpeakMs, overall.signal);
      session.conclusion = c || this.collabTranscriptText(session);
      this.collabLedger(session);
      session.status = 'completed';
      session.updatedAt = Date.now();
      this.collabStatRunning = Math.max(0, this.collabStatRunning - 1);
      this.collabStatCompleted++;
      this.ledgerCollab(session, 'completed');
      if (this.onMetrics) {
        try { this.onMetrics('collab.done', { mode: session.mode, status: 'completed' }, Date.now() - session.createdAt); } catch { /* ignore */ }
      }
      this.emitCollabEvent(session, 'done');
    } catch (err) {
      if (session.status === 'cancelled') {
        return;
      }
      session.status = 'failed';
      session.error = overall.signal.aborted ? '续跑整体超时' : ((err instanceof Error && err.message) || '续跑失败');
      this.collabStatRunning = Math.max(0, this.collabStatRunning - 1);
      this.collabStatFailed++;
      this.ledgerCollab(session, 'failed');
      session.updatedAt = Date.now();
      this.emitCollabEvent(session, 'done');
    } finally {
      clearTimeout(overallTimer);
      this.collabControllers.delete(session.id);
      this.collabListeners.delete(session.id);
      const tid = session.id;
      const t = setTimeout(() => { this.collabSessions.delete(tid); }, 30 * 60 * 1000);
      if (t.unref) t.unref();
    }
  }

  getCollab(id: string): CollabSession | undefined { return this.collabSessions.get(id); }

  listCollabs(limit = 20): CollabSession[] {
    return Array.from(this.collabSessions.values()).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  }

  killCollab(id: string): boolean {
    const s = this.collabSessions.get(id);
    if (!s || s.status !== 'running') return false;
    s.status = 'cancelled'; s.updatedAt = Date.now();
    // 2026-12-22 可观测：取消也落一条终态 + 计数
    this.collabStatRunning = Math.max(0, this.collabStatRunning - 1);
    this.collabStatCancelled++;
    this.ledgerCollab(s, 'cancelled');
    if (this.onMetrics) {
      try { this.onMetrics('collab.done', { mode: s.mode, status: 'cancelled' }, Date.now() - s.createdAt); } catch { /* ignore */ }
    }
    // v2.8.x: 真正中断——之前只改状态不 abort，后台流程照跑到底，最后还把 cancelled 覆盖成 completed
    try { this.collabControllers.get(id)?.abort(); } catch { /* ignore */ }
    this.emitCollabEvent(s, 'done');
    return true;
  }

  /**
   * 2026-12-22: 协作会话落盘（append-only JSONL）。
   * 终态记录带完整 transcript 摘要 + 每轮耗时/Tokens，供跨重启审计与成本核对。
   */
  private ledgerCollab(session: CollabSession, status: string): void {
    try {
      appendLedger('collab', {
        id: session.id,
        kind: 'collab',
        mode: session.mode,
        requestedMode: session.requestedMode,
        autoReason: session.autoReason,
        question: (session.question || '').slice(0, 500),
        models: session.models,
        rounds: session.rounds,
        status,
        chatId: session.chatId,
        conclusionPreview: session.conclusion ? session.conclusion.slice(0, 300) : undefined,
        error: session.error || undefined,
        turns: session.transcript.length,
        usage: session.usage || undefined,
        badCitations: session.transcript.reduce((n, t) => n + (t.citations?.bad?.length || 0), 0) || undefined,
        failedTurns: session.transcript.filter(t => t.failed).length,
        perModelTurns: session.transcript.reduce((acc: Record<string, number>, t) => {
          acc[t.model] = (acc[t.model] || 0) + 1; return acc;
        }, {}),
        durationMs: session.createdAt ? Date.now() - session.createdAt : undefined,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
      });
    } catch { /* ledger 失败绝不影响主流程 */ }
  }

  /** 2026-12-22: 可观测快照（给 /api/observability/subagents 用，不落盘） */
  stats(): Record<string, any> {
    return {
      subagents: {
        active: this.tasks.size,
        running: this.statRunning,
        spawned: this.statSpawned,
        completed: this.statCompleted,
        failed: this.statFailed,
      },
      collabs: {
        inMemory: this.collabSessions.size,
        running: this.collabStatRunning,
        completed: this.collabStatCompleted,
        failed: this.collabStatFailed,
        cancelled: this.collabStatCancelled,
      },
      agentMessages: this.agentMessages.size,
    };
  }

  private emitCollabEvent(session: CollabSession, type: string, extra?: any): void {
    const evt = Object.assign({
      type, sessionId: session.id, chatId: session.chatId,
      mode: session.mode, question: session.question,
      status: session.status, transcript: session.transcript,
      conclusion: session.conclusion, error: session.error,
    }, extra || {});
    // 2027-01-01 EVOLVE-AUTONOMY: turn/round/done/resumed 事件即检查点——磁盘快照供跨重启续跑
    if (type === 'turn' || type === 'round' || type === 'done' || type === 'resumed') this.checkpointCollab(session);
    try { this.collabOnEvent?.(evt); } catch { /* ignore */ }
    try { this.collabListeners.get(session.id)?.(evt); } catch { /* ignore */ }
  }

  private collabSystem(model: string): string {
    return `你是「${model}」模型驱动的专家智能体，正在参加多智能体协作讨论。请专业、简洁、有观点地回应，中文作答，不要重复提问。`;
  }

  private collabTranscriptText(session: CollabSession): string {
    return session.transcript.map(t => `[${t.round}轮/${t.model}] ${t.content}`).join('\n\n');
  }

  private collabLastOfModel(session: CollabSession, model: string): string {
    for (let i = session.transcript.length - 1; i >= 0; i--) {
      if (session.transcript[i].model === model) return session.transcript[i].content;
    }
    return '';
  }

  private buildJudgePrompt(q: string, items: { model: string; content: string }[] | CollabTurn[], kind: 'vote' | 'conclude'): string {
    const text = items.map(t => `${t.model}: ${t.content}`).join('\n\n');
    return kind === 'vote'
      ? `问题：${q}\n\n以下为各模型的观点：\n${text}\n\n请作为裁判：投票选出最优观点，说明理由，并给出最终结论。`
      : `问题：${q}\n\n辩论记录：\n${text}\n\n请作为裁判：梳理各方立场、指出最有说服力的论点，给出最终结论。`;
  }

  /** 并行独立发言（任一失败不影响整体） */
  private async collabSpeakAll(models: string[], question: string, round: number, maxSpeakMs: number, signal: AbortSignal, session: CollabSession, stanceHint?: (m: string) => string): Promise<{ model: string; content: string }[]> {
    // 2026-12-24 FIX-COLLAB-CIRCUIT: 账户级错误的模型后续轮次直接跳过（实测 minimax 429 欠费被空转 3 轮）
    const dead = this.collabDeadModels(session);
    const live = models.filter((m) => !dead.has(m));
    for (const m of models.filter((x) => dead.has(x))) {
      session.transcript.push({ round, model: m, role: 'speak', content: '(该模型账户级错误，后续轮次已跳过)', failed: true, skippedByCircuit: true, ts: Date.now() });
      this.emitCollabEvent(session, 'turn', { model: m, role: 'speak', round, content: '(该模型账户级错误，后续轮次已跳过)', failed: true, skipped: true });
    }
    if (live.length === 0) {
      this.emitCollabEvent(session, 'round', { round });
      return [];
    }
    const settled = await Promise.allSettled(live.map(async (m) => {
      let think = '';
      const stance = stanceHint ? stanceHint(m) : '';
      const c = await this.collabSpeak(m, this.collabSystem(m), `问题：${question}\n\n${stance ? `${stance}\n\n` : ''}请直接给出你的观点和理由。本轮是首轮独立发言，你看不到其他模型的观点，不要预设或反驳任何「对方」，只陈述你自己的立场和理由。`, maxSpeakMs, signal, (chunk) => {
        // v2.8.x: 协作发言的思考过程：累积到本轮 transcript，并实时推 think 事件
        think += chunk;
        this.emitCollabEvent(session, 'think', { model: m, role: 'speak', round, think: chunk });
      }, this.collabMaxTokens('speak'), (u) => this.addCollabUsage(session, m, u));
      return { model: m, content: c, reasoning: think };
    }));
    const out: { model: string; content: string }[] = [];
    settled.forEach((r, i) => {
      const m = live[i];
      if (r.status === 'fulfilled') {
        const v = r.value;
        out.push({ model: m, content: v.content });
        // 2026-12-24 FIX-COLLAB-EMPTY: 空正文（思考耗尽预算）按失败轮次记账，不再伪装成成功发言
        const _cit2 = this.verifyCollabCitations(v.content);
        session.transcript.push({ round, model: m, role: 'speak', content: v.content, reasoning: v.reasoning || undefined, ...(v.content ? {} : { failed: true }), ...(_cit2.total ? { citations: _cit2 } : {}), ts: Date.now() });
      } else {
        // 2026-12-24 FIX-COLLAB-CIRCUIT: 失败原因写进 transcript，供后续轮次识别账户级错误并熔断
        const _why = r.reason;
        const emsg = `(该模型发言失败/超时，已跳过: ${_why instanceof Error ? _why.message : _why})`;
        out.push({ model: m, content: emsg });
        session.transcript.push({ round, model: m, role: 'speak', content: emsg, failed: true, ts: Date.now() });
      }
    });
    session.updatedAt = Date.now();
    if (!signal.aborted) this.emitCollabEvent(session, 'round', { round });
    return out;
  }

  /**
   * 2026-12-24 FIX-COLLAB-TOKENS: 按角色给 token 预算（env 可调）。
   * 之前 speak 固定 2000：thinking 模型的 reasoning_content 也计入 max_tokens，
   * 实测 reasoning ~3600 字符就把 2000 预算吃光，正文一个字没写就 finish_reason=length
   * （7 条 speak 里 4 条 content 为空）；judge/summary 的 4000 也只是勉强够。
   * 2026-12-24 实测（3 模型 3 轮 debate）：speak=6000 时 v4-pro 第 2/3 轮 reasoning ~3600 字符
   * 就把预算吃光、正文为空（finish=length）；而 judge=8000 下 3859 字符 reasoning + 1754 字符正文
   * 能完整放下。speak 默认提到 8000 与 judge 对齐，env 仍可覆盖。
   */
  private collabMaxTokens(role: CollabTurn['role']): number {
    const envInt = (key: string, fallback: number): number => {
      const n = parseInt(process.env[key] || '', 10);
      return Number.isFinite(n) && n > 0 ? n : fallback;
    };
    return role === 'speak'
      ? envInt('COLLAB_SPEAK_MAX_TOKENS', 8000)
      : envInt('COLLAB_JUDGE_MAX_TOKENS', 8000);
  }

  /** 2026-12-24 FIX-COLLAB-LEDGER: 有效发言记账（失败轮次照样计入 expected，分母诚实） */
  private collabLedger(session: CollabSession): void {
    const valid = session.transcript.filter((t) => !t.failed && !!t.content && !!t.content.trim());
    session.expectedSpeaks = session.transcript.length;
    session.validSpeaks = valid.length;
    session.speakingModels = Array.from(new Set(valid.map((t) => t.model)));
    session.effectiveRounds = session.transcript.reduce((mx, t) => Math.max(mx, t.round), 0);
    session.degradedModels = session.models.filter((m) => !(session.speakingModels as string[]).includes(m));
  }

  /** 2026-12-24 FIX-COLLAB-CIRCUIT: 账户级错误（欠费/停用/鉴权/模型不存在）——本会话后续轮次不会恢复 */
  private collabIsAccountError(text: string): boolean {
    return /insufficient[_\s-]?balance|余额不足|欠费|quota|credit|suspended|unauthor|invalid[_\s-]?api[_\s-]?key|\b401\b|\b402\b|\b403\b|does not exist|model[_\s-]?not[_\s-]?found/i.test(
      text || ''
    );
  }

  /** 已熔断模型集合：从 transcript 反推，无需额外状态 */
  private collabDeadModels(session: CollabSession): Set<string> {
    const dead = new Set<string>();
    for (const t of session.transcript) {
      if (t.skippedByCircuit) dead.add(t.model);
      else if (t.failed && this.collabIsAccountError(t.content)) dead.add(t.model);
    }
    return dead;
  }

  /** 选第一个未熔断模型当裁判/主持/作者（原来钉死 models[0]，它欠费就等于整场没有裁判） */
  private collabLiveFirst(session: CollabSession, models: string[]): string {
    const dead = this.collabDeadModels(session);
    return models.find((m) => !dead.has(m)) || models[0];
  }

  /** 2027-01-01 EVOLVE-COLLAB-P2: 辩论分边。偶数位 pro、奇数位 con，避免全体观点趋同。 */
  private assignDebateStances(models: string[]): Record<string, 'pro' | 'con'> {
    const stances: Record<string, 'pro' | 'con'> = {};
    models.forEach((m, i) => { stances[m] = i % 2 === 0 ? 'pro' : 'con'; });
    return stances;
  }

  /** 2027-01-01 EVOLVE-COLLAB-P3: 解析发言末尾的发言权转移指令（@next:模型名 / 请XX来补充）。 */
  private parseHandoff(content: string, candidates: string[]): string | null {
    const text = content || '';
    const m = text.match(/@next\s*[:：]\s*([^\s，。；\n]+)/i) || text.match(/请\s*([^\s，。；\n]{1,32})\s*(?:来)?(?:补充|回答|继续|说说)/i);
    if (!m) return null;
    const name = m[1].trim();
    if (!name) return null;
    const hit = candidates.find((x) => x === name || x.includes(name) || name.includes(x));
    return hit || null;
  }

  /** 2027-01-01 EVOLVE-COLLAB: 最近一条有效（非失败非空）发言。 */
  private collabLastValid(session: CollabSession): CollabTurn | null {
    for (let i = session.transcript.length - 1; i >= 0; i--) {
      const t = session.transcript[i];
      if (!t.failed && t.content && t.content.trim()) return t;
    }
    return null;
  }

  /**
   * 2027-01-01 EVOLVE-COLLAB-P1: 主持人动态选人（AutoGen GroupChatManager 思想）。
   * 主持人读当前讨论记录，从候选中挑下一位最该发言的成员。失败/非法输出回退 null，由调用方兜底轮转。
   */
  private async pickNextSpeaker(session: CollabSession, question: string, candidates: string[], maxSpeakMs: number, signal: AbortSignal): Promise<string | null> {
    if (candidates.length <= 1) return candidates[0] || null;
    const host = this.collabLiveFirst(session, session.models);
    const text = this.collabTranscriptText(session);
    const prompt = `问题：${question}\n\n讨论记录：\n${text}\n\n候选成员：${candidates.join('、')}\n\n作为主持人，请判断下一位最适合发言的成员。只输出该成员的模型名，不要任何解释。`;
    try {
      const pick = await this.collabSpeak(host, this.collabSystem(host), prompt, maxSpeakMs, signal, undefined, 300, (u) => this.addCollabUsage(session, host, u));
      if (!pick || signal.aborted) return null;
      const name = pick.trim();
      const hit = candidates.find((x) => x === name || name.includes(x) || x.includes(name));
      return hit || null;
    } catch {
      return null;
    }
  }

  /** 2027-01-01 EVOLVE-COLLAB-P1/P3: 计算圆桌本轮发言顺序。handoff 插队 > 主持人动态选人 > 固定轮转兜底。 */
  private async collabRoundOrder(session: CollabSession, question: string, models: string[], maxSpeakMs: number, signal: AbortSignal, useModerator: boolean, useHandoff: boolean): Promise<string[]> {
    const dead = this.collabDeadModels(session);
    const pool = models.filter((m) => !dead.has(m));
    if (pool.length === 0) return [];
    const order: string[] = [];
    while (order.length < pool.length && !signal.aborted) {
      const rest = pool.filter((m) => !order.includes(m));
      if (rest.length === 0) break;
      let next: string | null = null;
      if (useHandoff) {
        const last = this.collabLastValid(session);
        if (last) next = this.parseHandoff(last.content, rest);
      }
      if (!next && useModerator) next = await this.pickNextSpeaker(session, question, rest, maxSpeakMs, signal);
      if (!next) next = rest[0];
      order.push(next);
    }
    return order;
  }

  /** 2026-12-26 FIX-COLLAB-LEDGER-USAGE: 按模型累计本会话 token 用量 */
  private addCollabUsage(session: CollabSession, model: string, u: CollabUsage): void {
    if (!u || (!u.promptTokens && !u.completionTokens && !u.totalTokens)) return;
    if (!session.usage) session.usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, byModel: {} };
    const s = session.usage;
    s.promptTokens += u.promptTokens;
    s.completionTokens += u.completionTokens;
    s.totalTokens += u.totalTokens;
    if (!s.byModel) s.byModel = {};
    const b = (s.byModel[model] ||= { promptTokens: 0, completionTokens: 0, totalTokens: 0 });
    b.promptTokens += u.promptTokens;
    b.completionTokens += u.completionTokens;
    b.totalTokens += u.totalTokens;
  }

  /**
   * 2026-12-26 FIX-COLLAB-EVIDENCE: 校验发言里的 file:line 引用是否真实存在。
   * 实测模型会编造路径（把 TypeScript 项目说成 collab/llm.py、collab/utils.py:88），
   * 不校验就会把假引用当成"有代码依据"写进结论。
   * 只做存在性检查，不校验行号越界（行号语义要解析源码，成本不划算）。
   * .js/.mjs/.cjs 会同时试 .ts 变体——本项目是 TS + ESM，源码里引用的是编译后的 .js 路径。
   */
  private verifyCollabCitations(content: string): { total: number; bad: string[] } {
    if (!content) return { total: 0, bad: [] };
    const re = /([A-Za-z0-9_@./\\-]+\.(?:ts|tsx|js|mjs|cjs|jsx|json|md|py|css|html|yml|yaml))(?::(\d+))?/g;
    const roots = [process.cwd(), nodePath.join(process.cwd(), 'src')];
    const bad: string[] = [];
    const seen = new Set<string>();
    let total = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      const raw = m[1].replace(/^[./\\]+/, '');
      if (!raw || seen.has(raw)) continue;
      seen.add(raw);
      total++;
      const cands = [raw];
      if (/\.(js|mjs|cjs)$/.test(raw)) cands.push(raw.replace(/\.(js|mjs|cjs)$/, '.ts'));
      const hit = cands.some((c) => roots.some((r) => {
        try { return nodeFs.existsSync(nodePath.join(r, c)); } catch { return false; }
      }));
      if (!hit) bad.push(m[2] ? `${raw}:${m[2]}` : raw);
    }
    return { total, bad };
  }

  /** 单次发言：独立 AbortController + 超时 abort，绝不卡死；空正文且 finish=length 时自动加倍预算重试 1 次 */
  private async collabSpeak(model: string, system: string, user: string, timeoutMs: number, signal?: AbortSignal, onThink?: (chunk: string) => void, maxTokens?: number, onUsage?: (u: CollabUsage) => void): Promise<string> {
    const baseBudget = maxTokens ?? this.collabMaxTokens('speak');
    // 2026-12-26 FIX-COLLAB-LEDGER-USAGE: 重试会打两次请求，用量必须累加后一次性上报
    const usageAcc: CollabUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const emitUsage = () => { if (onUsage) { try { onUsage(usageAcc); } catch { /* ignore */ } } };
    // 2026-12-24 FIX-COLLAB-REASONING-RETRY: 空正文 + finish_reason=length（思考吃光 max_tokens）时，
    //   自动把预算放大到 2x（上限 24000）重试 1 次。实测 minimax 系单轮 reasoning 上万字符，
    //   固定 8000 预算下正文必空，靠调大默认值治不了本，只能按实际耗尽信号动态加码。
    for (let attempt = 0; attempt < 2; attempt++) {
      const tokenBudget = attempt === 0 ? baseBudget : Math.min(baseBudget * 2, 24000);
      // 重试轮不重复广播思维流（前端已收到第 1 轮的 reasoning）
      const r = await this.collabSpeakOnce(model, system, user, timeoutMs, signal, attempt === 0 ? onThink : undefined, tokenBudget);
      usageAcc.promptTokens += r.usage.promptTokens;
      usageAcc.completionTokens += r.usage.completionTokens;
      usageAcc.totalTokens += r.usage.totalTokens;
      if (r.content && r.content.trim()) { emitUsage(); return r.content.trim(); }
      if (r.finish !== 'length' || attempt === 1) {
        console.warn(`[collab] 发言正文为空 model=${model} finish=${r.finish} —— 思考可能耗尽 max_tokens(${tokenBudget})，请调高 COLLAB_SPEAK_MAX_TOKENS/COLLAB_JUDGE_MAX_TOKENS`);
        emitUsage();
        return '';
      }
      console.warn(`[collab] 正文为空且 finish=length model=${model} —— 预算 ${tokenBudget} → ${Math.min(baseBudget * 2, 24000)} 重试一次`);
    }
    emitUsage();
    return '';
  }

  /** 单次底层请求（collabSpeak 的一次尝试）：独立 AbortController + 硬超时兜底，绝不卡死 */
  private async collabSpeakOnce(model: string, system: string, user: string, timeoutMs: number, signal: AbortSignal | undefined, onThink: ((chunk: string) => void) | undefined, tokenBudget: number): Promise<{ content: string; finish: string; usage: CollabUsage }> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => { try { ctrl.abort(); } catch { /* ignore */ } }, timeoutMs);
    if (timer.unref) timer.unref();
    const onOuterAbort = () => { try { ctrl.abort(); } catch { /* ignore */ } };
    if (signal) {
      if (signal.aborted) ctrl.abort();
      else signal.addEventListener('abort', onOuterAbort);
    }
    let hardTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      // 硬超时兜底：即使底层 client 不遵守 signal / 请求挂死，也保证 promise 一定 settle，
      // 避免 Promise.allSettled 永不 resolve 导致整个 collab 会话永久停留在 running。
      const hardTimeout = new Promise<never>((_, reject) => {
        hardTimer = setTimeout(
          () => reject(new Error(`collabSpeak hard-timeout after ${timeoutMs}ms (model=${model})`)),
          timeoutMs + 3000
        );
        if (hardTimer && (hardTimer as unknown as { unref?: unknown }).unref) (hardTimer as unknown as { unref: () => void }).unref();
      });
      const _collabRes = this.resolveCollabClient(model);
      // FIX-TIMEOUT: 改走流式层 —— 思考模型实时流式吐 reasoning，不再非流式黑盒等待；
      // per-request 超时覆盖 + 空闲看门狗；hardTimeout 保留作最终兜底
      const r = await Promise.race([
        streamChat({
          client: _collabRes.client,
          params: {
            model: _collabRes.model,
            messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
            temperature: 0.6,
            max_tokens: tokenBudget,
          },
          signal: ctrl.signal,
          hardTimeoutMs: timeoutMs,
          onThink,
        }),
        hardTimeout,
      ]);
      const _finish = r.finishReason || '';
      if (_finish === 'length') {
        console.warn(`[collab] 发言被 max_tokens(${tokenBudget}) 截断 model=${model} —— 结论可能不完整`);
      }
      // 2026-12-24 FIX-COLLAB-EMPTY: 空正文返回 ''（不再是占位符），由调用方标记 failed。
      // 2026-12-26 FIX-COLLAB-LEDGER-USAGE: 从响应里取 usage，供会话级成本归因
      const _u = r.usage;
      const usage: CollabUsage = {
        promptTokens: Number(_u?.prompt_tokens ?? 0) || 0,
        completionTokens: Number(_u?.completion_tokens ?? 0) || 0,
        totalTokens: Number(_u?.total_tokens ?? 0) || 0,
      };
      return { content: r.content || '', finish: _finish, usage };
    } finally {
      clearTimeout(timer);
      if (hardTimer) clearTimeout(hardTimer);
      if (signal) signal.removeEventListener('abort', onOuterAbort);
    }
  }

  /**
   * v2.8.x: 单次发言 + 落 transcript + 广播（think 流 / turn 事件）。
   * 所有非并行发言统一走这里——之前 judge / summary / pipeline / review / orchestrator 共 15 处直接调 collabSpeak，
   * 既不接思考过程也不推事件，前端只能等最终结果。
   * 失败不中断会话（记为 failed 轮次并返回 ''），除非是整体超时/取消（向上抛给外层收尾）。
   */
  private async collabTurn(session: CollabSession, model: string, role: CollabTurn['role'], round: number, user: string, maxSpeakMs: number, signal: AbortSignal, maxTokens?: number): Promise<string> {
    // 2026-12-24 FIX-COLLAB-TOKENS: 预算按角色取（speak 8000 / judge|summary 8000，env 可调）
    if (signal.aborted) throw new Error('collab aborted');
    const tokenBudget = maxTokens ?? this.collabMaxTokens(role);
    // 2026-12-24 FIX-COLLAB-CIRCUIT: 本会话已确认账户级错误的模型，后续轮次直接熔断跳过（不再空转烧超时）
    if (this.collabDeadModels(session).has(model)) {
      session.transcript.push({ round, model, role, content: '(该模型账户级错误，后续轮次已跳过)', failed: true, skippedByCircuit: true, ts: Date.now() });
      session.updatedAt = Date.now();
      this.emitCollabEvent(session, 'turn', { model, role, round, content: '(该模型账户级错误，后续轮次已跳过)', failed: true, skipped: true });
      return '';
    }
    let think = '';
    try {
      const content = await this.collabSpeak(model, this.collabSystem(model), user, maxSpeakMs, signal, (chunk) => {
        think += chunk;
        this.emitCollabEvent(session, 'think', { model, role, round, think: chunk });
      }, tokenBudget, (u) => this.addCollabUsage(session, model, u));
      // 2026-12-24 FIX-COLLAB-EMPTY: 空正文按失败轮次记账；每轮刷新 updatedAt 供存活探测
      if (signal.aborted) throw new Error('collab aborted');
      const _cit = this.verifyCollabCitations(content);
      session.transcript.push({ round, model, role, content, reasoning: think || undefined, ...(content ? {} : { failed: true }), ...(_cit.total ? { citations: _cit } : {}), ts: Date.now() });
      session.updatedAt = Date.now();
      this.emitCollabEvent(session, 'turn', { model, role, round, content });
      return content;
    } catch (err: any) {
      if (signal.aborted) throw err;
      const msg = `(该模型发言失败/超时，已跳过: ${err?.message || err})`;
      session.transcript.push({ round, model, role, content: msg, failed: true, ts: Date.now() });
      this.emitCollabEvent(session, 'turn', { model, role, round, content: msg, failed: true });
      return '';
    }
  }

  /** 协作主流程 */
  private async runCollab(session: CollabSession, opts: CollabOptions, models: string[]): Promise<void> {
    // FIX-TIMEOUT: 默认单发言超时 90s→300s、上限 300s→1800s（thinking 模型复杂任务需要更久）
    const maxSpeakMs = Math.max(15, Math.min(opts.maxSpeakSeconds || 300, 1800)) * 1000;
    const overallMs = Math.min(
      30 * 1000 + (opts.rounds || 1) * (models.length + 2) * maxSpeakMs,
      parseInt(process.env.COLLAB_OVERALL_TIMEOUT_MIN || '60', 10) * 60 * 1000
    );
    const overall = new AbortController();
    const overallTimer = setTimeout(() => { try { overall.abort(); } catch { /* ignore */ } }, overallMs);
    if (overallTimer.unref) overallTimer.unref();
    this.collabControllers.set(session.id, overall);

    try {
      const q = session.question;
      // ── 阶段1：独立发言 ──
      // 2026-12-24 FIX-COLLAB-STAGE1: 只有 voting/debate/roundtable 消费阶段1产物；
      //   pipeline/review/orchestrator 开头会各自重新生成（接力/初稿/拆解），阶段1 纯属浪费
      //   （实测 review 白跑一轮并行发言：多花 ~30s + 一倍 token，还把「2 模型 3 条发言」搞成疑案）。
      const needsFirst = session.mode === 'voting' || session.mode === 'debate' || session.mode === 'roundtable';
      // 2027-01-01 EVOLVE-COLLAB-P2: debate 分边——阶段1 就给每个模型注入 pro/con 立场
      const debateStanceHint = session.mode === 'debate' && session.assignedStances
        ? (m: string) => session.assignedStances?.[m] === 'pro'
          ? '你被分配为【正方/支持方】：请论证该问题应得到肯定/支持性的结论，给出你最强的论证。'
          : '你被分配为【反方/反对方】：请论证该问题应得到否定/质疑性的结论，给出你最强的论证。'
        : undefined;
      const first = needsFirst
        ? await this.collabSpeakAll(models, q, 1, maxSpeakMs, overall.signal, session, debateStanceHint)
        : ([] as { model: string; content: string }[]);

      // ── 阶段2：按模式交互 ──
      const mode = session.mode;
      if (mode === 'voting') {
        // 表决：独立作答 + 裁判投票
        const judgeModel = this.collabLiveFirst(session, models);
        const verdict = await this.collabTurn(session, judgeModel, 'judge', 2, this.buildJudgePrompt(q, first, 'vote'), maxSpeakMs, overall.signal);
        session.conclusion = verdict;
        this.emitCollabEvent(session, 'round', { round: 2 });
      } else if (mode === 'debate') {
        // 辩论：多轮互驳 + 裁判裁决
        let round = 2;
        for (let r = 1; r <= session.rounds && !overall.signal.aborted; r++) {
          await Promise.all(models.map(async (m) => {
            const mine = this.collabLastOfModel(session, m);
            const others = session.transcript.filter(t => t.model !== m).map(t => `${t.model}: ${t.content}`).join('\n\n');
            const p = `问题：${q}\n\n你的上一轮观点：\n${mine || '(无)'}\n\n其他模型的发言：\n${others || '(无)'}\n\n请反驳或修订你的观点，给出更严谨的结论。`;
            await this.collabTurn(session, m, 'speak', round, p, maxSpeakMs, overall.signal);
          }));
          this.emitCollabEvent(session, 'round', { round });
          round++;
        }
        const verdict = await this.collabTurn(session, this.collabLiveFirst(session, models), 'judge', round, this.buildJudgePrompt(q, session.transcript, 'conclude'), maxSpeakMs, overall.signal);
        session.conclusion = verdict;
      } else if (mode === 'roundtable') {
        // 圆桌：全员可见轮流发言 + 主持人总结
        // 2027-01-01 EVOLVE-COLLAB-P1/P3: 主持人动态选人 + 发言权转移（@next）
        const useModerator = session.speakerSelection === 'moderator';
        const useHandoff = opts.handoff === true;
        let round = 2;
        for (let r = 1; r <= session.rounds && !overall.signal.aborted; r++) {
          const order = await this.collabRoundOrder(session, q, models, maxSpeakMs, overall.signal, useModerator, useHandoff);
          for (const m of order) {
            if (overall.signal.aborted) break;
            const p = `问题：${q}\n\n目前讨论记录：\n${this.collabTranscriptText(session)}\n\n作为圆桌成员，请补充新观点或回应他人，不要重复已有内容。${useHandoff ? '\n\n如果你认为某位成员更适合补充某个角度，可在结尾写「@next:模型名」把发言权交给 TA。' : ''}`;
            await this.collabTurn(session, m, 'speak', round, p, maxSpeakMs, overall.signal);
            this.emitCollabEvent(session, 'round', { round, model: m });
          }
          round++;
        }
        const host = this.collabLiveFirst(session, models);
        const c = await this.collabTurn(session, host, 'summary', round, `问题：${q}\n\n圆桌讨论记录：\n${this.collabTranscriptText(session)}\n\n作为主持人，请总结讨论共识、分歧和最终建议。`, maxSpeakMs, overall.signal);
        session.conclusion = c;
      } else if (mode === 'pipeline') {
        // 流水线：串行接力，每步一个专家（某步失败则沿用上一步产出，不中断）
        let prev = '';
        for (let i = 0; i < models.length && !overall.signal.aborted; i++) {
          const m = models[i];
          const stageRole = i === 0 ? '负责初始产出' : (i === models.length - 1 ? '负责最终润色定稿' : '负责审改上一步产出');
          const p = prev ? `问题：${q}\n\n上一步产出：\n${prev}\n\n你${stageRole}，请输出加工后的完整结果。` : `问题：${q}\n\n你${stageRole}，请直接输出结果。`;
          const c = await this.collabTurn(session, m, 'speak', i + 1, p, maxSpeakMs, overall.signal);
          if (c) prev = c;
          this.emitCollabEvent(session, 'round', { round: i + 1, model: m });
        }
        session.conclusion = prev;
      } else if (mode === 'review') {
        // 评审：方案 → 评审意见 → 修订（迭代）。单模型时作者切换评审者视角自审一轮
        //   （原实现 reviewers 为空直接 break，评审模式退化成单次作答）
        const author = this.collabLiveFirst(session, models);
        const reviewers = models.slice(1);
        const draft = await this.collabTurn(session, author, 'speak', 1, `问题：${q}\n\n请先给出你的方案初稿。`, maxSpeakMs, overall.signal);
        let current = draft;
        for (let r = 1; r <= session.rounds && !overall.signal.aborted; r++) {
          const roundNo = r + 1;
          let reviewText: string;
          if (reviewers.length === 0) {
            reviewText = await this.collabTurn(session, author, 'judge', roundNo, `方案：\n${current}\n\n请切换到评审者视角：指出 1-3 个问题并给出改进建议。`, maxSpeakMs, overall.signal);
          } else {
            const reviews = await Promise.all(reviewers.map(async (m) => {
              const p = `方案：\n${current}\n\n请从专业角度评审：指出 1-3 个问题并给出改进建议。`;
              return { model: m, content: await this.collabTurn(session, m, 'judge', roundNo, p, maxSpeakMs, overall.signal) };
            }));
            reviewText = reviews.filter(rv => rv.content).map(rv => `${rv.model}: ${rv.content}`).join('\n\n');
          }
          const revised = await this.collabTurn(session, author, 'speak', roundNo, `方案：\n${current}\n\n评审意见：\n${reviewText || '(无)'}\n\n请根据评审意见修订方案，输出最终版。`, maxSpeakMs, overall.signal);
          if (revised) current = revised;
          this.emitCollabEvent(session, 'round', { round: roundNo });
        }
        session.conclusion = current;
      } else {
        // orchestrator 总裁：拆解 → 并行执行 → 汇总
        const boss = this.collabLiveFirst(session, models);
        const workers = models.slice(1);
        const plan = await this.collabTurn(session, boss, 'speak', 1, `问题：${q}\n\n你是负责人。请把任务拆解为 ${workers.length} 个子任务，每行一个，格式：1. 子任务描述。不要多余解释。`, maxSpeakMs, overall.signal);
        const tasks = plan.split(/\r?\n/).map((l: string) => l.replace(/^\s*\d+[.)、]\s*/, '').trim()).filter((l: string) => l.length > 0).slice(0, workers.length);
        const results = await Promise.all(workers.map(async (m, i) => {
          const t = tasks[i] || q;
          const c = await this.collabTurn(session, m, 'speak', 2, `子任务：${t}\n\n请完成并输出结果。`, maxSpeakMs, overall.signal);
          return { model: m, task: t, content: c || '(该模型发言失败/超时，已跳过)' };
        }));
        const summaryPrompt = `问题：${q}\n\n拆解计划：\n${plan}\n\n各子任务结果：\n${results.map(r => `${r.model}(${r.task}): ${r.content}`).join('\n\n')}\n\n请整合为最终完整结论。`;
        const final = await this.collabTurn(session, boss, 'summary', 3, summaryPrompt, maxSpeakMs, overall.signal);
        session.conclusion = final;
        this.emitCollabEvent(session, 'round', { round: 3 });
      }

      // 2026-12-24 FIX-COLLAB-LEDGER: 终态前落账（有效发言数 / 谁真的说过话 / 实际轮数）
      this.collabLedger(session);
      if (!session.conclusion) session.conclusion = this.collabTranscriptText(session);
      // 2026-12-24 FIX-COLLAB-EMPTY: 全部发言为空（思考耗尽 token 预算）时如实报 failed，
      //   不再把空内容包装成 completed —— 之前 review 会把空方案「自愈」成一份空白模板并宣布成功。
      const meaningful = session.transcript.some((t) => !t.failed && !!t.content && !!t.content.trim());
      if (!meaningful) {
        session.status = 'failed';
        session.error = '全部发言为空：思考可能耗尽 max_tokens 预算，请调高 COLLAB_SPEAK_MAX_TOKENS / COLLAB_JUDGE_MAX_TOKENS';
        session.updatedAt = Date.now();
        this.collabStatRunning = Math.max(0, this.collabStatRunning - 1);
        this.collabStatFailed++;
        this.ledgerCollab(session, 'failed');
        if (this.onMetrics) {
          try { this.onMetrics('collab.done', { mode: session.mode, status: 'failed' }, Date.now() - session.createdAt); } catch { /* ignore */ }
        }
        this.emitCollabEvent(session, 'done');
        return;
      }
      session.status = 'completed';
      session.updatedAt = Date.now();
      // 2026-12-22 可观测：终态落盘 + 计数（失败轮次也写进记录，便于定位是哪个模型挂了）
      this.collabStatRunning = Math.max(0, this.collabStatRunning - 1);
      this.collabStatCompleted++;
      this.ledgerCollab(session, 'completed');
      if (this.onMetrics) {
        try { this.onMetrics('collab.done', { mode: session.mode, status: 'completed' }, Date.now() - session.createdAt); } catch { /* ignore */ }
      }
      this.emitCollabEvent(session, 'done');
    } catch (err) {
      // 取消后 abort 抛错到这里：保留 cancelled 状态，不要覆盖成 failed
      if (session.status === 'cancelled') {
        return;
      }
      session.status = 'failed';
      session.error = overall.signal.aborted ? '协作整体超时' : ((err instanceof Error && err.message) || '协作失败');
      this.collabStatRunning = Math.max(0, this.collabStatRunning - 1);
      this.collabStatFailed++;
      this.ledgerCollab(session, 'failed');
      if (this.onMetrics) {
        try { this.onMetrics('collab.done', { mode: session.mode, status: 'failed' }, Date.now() - session.createdAt); } catch { /* ignore */ }
      }
      session.updatedAt = Date.now();
      this.emitCollabEvent(session, 'done');
    } finally {
      clearTimeout(overallTimer);
      this.collabControllers.delete(session.id);
      this.collabListeners.delete(session.id);
      // 30 分钟后清理会话，防止内存泄漏
      const tid = session.id;
      const t = setTimeout(() => { this.collabSessions.delete(tid); }, 30 * 60 * 1000);
      if (t.unref) t.unref();
    }
  }
}
