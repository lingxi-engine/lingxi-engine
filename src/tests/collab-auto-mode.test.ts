/**
 * auto 协作模式测试（2026-12-12）
 * 覆盖：pickCollabMode 纯规则分类、collab() 的 auto 解析与默认轮次、
 *       killCollab 真正中断、事件分发、以及工具/前端/i18n 接线守卫。
 */
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  pickCollabMode,
  SubAgentManager,
  type CollabMode,
} from '../core/subagent-manager.js';

const root = process.cwd();

describe('pickCollabMode — auto 模式纯规则分类', () => {
  it('单模型 → review（没有对手，裁判=选手，退化为初稿→自审→修订）', () => {
    for (const q of ['对比一下 A 和 B', '翻译这段话', '随便聊聊', '']) {
      const r = pickCollabMode(q, 1);
      expect(r.mode, q).toBe('review');
      expect(r.reason, q).toBeTruthy();
    }
  });

  it('对比/争议类 → debate', () => {
    for (const q of ['对比一下 React 和 Vue 的优缺点', '该不该用微服务？', 'Python vs Rust 哪个更好', 'pros and cons of remote work']) {
      expect(pickCollabMode(q, 2).mode, q).toBe('debate');
    }
  });

  it('产出/修订类 → review（由动作词触发）', () => {
    for (const q of ['帮我润色这段文案', 'review my draft', '请修改这个方案', 'critique this essay', '优化一下初稿', '润色这篇文章']) {
      expect(pickCollabMode(q, 2).mode, q).toBe('review');
    }
  });

  it('择优类 → voting', () => {
    for (const q of ['三个框架里选哪个最好', '推荐一个最好的库', 'which one is best', 'vote on the title']) {
      expect(pickCollabMode(q, 2).mode, q).toBe('voting');
    }
  });

  it('复杂/可拆解 → orchestrator', () => {
    for (const q of ['帮我制定一个分步实施计划', 'research the market and build a roadmap', '如何搭建一个复杂的分布式系统']) {
      expect(pickCollabMode(q, 2).mode, q).toBe('orchestrator');
    }
  });

  it('串行转换类 → pipeline（「文章」是被操作对象，不能截胡 review）', () => {
    for (const q of ['把这篇文章翻译成英文', '翻译这篇文章', '总结这份报告', 'extract key points and convert to a table']) {
      expect(pickCollabMode(q, 2).mode, q).toBe('pipeline');
    }
  });

  it('开放讨论类 → roundtable', () => {
    for (const q of ['头脑风暴一下产品创意', '大家对远程办公有什么看法', 'brainstorm some ideas']) {
      expect(pickCollabMode(q, 2).mode, q).toBe('roundtable');
    }
  });

  it('超长问题（>400 字）→ orchestrator', () => {
    expect(pickCollabMode('请'.repeat(401), 2).mode).toBe('orchestrator');
  });

  it('通用问题 → voting 兜底，且每条分支都带 reason', () => {
    expect(pickCollabMode('今天天气如何', 2).mode).toBe('voting');
    for (const q of ['对比 A 和 B', '润色文案', '选最好的', '制定计划', '翻译这段', '头脑风暴', '今天天气如何', '']) {
      expect(pickCollabMode(q, 2).reason, q).toBeTruthy();
    }
  });

  it('优先级：争议 > 修订 > 择优', () => {
    expect(pickCollabMode('对比一下这两个方案的优缺点', 2).mode).toBe('debate');
    expect(pickCollabMode('优化这个方案，选出最佳的那个', 2).mode).toBe('review');
  });

  it('大小写不敏感；空问题/undefined 不崩', () => {
    expect(pickCollabMode('COMPARE A VS B', 2).mode).toBe('debate');
    expect(pickCollabMode(undefined as unknown as string, 2).mode).toBe('voting');
    expect(pickCollabMode(undefined as unknown as string, 1).mode).toBe('review');
  });
});

/** 只 mock 最底层的模型调用 collabSpeak，上面的 collabTurn/runCollab/controller 全走真实逻辑 */
function makeMgr(speak?: (...args: any[]) => Promise<string>) {
  const mgr = new SubAgentManager({ getProvider: vi.fn() } as any, 'm-a');
  vi.spyOn(mgr as any, 'collabSpeak').mockImplementation(
    speak || (async () => '回答内容')
  );
  return mgr;
}

describe('collab() — auto 模式解析与默认轮次', () => {
  it("mode:'auto' → session.mode 为解析结果，requestedMode='auto'，autoReason 有值", async () => {
    const mgr = makeMgr();
    const id = await mgr.collab({ question: '对比一下 A 和 B 的优缺点', mode: 'auto', models: ['m-a', 'm-b'] });
    const s = mgr.getCollab(id!);
    expect(s!.mode).toBe('debate');
    expect(s!.requestedMode).toBe('auto');
    expect(s!.autoReason).toContain('辩论');
  });

  it('auto 解析为 review 时同样默认 2 轮；roundtable/orchestrator/pipeline/voting 默认 1 轮', async () => {
    const cases: Array<[string, CollabMode, number]> = [
      ['润色这段文案', 'review', 2],
      ['头脑风暴一下', 'roundtable', 1],
      ['制定一个分步计划', 'orchestrator', 1],
      ['翻译这篇文章', 'pipeline', 1],
      ['今天天气如何', 'voting', 1],
    ];
    const mgr = makeMgr();
    for (const [q, mode, rounds] of cases) {
      const id = await mgr.collab({ question: q, mode: 'auto', models: ['m-a', 'm-b'] });
      const s = mgr.getCollab(id!);
      expect(s!.mode, q).toBe(mode);
      expect(s!.rounds, q).toBe(rounds);
      mgr.killCollab(id!);
    }
  });

  it('显式指定模式：requestedMode=该模式，autoReason 为空，轮次默认 1（不被 auto 逻辑污染）', async () => {
    const mgr = makeMgr();
    const id = await mgr.collab({ question: '对比 A 和 B', mode: 'debate', models: ['m-a', 'm-b'] });
    const s = mgr.getCollab(id!);
    expect(s!.mode).toBe('debate');
    expect(s!.requestedMode).toBe('debate');
    expect(s!.autoReason).toBeUndefined();
    expect(s!.rounds).toBe(1);
    mgr.killCollab(id!);
  });

  it('显式 rounds 优先于 auto 的默认轮次', async () => {
    const mgr = makeMgr();
    const id = await mgr.collab({ question: '润色这段文案', mode: 'auto', models: ['m-a', 'm-b'], rounds: 3 });
    expect(mgr.getCollab(id!)!.rounds).toBe(3);
    mgr.killCollab(id!);
  });

  it('auto + 单模型 → review（models 为空时回退到构造时的默认模型）', async () => {
    const mgr = makeMgr();
    const id = await mgr.collab({ question: '对比 A 和 B', mode: 'auto', models: [] });
    const s = mgr.getCollab(id!);
    expect(s!.mode).toBe('review');
    expect(s!.models).toEqual(['m-a']);
    expect(s!.autoReason).toContain('单模型');
    mgr.killCollab(id!);
  });
});

describe('killCollab — 真正中断，cancelled 不被覆盖', () => {
  it('取消后 controller 被 abort，状态保持 cancelled，所有 done 事件都不是 completed/failed', async () => {
    // 让模型调用挂起直到 abort，模拟长任务；abort 时像真实 fetch 一样抛 AbortError
    const mgr = makeMgr(async (_m: string, _s: string, _u: string, _ms: number, signal?: AbortSignal) => {
      return new Promise<string>((_resolve, reject) => {
        const err = Object.assign(new Error('aborted'), { name: 'AbortError' });
        if (signal?.aborted) return reject(err);
        signal?.addEventListener('abort', () => reject(err));
      });
    });
    const events: any[] = [];
    mgr.setCollabEventHandler((e) => events.push(e));
    const id = await mgr.collab({ question: '对比 A 和 B', mode: 'debate', models: ['m-a', 'm-b'] });
    const s = mgr.getCollab(id!)!;
    const ctl = (mgr as any).collabControllers.get(id);
    expect(ctl).toBeInstanceOf(AbortController);
    expect(mgr.killCollab(id!)).toBe(true);
    expect(ctl.signal.aborted).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(s.status).toBe('cancelled');
    const done = events.filter((e) => e.type === 'done' && e.sessionId === id);
    expect(done.length).toBeGreaterThan(0);
    for (const d of done) {
      expect(d.status).toBe('cancelled');
    }
  });

  it('未知 id / 已取消的会话 → false', async () => {
    const mgr = makeMgr();
    expect(mgr.killCollab('nope')).toBe(false);
    const id = await mgr.collab({ question: '对比 A 和 B', mode: 'debate', models: ['m-a', 'm-b'] });
    expect(mgr.killCollab(id!)).toBe(true);
    expect(mgr.killCollab(id!)).toBe(false);
  });
});

describe('协作事件分发 — 全局回调与每会话 onEvent 都能收到', () => {
  it('setCollabEventHandler 与 opts.onEvent 同时存在时，两者都收到同一 sessionId 的 turn/done 事件', async () => {
    const mgr = makeMgr();
    const global: any[] = [];
    const per: any[] = [];
    mgr.setCollabEventHandler((e) => global.push(e));
    const id = await mgr.collab({ question: '对比 A 和 B', mode: 'debate', models: ['m-a', 'm-b'], onEvent: (e: any) => per.push(e) });
    await new Promise((r) => setTimeout(r, 100));
    expect(global.filter((e) => e.sessionId === id && e.type === 'turn').length).toBeGreaterThan(0);
    expect(per.filter((e) => e.sessionId === id && e.type === 'turn').length).toBeGreaterThan(0);
    expect(global.some((e) => e.type === 'done' && e.sessionId === id)).toBe(true);
    expect(per.some((e) => e.type === 'done' && e.sessionId === id)).toBe(true);
  });

  it('事件携带 mode/question/chatId，面板渲染 autoReason 所需字段齐全', async () => {
    const mgr = makeMgr();
    const events: any[] = [];
    mgr.setCollabEventHandler((e) => events.push(e));
    const id = await mgr.collab({ question: '对比 A 和 B 的优缺点', mode: 'auto', models: ['m-a', 'm-b'], chatId: 'c1' });
    await new Promise((r) => setTimeout(r, 100));
    const done = events.find((e) => e.type === 'done' && e.sessionId === id);
    expect(done).toBeTruthy();
    expect(done.mode).toBe('debate');
    expect(done.question).toContain('优缺点');
    expect(done.chatId).toBe('c1');
    expect(done.status).toBe('completed');
  });
});

describe('接线守卫（文本扫描）', () => {
  const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

  it('collab_task 工具：mode 可省略且缺省为 auto（"推荐默认"必须是真的默认）', () => {
    const builtin = read('src/tools/builtin.ts');
    expect(builtin).toMatch(/validModes = \[[^\]]*'auto'/);
    expect(builtin).toContain('required: ["question"]');
    expect(builtin).not.toContain('required: ["mode"');
    expect(builtin).toContain('args.mode || "auto"');
    expect(builtin).toMatch(/enum: \["auto", "voting"/);
    expect(builtin).toMatch(/auto \(RECOMMENDED default/);
  });

  it('根目录 index.ts 挂了全局 setCollabEventHandler（HTTP 路径与 LLM 工具路径共用）', () => {
    const index = read('index.ts');
    expect(index).toMatch(/setCollabEventHandler\(/);
    // manager 层发裸 type（done/turn/...），这里统一加 collab. 前缀再广播
    expect(index).toContain('type: `collab.${evt.type}`');
  });

  it('前端：面板是只读展示（无发起表单），auto 徽标 + 取消按钮的 onclick 转义正确（回归：补丁丢反斜杠）', () => {
    const app = read('web/js/app.js');
    expect(app).toContain('function cancelCollab(');
    expect(app).toMatch(/window\.cancelCollab\s*=\s*cancelCollab/);
    // auto 徽标：requestedMode==='auto' && autoReason → 显示 (自动) 并以 title 展示理由
    expect(app).toContain("s.requestedMode==='auto' && s.autoReason");
    expect(app).toContain("esc(s.autoReason)");
    expect(app).toContain("t('collab.auto')");
    // 源码里是单引号 JS 字符串：双引号不转义，单引号必须转义为 \'
    // 生成 HTML 才是 onclick="cancelCollab('id')"
    expect(app).toContain(String.raw`onclick="cancelCollab(\''+esc(s.id)+'\')"`);
    expect(app).toContain(String.raw`onclick="toggleCollabThink(\''+esc(k)+'\')"`);
    // 反面：绝不能再出现裸露的 ''+esc(...)（那会让 node --check 直接报错）
    expect(app).not.toContain("cancelCollab(''+esc(s.id)+''");
  });

  it('i18n：collab.auto 与 collab.cancel 在 7 种语言里数量一致（每个语言块都有）', () => {
    const i18n = read('web/js/i18n.js');
    const count = (re: RegExp) => (i18n.match(re) || []).length;
    const cancel = count(/'collab\.cancel':/g);
    const auto = count(/'collab\.auto':/g);
    expect(cancel).toBeGreaterThanOrEqual(7);
    expect(auto).toBe(cancel);
  });

  it('两个 index.html 都有协作面板容器 collabList', () => {
    for (const p of ['web/index.html', 'web/chat/index.html']) {
      expect(read(p), p).toMatch(/id="collabList"/);
    }
  });
});
