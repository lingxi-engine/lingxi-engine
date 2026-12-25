/**
 * FIX-COLLAB-MODEL-ROUTE(2026-12-24) 回归测试
 *
 * 根因（实测）：collabSpeak 直接用构造时的默认 aiClient（生产为 deepseek 通道），
 * 请求 kimi-k3.1-pro / qwen4-max / minimax-m3.1-flash 等别家模型时，
 * 请求仍被发到 api.deepseek.com → 100% 400。
 * 生产日志统计：collab/subagent collab 场景 100% 调用落在 api.deepseek.com，
 * 非 deepseek 模型 0 成功；其它场景（主回复/子代理 spawn）则正常路由到
 * nvidia / openrouter / stepfun / moonshot。
 *
 * 覆盖：
 *  1) collabSpeak 走 clientResolver 返回的客户端 + resolvedModel
 *  2) 无 resolver → 回退默认客户端（向后兼容）
 *  3) resolver 抛异常 / 返回 null → 回退默认客户端，发言不炸
 *  4) 源码守卫：collabSpeak 不再直接 this.aiClient.chat.completions.create
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { SubAgentManager } from '../core/subagent-manager.js';

const ROOT = path.resolve(__dirname, '../..');

type Cap = Array<{ tag: string; model: string }>;

function fakeClient(tag: string, cap: Cap) {
  return {
    chat: {
      completions: {
        create: async (args: any) => {
          cap.push({ tag, model: args.model });
          return { choices: [{ message: { content: 'ok-' + tag }, finish_reason: 'stop' }] };
        },
      },
    },
  };
}

/** 直接调用私有 collabSpeak（不经网络、不经会话） */
async function speak(mgr: SubAgentManager, model: string) {
  return (mgr as any).collabSpeak(model, 'sys', 'user', 5000, undefined, undefined);
}

describe('collabSpeak 按模型解析客户端（FIX-COLLAB-MODEL-ROUTE）', () => {
  it('resolver 存在：用 resolver 客户端 + resolvedModel，不用默认客户端', async () => {
    const cap: Cap = [];
    const asked: Array<string | undefined> = [];
    const mgr = new SubAgentManager(fakeClient('default', cap), 'deepseek-flash');
    mgr.setClientResolver((m) => {
      asked.push(m);
      return { client: fakeClient('resolved', cap), resolvedModel: 'moonshot/' + m };
    });
    const out = await speak(mgr, 'kimi-k3.1-pro');
    expect(out).toBe('ok-resolved');
    expect(asked).toEqual(['kimi-k3.1-pro']);
    expect(cap).toHaveLength(1);
    expect(cap[0]).toEqual({ tag: 'resolved', model: 'moonshot/kimi-k3.1-pro' });
  });

  it('多模型混用：每个模型各自解析，绝不全部落到默认客户端', async () => {
    const cap: Cap = [];
    const mgr = new SubAgentManager(fakeClient('deepseek', cap), 'deepseek-flash');
    mgr.setClientResolver((m) => ({
      client: fakeClient(String(m).split(/[/-]/)[0], cap),
      resolvedModel: String(m),
    }));
    await speak(mgr, 'kimi-k3.1-pro');
    await speak(mgr, 'qwen4-max');
    await speak(mgr, 'minimax-m3.1-flash');
    expect(cap.map((c) => c.tag)).toEqual(['kimi', 'qwen4', 'minimax']);
    expect(cap.some((c) => c.tag === 'deepseek')).toBe(false);
  });

  it('无 resolver：回退默认客户端，旧行为不变', async () => {
    const cap: Cap = [];
    const mgr = new SubAgentManager(fakeClient('default', cap), 'deepseek-flash');
    const out = await speak(mgr, 'deepseek-flash');
    expect(out).toBe('ok-default');
    expect(cap).toEqual([{ tag: 'default', model: 'deepseek-flash' }]);
  });

  it('resolver 返回 null：回退默认客户端，发言不炸', async () => {
    const cap: Cap = [];
    const mgr = new SubAgentManager(fakeClient('default', cap), 'deepseek-flash');
    mgr.setClientResolver(() => null as any);
    const out = await speak(mgr, 'kimi-k3.1-pro');
    expect(out).toBe('ok-default');
    expect(cap).toEqual([{ tag: 'default', model: 'kimi-k3.1-pro' }]);
  });

  it('resolver 抛异常：回退默认客户端，发言不炸', async () => {
    const cap: Cap = [];
    const mgr = new SubAgentManager(fakeClient('default', cap), 'deepseek-flash');
    mgr.setClientResolver(() => {
      throw new Error('hub down');
    });
    const out = await speak(mgr, 'qwen4-max');
    expect(out).toBe('ok-default');
    expect(cap).toHaveLength(1);
  });

  it('源码守卫：collabSpeak 不再直接用 this.aiClient 建请求', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/core/subagent-manager.ts'), 'utf8');
    const i = src.indexOf('private async collabSpeak(');
    expect(i).toBeGreaterThan(-1);
    // 2026-12-25：collabSpeak 已拆成 collabSpeak + collabSpeakOnce；resolveCollabClient(
    //   在 collabSpeakOnce 里（第二个块注释之后），原 2200 窗口不够 → 取到「再下一个块注释」为止。
    const onceDoc = src.indexOf('/**', i + 1);
    const endDoc = onceDoc > -1 ? src.indexOf('/**', onceDoc + 3) : -1;
    const body = src.slice(i, endDoc > -1 ? endDoc : src.length);
    expect(body).toContain('resolveCollabClient(');
    expect(body).not.toContain('this.aiClient.chat.completions.create');
  });
});
