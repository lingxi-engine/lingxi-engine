/**
 * 群聊对话模式调度器
 * 
 * 六种模式：
 *   - free      自由模式（默认）：@触及 + autonomy 驱动
 *   - route     路由式：经理 AI 分析意图 → 自动 @ 专家 AI
 *   - debate    辩论式：N 个 AI 同时从不同立场论述 → 汇总
 *   - chain     链式：A → B → C 按序传递输出
 *   - roundtable 圆桌式：N 个 AI 轮流发言 N 轮
 *   - vote      投票式：N 个 AI 独立投票 → 统计结果
 *   - brainstorm 头脑风暴式：发散 → 收敛 → 主持人汇总行动项
 *
 * 另有 auto（自动模式）：不下发固定模式，每次收到话题时由 pickChatMode()
 * 按话题特征动态挑选上面 7 种之一来真正执行（见 dispatchByModeAuto）。
 */

import { getChatMode as dbGetChatMode, setChatMode as dbSetChatMode } from '../storage/db.js';
import { renderPrompt } from './chat-mode-templates.js';

/** 实际可执行的 7 种模式 */
export type ConcreteChatMode = 'free' | 'route' | 'debate' | 'chain' | 'roundtable' | 'vote' | 'brainstorm';
/** 用户可选的全部模式（含 auto） */
export type ChatMode = ConcreteChatMode | 'auto';

export interface ModeDispatchResult {
  /** 需要触发的回复列表 */
  responses: Array<{
    chatId: string;
    agentId: string;
    triggerMessage: { id: string; content: string; senderId: string };
    /** 自定义 prompt 注入（辩论/投票等场景） */
    customPrompt?: string;
    /** 延迟触发（ms），用于轮转/链式场景 */
    delayMs?: number;
    /** 链式阶段名 */
    stage?: string;
  }>;
  /** 是否需要后续轮次 */
  needsFollowUp?: boolean;
  /** 后续轮次要用到的上下文 */
  followUpContext?: any;
  /** 实际执行的模式（auto 解析后的结果；显式模式时等于入参） */
  resolvedMode?: ConcreteChatMode;
  /** auto 模式下的选择理由（前端提示用；显式模式为空） */
  autoReason?: string;
}

/**
 * 获取群聊当前的对话模式（持久化于 chats.chat_mode 列）
 */
export function getChatMode(chatId: string, _db?: any): ChatMode {
  return dbGetChatMode(chatId) as ChatMode;
}

/**
 * 设置群聊对话模式（持久化于 chats.chat_mode 列）
 */
export function setChatMode(chatId: string, mode: ChatMode, _db?: any): boolean {
  return dbSetChatMode(chatId, mode);
}

// ─── auto 模式：按话题自动选模式 ──────────────────
/**
 * 按话题特征 + 可用 AI 数量挑选最合适的协作模式。
 * 纯规则、零模型调用、可预期、无延迟（与 subagent 的 pickCollabMode 同思路）。
 *
 * 优先级：争议/对比 → 择优/投票 → 头脑风暴 → 链式产出 → 复杂拆解 → 普通问答。
 * 可用 AI 数 < 2 时，多角色模式（辩论/圆桌/投票/头脑风暴/链式）都没有意义，
 * 直接退化为 free（那一个 AI 正常回答）。
 */
export function pickChatMode(
  content: string,
  agentCount: number
): { mode: ConcreteChatMode; reason: string } {
  const q = String(content || '').toLowerCase();
  const has = (words: string[]) => words.some((w) => q.includes(w));
  if (agentCount < 2) return { mode: 'free', reason: '只有 1 个 AI，无需多角色协作 → 自由模式' };

  if (has(['辩论', '争议', '哪个更好', '谁更好', '优缺点', '利弊', '该不该', '要不要', '是否应该', '对比', '比较', ' vs ', 'versus', 'debate', 'pros and cons', 'should i', 'should we']))
    return { mode: 'debate', reason: '对比/争议类话题 → 辩论（多方立场 + 汇总）' };

  if (has(['投票', '选哪个', '选一个', '选最好的', '哪个方案', '最佳方案', '最优', '表决', '赞同哪个', '支持哪个', 'vote', 'which one', 'pick one', 'best option']))
    return { mode: 'vote', reason: '择优/抉择类话题 → 投票（独立投票 + 开票）' };

  if (has(['头脑风暴', '创意', '点子', '想法', '新思路', '发散', '灵感', 'brainstorm', 'ideas', 'ideate', 'creative']))
    return { mode: 'brainstorm', reason: '创意发散类话题 → 头脑风暴（发散 → 收敛 → 汇总）' };

  if (has(['帮我写', '写一个', '写一段', '写一篇', '润色', '改写', '翻译', '总结', '提炼', '起草', '文案', '稿子', 'write', 'draft', 'rewrite', 'translate', 'summarize', 'polish']))
    return { mode: 'chain', reason: '产出/加工类任务 → 链式（分析 → 执行 → 审查 → 优化）' };

  if (has(['讨论', '怎么看', '看法', '观点', '意见', '聊聊', 'roundtable', 'discuss', 'opinion', 'thoughts']))
    return { mode: 'roundtable', reason: '开放讨论类话题 → 圆桌（多轮轮流发言 + 总结）' };

  if (has(['分步', '步骤', '计划', '方案设计', '调研', '研究', '复杂', '怎么实现', '如何搭建', 'plan', 'step by step', 'research', 'roadmap', 'architecture'])
      || q.length > 120)
    return { mode: 'route', reason: '复杂/需要分工的问题 → 路由（经理分派给最合适的 AI）' };

  return { mode: 'free', reason: '普通问答 → 自由模式（@ 谁谁答）' };
}

/**
 * 核心调度入口：根据聊天模式决定哪些 AI 应该回复，以及怎么回复
 *
 * 传入 'auto' 时先用 pickChatMode() 解析成具体模式再调度；
 * 解析结果随返回值带出（resolvedMode），调用方可广播给前端提示。
 */
export async function dispatchByMode(
  chatId: string,
  mode: ChatMode,
  senderId: string,
  senderType: 'user' | 'agent',
  content: string,
  agentsInChat: any[],
  agentManager: any,
  db: any,
  aiHub?: any
): Promise<ModeDispatchResult> {
  let resolvedMode: ConcreteChatMode;
  let autoReason: string | undefined;
  if (mode === 'auto') {
    const picked = pickChatMode(content, (agentsInChat || []).length);
    resolvedMode = picked.mode;
    autoReason = picked.reason;
    console.log(`[ChatModes] auto → ${resolvedMode}（${picked.reason}）`);
  } else {
    resolvedMode = mode as ConcreteChatMode;
  }
  const withMeta = (r: ModeDispatchResult): ModeDispatchResult => ({ ...r, resolvedMode, autoReason });
  switch (resolvedMode) {
    case 'free':
      return withMeta(dispatchFree(chatId, senderId, senderType, content, agentsInChat, agentManager));
    case 'route':
      return withMeta(await dispatchRoute(chatId, senderId, content, agentsInChat, agentManager, db, aiHub));
    case 'debate':
      return withMeta(dispatchDebate(chatId, senderId, content, agentsInChat));
    case 'chain':
      return withMeta(dispatchChain(chatId, senderId, content, agentsInChat, db));
    case 'roundtable':
      return withMeta(dispatchRoundtable(chatId, senderId, content, agentsInChat, db));
    case 'brainstorm':
      return withMeta(dispatchBrainstorm(chatId, senderId, content, agentsInChat));
    case 'vote':
      return withMeta(dispatchVote(chatId, senderId, content, agentsInChat));
    default:
      return withMeta(dispatchFree(chatId, senderId, senderType, content, agentsInChat, agentManager));
  }
}

// ─── 自由模式 ───────────────────────────────────────
function dispatchFree(
  _chatId: string, senderId: string, senderType: 'user' | 'agent',
  content: string, agents: any[], _agentManager: any
): ModeDispatchResult {
  const responses: ModeDispatchResult['responses'] = [];
  for (const agent of agents) {
    if (senderType === 'agent' && senderId === agent.id) continue;
    if (shouldAgentRespond(agent, content, senderType)) {
      responses.push({
        chatId: _chatId,
        agentId: agent.id,
        triggerMessage: { id: 'msg-free', content, senderId },
      });
    }
  }
  // v1.9.5 兜底：用户消息没有任何 Agent 响应时，强制让第一个 Agent 回复（避免"发了消息没反应"）
  if (senderType === 'user' && responses.length === 0 && agents.length > 0) {
    const fallback = agents.find((a: any) => a.autonomy !== 'passive') || agents[0];
    responses.push({
      chatId: _chatId,
      agentId: fallback.id,
      triggerMessage: { id: 'msg-free-fallback', content, senderId },
    });
    console.log(`[ChatModes] free 模式兜底：强制分派给 ${fallback.displayName || fallback.id}`);
  }
  return { responses };
}

function shouldAgentRespond(agent: any, content: string, senderType: 'user' | 'agent'): boolean {
  const mentioned = content.includes(`@${agent.displayName}`) || content.includes(`@${agent.id}`);
  if (mentioned) return true;
  switch (agent.autonomy) {
    case 'passive': return false;
    case 'semi': return senderType === 'user';
    case 'full': return true;
    default: return false;
  }
}

// ─── 路由式 ─────────────────────────────────────────
// 找一个"经理"AI 分析意图，由其决定该 @ 谁
async function dispatchRoute(
  chatId: string, senderId: string, content: string,
  agents: any[], _agentManager: any, db: any, aiHub?: any
): Promise<ModeDispatchResult> {
  const routerAgent = agents.find((a: any) => 
    a.displayName?.toLowerCase().includes('路由') || 
    a.displayName?.toLowerCase().includes('router') ||
    a.personality?.toLowerCase().includes('router')
  ) || agents.find((a: any) => a.autonomy === 'full') || agents[0];

  if (!routerAgent) return { responses: [] };

  const otherAgents = agents.filter((a: any) => a.id !== routerAgent.id);
  
  // P0-2 修复：真正调用 AI 做路由分析，而非假装路由
  if (aiHub && otherAgents.length > 0) {
    try {
      const agentNames = otherAgents.map(a => a.displayName).join(', ');
      
      // 使用模板系统渲染路由分析 prompt
      const { prompt: routePrompt, forceJson } = renderPrompt('route', 'analyze', {
        chatId,
        content,
        senderId,
        agentNames,
      });
      
      const clientResult = aiHub.getClient(aiHub.getDefaultModel?.() || '');
      if (clientResult) {
        const resp = await clientResult.client.chat.completions.create({
          model: clientResult.resolvedModel,
          messages: [{ role: 'user', content: routePrompt }],
          temperature: 0.1,
          max_tokens: 200,
          ...(forceJson ? { response_format: { type: 'json_object' } } : {}),
        });
        const routeResult = (resp.choices[0]?.message?.content || '').trim();
        console.log(`[ChatModes] 路由分析结果: ${routeResult}`);
        
        let selectedNames: string[] = [];
        if (forceJson) {
          try {
            const parsed = JSON.parse(routeResult);
            selectedNames = parsed.selectedAgents || [];
          } catch {
            // JSON 解析失败，回退到文本解析
            selectedNames = routeResult
              .split(/[,，、\s]+/)
              .map((s: any) => s.replace(/^@/, '').trim())
              .filter(Boolean);
          }
        } else {
          selectedNames = routeResult
            .split(/[,，、\s]+/)
            .map((s: any) => s.replace(/^@/, '').trim())
            .filter(Boolean);
        }
        
        // 匹配被选中的 Agent
        const selectedAgents = otherAgents.filter(a => 
          selectedNames.some((name: string) => 
            a.displayName === name || a.id === name || 
            a.displayName?.includes(name) || name.includes(a.displayName)
          )
        );
        
        if (selectedAgents.length > 0) {
          // 只触发被选中的 Agent
          const responses: ModeDispatchResult['responses'] = selectedAgents.map((agent, i) => ({
            chatId,
            agentId: agent.id,
            triggerMessage: { id: `route-${Date.now()}`, content, senderId },
            delayMs: i * 1500,
          }));
          return { responses };
        }
        // AI 回复 none 或无法匹配 → fallback 到 routerAgent + all full
      }
    } catch (err: any) {
      console.warn('[ChatModes] 路由 AI 分析失败，fallback:', err.message);
    }
  }

  // Fallback：路由 Agent 先回复 + 所有 full 模式 Agent 延迟触发
  const responses: ModeDispatchResult['responses'] = [];
  
  // 使用模板渲染 fallback prompt
  const { prompt: fallbackPrompt } = renderPrompt('route', 'fallback', {
    chatId,
    content,
    senderId,
    agentNames: otherAgents.map(a => a.displayName).join('、'),
  });
  
  responses.push({
    chatId,
    agentId: routerAgent.id,
    triggerMessage: { id: `route-${Date.now()}`, content, senderId },
    customPrompt: fallbackPrompt,
  });

  for (const agent of otherAgents) {
    if (agent.autonomy === 'full') {
      responses.push({
        chatId,
        agentId: agent.id,
        triggerMessage: { id: `route-${Date.now()}`, content, senderId },
        delayMs: 2000,
      });
    }
  }

  return { responses };
}

// ─── 辩论式 ─────────────────────────────────────────
function dispatchDebate(
  chatId: string, senderId: string, content: string,
  agents: any[]
): ModeDispatchResult {
  // 所有 AI 从不同立场回答
  const participants = agents.filter((a: any) => a.autonomy !== 'passive');
  if (participants.length < 2) {
    // 不够人辩论，fallback 到 free
    return dispatchFree(chatId, senderId, 'user', content, agents, null as any);
  }

  const debateTopics = ['支持方', '反对方', '中立分析方', '批判性思维方'];
  const responses: ModeDispatchResult['responses'] = [];

  for (let i = 0; i < Math.min(participants.length, debateTopics.length); i++) {
    const agent = participants[i];
    const stance = debateTopics[i];
    
    // 使用模板系统渲染辩论立场 prompt
    const { prompt: stancePrompt } = renderPrompt('debate', 'stance', {
      chatId,
      content,
      senderId,
      stance,
    });
    
    responses.push({
      chatId,
      agentId: agent.id,
      triggerMessage: { id: `debate-${Date.now()}`, content, senderId },
      customPrompt: stancePrompt,
      stage: stance,
    });
  }

  return { 
    responses, 
    needsFollowUp: true, 
    followUpContext: { type: 'debate', topic: content } 
  };
}

// ─── 链式 ───────────────────────────────────────────
function dispatchChain(
  chatId: string, senderId: string, content: string,
  agents: any[], _db: any
): ModeDispatchResult {
  // 按加入顺序串行：上一个输出是下一个输入
  const activeAgents = agents.filter((a: any) => a.autonomy !== 'passive');
  if (activeAgents.length < 2) {
    return dispatchFree(chatId, senderId, 'user', content, agents, null as any);
  }

  const responses: ModeDispatchResult['responses'] = [];
  const chainStages = ['分析', '执行', '审查', '优化'];

  for (let i = 0; i < Math.min(activeAgents.length, chainStages.length); i++) {
    const agent = activeAgents[i];
    const stage = chainStages[i];
    const isFirst = i === 0;
    const prevName = i > 0 ? activeAgents[i - 1].displayName : '用户';

    responses.push({
      chatId,
      agentId: agent.id,
      triggerMessage: { id: `chain-${Date.now()}`, content, senderId },
      customPrompt: isFirst
        ? `【链式协作 - 第 ${i + 1} 步：${stage}】

任务：${content}

你是链式协作的第一步（${stage}）。请完成你的任务并输出结果，你的输出将交给下一步的 AI 继续处理。`
        : `【链式协作 - 第 ${i + 1} 步：${stage}】

原始任务：${content}
上一环节（${prevName}）的产出请见上方消息。

你是${stage}环节，请基于上一步的结果继续推进任务。如有不满意的部分请标注出来。`,
      delayMs: isFirst ? 0 : 3000 + i * 2000,
      stage,
    });
  }

  // P1-3: 链式串行由 ws-handler.ts 的 runResponses(sequential=true) 保证
  // 上一步落库后下一步才开始读，不再依赖固定延迟
  return { responses, followUpContext: { type: 'chain', step: 0 } };
}

// ─── 圆桌式 ─────────────────────────────────────────
function dispatchRoundtable(
  chatId: string, senderId: string, content: string,
  agents: any[], _db: any
): ModeDispatchResult {
  const activeAgents = agents.filter((a: any) => a.autonomy !== 'passive');
  if (activeAgents.length < 2) {
    return dispatchFree(chatId, senderId, 'user', content, agents, null as any);
  }

  // B8: 轮次可配置 — ROUNDTABLE_MAX_ROUNDS 环境变量（默认 3 不变，绝对上限 12 防失控）
  const configuredRounds = Number(process.env.ROUNDTABLE_MAX_ROUNDS);
  const maxRounds = Number.isFinite(configuredRounds) && configuredRounds >= 1 ? Math.min(Math.floor(configuredRounds), 12) : 3;
  const responses: ModeDispatchResult['responses'] = [];

  // 第一轮：大家依次发言
  for (let i = 0; i < activeAgents.length; i++) {
    const agent = activeAgents[i];
    responses.push({
      chatId,
      agentId: agent.id,
      triggerMessage: { id: `round-${Date.now()}`, content, senderId },
      customPrompt: `【圆桌讨论 - 第 1 轮 / 共 ${maxRounds} 轮】

议题：${content}

你是参与者之一。请发表你的看法：
1. 对这个问题的理解
2. 你的建议或方案
3. 对其他成员可能的质疑点

稍后其他成员会回复你。保持开放态度。`,
      delayMs: i * 3000,
      stage: `第1轮`,
    });
  }

  return { responses, needsFollowUp: true, followUpContext: { type: 'roundtable', round: 1, maxRounds } };
}

// ─── 投票式 ─────────────────────────────────────────
/**
 * 从话题文本里抽取投票选项。找不到时回退 ['方案A','方案B']（既有行为）。
 * 支持：显式前缀（选项/方案/备选：a,b,c）、A or B / A 还是 B、编号列表 1. A 2. B
 */
export function extractVoteOptions(content: string): string[] {
  const text = String(content || '');

  // 1) 显式前缀：选项：A,B,C / 方案: A、B / 备选：...
  const labelled = text.match(/[选项方案备选][：:]\s*(.+)/);
  if (labelled) {
    const parts = labelled[1]
      .split(/[,，、\n；;]/)
      .map((s) => s.replace(/^[-•*\d.、)\s]+/, '').trim())
      .filter(Boolean);
    if (parts.length >= 2) return parts.slice(0, 8);
  }

  // 2) 「A 还是 B」/「A or B」/「A vs B」
  const alt = text.match(/([^，。？！?,\s]{1,20}?)\s*(?:还是|或者|\bor\b|\bvs\.?\b|\bversus\b)\s*([^，。？！?,\s]{1,20})/i);
  if (alt) {
    const a = alt[1].trim(), b = alt[2].trim();
    if (a && b && a.length <= 20 && b.length <= 20 && a !== b) return [a, b];
  }

  // 3) 编号列表：1. A 2. B 3. C
  const numbered = text.match(/(?:^|\n)\s*[1-9][.、)）]\s*([^\n]+)/g);
  if (numbered && numbered.length >= 2) {
    const parts = numbered.map((s) => s.replace(/^\s*[1-9][.、)）]\s*/, '').trim()).filter(Boolean);
    if (parts.length >= 2) return parts.slice(0, 8);
  }

  return ['方案A', '方案B'];
}

function dispatchVote(
  chatId: string, senderId: string, content: string,
  agents: any[]
): ModeDispatchResult {
  const activeAgents = agents.filter((a: any) => a.autonomy !== 'passive');
  if (activeAgents.length < 2) {
    return dispatchFree(chatId, senderId, 'user', content, agents, null as any);
  }

  // 尝试从消息中提取选项：支持「选项：A,B,C」「方案：…」「A or B」「A 还是 B」「1. A 2. B」
  const options = extractVoteOptions(content);

  const responses: ModeDispatchResult['responses'] = [];
    for (const agent of activeAgents) {
      // 使用模板系统渲染投票 prompt
      const { prompt: votePrompt } = renderPrompt('vote', 'vote', {
        chatId,
        content,
        senderId,
        options,
      });
    
      responses.push({
        chatId,
        agentId: agent.id,
        triggerMessage: { id: `vote-${Date.now()}`, content, senderId },
        customPrompt: votePrompt,
      });
    }

    return { responses, needsFollowUp: true, followUpContext: { type: 'vote', options } };
  }

/**
 * 处理辩论的后续轮次（收集各方观点后汇总）
 */
export function dispatchDebateSummary(
  chatId: string, responses: any[], agents: any[]
): ModeDispatchResult | null {
  if (responses.length === 0) return null;
  
  const allReplies = responses.map((r: any) => `${r.agentName || '某AI'} 的观点：${r.content}`).join('\n\n');
  const firstAgent = agents[0];
  if (!firstAgent) return null;

  // 使用模板系统渲染辩论总结 prompt
  const { prompt: summaryPrompt } = renderPrompt('debate', 'summary', {
    chatId,
    content: allReplies,
    senderId: 'system',
    allReplies,
  });

  return {
    responses: [{
      chatId,
      agentId: firstAgent.id,
      triggerMessage: { id: 'debate-summary', content: allReplies, senderId: 'system' },
      customPrompt: summaryPrompt,
      stage: '总结',
    }],
  };
}

/**
 * 处理圆桌的后续轮次
 *
 * @param prevRound 上一轮各位成员的发言（由 ws-handler 传进来，拼进 prompt 让本轮有上下文）
 */
export function dispatchRoundtableNext(
  chatId: string, agents: any[], round: number, maxRounds: number, prevRound?: any[]
): ModeDispatchResult | null {
  if (round >= maxRounds) {
    // 最后一轮结束 → 总结
    const firstAgent = agents[0];
    if (!firstAgent) return null;

    // 把各方发言汇总给主持人，避免"总结 = 复述第一条"
    const allReplies = (prevRound || [])
      .map((r: any) => `【${r.agentName || '某AI'}】\n${r.content || ''}`)
      .join('\n\n');

    // 使用模板系统渲染圆桌总结 prompt
    const { prompt: summaryPrompt } = renderPrompt('roundtable', 'summary', {
      chatId,
      content: `圆桌讨论第 ${round} 轮结束` + (allReplies ? `\n\n以下是各位成员各轮发言：\n${allReplies}` : ''),
      senderId: 'system',
      allReplies,
    });

    return {
      responses: [{
        chatId,
        agentId: firstAgent.id,
        triggerMessage: { id: 'round-summary', content: `圆桌讨论第 ${round} 轮结束`, senderId: 'system' },
        customPrompt: summaryPrompt,
        stage: '总结发言',
      }],
    };
  }

  // 上一轮发言摘要（给本轮成员看他们上一轮说过什么、别人说了什么）
  const prevSummary = (prevRound || [])
    .map((r: any) => `【${r.agentName || '某AI'}】\n${(r.content || '').slice(0, 1200)}`)
    .join('\n\n');

  const responses: ModeDispatchResult['responses'] = [];
  for (let i = 0; i < agents.length; i++) {
    // 使用模板系统渲染圆桌轮次 prompt
    const { prompt: roundPrompt } = renderPrompt('roundtable', 'round', {
      chatId,
      content: prevSummary ? `（上一轮发言见下）\n${prevSummary}` : '',
      senderId: 'system',
      round: round + 1,
      maxRounds,
    });

    responses.push({
      chatId,
      agentId: agents[i].id,
      triggerMessage: { id: `round-next-${round}`, content: '', senderId: 'system' },
      customPrompt: roundPrompt,
      delayMs: i * 3000,
      stage: `第${round + 1}轮`,
    });
  }

  return { responses, needsFollowUp: true, followUpContext: { type: 'roundtable', round: round + 1, maxRounds } };
}

/**
 * 处理投票的后续轮次（收集各 AI 投票后开票统计）
 */
export function dispatchVoteSummary(
  chatId: string,
  responses: any[],
  agents: any[],
  options: string[]
): ModeDispatchResult | null {
  if (responses.length === 0) return null;

  const allVotes = responses.map((r: any) => `${r.agentName || '某AI'}：${r.content}`).join('\n\n');
  const firstAgent = agents[0];
  if (!firstAgent) return null;

  // 使用模板系统渲染投票开票 prompt
  const { prompt: summaryPrompt } = renderPrompt('vote', 'summary', {
    chatId,
    content: allVotes,
    senderId: 'system',
    allVotes,
    options,
  });

  return {
    responses: [{
      chatId,
      agentId: firstAgent.id,
      triggerMessage: { id: 'vote-summary', content: allVotes, senderId: 'system' },
      customPrompt: summaryPrompt,
      stage: '开票',
    }],
  };
}
// ─── 头脑风暴式 ─────────────────────────────────────
/**
 * 头脑风暴调度：三阶段
 *   1. 发散：每个 AI 独立给出 3-5 个点子（禁止批评/评价）
 *   2. 收敛：每个 AI 从已有点子中挑最有潜力的补全落地
 *   3. 汇总：主持人去重排序，输出行动项
 */
function dispatchBrainstorm(
  chatId: string, senderId: string, content: string,
  agents: any[]
): ModeDispatchResult {
  const activeAgents = agents.filter((a: any) => a.autonomy !== 'passive');
  if (activeAgents.length < 2) {
    return dispatchFree(chatId, senderId, 'user', content, agents, null as any);
  }

  const responses: ModeDispatchResult['responses'] = [];
  for (let i = 0; i < activeAgents.length; i++) {
    const agent = activeAgents[i];
    
    // 使用模板系统渲染头脑风暴发散 prompt
    const { prompt: divergePrompt } = renderPrompt('brainstorm', 'diverge', {
      chatId,
      content,
      senderId,
    });
    
    responses.push({
      chatId,
      agentId: agent.id,
      triggerMessage: { id: `brainstorm-${Date.now()}`, content, senderId },
      customPrompt: divergePrompt,
      delayMs: i * 2500,
      stage: '发散',
    });
  }

  return {
    responses,
    needsFollowUp: true,
    followUpContext: { type: 'brainstorm', phase: 'converge', topic: content },
  };
}

/**
 * 头脑风暴后续轮次：
 *   phase 'converge' → 收敛：每个 AI 从上方点子中挑 1-2 个最有潜力的补全
 *   phase 'summary'  → 汇总：主持人去重排序，输出行动项
 */
export function dispatchBrainstormNext(
  chatId: string,
  agents: any[],
  collected: any[],
  phase: 'converge' | 'summary',
  topic: string
): ModeDispatchResult | null {
  const activeAgents = agents.filter((a: any) => a.autonomy !== 'passive');
  if (activeAgents.length === 0) return null;

  if (phase === 'summary') {
    const host = activeAgents[0];
    const allIdeas = collected
      .map((r: any) => `【${r.agentName || '某AI'}】\n${r.content}`)
      .join('\n\n');

    // 使用模板系统渲染头脑风暴汇总 prompt
    const { prompt: summaryPrompt } = renderPrompt('brainstorm', 'summary', {
      chatId,
      content: allIdeas,
      senderId: 'system',
      topic,
      allIdeas,
    });

    return {
      responses: [{
        chatId,
        agentId: host.id,
        triggerMessage: { id: 'brainstorm-summary', content: allIdeas, senderId: 'system' },
        customPrompt: summaryPrompt,
        stage: '汇总',
      }],
    };
  }

  // phase === 'converge'
  const responses: ModeDispatchResult['responses'] = [];
  for (let i = 0; i < activeAgents.length; i++) {
    const agent = activeAgents[i];
    
    // 使用模板系统渲染头脑风暴收敛 prompt
    const { prompt: convergePrompt } = renderPrompt('brainstorm', 'converge', {
      chatId,
      content: topic,
      senderId: 'system',
      topic,
    });

    responses.push({
      chatId,
      agentId: agent.id,
      triggerMessage: { id: `brainstorm-converge-${Date.now()}`, content: topic, senderId: 'system' },
      customPrompt: convergePrompt,
      delayMs: i * 2500,
      stage: '收敛',
    });
  }

  return {
    responses,
    needsFollowUp: true,
    followUpContext: { type: 'brainstorm', phase: 'summary', topic },
  };
}

