/**
 * 固定记忆（pinned_facts）运行时测试（2026-12-22）
 * 直接调用 MessageRouter.buildSystemPrompt 验证：加了 pinnedFacts 的 agent，
 * 其 system prompt 里一定出现「用户钉死的长期记忆」段和具体条目（无条件、不受词面匹配影响）。
 */
import { describe, it, expect } from 'vitest';
import { MessageRouter } from '../core/router.js';

function mkRouter() {
  const db: any = {
    getChatMemory: () => undefined,
    prepare: () => ({ bind(){}, step(){}, getAsObject(){ return {}; }, free(){} }),
    lastInsertRowId: 0,
  };
  const manager: any = {};
  const aiHub: any = { listModels: () => [{ id: 'deepseek-flash' }], getDefaultModel: () => 'deepseek-flash' };
  return new MessageRouter(db, manager, aiHub);
}

describe('pinned_facts 真的进 system prompt', () => {
  it('有 pinnedFacts → prompt 含「用户钉死的长期记忆」段 + 条目原文', () => {
    const router: any = mkRouter();
    const agent: any = {
      id: 'agent-test',
      displayName: '测试助手',
      personality: '你是一个助手',
      memorySummary: '',
      memoryFacts: {},
      pinnedFacts: { '我的项目': '灵犀引擎', '我住哪': '上海浦东' },
    };
    // 传一个完全无关的 cue，证明 pinned 不受词面匹配影响
    const prompt = router.buildSystemPrompt(agent, undefined, undefined, undefined, false, '今天天气怎么样');
    expect(prompt).toContain('用户钉死的长期记忆');
    expect(prompt).toContain('我的项目：灵犀引擎');
    expect(prompt).toContain('我住哪：上海浦东');
  });

  it('无 pinnedFacts → 不出现该段（不影响旧行为）', () => {
    const router: any = mkRouter();
    const agent: any = {
      id: 'agent-test', displayName: '测试助手', personality: 'x',
      memorySummary: '', memoryFacts: {}, pinnedFacts: {},
    };
    const prompt = router.buildSystemPrompt(agent, undefined, undefined, undefined, false, '你好');
    expect(prompt).not.toContain('用户钉死的长期记忆');
  });

  it('pinnedFacts 里 [object Object] 垃圾值会被过滤（不注入）', () => {
    const router: any = mkRouter();
    const agent: any = {
      id: 'agent-test', displayName: '测试助手', personality: 'x',
      memorySummary: '', memoryFacts: {},
      pinnedFacts: { '好条目': '有价值', '坏条目': '[object Object]' },
    };
    const prompt = router.buildSystemPrompt(agent, undefined, undefined, undefined, false, '你好');
    expect(prompt).toContain('好条目：有价值');
    expect(prompt).not.toContain('坏条目');
  });

  it('pinnedFacts 以 JSON 字符串形式传入也能解析（DB 原始行形态）', () => {
    const router: any = mkRouter();
    const agent: any = {
      id: 'agent-test', displayName: '测试助手', personality: 'x',
      memorySummary: '', memoryFacts: {},
      pinnedFacts: JSON.stringify({ '口令': '芝麻开门' }),
    };
    const prompt = router.buildSystemPrompt(agent, undefined, undefined, undefined, false, '你好');
    expect(prompt).toContain('口令：芝麻开门');
  });
});
