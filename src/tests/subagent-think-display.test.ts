/**
 * subagent-think-display.test.ts — 子代理思考过程（reasoning_content）不再被丢弃 回归测试
 *
 * 背景（2026-12-08 用户反馈「子代理不显示思考」）：
 *   · 主回复路径早已通过 router.ts onThink → agent.streaming.think 显示思考
 *   · 但子代理有 3 处独立副本完全没接：runToolsLoop 没传 onThink、纯文本模式只取 content、
 *     collabSpeak 只取 content —— 推理模型的 reasoning_content 在子代理路径被直接丢弃
 *
 * 覆盖：
 *   1) 工具模式：每轮模型调用的 reasoning_content 累积到 task.reasoning，并以 onProgress('think') 推出
 *   2) 纯文本模式（无工具）：reasoning_content 同样被接住
 *   3) collabSpeak：onThink 回调能收到 reasoning_content
 */
import { describe, it, expect } from 'vitest';
import { SubAgentManager } from '../core/subagent-manager.js';

const USAGE = { prompt_tokens: 100, completion_tokens: 20 };
const NOOP_TOOL = {
  name: 'noop',
  description: '测试用空工具',
  parameters: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
};

function makeRegistry() {
  return {
    listToolsForAgent: () => [NOOP_TOOL],
    getTool: (name: string) => (name === 'noop' ? NOOP_TOOL : undefined),
    execute: async (req: any) => ({ callId: req.id, toolName: req.name, success: true, result: { ok: true }, durationMs: 1 }),
  };
}

describe('SubAgentManager — 思考过程不再被丢弃', () => {
  it('工具模式：每轮 reasoning_content 累积到 task.reasoning 并以 think 步骤推出', async () => {
    let call = 0;
    const client = {
      chat: {
        completions: {
          create: async () => {
            call++;
            if (call === 1) {
              return {
                choices: [{
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: '',
                    reasoning_content: '【思考1】先调工具',
                    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'noop', arguments: '{"n":1}' } }],
                  },
                }],
                usage: USAGE,
              };
            }
            return {
              choices: [{
                finish_reason: 'stop',
                message: { role: 'assistant', content: '最终结论', reasoning_content: '【思考2】工具结果够用了' },
              }],
              usage: USAGE,
            };
          },
        },
      },
    };
    const mgr = new SubAgentManager(client as any, 'test-model');
    const thinkSteps: string[] = [];
    const id = await mgr.spawn({
      objective: '测试',
      parentId: 'p',
      chatId: 'c',
      timeoutSeconds: 20,
      toolRegistry: makeRegistry() as any,
      agentIdForTools: 'test-agent',
      onProgress: (step: string, _status: string, output?: string) => {
        if (step === 'think') thinkSteps.push(String(output || ''));
      },
    });
    const t = await mgr.awaitResult(id, 15000);

    expect(t?.status).toBe('completed');
    expect(t?.result).toContain('最终结论');
    // 两轮模型调用的思考都要在
    expect(t?.reasoning).toContain('【思考1】');
    expect(t?.reasoning).toContain('【思考2】');
    // 每轮以 think 步骤推出，供 index.ts 广播 subagent.think
    expect(thinkSteps.length).toBeGreaterThanOrEqual(2);
    expect(thinkSteps.join('')).toBe(t?.reasoning);
  });

  it('纯文本模式（无工具）：reasoning_content 同样被接住', async () => {
    const client = {
      chat: {
        completions: {
          create: async () => ({
            choices: [{
              finish_reason: 'stop',
              message: { role: 'assistant', content: '纯文本答案', reasoning_content: '【纯文本思考】' },
            }],
            usage: USAGE,
          }),
        },
      },
    };
    const mgr = new SubAgentManager(client as any, 'test-model');
    const thinkSteps: string[] = [];
    const id = await mgr.spawn({
      objective: '测试',
      parentId: 'p',
      chatId: 'c',
      timeoutSeconds: 20,
      onProgress: (step: string, _status: string, output?: string) => {
        if (step === 'think') thinkSteps.push(String(output || ''));
      },
    });
    const t = await mgr.awaitResult(id, 15000);

    expect(t?.status).toBe('completed');
    expect(t?.result).toBe('纯文本答案');
    expect(t?.reasoning).toBe('【纯文本思考】');
    expect(thinkSteps).toEqual(['【纯文本思考】']);
  });

  it('collabSpeak：onThink 回调能收到 reasoning_content', async () => {
    const client = {
      chat: {
        completions: {
          create: async () => ({
            choices: [{
              finish_reason: 'stop',
              message: { role: 'assistant', content: '发言内容', reasoning_content: '【协作思考】' },
            }],
            usage: USAGE,
          }),
        },
      },
    };
    const mgr = new SubAgentManager(client as any, 'test-model');
    const got: string[] = [];
    const ctrl = new AbortController();
    const out = await (mgr as any).collabSpeak('m', 'sys', 'usr', 5000, ctrl.signal, (c: string) => got.push(c));

    expect(out).toBe('发言内容');
    expect(got).toEqual(['【协作思考】']);
  });
});
