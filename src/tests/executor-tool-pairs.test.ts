/**
 * executor-tool-pairs.test.ts — tool_calls / tool 消息配对修复回归测试
 *
 * 背景（2026-12-08）：
 *   · OpenAI 兼容接口硬性约束：每条 role='tool' 的 tool_call_id 必须能追溯到前面
 *     assistant.tool_calls 声明的 id；声明的每个 id 也必须有对应结果。
 *     违反即 400 `Invalid request: tool_call_id ... is not found`。
 *   · 上下文压缩 / DB 持久化 / 跨模型切换都会切断配对，所以发送前必须统一修复。
 *
 * 覆盖：
 *   1) repairToolPairs 纯函数：孤儿丢弃、缺失补齐、同长度替换、非法/重复 id 清洗、
 *      id 前后空格归一化、结果早于声明
 *   2) runToolsLoop：历史里存在「长度不变的坏配对」时，修复结果必须真正进入请求体
 *      （回归 FIX-TC-APPLY：旧实现只在长度变化时采用修复结果）
 *   3) runToolsLoop：历史里 assistant.tool_calls 含非法 id 时，请求体里已被清洗
 */
import { describe, it, expect } from 'vitest';
import { runToolsLoop, repairToolPairs, prepareMessagesForRequest } from '../tools/executor.js';

const OMITTED_MARK = '已因上下文压缩省略';

const tc = (id: string, name = 'noop') => ({
  id,
  type: 'function' as const,
  function: { name, arguments: '{}' },
});
const asst = (...ids: string[]) => ({ role: 'assistant' as const, content: '', tool_calls: ids.map(i => tc(i)) });
const toolMsg = (id: string, content = 'ok') => ({ role: 'tool' as const, tool_call_id: id, name: 'noop', content });
const user = (content: string) => ({ role: 'user' as const, content });

const idsOf = (msgs: any[]) => msgs.filter(m => m.role === 'tool').map(m => m.tool_call_id);

// ═══════════════════════════════════════════════
// 1) repairToolPairs 纯函数
// ═══════════════════════════════════════════════

describe('repairToolPairs — 配对修复', () => {
  it('孤儿 tool 消息（声明已被压缩掉）被丢弃', () => {
    const out = repairToolPairs([
      user('任务'),
      toolMsg('call_gone'),
      { role: 'assistant', content: '继续' },
    ] as any);
    expect(out.some(m => (m as any).role === 'tool')).toBe(false);
    expect(out).toHaveLength(2);
  });

  it('声明了但没有结果的 id 被补上占位结果', () => {
    const out = repairToolPairs([user('任务'), asst('call_a', 'call_b')] as any);
    const tools = out.filter(m => (m as any).role === 'tool') as any[];
    expect(tools.map(t => t.tool_call_id)).toEqual(['call_a', 'call_b']);
    for (const t of tools) {
      expect(String(t.content)).toContain(OMITTED_MARK);
      expect(t.name).toBe('omitted');
    }
  });

  it('「丢 1 条孤儿 + 补 1 条缺失」长度不变，但内容必须被修复', () => {
    const input = [
      user('任务'),
      asst('call_a'),          // 缺结果
      toolMsg('call_zzz'),     // 孤儿
      { role: 'assistant', content: '继续' },
    ] as any[];
    const out = repairToolPairs(input) as any[];

    expect(out).toHaveLength(input.length);              // 长度恰好不变 → 旧实现会丢弃修复
    expect(idsOf(out)).toEqual(['call_a']);              // 孤儿没了，占位补上了
    expect(out.every((m, i) => m === input[i])).toBe(false);
  });

  it('assistant.tool_calls 里 id 缺失 / 空串 / 重复的条目被清洗', () => {
    const dirty = {
      role: 'assistant',
      content: '带脏 tool_calls',
      tool_calls: [tc(''), tc('   '), { type: 'function', function: { name: 'noop', arguments: '{}' } }, tc('call_a'), tc('call_a')],
    };
    const out = repairToolPairs([user('任务'), dirty, toolMsg('call_a')] as any) as any[];

    const a = out.find(m => m.role === 'assistant') as any;
    expect(a.tool_calls.map((x: any) => x.id)).toEqual(['call_a']);   // 非法剔除 + 重复去重
    expect(a.content).toBe('带脏 tool_calls');                        // 其它字段保留
    expect(idsOf(out)).toEqual(['call_a']);                           // 真实结果保留，没有多余占位
  });

  it('tool_calls 全部非法时退化成普通 assistant 消息（不再带 tool_calls）', () => {
    const out = repairToolPairs([
      user('任务'),
      { role: 'assistant', content: '全脏', tool_calls: [tc(''), tc('')] },
    ] as any) as any[];

    const a = out.find(m => m.role === 'assistant') as any;
    expect(a.tool_calls).toBeUndefined();
    expect(out.some(m => (m as any).role === 'tool')).toBe(false);
  });

  it('id 前后空格做归一化匹配，不误判成孤儿', () => {
    const out = repairToolPairs([
      user('任务'),
      { role: 'assistant', content: '', tool_calls: [tc('  call_a  ')] },
      toolMsg('call_a', '真实结果'),
    ] as any) as any[];

    const tools = out.filter(m => m.role === 'tool') as any[];
    expect(tools).toHaveLength(1);
    expect(tools[0].content).toBe('真实结果');   // 没被替换成占位
  });

  it('工具结果出现在声明之前：结果丢弃，声明补占位', () => {
    const out = repairToolPairs([
      user('任务'),
      toolMsg('call_a', '早到'),
      asst('call_a'),
    ] as any) as any[];

    const tools = out.filter(m => m.role === 'tool') as any[];
    expect(tools).toHaveLength(1);
    expect(String(tools[0].content)).toContain(OMITTED_MARK);
  });

  it('正常配对的历史原样保留（同一批对象引用）', () => {
    const input = [user('任务'), asst('call_a'), toolMsg('call_a'), { role: 'assistant', content: '完成' }] as any[];
    const out = repairToolPairs(input) as any[];
    expect(out).toHaveLength(input.length);
    expect(out.every((m, i) => m === input[i])).toBe(true);
  });

  it('空输入 / 非数组输入安全返回', () => {
    expect(repairToolPairs([] as any)).toEqual([]);
    expect(repairToolPairs(null as any)).toBe(null);
  });
});

// ═══════════════════════════════════════════════
// 2) runToolsLoop：修复结果必须真正进入请求体
// ═══════════════════════════════════════════════

function makeClient() {
  const calls: any[] = [];
  const client = {
    chat: {
      completions: {
        create: async (params: any) => {
          calls.push(JSON.parse(JSON.stringify(params)));
          return {
            choices: [{ message: { role: 'assistant', content: '已处理' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          };
        },
      },
    },
  };
  return { client, calls };
}

const registry = {
  listToolsForAgent: () => [{
    name: 'noop',
    description: '测试用空工具',
    parameters: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
  }],
  getTool: (name: string) => (name === 'noop' ? { name } : undefined),
  execute: async (req: any) => ({ callId: req.id, toolName: req.name, success: true, result: { ok: true }, durationMs: 1 }),
};

/** 模拟服务端配对校验：返回违规说明数组（空 = 放行） */
function pairingViolations(messages: any[]): string[] {
  const out: string[] = [];
  const declared = new Set<string>();
  messages.forEach((m, i) => {
    if (m?.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const t of m.tool_calls) {
        const id = typeof t?.id === 'string' ? t.id.trim() : '';
        if (!id) out.push(`#${i} tool_call 缺少合法 id`);
        else if (declared.has(id)) out.push(`#${i} tool_call id 重复 ${id}`);
        else declared.add(id);
      }
    }
    if (m?.role === 'tool') {
      const id = typeof m.tool_call_id === 'string' ? m.tool_call_id.trim() : '';
      if (!declared.has(id)) out.push(`#${i} 孤儿 tool 消息 ${id}`);
      else declared.delete(id);
    }
  });
  // 声明了但没有结果（结果可能出现在后面，这里宽松：只统计完全缺失的）
  const declaredAll = new Set<string>();
  const answered = new Set<string>();
  for (const m of messages) {
    if (m?.role === 'assistant' && Array.isArray(m.tool_calls)) for (const t of m.tool_calls) if (t?.id) declaredAll.add(t.id);
    if (m?.role === 'tool') answered.add(m.tool_call_id);
  }
  for (const id of declaredAll) if (!answered.has(id)) out.push(`声明 ${id} 缺工具结果`);
  return out;
}

describe('runToolsLoop — 发送前配对修复', () => {
  it('历史含「长度不变的坏配对」：请求体里孤儿被剔除、缺失被补齐', async () => {
    const { client, calls } = makeClient();

    await runToolsLoop({
      client,
      model: 'gpt-4o-mini',
      registry,
      agentId: 'test-agent',
      messages: [
        { role: 'system', content: '你是测试执行器。' },
        user('继续之前的任务'),
        asst('call_a'),        // 缺结果
        toolMsg('call_zzz'),   // 孤儿
      ],
      maxIterations: 2,
    } as any);

    expect(calls).toHaveLength(1);
    const sent = calls[0].messages as any[];
    expect(pairingViolations(sent)).toEqual([]);
    expect(idsOf(sent)).toEqual(['call_a']);
  });

  it('历史含非法 / 重复 tool_call id：请求体里已被清洗', async () => {
    const { client, calls } = makeClient();

    await runToolsLoop({
      client,
      model: 'gpt-4o-mini',
      registry,
      agentId: 'test-agent',
      messages: [
        { role: 'system', content: '你是测试执行器。' },
        user('继续之前的任务'),
        {
          role: 'assistant',
          content: '',
          tool_calls: [tc(''), tc('call_a'), tc('call_a')],
        },
        toolMsg('call_a', '真实结果'),
      ],
      maxIterations: 2,
    } as any);

    expect(calls).toHaveLength(1);
    const sent = calls[0].messages as any[];
    expect(pairingViolations(sent)).toEqual([]);
    const a = sent.find((m: any) => m.role === 'assistant' && Array.isArray(m.tool_calls));
    expect(a.tool_calls.map((t: any) => t.id)).toEqual(['call_a']);
  });

  it('历史里 tool 结果早于声明：请求体仍合法', async () => {
    const { client, calls } = makeClient();

    await runToolsLoop({
      client,
      model: 'gpt-4o-mini',
      registry,
      agentId: 'test-agent',
      messages: [
        { role: 'system', content: '你是测试执行器。' },
        user('继续之前的任务'),
        toolMsg('call_a', '早到'),
        asst('call_a'),
      ],
      maxIterations: 2,
    } as any);

    const sent = calls[0].messages as any[];
    expect(pairingViolations(sent)).toEqual([]);
    expect(sent.filter((m: any) => m.role === 'tool')).toHaveLength(1);
  });
});

// ═══════════════════════════════════════════════
// 3) prepareMessagesForRequest — 统一发送前清洗（配对修复 + 思考模型兜底）
// ═══════════════════════════════════════════════

describe('prepareMessagesForRequest — 统一发送前清洗', () => {
  it('非 DeepSeek 模型：只做配对修复，不注入 reasoning_content', () => {
    const out = prepareMessagesForRequest([user('任务'), asst('call_a')] as any, 'gpt-4o-mini') as any[];
    expect(idsOf(out)).toEqual(['call_a']);
    const a = out.find(m => m.role === 'assistant') as any;
    expect(a.reasoning_content).toBeUndefined();
  });

  it('DeepSeek 思考模型：带 tool_calls 的 / 当前轮的 assistant 补空 reasoning_content，更早的不动', () => {
    const out = prepareMessagesForRequest([
      { role: 'system', content: 's' },
      user('任务'),
      asst('call_a'),
      toolMsg('call_a'),
      { role: 'assistant', content: '旧轮次回复' },   // 后面还有 user → 不要求该字段
      user('继续'),
      { role: 'assistant', content: '当前轮回复' },   // 最后一个 user 之后 → 缺字段会 400
    ] as any, 'deepseek-flash') as any[];

    expect(pairingViolations(out)).toEqual([]);
    const assts = out.filter(m => m.role === 'assistant') as any[];
    expect(assts.find(a => Array.isArray(a.tool_calls)).reasoning_content).toBe('');
    expect(assts.find(a => a.content === '当前轮回复').reasoning_content).toBe('');
    expect(assts.find(a => a.content === '旧轮次回复').reasoning_content).toBeUndefined();
  });

  it('悬空 tool_calls + 思考模型缺字段同时存在：一次清洗全部解决', () => {
    const out = prepareMessagesForRequest([
      user('任务'),
      asst('call_a', 'call_b'),
      toolMsg('call_a', '真实结果'),
    ] as any, 'deepseek-v4-pro') as any[];

    expect(pairingViolations(out)).toEqual([]);
    expect(idsOf(out)).toEqual(['call_a', 'call_b']);
    expect((out.find(m => m.role === 'assistant') as any).reasoning_content).toBe('');
  });
});

// ═══════════════════════════════════════════════
// 4) runToolsLoop — 工具块顺序 / 收尾兜底 / 执行守卫 / 批内中断
// ═══════════════════════════════════════════════

function makeClientWith(responder: (params: any, n: number) => any) {
  const calls: any[] = [];
  const client = {
    chat: {
      completions: {
        create: async (params: any, _opts?: any) => {
          calls.push(JSON.parse(JSON.stringify(params)));
          return responder(params, calls.length - 1);
        },
      },
    },
  };
  return { client, calls };
}

const toolCallResp = (ids: string[], name = 'noop', args = '{"n":1}') => ({
  choices: [{
    message: {
      role: 'assistant',
      content: '',
      tool_calls: ids.map(id => ({ id, type: 'function', function: { name, arguments: args } })),
    },
    finish_reason: 'tool_calls',
  }],
  usage: { prompt_tokens: 20, completion_tokens: 5 },
});

const textResp = (text: string) => ({
  choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 20, completion_tokens: 5 },
});

function makeRegistry(execute: (req: any, n: number) => any) {
  const executed: string[] = [];
  return {
    executed,
    registry: {
      listToolsForAgent: () => [{
        name: 'noop',
        description: '测试用空工具',
        parameters: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
      }],
      getTool: (name: string) => (name === 'noop' ? { name } : undefined),
      execute: async (req: any) => {
        executed.push(req.id);
        return execute(req, executed.length - 1);
      },
    },
  };
}

const okResult = (req: any) => ({ callId: req.id, toolName: req.name, success: true, result: { ok: true }, durationMs: 1 });

describe('runToolsLoop — 工具块顺序 / 收尾兜底 / 执行守卫 / 批内中断', () => {
  it('重复调用硬停止留下悬空 tool_calls：收尾请求必须合法，真实结果不被占位符顶掉', async () => {
    const { client, calls } = makeClientWith((_p, n) => (n === 0 ? toolCallResp(['c1', 'c2', 'c3', 'c4', 'c5']) : textResp('最终答复')));
    const { registry: reg, executed } = makeRegistry(okResult);

    const res: any = await runToolsLoop({
      client,
      model: 'gpt-4o-mini',
      registry: reg,
      agentId: 'test-agent',
      messages: [{ role: 'system', content: 's' }, user('去干活')],
      maxIterations: 5,
    } as any);

    // 硬停止发生在第 4 次相同调用，第 5 个调用没有执行 → 历史里留下悬空声明
    expect(executed).toEqual(['c1', 'c2', 'c3', 'c4']);
    expect(res.stopReason).toBe('repeat_tool');
    expect(calls).toHaveLength(2);                    // 1 次工具轮 + 1 次收尾兜底
    const fin = calls[1].messages as any[];
    expect(pairingViolations(fin)).toEqual([]);       // 回归 FIX-FINAL-SANITIZE
    expect(idsOf(fin)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5']);
    for (const id of ['c1', 'c2', 'c3', 'c4']) {
      const t = fin.find((m: any) => m.role === 'tool' && m.tool_call_id === id);
      expect(String(t.content)).toContain('"ok":true');
    }
    expect(String(fin.find((m: any) => m.tool_call_id === 'c5').content)).toContain(OMITTED_MARK);
    expect(calls[1].tools).toBeUndefined();           // 收尾兜底不传 tools 字段
    expect(res.finalContent).toBe('最终答复');
    // 降级提示必须排在全部工具结果之后（回归 FIX-NUDGE-ORDER）
    const lastToolIdx = fin.map((m: any) => m.role).lastIndexOf('tool');
    const nudgeIdx = fin.findIndex((m: any) => m.role === 'user' && String(m.content).includes('系统提示'));
    expect(nudgeIdx).toBeGreaterThan(lastToolIdx);
  });

  it('同一批里触发降级提示：提示排在全部工具结果之后，三个真实结果都还在', async () => {
    const { client, calls } = makeClientWith((_p, n) => (n === 0 ? toolCallResp(['c1', 'c2', 'c3']) : textResp('完成')));
    const { registry: reg } = makeRegistry(okResult);

    const res: any = await runToolsLoop({
      client,
      model: 'gpt-4o-mini',
      registry: reg,
      agentId: 'test-agent',
      messages: [user('去干活')],
      maxIterations: 5,
    } as any);

    expect(res.stopReason).toBe('completed');
    expect(calls).toHaveLength(2);
    const second = calls[1].messages as any[];
    expect(pairingViolations(second)).toEqual([]);
    for (const id of ['c1', 'c2', 'c3']) {
      const t = second.find((m: any) => m.role === 'tool' && m.tool_call_id === id);
      expect(String(t.content)).toContain('"ok":true');   // 旧实现会在 c2 后插提示，把 c3 的真实结果当孤儿丢掉
    }
    const lastToolIdx = second.map((m: any) => m.role).lastIndexOf('tool');
    const nudgeIdx = second.findIndex((m: any) => m.role === 'user' && String(m.content).includes('系统提示'));
    expect(nudgeIdx).toBeGreaterThan(lastToolIdx);
  });

  it('registry.execute 抛异常：降级为失败结果，循环不崩，模型能看到错误并继续', async () => {
    const { client, calls } = makeClientWith((_p, n) => (n === 0 ? toolCallResp(['c1']) : textResp('换路子完成')));
    const { registry: reg } = makeRegistry(() => { throw new Error('boom'); });

    const res: any = await runToolsLoop({
      client,
      model: 'gpt-4o-mini',
      registry: reg,
      agentId: 'test-agent',
      messages: [user('去干活')],
      maxIterations: 5,
    } as any);

    expect(res.stopReason).toBe('completed');
    expect(res.finalContent).toBe('换路子完成');
    expect(res.toolResults).toHaveLength(1);
    expect(res.toolResults[0].success).toBe(false);
    expect(String(res.toolResults[0].error)).toContain('工具执行异常');
    expect(String(res.toolResults[0].error)).toContain('boom');
    const second = calls[1].messages as any[];
    expect(pairingViolations(second)).toEqual([]);
    expect(String(second.find((m: any) => m.role === 'tool').content)).toContain('boom');
  });

  it('registry.execute 返回非法值：同样降级为失败结果', async () => {
    const { client, calls } = makeClientWith((_p, n) => (n === 0 ? toolCallResp(['c1']) : textResp('完成')));
    const { registry: reg } = makeRegistry(() => null);

    const res: any = await runToolsLoop({
      client,
      model: 'gpt-4o-mini',
      registry: reg,
      agentId: 'test-agent',
      messages: [user('去干活')],
      maxIterations: 5,
    } as any);

    expect(res.toolResults[0].success).toBe(false);
    expect(String(res.toolResults[0].error)).toContain('非法结果');
    expect(pairingViolations(calls[1].messages as any[])).toEqual([]);
  });

  it('批内中断：signal.abort 后不再执行同批剩余工具，也不再打收尾 AI 调用', async () => {
    const controller = new AbortController();
    const { client, calls } = makeClientWith((_p, n) => (n === 0 ? toolCallResp(['c1', 'c2']) : textResp('不该出现的收尾回复')));
    const { registry: reg, executed } = makeRegistry((req: any) => {
      controller.abort();
      return okResult(req);
    });

    const res: any = await runToolsLoop({
      client,
      model: 'gpt-4o-mini',
      registry: reg,
      agentId: 'test-agent',
      messages: [user('去干活')],
      maxIterations: 5,
      signal: controller.signal,
    } as any);

    expect(executed).toEqual(['c1']);                 // c2 不能再执行（可能是写文件 / shell）
    expect(res.aborted).toBe(true);
    expect(res.stopReason).toBe('aborted');
    expect(calls).toHaveLength(1);                    // 没有第二次 AI 调用
    expect(String(res.finalContent)).toContain('中断');
  });
});
