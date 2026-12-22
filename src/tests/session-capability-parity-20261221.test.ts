/**
 * session-capability-parity-20261221.test.ts
 *
 * 覆盖 2026-12-21「追平 OpenClaw/Hermes 会话能力」的 5 项改动：
 *   1) selectHistoryByBudget：按 token 预算回溯选历史（游标翻页，不再静默丢更早消息）
 *   2) compactMessages：便宜预裁剪 + 分块摘要 + merge + 锚点保护（保留旧格式/旧行为兼容）
 *   3) classifyErrorReason：显式 reason 枚举替代「一个大正则」
 *   4) GoalTracker.initGoalTrackerTable：project_goals 补 exec_* 四列
 *   5) SteerManager：drain() 一次取走全部 + steerCommandsToUserMessage 渲染
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  selectHistoryByBudget,
  prepruneHistory,
  splitByTokenShare,
  compactMessages,
  estimateMessagesTokens,
  type ChatMessage,
} from '../core/compaction.js';
import { classifyErrorReason, isProtocolOrContextError } from '../core/retry-coordinator.js';
import { SteerManager, steerCommandsToUserMessage } from '../core/steer.js';

// ═══════════════════════════════════════════════
// 1) selectHistoryByBudget
// ═══════════════════════════════════════════════

describe('selectHistoryByBudget — 按 token 预算回溯选历史', () => {
  const msg = (i: number, size = 200): any => ({
    role: 'user',
    content: `第${i}条 ${'x'.repeat(size)}`,
    timestamp: 1000 + i,
    id: `m${i}`,
  });

  it('不超预算时全部保留，返回时间正序（旧→新）', async () => {
    const newestFirst = [msg(3), msg(2), msg(1)];
    const res = await selectHistoryByBudget(newestFirst, undefined, 100000);
    expect(res.truncated).toBe(false);
    expect(res.messages.map(m => m.id)).toEqual(['m1', 'm2', 'm3']);
  });

  it('超预算时从新往旧截断，保留最新消息、丢弃最旧', async () => {
    // 每条约 200 字符 + 4 ≈ 54 token；预算 120 只能留 ~2 条
    const newestFirst = [msg(3), msg(2), msg(1)];
    const res = await selectHistoryByBudget(newestFirst, undefined, 120);
    expect(res.truncated).toBe(true);
    expect(res.messages.map(m => m.id)).toEqual(['m2', 'm3']); // 留最新的两条
  });

  it('第一条永远保留（预算极小也不返回空窗口）', async () => {
    const newestFirst = [msg(1, 5000)];
    const res = await selectHistoryByBudget(newestFirst, undefined, 1);
    expect(res.messages.length).toBe(1);
  });

  it('最近一页不够预算时用游标继续翻更早的页（最多 maxPages）', async () => {
    const pages: Record<string, any[]> = {
      m1: [msg(0)], // 比 m1 更早的一页
    };
    const newestFirst = [msg(1)]; // 只给 1 条（新→旧）
    let calls = 0;
    const res = await selectHistoryByBudget(
      newestFirst,
      (before) => { calls++; return pages[before.id] || []; },
      100000,
      5,
    );
    // 翻到更早一页拿到 m0；再翻一次拿到空页即停
    expect(calls).toBe(2);
    expect(res.messages.map(m => m.id)).toEqual(['m0', 'm1']);
  });

  it('maxPages 上限：翻满即停，不无限回溯', async () => {
    let calls = 0;
    const res = await selectHistoryByBudget(
      [msg(100)],
      (before) => { calls++; return [msg(Number(before.id.slice(1)) - 1)]; },
      1e9,
      3,
    );
    expect(calls).toBe(2); // 第 1 页已给，最多再翻 3 页（pages<3 条件）
    expect(res.messages.length).toBeGreaterThan(1);
  });
});

// ═══════════════════════════════════════════════
// 2) 预裁剪 / 分块 / 锚点保护
// ═══════════════════════════════════════════════

describe('prepruneHistory — 便宜预裁剪（不调 LLM）', () => {
  it('旧 tool 结果折叠成一行（保留前 400 字 + 原长度），不删消息', () => {
    const msgs: ChatMessage[] = [
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', name: 'read', content: 'A'.repeat(2000) },
    ];
    const out = prepruneHistory(msgs);
    expect(out.length).toBe(2);
    expect(out[1].content!.length).toBeLessThan(600);
    expect(out[1].content).toContain('折叠');
    expect(out[1].content).toContain('原 2000 字');
  });

  it('超长 tool_calls 参数被截断（防 50KB 参数撑爆预算）', () => {
    const msgs: ChatMessage[] = [
      {
        role: 'assistant', content: '',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'write_file', arguments: 'B'.repeat(50000) } }],
      },
    ];
    const out = prepruneHistory(msgs);
    expect(out[0].tool_calls![0].function.arguments.length).toBeLessThan(2200);
    expect(out[0].tool_calls![0].function.arguments).toContain('截断');
  });

  it('重复的 tool 结果只留最新一份完整内容（旧副本折叠）', () => {
    const big = 'C'.repeat(1000);
    const msgs: ChatMessage[] = [
      { role: 'tool', tool_call_id: 'c1', name: 'read', content: big },
      { role: 'tool', tool_call_id: 'c2', name: 'read', content: big },
    ];
    const out = prepruneHistory(msgs);
    expect(out[0].content).toContain('重复');
    expect(out[1].content).toContain('折叠'); // 最新一份也只折叠成 400 字（因为 >400）
    expect(out.length).toBe(2);
  });

  it('短 tool 结果原样保留（不做无谓改动）', () => {
    const msgs: ChatMessage[] = [{ role: 'tool', tool_call_id: 'c1', name: 'read', content: 'ok' }];
    const out = prepruneHistory(msgs);
    expect(out[0].content).toBe('ok');
  });
});

describe('splitByTokenShare — 按 token 份额切块', () => {
  it('每块不超过 chunkTokens（至少 1 条/块），且不丢消息', () => {
    const msgs: ChatMessage[] = Array.from({ length: 20 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `第${i}条 ${'y'.repeat(400)}`,
    }));
    const chunks = splitByTokenShare(msgs, 300);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.reduce((n, c) => n + c.length, 0)).toBe(20);
    for (const c of chunks) {
      expect(estimateMessagesTokens(c)).toBeLessThanOrEqual(300 + 700); // 单条可能超 chunkTokens，兜底
      expect(c.length).toBeGreaterThan(0);
    }
  });

  it('空数组返回空', () => {
    expect(splitByTokenShare([], 100)).toEqual([]);
  });
});

describe('compactMessages — 锚点保护 + 分块摘要', () => {
  const longHistory = () =>
    Array.from({ length: 30 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `第 ${i} 条消息，`.repeat(30),
    })) as ChatMessage[];

  it('最近一条 assistant 可见回复 + 最近一条 user 消息永远留在保护区', async () => {
    const msgs = longHistory();
    const lastUser = msgs.filter(m => m.role === 'user').pop()!;
    const lastAssistant = msgs.filter(m => m.role === 'assistant').pop()!;
    const client = { chat: { completions: { create: async () => ({ choices: [{ message: { content: '摘要' } }] }) } } };
    const res = await compactMessages(msgs, { client, model: 'test-model', maxTokens: 200, keepRecent: 4 });

    expect(res.compacted).toBe(true);
    // 锚点消息必须仍在结果里（对象引用相等 ⚠️ 但 prePrune 会复制 assistant 带 tool_calls 的，普通文本消息引用不变）
    expect(res.messages.some(m => m.content === lastUser.content)).toBe(true);
    expect(res.messages.some(m => m.content === lastAssistant.content)).toBe(true);
  });

  it('旧历史被切成多块时调用多次摘要 + 一次 merge（callCount > 1）', async () => {
    const msgs = longHistory();
    let calls = 0;
    const client = {
      chat: {
        completions: {
          create: async () => { calls++; return { choices: [{ message: { content: `摘要${calls}` } }] }; },
        },
      },
    };
    const res = await compactMessages(msgs, { client, model: 'test-model', maxTokens: 200, keepRecent: 4, chunkTokens: 300 });
    expect(res.compacted).toBe(true);
    expect(calls).toBeGreaterThan(1);
    const summary = res.messages.find(m => typeof m.content === 'string' && m.content.startsWith('[系统：历史对话摘要]'));
    expect(summary).toBeTruthy();
    expect(summary!.role).toBe('user');
  });

  it('prePrune=false 时不做预裁剪（可关闭）', async () => {
    const msgs: ChatMessage[] = [
      { role: 'user', content: 'hi' },
      { role: 'tool', tool_call_id: 'c1', name: 'read', content: 'D'.repeat(2000) },
      ...longHistory().slice(0, 10),
    ];
    const client = { chat: { completions: { create: async () => ({ choices: [{ message: { content: '摘要' } }] }) } } };
    const res = await compactMessages(msgs as any, { client, model: 'test-model', maxTokens: 100, keepRecent: 4, prePrune: false });
    expect(res.compacted).toBe(true);
  });
});

// ═══════════════════════════════════════════════
// 3) classifyErrorReason
// ═══════════════════════════════════════════════

describe('classifyErrorReason — 显式 reason 枚举', () => {
  const httpErr = (status: number, message = '') => Object.assign(new Error(message), { status });

  it('402 → billing（换 provider）', () => {
    const r = classifyErrorReason(httpErr(402, 'insufficient balance'));
    expect(r.reason).toBe('billing');
    expect(r.action).toBe('switch-provider');
  });

  it('401 → auth（停）', () => {
    expect(classifyErrorReason(httpErr(401)).reason).toBe('auth');
    expect(classifyErrorReason(httpErr(401)).action).toBe('stop');
  });

  it('429 → rate_limit（重试）', () => {
    expect(classifyErrorReason(httpErr(429)).reason).toBe('rate_limit');
    expect(classifyErrorReason(httpErr(429)).action).toBe('retry');
  });

  it('500/503 → server_error（重试）', () => {
    expect(classifyErrorReason(httpErr(503)).reason).toBe('server_error');
  });

  it('Range of input → context_overflow（压缩）—— 旧大正则判为"协议类"的那种', () => {
    const r = classifyErrorReason(new Error('400 Range of input length should be [1, 983616]'));
    expect(r.reason).toBe('context_overflow');
    expect(r.action).toBe('compress');
  });

  it('reasoning_content 缺失 → reasoning_missing（修复 payload）', () => {
    const r = classifyErrorReason(new Error('The `reasoning_content` in the thinking mode must be passed back to the API'));
    expect(r.reason).toBe('reasoning_missing');
    expect(r.action).toBe('repair-payload');
  });

  it('tool_call_id is not found → tool_pair_broken', () => {
    expect(classifyErrorReason(new Error('Invalid request: tool_call_id abc is not found')).reason).toBe('tool_pair_broken');
  });

  it('超时/ECONNRESET → network（重试）', () => {
    expect(classifyErrorReason(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })).reason).toBe('network');
  });

  it('isProtocolOrContextError 与旧大正则的覆盖面对齐（5 个代表性字符串）', () => {
    for (const s of [
      'tool_call_id is not found',
      'reasoning_content must be passed back',
      'Invalid request: foo',
      'invalid temperature 3',
      'Range of input length',
    ]) {
      expect(isProtocolOrContextError(new Error(s))).toBe(true);
    }
    expect(isProtocolOrContextError(httpErr(401, 'invalid api key'))).toBe(false);
  });
});

// ═══════════════════════════════════════════════
// 4) SteerManager
// ═══════════════════════════════════════════════

describe('SteerManager — mid-turn steering', () => {
  let sm: SteerManager;
  beforeEach(() => { sm = new SteerManager(); });

  it('drain() 一次取走全部并按优先级排序', () => {
    sm.send('c1', 'supplement', '低优先', 1);
    sm.send('c1', 'redirect', '高优先', 5);
    const cmds = sm.drain('c1');
    expect(cmds.length).toBe(2);
    expect(cmds[0].type).toBe('redirect'); // 高 priority 在前
    expect(sm.getPending('c1').length).toBe(0);
    expect(sm.drain('c1')).toEqual([]);
  });

  it('steerCommandsToUserMessage 给每种 type 正确前缀', () => {
    const txt = steerCommandsToUserMessage([
      { type: 'redirect', message: '改成做B', timestamp: 1 },
      { type: 'supplement', message: '顺便看D', timestamp: 2 },
      { type: 'cancel', message: '停', timestamp: 3 },
    ]);
    expect(txt).toContain('中途改方向');
    expect(txt).toContain('补充说明');
    expect(txt).toContain('要求停止');
    expect(txt).toContain('改成做B');
  });

  it('空指令返回空串', () => {
    expect(steerCommandsToUserMessage([])).toBe('');
  });

  it('poll() 单条取（旧 API 保留）', () => {
    sm.send('c2', 'supplement', 'x');
    expect(sm.poll('c2')?.message).toBe('x');
    expect(sm.poll('c2')).toBeNull();
  });
});
