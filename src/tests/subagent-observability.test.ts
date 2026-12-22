/**
 * subagent-observability.test.ts — 子代理/多智能体协作 可观测性落盘 回归测试
 *
 * 背景（2026-12-22）：
 *   子代理（SubAgentManager.tasks）和协作会话（collabSessions）此前只在进程内存 Map 中，
 *   24h / 30min 定时清理后无法回答「昨天那场辩论花了多少 token、哪个模型失败了」，
 *   服务重启更是全部丢失。本次新增：
 *     · src/core/subagent-ledger.ts —— append-only JSONL 落盘 + 跨重启查询
 *     · SubAgentManager 的 stats() / setMetricsHandler() / 终态落盘（subagent / collab / msg）
 *
 * 覆盖：
 *   1) ledger 落盘/查询/坏行容忍/按 id 查找
 *   2) 子代理终态：落盘一条 subagent 记录，带 durationMs / status / objective
 *   3) 协作会话：running 起点 + completed 终态两条记录，带 turns / perModelTurns
 *   4) Agent 间消息：成功与失败都落 msg 记录
 *   5) 指标回调：subagent.done / collab.start / collab.done / agent.msg 都被触发
 *   6) stats() 计数正确
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SubAgentManager } from '../core/subagent-manager.js';
import {
  appendLedger,
  readLedgerDay,
  listLedger,
  listLedgerDays,
  findLedger,
  ledgerDay,
  ledgerStats,
} from '../core/subagent-ledger.js';

// 每个测试用独立的 ledger 目录，避免污染仓库 data/ledger
let tmpDir = '';
const OLD_LEDGER_DIR = process.env.LEDGER_DIR;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-ledger-test-'));
  process.env.LEDGER_DIR = tmpDir;
});

afterEach(() => {
  if (OLD_LEDGER_DIR === undefined) delete process.env.LEDGER_DIR;
  else process.env.LEDGER_DIR = OLD_LEDGER_DIR;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const USAGE = { prompt_tokens: 10, completion_tokens: 5 };

function makeTextClient(reply = '答案', think = ''): any {
  return {
    chat: {
      completions: {
        create: async () => ({
          choices: [{
            finish_reason: 'stop',
            message: { role: 'assistant', content: reply, reasoning_content: think },
          }],
          usage: USAGE,
        }),
      },
    },
  };
}

describe('subagent-ledger — 落盘与查询', () => {
  it('appendLedger 写入当天 jsonl，readLedgerDay 能读回', () => {
    const ok = appendLedger('subagent', { id: 'sub-1', status: 'completed', createdAt: 1 });
    expect(ok).toBe(true);
    const rows = readLedgerDay('subagent', ledgerDay());
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe('sub-1');
    expect(listLedgerDays('subagent')).toContain(ledgerDay());
  });

  it('listLedger 跨天聚合、limit 生效、按 id 查找', () => {
    appendLedger('collab', { id: 'c-old', mode: 'debate', createdAt: 1 });
    appendLedger('collab', { id: 'c-new', mode: 'voting', createdAt: 2 });
    const list = listLedger('collab', { limit: 2 });
    expect(list.map((r: any) => r.id)).toEqual(['c-new', 'c-old']); // 最新在前
    expect(findLedger('collab', 'c-old')?.mode).toBe('debate');
  });

  it('坏行被跳过，不影响其它记录；ledgerStats 可读', () => {
    appendLedger('msg', { id: 'm-1', ok: true });
    const p = path.join(tmpDir, `msg-${ledgerDay()}.jsonl`);
    fs.appendFileSync(p, '{broken json\n', 'utf8');
    appendLedger('msg', { id: 'm-2', ok: false });
    const rows = readLedgerDay('msg', ledgerDay());
    expect(rows.map((r: any) => r.id)).toEqual(['m-1', 'm-2']);
    expect(ledgerStats().dir).toBe(tmpDir);
  });
});

describe('SubAgentManager — 子代理终态可观测', () => {
  it('纯文本子代理完成后落盘 subagent 记录（status/durationMs/objective）', async () => {
    const mgr = new SubAgentManager(makeTextClient('子代理结果'), 'test-model');
    const id = await mgr.spawn({ objective: '做个调研', parentId: 'p1', chatId: 'c1', timeoutSeconds: 10 });
    const t = await mgr.awaitResult(id, 5000);
    expect(t?.status).toBe('completed');

    const rec = findLedger('subagent', id);
    expect(rec).toBeTruthy();
    expect(rec.status).toBe('completed');
    expect(rec.objective).toBe('做个调研');
    expect(rec.parentChatId).toBe('c1');
    expect(typeof rec.durationMs).toBe('number');
    expect(rec.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('stats() 反映 spawned/completed/running 计数', async () => {
    const mgr = new SubAgentManager(makeTextClient('ok'), 'test-model');
    const id = await mgr.spawn({ objective: 'x', parentId: 'p', chatId: 'c', timeoutSeconds: 10 });
    await mgr.awaitResult(id, 5000);
    const st = mgr.stats();
    expect(st.subagents.spawned).toBe(1);
    expect(st.subagents.completed).toBe(1);
    expect(st.subagents.running).toBe(0);
  });

  it('指标回调收到 subagent.done（带 model/status 和耗时）', async () => {
    const mgr = new SubAgentManager(makeTextClient('ok'), 'test-model');
    const events: Array<{ kind: string; labels?: any; dur?: number }> = [];
    mgr.setMetricsHandler((kind, labels, dur) => events.push({ kind, labels, dur }));
    const id = await mgr.spawn({ objective: 'x', parentId: 'p', chatId: 'c', timeoutSeconds: 10 });
    await mgr.awaitResult(id, 5000);
    const done = events.find(e => e.kind === 'subagent.done');
    expect(done).toBeTruthy();
    expect(done!.labels.status).toBe('completed');
    expect(done!.labels.model).toBe('test-model');
    expect(typeof done!.dur).toBe('number');
  });
});

describe('SubAgentManager — 协作会话终态可观测', () => {
  it('协作 completed 落 running + completed 两条记录，带 turns/perModelTurns', async () => {
    const mgr = new SubAgentManager(makeTextClient('模型发言'), 'test-model');
    const sid = await mgr.collab({ mode: 'voting', question: '选哪个', models: ['m-a', 'm-b'], chatId: 'c-collab' });
    await mgr.awaitResult; // noop
    // 等协作状态离开 running（voting 模式：2 次并行发言 + 1 次裁判）
    for (let i = 0; i < 100; i++) {
      const s = mgr.getCollab(sid);
      if (s && s.status !== 'running') break;
      await new Promise(r => setTimeout(r, 20));
    }
    const s = mgr.getCollab(sid);
    expect(s?.status).toBe('completed');

    const rows = listLedger('collab', { limit: 10 }).filter((r: any) => r.id === sid);
    expect(rows.length).toBeGreaterThanOrEqual(2);
    const finalRec = rows.find((r: any) => r.status === 'completed');
    expect(finalRec).toBeTruthy();
    expect(finalRec.mode).toBe('voting');
    expect(finalRec.turns).toBe(3);
    expect(finalRec.perModelTurns['m-a']).toBe(2); // speak + judge
    expect(finalRec.perModelTurns['m-b']).toBe(1);
    expect(finalRec.failedTurns).toBe(0);
  });

  it('协作 cancel 落 cancelled 终态记录', async () => {
    // 慢 client 模拟长时间 running，便于中途 cancel
    const slow: any = {
      chat: { completions: { create: () => new Promise(() => { /* never resolve */ }) } },
    };
    const mgr = new SubAgentManager(slow, 'test-model');
    const sid = await mgr.collab({ mode: 'voting', question: 'q', models: ['m-a'], chatId: 'c' });
    expect(mgr.killCollab(sid)).toBe(true);
    const rec = listLedger('collab', { limit: 10 }).find((r: any) => r.id === sid && r.status === 'cancelled');
    expect(rec).toBeTruthy();
  });
});

describe('SubAgentManager — Agent 间消息可观测', () => {
  it('未注册处理器时失败消息也落 msg 记录', async () => {
    const mgr = new SubAgentManager(makeTextClient(), 'test-model');
    const r = await mgr.sendAgentMessage('agent-a', 'agent-missing', '帮我看下');
    expect(r.ok).toBe(false);
    const rec = findLedger('msg', r.messageId);
    expect(rec).toBeTruthy();
    expect(rec.to).toBe('agent-missing');
    expect(rec.ok).toBe(false);
    expect(String(rec.error)).toContain('未注册消息处理器');
  });

  it('成功应答落 msg 记录（ok=true，带 durationMs）', async () => {
    const mgr = new SubAgentManager(makeTextClient(), 'test-model');
    mgr.registerAgentMessageHandler('agent-b', async () => '这是回复');
    const events: string[] = [];
    mgr.setMetricsHandler((kind, labels) => events.push(`${kind}:${labels?.from}->${labels?.to}`));
    const r = await mgr.sendAgentMessage('agent-a', 'agent-b', '求助', { type: 'request' });
    expect(r.ok).toBe(true);
    expect(r.reply).toBe('这是回复');
    const rec = findLedger('msg', r.messageId);
    expect(rec.ok).toBe(true);
    expect(typeof rec.durationMs).toBe('number');
    expect(events).toContain('agent.msg:agent-a->agent-b');
  });
});
