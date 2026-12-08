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
 * 压缩对话历史
 * 策略：保留最近 keepRecent 条完整 + 之前的用 AI 摘要
 */
export async function compactMessages(
  messages: ChatMessage[],
  options: {
    client: any;
    model: string;
    maxTokens?: number;
    keepRecent?: number;
    keepSystem?: boolean;
  }
): Promise<{ messages: ChatMessage[]; compacted: boolean; savedTokens: number }> {
  const {
    client,
    model,
    maxTokens = 30000,
    keepRecent = 10,
    keepSystem = true,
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
  const recentMsgs = dialogMsgs.slice(recentStart);
  const oldMsgs = dialogMsgs.slice(0, recentStart);

  if (oldMsgs.length === 0) {
    return { messages, compacted: false, savedTokens: 0 };
  }

  // 把旧消息压缩成摘要
  const oldText = oldMsgs.map(m => {
    if (m.role === 'tool') {
      return `tool(${m.name || m.tool_call_id || ''}): ${(m.content || '').slice(0, 300)}`;
    }
    const called = m.tool_calls?.length
      ? ` [调用工具: ${m.tool_calls.map((x: any) => x?.function?.name).filter(Boolean).join(', ')}]`
      : '';
    return `${m.role}${called}: ${(m.content || '').slice(0, 1000)}`;
  }).join('\n\n');

  const summaryPrompt = `请把以下对话历史压缩成一段简洁的摘要，保留：
1. 用户的核心需求和意图
2. 已经讨论的关键结论和决定
3. 重要的上下文信息（人名、项目名、技术细节）
4. 未解决的问题

丢弃：寒暄、重复内容、无关细节。

对话历史：
---
${oldText.slice(0, 8000)}
---

请直接输出摘要，不要加"摘要："之类的标题。限 500 字以内。`;

  try {
    const response = await client.chat.completions.create({
      model,
      messages: [{ role: 'user', content: summaryPrompt }],
      temperature: 0.3,
      max_tokens: 800,
    });

    const summary = response.choices[0].message.content || '';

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

    console.log(`[Compaction] 压缩完成: ${oldMsgs.length} 条旧消息 → 摘要 ${estimateTokens(summary)} tokens, 节省 ${savedTokens} tokens`);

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