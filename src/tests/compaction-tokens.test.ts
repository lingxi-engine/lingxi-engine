/**
 * 上下文压缩 token 估算回归测试
 *
 * 钉死 2026-12-03 审查 P1-4：tool_calls[].function.arguments 必须计入预算。
 * 修复前一次 50KB 的 write_file 在预算里≈0 → 以为没超 → 实际请求 400。
 */
import { describe, it, expect } from 'vitest';
import { estimateTokens, estimateMessagesTokens, type ChatMessage } from '../core/compaction.js';

describe('estimateMessagesTokens', () => {
  it('纯文本消息：按 content 估算 + 每条 4 token 开销', () => {
    const msgs: ChatMessage[] = [{ role: 'user', content: 'hello world' }];
    expect(estimateMessagesTokens(msgs)).toBe(estimateTokens('hello world') + 4);
  });

  it('P1-4：tool_calls 的 arguments 必须计入，不能被当成 0', () => {
    const bigContent = 'x'.repeat(50000);
    const msgs: ChatMessage[] = [
      { role: 'user', content: '写文件' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'a.txt', content: bigContent }) } }],
      },
    ];
    const total = estimateMessagesTokens(msgs);
    // 修复前：content 为空 → 只算 4，total ≈ 8。修复后必须远大于此。
    expect(total).toBeGreaterThan(10000);
  });

  it('P1-4：多个 tool_calls 的 arguments 累加', () => {
    const one = (id: string): ChatMessage => ({
      role: 'assistant',
      tool_calls: [{ id, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ content: 'y'.repeat(1000) }) } }],
    });
    const single = estimateMessagesTokens([one('a')]);
    const triple = estimateMessagesTokens([one('a'), one('b'), one('c')]);
    expect(triple).toBeGreaterThan(single * 2.5);
  });

  it('tool 消息（tool_call_id）仍按 content 估算，不受影响', () => {
    const msgs: ChatMessage[] = [{ role: 'tool', tool_call_id: 'c1', name: 'write_file', content: 'ok' }];
    expect(estimateMessagesTokens(msgs)).toBe(estimateTokens('ok') + 4);
  });

  it('空数组返回 0', () => {
    expect(estimateMessagesTokens([])).toBe(0);
  });
});
