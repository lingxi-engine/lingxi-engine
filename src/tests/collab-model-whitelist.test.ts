/**
 * FIX-COLLAB-MODEL-WHITELIST 回归测试
 *
 * 背景：collab_task 的 models 参数此前未经校验直接透传给网关。
 * LLM 幻觉出一个不存在的模型名（如 "gpt-99-turbo"）也能成功起会话，
 * 直到网关侧才报错，整场协作白跑，且前端只看到一个含糊的失败。
 *
 * 本测试锁定三件事：
 *   1) 未注入白名单提供器时，collab_task 保持原行为（向后兼容，不误伤）
 *   2) 注入后，非法模型名被入口拦截，返回 error + availableModels + hint
 *   3) 注入后，合法模型名正常透传给 SubAgentManager.collab()
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setSubAgentManager, setModelListProvider } from '../tools/builtin.js';

// collab_task 的 handler 是模块内私有函数，通过 BUILTIN_TOOLS（{tool, handler} 数组）取到再调用
import { BUILTIN_TOOLS } from '../tools/builtin.js';

const entry = BUILTIN_TOOLS.find((e: any) => e.tool?.name === 'collab_task');
if (!entry) throw new Error('collab_task 工具未注册');

type Handler = (args: Record<string, any>) => Promise<any>;
const handler = entry.handler as Handler;

describe('FIX-COLLAB-MODEL-WHITELIST: collab_task 模型白名单', () => {
  let fakeMgr: { collab: ReturnType<typeof vi.fn>; getCollab: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    fakeMgr = {
      collab: vi.fn(async (opts: any) => {
        return 'sess-' + (opts.models?.join('_') || 'default');
      }),
      getCollab: vi.fn(() => ({ mode: 'voting', autoReason: 'test', rounds: 1 })),
    };
    setSubAgentManager(fakeMgr as any);
    setModelListProvider(null); // 每个用例自己决定是否注入
  });

  it('未注入白名单提供器时保持原行为，不拦截', async () => {
    setModelListProvider(null);
    const r = await handler({ question: 'q', mode: 'voting', models: ['totally-fake-model'] });
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(fakeMgr.collab).toHaveBeenCalledTimes(1);
  });

  it('注入后：非法模型名被入口拦截，不进入 collab()', async () => {
    setModelListProvider(() => ['deepseek-v4-pro', 'qwen3.7-max']);
    const r = await handler({ question: 'q', mode: 'voting', models: ['gpt-99-turbo'] });
    expect(r.error).toContain('模型不可用');
    expect(r.error).toContain('gpt-99-turbo');
    expect(Array.isArray(r.availableModels)).toBe(true);
    expect(r.availableModels).toContain('deepseek-v4-pro');
    expect(typeof r.hint).toBe('string');
    expect(fakeMgr.collab).not.toHaveBeenCalled();
  });

  it('注入后：混合合法/非法 → 整体拒绝并列出全部非法项', async () => {
    setModelListProvider(() => ['deepseek-v4-pro', 'qwen3.7-max']);
    const r = await handler({
      question: 'q',
      mode: 'voting',
      models: ['deepseek-v4-pro', 'nope-1', 'nope-2'],
    });
    expect(r.error).toContain('nope-1');
    expect(r.error).toContain('nope-2');
    expect(r.error).not.toContain('deepseek-v4-pro');
    expect(fakeMgr.collab).not.toHaveBeenCalled();
  });

  it('注入后：全部合法 → 正常透传给 collab()', async () => {
    setModelListProvider(() => ['deepseek-v4-pro', 'qwen3.7-max']);
    const r = await handler({ question: 'q', mode: 'voting', models: ['deepseek-v4-pro', 'qwen3.7-max'] });
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(fakeMgr.collab).toHaveBeenCalledTimes(1);
    const passed = (fakeMgr.collab as any).mock.calls[0][0];
    expect(passed.models).toEqual(['deepseek-v4-pro', 'qwen3.7-max']);
  });

  it('注入后：models 为空数组 → 不校验，走默认模型', async () => {
    setModelListProvider(() => ['deepseek-v4-pro']);
    const r = await handler({ question: 'q', mode: 'voting', models: [] });
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(fakeMgr.collab).toHaveBeenCalledTimes(1);
  });

  it('注入后：models 含非字符串 → 被过滤掉，不参与校验', async () => {
    setModelListProvider(() => ['deepseek-v4-pro']);
    const r = await handler({ question: 'q', mode: 'voting', models: ['deepseek-v4-pro', 123, null] });
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    const passed = (fakeMgr.collab as any).mock.calls[0][0];
    expect(passed.models).toEqual(['deepseek-v4-pro']);
  });

  it('提供器抛异常时降级为不校验，不阻断正常调用', async () => {
    setModelListProvider(() => { throw new Error('hub exploded'); });
    const r = await handler({ question: 'q', mode: 'voting', models: ['whatever-model'] });
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(fakeMgr.collab).toHaveBeenCalledTimes(1);
  });
});
