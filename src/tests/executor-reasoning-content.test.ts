/**
 * executor-reasoning-content.test.ts — 思考模型 reasoning_content 回传 / 上下文压缩 / 子代理终态 回归测试
 *
 * 背景（2026-12-08 真接口 8 组变体验证，模型 deepseek-flash）：
 *   · 「最后一个 user 之后」的任何 assistant 只要缺 reasoning_content（缺字段或 null）→ 整轮 400
 *     （The `reasoning_content` in the thinking mode must be passed back to the API）
 *   · 空串 '' 可通过；更早的 assistant（后面还有 user）不要求该字段
 *   · 上下文压缩过去插入 role='assistant' 的提示，正好落在当前轮 → 压缩后的下一轮必挂
 *
 * 覆盖：
 *   1) runToolsLoop：强制压缩后继续多轮工具调用，每个请求体都满足上述规则
 *   2) runToolsLoop：供应商报 reasoning_content 400 时就地自愈重试一次
 *   3) estimateMessagesTokens：reasoning_content 计入预算
 *   4) compactMessages：摘要消息用 user 角色（AI 摘要成功 + 降级两条路径）
 *   5) SubAgentManager：工具循环 ai_errors / 超时后终态不被 completed 覆盖
 */
import { describe, it, expect, afterEach } from 'vitest';
import { runToolsLoop } from '../tools/executor.js';
import { estimateMessagesTokens, compactMessages } from '../core/compaction.js';
import { SubAgentManager } from '../core/subagent-manager.js';

// ── Fakes ──

const NOOP_TOOL = {
  name: 'noop',
  description: '测试用空工具',
  parameters: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
};

function makeRegistry(stdoutLen = 4000) {
  return {
    listToolsForAgent: () => [NOOP_TOOL],
    getTool: (name: string) => (name === 'noop' ? NOOP_TOOL : undefined),
    execute: async (req: any) => ({
      callId: req.id,
      toolName: req.name,
      success: true,
      result: { ok: true, stdout: 'X'.repeat(stdoutLen), exitCode: 0 },
      durationMs: 1,
    }),
  };
}

function makeClient(responder: (params: any, callNo: number, opts?: any) => any) {
  const calls: any[] = [];
  const client = {
    chat: {
      completions: {
        create: async (params: any, opts?: any) => {
          calls.push(JSON.parse(JSON.stringify(params)));
          return responder(params, calls.length, opts);
        },
      },
    },
  };
  return { client, calls };
}

const USAGE = { prompt_tokens: 100, completion_tokens: 20 };

// ── 模拟 DeepSeek thinking 服务端校验 ──

function lastUserIndex(messages: any[]): number {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]?.role === 'user') return i;
  return -1;
}

/** 返回违反规则的位置说明；空数组 = 服务端会放行 */
function findRuleViolations(messages: any[]): string[] {
  const out: string[] = [];
  const lu = lastUserIndex(messages);
  for (let i = lu + 1; i < messages.length; i++) {
    const m = messages[i];
    if (m?.role === 'assistant' && (m.reasoning_content === undefined || m.reasoning_content === null)) {
      out.push(`#${i} 当前轮 assistant 缺 reasoning_content（content=${JSON.stringify(String(m.content || '').slice(0, 30))}）`);
    }
  }
  // tool 配对：tool 消息的 tool_call_id 必须由前面的 assistant.tool_calls 声明
  const declared = new Set<string>();
  messages.forEach((m, i) => {
    if (m?.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) declared.add(tc?.id);
    }
    if (m?.role === 'tool' && !declared.has(m.tool_call_id)) {
      out.push(`#${i} 孤儿 tool 消息 ${m.tool_call_id}`);
    }
  });
  return out;
}

const isCompactNotice = (m: any) =>
  typeof m?.content === 'string' && m.content.startsWith('[系统提示：上下文已压缩]');

// ═══════════════════════════════════════════════
// 1) 上下文压缩 × thinking 回传规则
// ═══════════════════════════════════════════════

describe('runToolsLoop — 上下文压缩 × thinking 回传规则', () => {
  const prevBudget = process.env.TOOL_LOOP_MAX_TOKENS;
  afterEach(() => {
    if (prevBudget === undefined) delete process.env.TOOL_LOOP_MAX_TOKENS;
    else process.env.TOOL_LOOP_MAX_TOKENS = prevBudget;
  });

  it('强制压缩后继续多轮工具调用：每个请求体都不违反 thinking 回传规则', async () => {
    // 预算压到 400 token，工具结果 4000 字符 → 第 6 轮请求前必然触发压缩（KEEP_RECENT_ON_OVERFLOW=8）
    process.env.TOOL_LOOP_MAX_TOKENS = '400';

    const { client, calls } = makeClient((_params, callNo) => {
      if (callNo <= 6) {
        const message: any = {
          role: 'assistant',
          content: '',
          tool_calls: [{
            id: `call_${callNo}`,
            type: 'function',
            function: { name: 'noop', arguments: JSON.stringify({ n: callNo }) },
          }],
        };
        // 第 3 轮模拟「响应里根本没带 reasoning_content」（换模型 / DB 持久化丢字段）
        if (callNo !== 3) message.reasoning_content = `思考 ${callNo}`;
        return { choices: [{ message, finish_reason: 'tool_calls' }], usage: USAGE };
      }
      return {
        choices: [{
          message: { role: 'assistant', content: '任务完成：六轮工具调用已跑完', reasoning_content: '收尾' },
          finish_reason: 'stop',
        }],
        usage: USAGE,
      };
    });

    const res = await runToolsLoop({
      client,
      model: 'deepseek-flash',
      registry: makeRegistry(),
      agentId: 'test-agent',
      messages: [
        { role: 'system', content: '你是测试执行器。' },
        { role: 'user', content: '请连续调用 noop 工具 6 次，每次 n 递增。' },
      ],
      maxIterations: 12,
      temperature: 0.5,
      maxTokens: 1024,
    } as any);

    expect(res.stopReason).toBe('completed');
    expect(res.toolResults.length).toBe(6);
    expect(calls.length).toBe(7);

    const noticeCallIdx: number[] = [];
    calls.forEach((c, i) => {
      const violations = findRuleViolations(c.messages);
      expect(violations, `第 ${i + 1} 个请求违反规则: ${violations.join('; ')}`).toEqual([]);
      // 旧 bug：压缩提示是 assistant 角色，落在当前轮 → 下一轮 400
      expect(c.messages.some((m: any) => m.role === 'assistant' && isCompactNotice(m))).toBe(false);
      if (c.messages.some((m: any) => m.role === 'user' && isCompactNotice(m))) noticeCallIdx.push(i);
    });

    // 压缩确实发生过，而且压缩之后还有请求（压缩后的下一轮才是当初 400 的现场）
    expect(noticeCallIdx.length).toBeGreaterThan(0);
    expect(noticeCallIdx[0]).toBeLessThan(calls.length - 1);
  });

  it('供应商报 reasoning_content 400：就地自愈（补空串）后重试成功', async () => {
    const { client, calls } = makeClient((params, callNo) => {
      if (callNo === 1 && findRuleViolations(params.messages).length > 0) {
        throw Object.assign(
          new Error('400 The `reasoning_content` in the thinking mode must be passed back to the API.'),
          { status: 400 },
        );
      }
      return {
        choices: [{
          message: { role: 'assistant', content: '任务完成：已自愈', reasoning_content: 'ok' },
          finish_reason: 'stop',
        }],
        usage: USAGE,
      };
    });

    const res = await runToolsLoop({
      client,
      model: 'kimi-thinking', // 非 deepseek：不走发送前兜底，只能靠 400 自愈
      registry: makeRegistry(10),
      agentId: 'test-agent',
      messages: [
        { role: 'system', content: '你是测试执行器。' },
        { role: 'user', content: '查一下数据。' },
        // 历史来自 DB / 跨模型切换：assistant(tool_calls) 缺 reasoning_content
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'call_hist', type: 'function', function: { name: 'noop', arguments: '{"n":0}' } }],
        },
        { role: 'tool', tool_call_id: 'call_hist', name: 'noop', content: '历史结果' },
      ],
      maxIterations: 4,
      temperature: 0.5,
      maxTokens: 512,
    } as any);

    expect(calls.length).toBe(2);
    expect(findRuleViolations(calls[0].messages).length).toBeGreaterThan(0); // 第一次确实踩雷
    expect(findRuleViolations(calls[1].messages)).toEqual([]);               // 自愈后合规
    expect(res.stopReason).toBe('completed');
    expect(String(res.finalContent)).toContain('已自愈');
  });
});

// ═══════════════════════════════════════════════
// 2) compaction：预算与摘要角色
// ═══════════════════════════════════════════════

describe('compaction — 预算与摘要角色', () => {
  const longHistory = () =>
    Array.from({ length: 30 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `第 ${i} 条消息，`.repeat(30),
    }));

  it('estimateMessagesTokens 把 reasoning_content 计入预算', () => {
    const base = [{ role: 'assistant', content: '你好' }];
    const withRc = [{ role: 'assistant', content: '你好', reasoning_content: '这是一段很长的思考过程。'.repeat(40) }];
    expect(estimateMessagesTokens(withRc as any)).toBeGreaterThan(estimateMessagesTokens(base as any) + 100);
  });

  it('compactMessages：AI 摘要成功时摘要用 user 角色（不是 assistant）', async () => {
    const client = { chat: { completions: { create: async () => ({ choices: [{ message: { content: '这是摘要' } }] }) } } };
    const res = await compactMessages(longHistory() as any, { client, model: 'test-model', maxTokens: 200, keepRecent: 4 });

    expect(res.compacted).toBe(true);
    const summary = res.messages.find(m => typeof m.content === 'string' && m.content.startsWith('[系统：历史对话摘要]'));
    expect(summary).toBeTruthy();
    expect(summary!.role).toBe('user');
    expect(res.messages.some(m => m.role === 'assistant' && typeof m.content === 'string' && m.content.startsWith('[对话摘要]'))).toBe(false);
  });

  it('compactMessages：AI 摘要失败时降级摘要也用 user 角色', async () => {
    const client = { chat: { completions: { create: async () => { throw new Error('summary model down'); } } } };
    const res = await compactMessages(longHistory() as any, { client, model: 'test-model', maxTokens: 200, keepRecent: 4 });

    expect(res.compacted).toBe(true);
    const summary = res.messages.find(m => typeof m.content === 'string' && m.content.startsWith('[系统：历史对话摘要（压缩失败'));
    expect(summary).toBeTruthy();
    expect(summary!.role).toBe('user');
  });
});

// ═══════════════════════════════════════════════
// 3) 子代理终态
// ═══════════════════════════════════════════════

describe('SubAgentManager — 工具循环终态', () => {
  it('工具循环以 ai_errors 收场：任务状态为 failed（不是 completed）', async () => {
    const client = {
      chat: {
        completions: {
          create: async () => {
            throw Object.assign(new Error('Invalid request: tool_call_id is not found'), { status: 400 });
          },
        },
      },
    };
    const mgr = new SubAgentManager(client, 'test-model');
    const id = await mgr.spawn({
      objective: '测试',
      parentId: 'p',
      chatId: 'c',
      timeoutSeconds: 20,
      toolRegistry: makeRegistry(10),
      agentIdForTools: 'test-agent',
    });
    const t = await mgr.awaitResult(id, 15000);

    expect(t?.status).toBe('failed');
    expect(String(t?.error || '')).toContain('AI 调用失败');
  });

  it('执行超时：迟到的成功响应不会把 timeout 覆盖成 completed', async () => {
    // 模拟「供应商/网关无视 abort 仍然返回结果」：超时触发后工具循环会以 completed 正常收场，
    // 旧实现无条件 task.status = 'completed' → 超时被抹掉
    const client = {
      chat: {
        completions: {
          create: (_params: any, opts: any) =>
            new Promise(resolve => {
              opts?.signal?.addEventListener('abort', () =>
                resolve({
                  choices: [{
                    message: { role: 'assistant', content: '迟到的结果', reasoning_content: 'x' },
                    finish_reason: 'stop',
                  }],
                  usage: USAGE,
                }),
              );
            }),
        },
      },
    };
    const mgr = new SubAgentManager(client, 'test-model');
    const id = await mgr.spawn({
      objective: '测试',
      parentId: 'p',
      chatId: 'c',
      timeoutSeconds: 1,
      toolRegistry: makeRegistry(10),
      agentIdForTools: 'test-agent',
    });
    const t = await mgr.awaitResult(id, 15000);
    expect(t?.status).toBe('timeout');

    // 等工具循环真正收场（abort → 循环返回 → 旧实现会在这里覆盖成 completed）
    await new Promise(r => setTimeout(r, 400));
    expect(mgr.getTask(id)?.status).toBe('timeout');
  });
});
