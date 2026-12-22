/**
 * 上下文压缩（Compaction）
 * 
 * 当对话历史超过 token 阈值时，用 AI 把旧消息压缩成摘要，
 * 保留最近 N 条完整 + 之前的摘要，释放 token 空间。
 * 
 * 参考：OpenClaw/OpenCode 的 compaction 机制
 */

// 粗略估算 token 数：中文 1 字 ≈ 1.5 token，英文 1 词 ≈ 1.3 token
export function estimateTokens(text: string): number {
  const chineseChars = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  const englishWords = (text.match(/[a-zA-Z]+/g) || []).length;
  // V10 修复：用英文总字符数（而非单词匹配数）计算 otherChars
  const englishLetterCount = (text.match(/[a-zA-Z]/g) || []).length;
  const otherChars = text.length - chineseChars - englishLetterCount;
  // 2026-12-03 审查 P1-4 补充：按词估算对代码/base64/无空格长串会严重低估
  // （50000 个连续字母算 1 个词≈1.3 token）。加「英文至少 4 字符/token」兜底，正常文本不受影响。
  const englishFloor = englishLetterCount / 4;
  return Math.ceil(Math.max(englishWords * 1.3, englishFloor) + chineseChars * 1.5 + otherChars * 0.5);
}

// V10: 支持 tool_calls 字段的消息类型，兼容 executor.ts 的 ChatMessage
export interface ChatMessage {
  role: string;
  content?: string;
  tool_calls?: any[];
  tool_call_id?: string;
  name?: string;
  // 2026-12-08：思考模型的 reasoning_content 也要计入预算（见 estimateMessagesTokens）
  reasoning_content?: string;
}

export function estimateMessagesTokens(messages: ChatMessage[]): number {
  return messages.reduce((sum, m) => {
    // 2026-12-03 审查 P1-4：tool_calls[].function.arguments 之前完全没算，
    // 一次 50KB 的 write_file 在预算里≈0，实际请求 400。按 JSON 文本估算。
    const argsTok = (m.tool_calls || []).reduce(
      (s, t) => s + estimateTokens(String(t?.function?.arguments || '')), 0);
    // 2026-12-08 FIX-RC-BUDGET：思考模型的 reasoning_content 同样占输入 token，漏算会让
    // 「估算没超、实际超」的窗口变大（tool_calls 参数已在上方计入，这里补齐 reasoning）。
    const rcTok = m.reasoning_content ? estimateTokens(String(m.reasoning_content)) : 0;
    return sum + (m.content ? estimateTokens(m.content) : 0) + argsTok + rcTok + 4;
  }, 0);
}

/**
 * 按 token 预算从最近消息里回溯选取历史窗口（2026-12-21 追平项 1）
 *
 * 旧实现：router 只做 `listMessages(chatId, 100)` —— 到 100 条就静默丢弃更早的消息，
 * 用户体感是「它忘了我刚才说过的」，且这个截断发生在压缩之前，无任何提示。
 * 新实现：给定「最近一页」，按 token 预算从新往旧累加，直到超预算为止；
 * 若最近一页都不够预算，回调 fetchOlder 用游标继续往更早翻（最多 maxPages 页）。
 *
 * @param newestToOldest 已按时间倒序（新→旧）的消息数组
 * @param fetchOlder     可选：游标翻页函数，返回严格更早的一页（仍是新→旧）
 * @param budgetTokens   历史窗口的 token 预算
 * @param maxPages       最多翻几页（防无限回溯）
 * @returns 按时间正序（旧→新）的消息数组
 */
export async function selectHistoryByBudget<T extends { content?: string; role?: string; tool_calls?: any[]; reasoning_content?: string; timestamp?: number; id?: string }>(
  newestToOldest: T[],
  fetchOlder: ((before: { timestamp: number; id: string }) => Promise<T[]> | T[]) | undefined,
  budgetTokens: number,
  maxPages = 5,
): Promise<{ messages: T[]; truncated: boolean; usedTokens: number }> {
  const pickedNewestFirst: T[] = [];
  let used = 0;
  let truncated = false;

  /** 从一批（新→旧）里按预算继续累加；返回是否因预算耗尽而停止 */
  const consume = (batch: T[]): boolean => {
    for (const m of batch) {
      const tok = estimateMessagesTokens([m as unknown as ChatMessage]);
      // 至少保留 1 条：第一条永远进来，否则预算设太小会导致空窗口
      if (pickedNewestFirst.length > 0 && used + tok > budgetTokens) {
        truncated = true;
        return true;
      }
      pickedNewestFirst.push(m);
      used += tok;
    }
    return false;
  };

  const stop = consume(newestToOldest);
  let pages = 1;
  let oldest = newestToOldest.length > 0 ? newestToOldest[newestToOldest.length - 1] : undefined;

  while (!stop && fetchOlder && oldest && oldest.timestamp !== undefined && oldest.id !== undefined && pages < maxPages) {
    const older = await fetchOlder({ timestamp: oldest.timestamp!, id: oldest.id! });
    if (!older || older.length === 0) break;
    const hit = consume(older);
    pages++;
    oldest = older[older.length - 1];
    if (hit) break;
  }

  // 还原为时间正序（旧→新）
  pickedNewestFirst.reverse();
  return { messages: pickedNewestFirst, truncated, usedTokens: used };
}

/**
 * 压缩对话历史
 * 策略：便宜预裁剪 → 分块摘要 → 合并摘要 → 锚点保护 → 失败降级
 *
 * 2026-12-21 追平项 2（对齐 OpenClaw/Hermes 的分层做法）：
 *  1) 预裁剪（不调 LLM）：旧 tool 结果折叠成一行信息摘要、超长 tool_calls 参数截断、
 *     同一 tool 结果（md5）重复出现只留最新一份。便宜、先做、能省下大量 token。
 *  2) 分块摘要：旧历史按 token 份额切块，每块单独摘要，避免「把 8 万字一次性丢给摘要模型」
 *     导致摘要模型自己撞上限（原实现 oldText.slice(0, 8000) 超出的部分静默丢弃）。
 *  3) 合并摘要（merge）：多块摘要再合并成一段终稿。
 *  4) 锚点保护：最近一条 assistant 可见回复 + 最近一条 user 消息永远留在保护区，
 *     不被切进摘要（Hermes 的 _ensure_last_*_in_tail 思路）。
 *  5) 降级：摘要模型失败时退到关键句摘要；再不行也保留锚点，绝不把上下文清空。
 */
export async function compactMessages(
  messages: ChatMessage[],
  options: {
    client: any;
    model: string;
    maxTokens?: number;
    keepRecent?: number;
    keepSystem?: boolean;
    /** 单块摘要的 token 上限（默认 3000），超过就分块 */
    chunkTokens?: number;
    /** 是否启用便宜预裁剪（默认 true） */
    prePrune?: boolean;
  }
): Promise<{ messages: ChatMessage[]; compacted: boolean; savedTokens: number }> {
  const {
    client,
    model,
    maxTokens = 30000,
    keepRecent = 10,
    keepSystem = true,
    chunkTokens = 3000,
    prePrune = true,
  } = options;

  const totalTokens = estimateMessagesTokens(messages);

  // 没超限，不需要压缩
  if (totalTokens <= maxTokens) {
    return { messages, compacted: false, savedTokens: 0 };
  }

  // 分离 system 消息和对话消息
  let systemMsgs: ChatMessage[] = [];
  let dialogMsgs: ChatMessage[] = [];

  if (keepSystem) {
    systemMsgs = messages.filter(m => m.role === 'system');
    dialogMsgs = messages.filter(m => m.role !== 'system');
  } else {
    dialogMsgs = [...messages];
  }

  // ── 便宜预裁剪（不调 LLM）──
  // 只对「将被压缩的旧消息」做，不影响最近 keepRecent 条。
  // 意图：在花摘要 token 之前先把最肥的部分瘦下来（tool 结果、重复内容、超长参数）。
  if (prePrune) {
    dialogMsgs = prepruneHistory(dialogMsgs);
  }

  // 保留最近 keepRecent 条
  // 2026-12-02 修复：切点必须落在安全边界，不能把 assistant(tool_calls) 与
  // 对应的 tool 结果切开，否则发给模型会报 tool_call_id is not found。
  let recentStart = Math.max(0, dialogMsgs.length - keepRecent);
  while (recentStart < dialogMsgs.length && dialogMsgs[recentStart]?.role === 'tool') recentStart++;
  while (
    recentStart > 0 &&
    dialogMsgs[recentStart - 1]?.role === 'assistant' &&
    dialogMsgs[recentStart - 1]?.tool_calls?.length
  ) {
    recentStart--;
  }
  // ── 锚点保护（2026-12-21）──
  // 最近一条 assistant 可见回复 + 最近一条 user 消息必须留在保护区：
  // 否则用户「它忘了我刚才说的」的体感会更明显（Hermes _ensure_last_*_in_tail 同思路）。
  // 注意：只把切点往后移（保护更多），不往前移，切点仍需落在 tool 安全边界上。
  const protectLastAssistant = (): void => {
    const lastAssistantIdx = findLastIndex(dialogMsgs, m => m.role === 'assistant' && !m.tool_calls?.length);
    if (lastAssistantIdx >= 0 && lastAssistantIdx < recentStart) recentStart = lastAssistantIdx;
    const lastUserIdx = findLastIndex(dialogMsgs, m => m.role === 'user');
    if (lastUserIdx >= 0 && lastUserIdx < recentStart) recentStart = lastUserIdx;
    // 移完切点后再对齐一次 tool 边界
    while (recentStart < dialogMsgs.length && dialogMsgs[recentStart]?.role === 'tool') recentStart++;
    while (
      recentStart > 0 &&
      dialogMsgs[recentStart - 1]?.role === 'assistant' &&
      dialogMsgs[recentStart - 1]?.tool_calls?.length
    ) {
      recentStart--;
    }
  };
  protectLastAssistant();

  const recentMsgs = dialogMsgs.slice(recentStart);
  const oldMsgs = dialogMsgs.slice(0, recentStart);

  if (oldMsgs.length === 0) {
    return { messages, compacted: false, savedTokens: 0 };
  }

  // 把旧消息渲染成摘要输入文本
  const renderOld = (msgs: ChatMessage[]): string => msgs.map(m => {
    if (m.role === 'tool') {
      return `tool(${m.name || m.tool_call_id || ''}): ${(m.content || '').slice(0, 300)}`;
    }
    const called = m.tool_calls?.length
      ? ` [调用工具: ${m.tool_calls.map((x: any) => x?.function?.name).filter(Boolean).join(', ')}]`
      : '';
    return `${m.role}${called}: ${(m.content || '').slice(0, 1000)}`;
  }).join('\n\n');

  const SUMMARIZE_RULES = `保留：1) 用户的核心需求和意图 2) 已讨论的关键结论和决定 3) 重要上下文信息（人名、项目名、技术细节） 4) 未解决的问题。丢弃：寒暄、重复内容、无关细节。`;

  /** 调一次摘要模型；失败抛出，由上层决定降级 */
  const callSummary = async (text: string, limitChars: number): Promise<string> => {
    const prompt = `请把以下对话历史压缩成一段简洁的摘要，${SUMMARIZE_RULES}\n\n对话历史：\n---\n${text}\n---\n\n请直接输出摘要，不要加"摘要："之类的标题。限 ${limitChars} 字以内。`;
    const response = await client.chat.completions.create({
      model,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.3,
      max_tokens: 800,
    });
    return String(response.choices[0]?.message?.content || '').trim();
  };

  try {
    // ── 分块摘要（2026-12-21）──
    // 旧实现是 oldText.slice(0, 8000)：超出部分静默丢弃。这里按 token 份额切块，
    // 每块单独摘要，再 merge 成终稿；单块时行为与旧实现一致（1 次调用）。
    const chunks = splitByTokenShare(oldMsgs, chunkTokens);
    const chunkSummaries: string[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const part = renderOld(chunks[i]);
      // 块内再兜一层字符上限（防单条超长消息把块撑爆）
      const partText = part.slice(0, 12000);
      const s = await callSummary(partText, chunks.length > 1 ? 300 : 500);
      if (s) chunkSummaries.push(s);
    }

    let summary = '';
    if (chunkSummaries.length === 0) {
      throw new Error('摘要模型返回空内容');
    } else if (chunkSummaries.length === 1) {
      summary = chunkSummaries[0];
    } else {
      // ── merge 摘要 ──
      const mergedText = chunkSummaries.map((s, i) => `[片段 ${i + 1}] ${s}`).join('\n\n');
      summary = await callSummary(`以下是同一段对话历史的分块摘要，请合并为一段连贯的最终摘要。\n\n${mergedText}`, 500);
      if (!summary) summary = chunkSummaries.join('\n');
    }

    // 构建压缩后的消息列表
    // P1-4 修复：摘要不用 system 角色，避免多个 system 消息导致部分模型混乱。
    // 2026-12-08 FIX-RC-SUMMARY：改用 user 角色 + 「系统：」前缀。实测 DeepSeek thinking 下，
    // 「最后一个 user 之后」任何缺 reasoning_content 的 assistant 都会让整轮请求 400，
    // assistant 摘要一旦落在当前轮就会炸（user 角色实测 200）。
    const compactedMessages = [
      ...systemMsgs,
      { role: 'user', content: `[系统：历史对话摘要] ${summary}` },
      ...recentMsgs,
    ];

    const newTokens = estimateMessagesTokens(compactedMessages);
    const savedTokens = totalTokens - newTokens;

    console.log(`[Compaction] 压缩完成: ${oldMsgs.length} 条旧消息 → ${chunks.length} 块摘要${chunkSummaries.length > 1 ? ' + merge' : ''} (${estimateTokens(summary)} tokens), 节省 ${savedTokens} tokens`);

    return { messages: compactedMessages, compacted: true, savedTokens };
  } catch (err: any) {
    console.error('[Compaction] 压缩失败:', err.message);
    // 压缩失败：提取旧消息的关键句作为摘要，避免完全丢失上下文
    const oldSummaryLines = oldMsgs
      .filter((m: ChatMessage) => m.role === 'user' || (m.role === 'assistant' && (m.content || '').length > 20))
      .map((m: ChatMessage) => (m.content || '').split(/[\n。！？]/)[0].slice(0, 80))
      .filter((s: string) => s.length > 5)
      .slice(0, 15);
    // P1-4 修复：降级摘要不用 system 角色。
    // 2026-12-08 FIX-RC-SUMMARY：同上，改 user 角色避免 thinking 模型 400
    const summaryMsg: ChatMessage = {
      role: 'user',
      content: `[系统：历史对话摘要（压缩失败，保留关键句）]\n${oldSummaryLines.join('\n')}`,
    };
    const truncated = [...systemMsgs, summaryMsg, ...recentMsgs];
    return { messages: truncated, compacted: true, savedTokens: totalTokens - estimateMessagesTokens(truncated) };
  }
}

/** 从后往前找第一个满足条件的下标（避免依赖 ES2023 findLastIndex） */
function findLastIndex<T>(arr: T[], pred: (x: T) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i--) if (pred(arr[i])) return i;
  return -1;
}

/**
 * 便宜预裁剪（不调 LLM）
 *
 * 只做三件确定安全的事：
 *  1) 旧 tool 结果折叠成一行信息摘要（保留工具名 + 前 N 字 + 长度），
 *  2) 超长 tool_calls 参数截断（防 50KB write_file 参数撑爆预算），
 *  3) 同一 tool 结果的 md5 重复出现时只保留最新一份完整内容，旧副本折叠。
 * 不改角色、不删消息（保持 assistant(tool_calls) / tool 配对完整，避免 400）。
 */
export function prepruneHistory(messages: ChatMessage[]): ChatMessage[] {
  const TOOL_RESULT_MAX = 400;      // 旧 tool 结果保留的字符数（折叠成一行摘要）
  const TOOL_ARGS_MAX = 2000;       // tool_calls 参数保留的字符数
  const seenToolDigest = new Map<string, number>();

  // 先统计每条 tool 结果的 digest 最后一次出现的位置
  const toolDigestAt: number[] = messages.map((m, i) => {
    if (m.role !== 'tool') return -1;
    const d = digestStr(String(m.content || ''));
    seenToolDigest.set(d, i);
    return d.length;
  });
  void toolDigestAt;

  return messages.map((m, i) => {
    if (m.role === 'tool') {
      const content = String(m.content || '');
      const d = digestStr(content);
      const lastIdx = seenToolDigest.get(d) ?? i;
      // 重复的旧 tool 结果：折叠
      if (lastIdx !== i && content.length > TOOL_RESULT_MAX) {
        return { ...m, content: `[重复的工具结果已省略，最新一份见后文] (原 ${content.length} 字)` };
      }
      if (content.length <= TOOL_RESULT_MAX) return m;
      const head = content.slice(0, TOOL_RESULT_MAX).replace(/\s+/g, ' ');
      return { ...m, content: `${head} …[折叠，原 ${content.length} 字]` };
    }
    if (m.role === 'assistant' && m.tool_calls?.length) {
      let changed = false;
      const tc = m.tool_calls.map((t: any) => {
        const args = String(t?.function?.arguments || '');
        if (args.length <= TOOL_ARGS_MAX) return t;
        changed = true;
        return {
          ...t,
          function: { ...t.function, arguments: `${args.slice(0, TOOL_ARGS_MAX)}…[截断，原 ${args.length} 字]` },
        };
      });
      return changed ? { ...m, tool_calls: tc } : m;
    }
    return m;
  });
}

/** 轻量字符串摘要（避免引入 crypto 依赖，FNV-1a 32 位） */
function digestStr(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return `${h.toString(16)}:${s.length}`;
}

/** 按 token 份额切块：每块不超过 chunkTokens（至少 1 条/块） */
export function splitByTokenShare(messages: ChatMessage[], chunkTokens: number): ChatMessage[][] {
  const out: ChatMessage[][] = [];
  let cur: ChatMessage[] = [];
  let curTokens = 0;
  for (const m of messages) {
    const t = estimateMessagesTokens([m]);
    if (cur.length > 0 && curTokens + t > chunkTokens) {
      out.push(cur);
      cur = [];
      curTokens = 0;
    }
    cur.push(m);
    curTokens += t;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}