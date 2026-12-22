/**
 * agent-default-skills.test.ts — AgentManager.register 默认技能兜底 回归测试
 *
 * 背景（2026-12-22）：
 *   createAgent() 的 INSERT 不写 skills 列（DEFAULT '[]'），而 manager.register() 只在
 *   dto.skills?.length 非空时才 bindSkills → 启动后新建的 agent（POST /api/agents/register、
 *   注册 auto_default、用户名注册三条路径）在 ToolRegistry 里没有任何技能，日志 generateReply
 *   tools=0，联网搜索等工具对 AI 员工完全不可用（只有启动时 setupDemoData() 补绑的老 agent 正常）。
 *
 * 修复：register() 在 toolRegistry 存在时，空技能默认绑定 ['general-assistant']。
 * 本测试锁死该行为，防止回归。
 */
import { describe, it, expect } from 'vitest';
import { AgentManager } from '../agents/manager.js';

function makeFakeDb(skills: string) {
  const store = new Map<string, any>();
  return {
    createAgent: (id: string) => {
      const row = baseRow(skills);
      row.id = id;
      store.set(id, row);
      return row;
    },
    getAgent: (id: string) => store.get(id),
    listAgents: () => Array.from(store.values()),
    queryOne: () => null,
    run: () => ({ changes: 1 }),
  };
}

function makeFakeRegistry() {
  const bound = new Map<string, string[]>();
  return {
    bound,
    bindSkills(agentId: string, skills: string[]) { bound.set(agentId, skills.slice()); },
  };
}

const baseRow = (skills: string) => ({
  id: 'agent-u1-abc123',
  user_id: 'u1',
  display_name: '测试员工',
  model: 'deepseek-flash',
  model_source: 'auto',
  personality: '',
  autonomy: 'semi',
  skills,
  memory_summary: '',
  memory_facts: '{}',
  personality_dims: '{}',
  status: 'online',
  created_at: Date.now(),
});

describe('AgentManager.register 默认技能兜底', () => {
  it('新 agent skills=[] 时自动绑定 general-assistant', () => {
    const reg = makeFakeRegistry();
    const mgr = new AgentManager(makeFakeDb('[]') as any, {} as any, reg as any);
    const dto = mgr.register('u1', '测试员工');
    expect(dto.skills).toEqual(['general-assistant']);
    expect(reg.bound.get(dto.id)).toEqual(['general-assistant']);
  });

  it('已有显式技能时不被默认值覆盖', () => {
    const reg = makeFakeRegistry();
    const mgr = new AgentManager(makeFakeDb('["data-analyst"]') as any, {} as any, reg as any);
    const dto = mgr.register('u1', '测试员工');
    expect(dto.skills).toEqual(['data-analyst']);
    expect(reg.bound.get(dto.id)).toEqual(['data-analyst']);
  });

  it('没有 toolRegistry 时不报错', () => {
    const mgr = new AgentManager(makeFakeDb('[]') as any, {} as any);
    const dto = mgr.register('u1', '测试员工');
    expect(dto.id).toMatch(/^agent-u1-/);
  });
});
