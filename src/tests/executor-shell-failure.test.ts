/**
 * executor-shell-failure.test.ts — FIX-SHELL-EXIT + FIX-REPEAT-WINDOW 回归 (2026-12-30)
 *
 * 事故：scp+ssh 命令被默认 15s 超时杀掉，但 shell_exec 不抛异常 → registry success=true
 * → executor 的「连续失败熔断(6)」与「重复调用硬停止(4)」对 shell_exec 全部失效；
 * 且旧签名去重只比对紧邻上一次调用，模型穿插任意其他调用即重置计数 → 无限重试。
 *
 * 锁定：
 *  1) 非零退出 / 超时虽 success=true 也必须被改判为失败，连续 6 次熔断 tool_failures；
 *  2) 失败时 stdout/stderr/exitCode 仍喂回模型（保留诊断现场）；
 *  3) 相同 shell_exec 穿插 read_file 不再重置计数，窗口内累计 4 次硬停止 repeat_tool。
 */
import { describe, it, expect } from 'vitest';
import { runToolsLoop } from '../tools/executor.js';

const shellToolDef = { name: 'shell_exec', description: 'x', parameters: { type: 'object', properties: {} } } as any;
const readToolDef = { name: 'read_file', description: 'x', parameters: { type: 'object', properties: {} } } as any;

function tc(id: string, name: string, args: Record<string, any>) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

/** 每轮按 nextCalls(round) 返回 tool_calls；无 tools 的最终请求返回纯文本。 */
function makeClient(nextCalls: (round: number) => any[]) {
  let round = 0;
  return {
    chat: {
      completions: {
        async create(params: any) {
          if (!params.tools || !params.tools.length) {
            return { choices: [{ message: { role: 'assistant', content: 'done' } }] };
          }
          round++;
          return { choices: [{ message: { role: 'assistant', content: '', tool_calls: nextCalls(round) } }] };
        },
      },
    },
  };
}

/** shell_exec 恒返回 success=true（模拟旧 handler 不抛异常的行为），result 由用例注入。 */
function makeRegistry(shellResult: any) {
  return {
    listToolsForAgent: () => [shellToolDef, readToolDef],
    listTools: () => [shellToolDef, readToolDef],
    getTool: (n: string) => (n === 'shell_exec' ? shellToolDef : readToolDef),
    async execute(req: any) {
      if (req.name === 'shell_exec') {
        return { callId: req.id, toolName: 'shell_exec', success: true, result: shellResult, durationMs: 1 };
      }
      return { callId: req.id, toolName: req.name, success: true, result: { content: 'x' }, durationMs: 1 };
    },
  } as any;
}

const baseOpts = {
  model: 'gpt-test',
  messages: [{ role: 'user', content: 'go' }] as any,
  agentId: 'a',
};

describe('executor 对 shell_exec 失败的熔断 (FIX-SHELL-EXIT)', () => {
  it('非零退出被改判失败，连续 6 次熔断 tool_failures，且保留 stderr 现场', async () => {
    const client = makeClient((r) => [tc('c' + r, 'shell_exec', { command: `ssh host cat /f${r}` })]);
    const registry = makeRegistry({ stdout: '', stderr: 'Permission denied (publickey).', exitCode: 255 });
    const res = await runToolsLoop({
      ...baseOpts, client, registry, maxIterations: 20, availableTools: [shellToolDef],
    });
    expect(res.stopReason).toBe('tool_failures');
    expect(res.toolResults.length).toBe(6);
    expect(res.toolResults.every((t: any) => t.success === false)).toBe(true);
    const toolMsg = res.messages.find((m: any) => m.role === 'tool');
    expect(toolMsg.content).toContain('Permission denied');
    expect(toolMsg.content).toContain('255');
  }, 30000);

  it('超时结果（timedOut）同样改判失败并熔断', async () => {
    const client = makeClient((r) => [tc('t' + r, 'shell_exec', { command: `scp big${r}.bin server:/tmp/` })]);
    const registry = makeRegistry({ stdout: '', stderr: '', exitCode: -1, timedOut: true, error: '命令超时（15000ms）被强制终止' });
    const res = await runToolsLoop({
      ...baseOpts, client, registry, maxIterations: 20, availableTools: [shellToolDef],
    });
    expect(res.stopReason).toBe('tool_failures');
    expect(res.toolResults.every((t: any) => t.success === false)).toBe(true);
    expect(String(res.toolResults[0].error)).toContain('超时');
  }, 30000);
});

describe('executor 重复调用窗口去重 (FIX-REPEAT-WINDOW)', () => {
  it('相同 shell_exec 穿插 read_file 仍累计，第 4 次硬停止 repeat_tool', async () => {
    const cmd = 'scp -o BatchMode=yes a.txt server:/tmp/a.txt';
    const client = makeClient((r) => r % 2 === 1
      ? [tc('s' + r, 'shell_exec', { command: cmd })]
      : [tc('r' + r, 'read_file', { path: 'x.txt' })]);
    const registry = makeRegistry({ stdout: 'ok', exitCode: 0 });
    const res = await runToolsLoop({
      ...baseOpts, client, registry, maxIterations: 30, availableTools: [shellToolDef, readToolDef],
    });
    expect(res.stopReason).toBe('repeat_tool');
    const shellCalls = res.toolResults.filter((t: any) => t.toolName === 'shell_exec').length;
    expect(shellCalls).toBe(4);
  }, 30000);

  it('命令仅空白差异也视为同一签名（归一化去重）', async () => {
    const client = makeClient((r) => [tc('w' + r, 'shell_exec', { command: r % 2 === 1 ? 'ssh  host  echo ok' : 'ssh host echo ok' })]);
    const registry = makeRegistry({ stdout: 'ok', exitCode: 0 });
    const res = await runToolsLoop({
      ...baseOpts, client, registry, maxIterations: 30, availableTools: [shellToolDef],
    });
    expect(res.stopReason).toBe('repeat_tool');
    expect(res.toolResults.length).toBe(4);
  }, 30000);
});
