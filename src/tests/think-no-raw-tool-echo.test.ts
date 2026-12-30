/**
 * think-no-raw-tool-echo.test.ts — 思考栏不再逐字复述工具原始返回（2026-12-30）
 *
 * 背景：用户反馈思考栏里反复出现 "exitCode 0"、"命令退出码 1"。
 * 链路排查结论：思考栏只吃模型的 reasoning_content（router.ts onThink / executor.ts onThink），
 * 引擎从未把 exitCode/stdout/stderr 写进 think 流 —— 是模型自己在思考里抄了工具返回字段。
 * 修法：system prompt 的「通用输出约束」里加一条硬约束，禁止复述原始返回字段，只写结论。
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

describe('思考过程约束进 system prompt', () => {
  it('prompt 含「禁止逐字复述工具原始返回字段」约束（带工具 / 不带工具都在）', () => {
    const router: any = mkRouter();
    const agent: any = {
      id: 'agent-test',
      displayName: '测试助手',
      personality: '你是一个助手',
      memorySummary: '',
      memoryFacts: {},
      pinnedFacts: {},
    };
    const chatPrompt = router.buildSystemPrompt(agent, undefined, undefined, undefined, false, '你好');
    expect(chatPrompt).toContain('禁止逐字复述工具原始返回字段');
    expect(chatPrompt).toContain('思考过程（reasoning）只写判断结论与下一步');

    const taskPrompt = router.buildSystemPrompt(agent, '跑一遍 tsc', undefined, undefined, false, '你好');
    expect(taskPrompt).toContain('禁止逐字复述工具原始返回字段');
  });
});
