/**
 * collab-resume.test.ts — 2027-01-01 EVOLVE-AUTONOMY B4 回归
 *
 * 背景：协作会话此前只活在内存，引擎重启/中断即失忆，失败即作废。
 * 本轮：turn/round/done/resumed 事件即检查点落盘（collab-checkpoint-<id>.json），
 *       resumeCollab 凭 id 从内存或磁盘恢复 transcript 续讨论至最终结论。
 * 覆盖：检查点读写/非法 id/损坏文件、完成即落盘、杀断后跨 manager 续跑、
 *       running/completed/未知 id 的边界、collab_task 工具 resume_session_id 接线。
 * 打桩模式与 collab-auto-mode.test.ts 一致：只 mock 最底层 collabSpeak，上层全走真实逻辑。
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SubAgentManager } from '../core/subagent-manager.js';
import { saveCollabCheckpoint, loadCollabCheckpoint } from '../core/subagent-ledger.js';
import { BUILTIN_TOOLS } from '../tools/builtin.js';

let tmpDir = '';
beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-collab-resume-'));
  process.env.LEDGER_DIR = tmpDir;
});
afterAll(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

function makeMgr(speak?: (...args: any[]) => Promise<string>) {
  const mgr = new SubAgentManager({ getProvider: vi.fn() } as any, 'm-a');
  vi.spyOn(mgr as any, 'collabSpeak').mockImplementation(speak || (async () => '回答内容'));
  return mgr;
}

async function waitFor(fn: () => boolean, ms = 10000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

describe('collab 检查点落盘 (EVOLVE-AUTONOMY B4)', () => {
  it('save/load 往返一致', () => {
    const snap = { id: 'collab-rt-1', mode: 'debate', question: 'q', models: ['m-a'], transcript: [{ round: 1, model: 'm-a', role: 'speak', content: 'hi' }], status: 'running' };
    expect(saveCollabCheckpoint('collab-rt-1', snap)).toBe(true);
    const got = loadCollabCheckpoint('collab-rt-1');
    expect(got).toBeTruthy();
    expect(got!.id).toBe('collab-rt-1');
    expect(got!.transcript).toHaveLength(1);
  });

  it('非法 id（路径穿越/空）拒绝读写', () => {
    expect(saveCollabCheckpoint('../evil', { id: '../evil' })).toBe(false);
    expect(loadCollabCheckpoint('../evil')).toBeNull();
    expect(saveCollabCheckpoint('', {})).toBe(false);
    expect(loadCollabCheckpoint('')).toBeNull();
    expect(loadCollabCheckpoint('a/b')).toBeNull();
  });

  it('损坏/不存在的检查点 → null，不抛', () => {
    expect(loadCollabCheckpoint('collab-no-such-id')).toBeNull();
    fs.writeFileSync(path.join(tmpDir, 'collab-checkpoint-collab-broken.json'), '{oops', 'utf8');
    expect(loadCollabCheckpoint('collab-broken')).toBeNull();
  });

  it('协作完成后检查点自动落盘且 status=completed', async () => {
    const mgr = makeMgr();
    const id = await mgr.collab({ question: '对比 A 和 B', mode: 'debate', models: ['m-a', 'm-b'], rounds: 1 });
    expect(id).toBeTruthy();
    const done = await waitFor(() => mgr.getCollab(id!)?.status === 'completed');
    expect(done).toBe(true);
    const snap = loadCollabCheckpoint(id!);
    expect(snap).toBeTruthy();
    expect(snap!.status).toBe('completed');
    expect(Array.isArray(snap!.transcript)).toBe(true);
    expect((snap!.transcript as unknown[]).length).toBeGreaterThan(0);
    expect(snap!.conclusion).toBeTruthy();
  }, 20000);
});

describe('resumeCollab — 断点续跑 (EVOLVE-AUTONOMY B4)', () => {
  it('杀断后跨 manager（模拟重启）从磁盘续跑至结论', async () => {
    const mgr1 = makeMgr(async () => { await new Promise((r) => setTimeout(r, 40)); return '第一轮发言'; });
    const id = await mgr1.collab({ question: '该不该用微服务？', mode: 'debate', models: ['m-a', 'm-b'], rounds: 2 });
    expect(id).toBeTruthy();
    // 等至少一条有效发言落盘，再杀断
    const gotTurn = await waitFor(() => (mgr1.getCollab(id!)?.transcript || []).some((t: any) => !t.failed && t.content));
    expect(gotTurn).toBe(true);
    mgr1.killCollab(id!);
    await waitFor(() => mgr1.getCollab(id!)?.status === 'cancelled');
    const snap = loadCollabCheckpoint(id!);
    expect(snap).toBeTruthy();
    const turnsBefore = (snap!.transcript as Array<{ failed?: boolean; content?: string }>).filter((t) => !t.failed && t.content).length;
    expect(turnsBefore).toBeGreaterThan(0);

    // 新 manager = 内存全空，只能靠磁盘检查点
    const mgr2 = makeMgr(async () => '续跑发言');
    expect(mgr2.getCollab(id!)).toBeUndefined();
    const r = await mgr2.resumeCollab(id!);
    expect(r.resumed).toBe(true);
    expect(r.error).toBeUndefined();
    const done = await waitFor(() => mgr2.getCollab(id!)?.status === 'completed');
    expect(done).toBe(true);
    const s = mgr2.getCollab(id!)!;
    expect(s.question).toBe('该不该用微服务？');
    expect(s.resumeCount).toBe(1);
    expect(s.conclusion).toBeTruthy();
    expect(s.transcript.length).toBeGreaterThan(turnsBefore);
    // 续跑完成后检查点同步为 completed
    expect(loadCollabCheckpoint(id!)!.status).toBe('completed');
  }, 30000);

  it('running 会话 → alreadyRunning，不重复起 runner', async () => {
    const mgr = makeMgr(async () => { await new Promise((r) => setTimeout(r, 500)); return '慢发言'; });
    const id = await mgr.collab({ question: 'q', mode: 'debate', models: ['m-a', 'm-b'], rounds: 1 });
    const r = await mgr.resumeCollab(id!);
    expect(r.alreadyRunning).toBe(true);
    expect(r.resumed).toBe(false);
    mgr.killCollab(id!);
  }, 15000);

  it('completed 会话 → 明确报错「无需续跑」', async () => {
    const mgr = makeMgr();
    const id = await mgr.collab({ question: 'q', mode: 'voting', models: ['m-a', 'm-b'], rounds: 1 });
    await waitFor(() => mgr.getCollab(id!)?.status === 'completed');
    const r = await mgr.resumeCollab(id!);
    expect(r.resumed).toBe(false);
    expect(String(r.error)).toContain('已完成');
  }, 20000);

  it('未知 id → 明确报错，不抛异常', async () => {
    const mgr = makeMgr();
    const r = await mgr.resumeCollab('collab-does-not-exist');
    expect(r.resumed).toBe(false);
    expect(String(r.error)).toContain('找不到会话');
  });

  it('零有效发言的中断会话 → 视同全新重跑也能出结论', async () => {
    const mgr1 = makeMgr(async () => { await new Promise((r) => setTimeout(r, 300)); return '来不及说完'; });
    const id = await mgr1.collab({ question: 'q', mode: 'debate', models: ['m-a', 'm-b'], rounds: 1 });
    await new Promise((r) => setTimeout(r, 60));
    mgr1.killCollab(id!);
    await waitFor(() => mgr1.getCollab(id!)?.status === 'cancelled');
    const mgr2 = makeMgr(async () => '重跑发言');
    const r = await mgr2.resumeCollab(id!);
    expect(r.resumed).toBe(true);
    const done = await waitFor(() => mgr2.getCollab(id!)?.status === 'completed');
    expect(done).toBe(true);
    expect(mgr2.getCollab(id!)!.conclusion).toBeTruthy();
  }, 30000);
});

describe('collab_task 工具接线 (EVOLVE-AUTONOMY B4)', () => {
  const tool = BUILTIN_TOOLS.find((t) => t.tool.name === 'collab_task')!;

  it('schema 暴露 resume_session_id 参数', () => {
    const props: any = (tool.tool as any).parameters?.properties || {};
    expect(props.resume_session_id).toBeTruthy();
    expect(String(props.resume_session_id.description)).toMatch(/Resume|续跑/);
  });

  it('description 告知模型可凭 sessionId 续跑', () => {
    expect(String(tool.tool.description)).toContain('resume_session_id');
  });

  it('未注入 manager 时带 resume_session_id 调用不崩（返回错误对象）', async () => {
    const r: any = await tool.handler({ resume_session_id: 'collab-x', _currentAgentId: 'a', _currentChatId: 'c' });
    expect(r).toBeTruthy();
    expect(r.error || r.sessionId).toBeTruthy();
  });
});
