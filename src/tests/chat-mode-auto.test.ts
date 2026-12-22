/**
 * auto 协作模式 + 圆桌上下文 + 投票选项解析 回归测试（2026-12-22）
 *
 * 锁死不变式：
 *   1. pickChatMode 纯规则分类（按话题关键词 + agent 数量），每条分支都带 reason
 *   2. dispatchByMode('auto') 解析出具体模式，并带出 resolvedMode / autoReason
 *   3. 可用 AI < 2 时 auto → free（多角色模式无意义）
 *   4. 圆桌后续轮次的 prompt 带上一轮发言（修复前 content 为空）
 *   5. extractVoteOptions 支持 选项：A,B,C / A 还是 B / 1. A 2. B
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { pickChatMode, extractVoteOptions, dispatchByMode } from '../core/chat-modes.js';

const agents = [
  { id: 'a1', displayName: '甲', autonomy: 'full' },
  { id: 'a2', displayName: '乙', autonomy: 'full' },
  { id: 'a3', displayName: '丙', autonomy: 'full' },
];

describe('pickChatMode — 按话题自动选模式', () => {
  it('对比/争议类 → debate', () => {
    for (const q of ['对比一下 React 和 Vue 的优缺点', '该不该用微服务？', 'Python vs Rust 哪个更好', 'pros and cons of remote work']) {
      const r = pickChatMode(q, 3);
      expect(r.mode, q).toBe('debate');
      expect(r.reason, q).toBeTruthy();
    }
  });

  it('择优/表决类 → vote', () => {
    for (const q of ['三个框架里选哪个最好', '投票决定方案', 'which one is best', '最佳方案是什么']) {
      expect(pickChatMode(q, 3).mode, q).toBe('vote');
    }
  });

  it('创意发散类 → brainstorm', () => {
    for (const q of ['头脑风暴一下产品创意', '给我几个点子', '想些新思路', 'brainstorm some ideas']) {
      expect(pickChatMode(q, 3).mode, q).toBe('brainstorm');
    }
  });

  it('产出/加工类 → chain', () => {
    for (const q of ['帮我写一段产品介绍', '润色这段文案', '翻译这篇文章', '总结一下这份报告', 'write a draft']) {
      expect(pickChatMode(q, 3).mode, q).toBe('chain');
    }
  });

  it('开放讨论类 → roundtable', () => {
    for (const q of ['大家对远程办公怎么看', '聊聊这个话题', '你的看法是什么']) {
      expect(pickChatMode(q, 3).mode, q).toBe('roundtable');
    }
  });

  it('复杂/分工类 → route', () => {
    for (const q of ['帮我制定一个分步实施计划', '如何搭建分布式系统', '调研一下市场', '请'.repeat(130)]) {
      expect(pickChatMode(q, 3).mode, q).toBe('route');
    }
  });

  it('普通问答 → free', () => {
    const r = pickChatMode('今天天气怎么样', 3);
    expect(r.mode).toBe('free');
    expect(r.reason).toBeTruthy();
  });

  it('可用 AI < 2 → free（多角色模式无意义）', () => {
    for (const q of ['对比一下 A 和 B', '头脑风暴', '帮我写一段文案']) {
      const r = pickChatMode(q, 1);
      expect(r.mode, q).toBe('free');
      expect(r.reason, q).toContain('1 个 AI');
    }
  });

  it('空内容不崩，每条分支 reason 非空', () => {
    for (const q of ['', '   ', undefined as unknown as string]) {
      const r = pickChatMode(q, 3);
      expect(r.mode).toBeTruthy();
      expect(r.reason).toBeTruthy();
    }
  });
});

describe('dispatchByMode(auto) — 解析与透传', () => {
  it("mode='auto' → resolvedMode/autoReason 有值，按话题选中对应模式", async () => {
    const r = await dispatchByMode('c1', 'auto', 'u1', 'user', '对比 React 和 Vue 的优缺点', agents, null, {}, null);
    expect(r.resolvedMode).toBe('debate');
    expect(r.autoReason).toContain('辩论');
    expect(r.responses.length).toBeGreaterThan(0);
    // 辩论要有 summarize followUp
    expect(r.needsFollowUp).toBe(true);
  });

  it("mode='auto' + 单 AI → 解析为 free，且 resolvedMode='free'", async () => {
    const r = await dispatchByMode('c1', 'auto', 'u1', 'user', '对比 A 和 B', [agents[0]], null, {}, null);
    expect(r.resolvedMode).toBe('free');
    expect(r.responses.length).toBe(1);
  });

  it('显式模式：resolvedMode 等于入参，autoReason 为空', async () => {
    const r = await dispatchByMode('c1', 'debate', 'u1', 'user', '对比 A 和 B', agents, null, {}, null);
    expect(r.resolvedMode).toBe('debate');
    expect(r.autoReason).toBeUndefined();
  });

  it('auto 走 chain 时是严格串行（followUpContext.type=chain，needsFollowUp 不设）', async () => {
    const r = await dispatchByMode('c1', 'auto', 'u1', 'user', '帮我写一段产品介绍', agents, null, {}, null);
    expect(r.resolvedMode).toBe('chain');
    expect(r.followUpContext?.type).toBe('chain');
    expect(r.responses.length).toBeGreaterThan(0);
    expect(r.responses[0].customPrompt).toContain('链式协作');
  });

  it('auto 走 brainstorm 时带 followUp 三阶段 context', async () => {
    const r = await dispatchByMode('c1', 'auto', 'u1', 'user', '头脑风暴想几个创意点子', agents, null, {}, null);
    expect(r.resolvedMode).toBe('brainstorm');
    expect(r.followUpContext?.type).toBe('brainstorm');
    expect(r.followUpContext?.phase).toBe('converge');
  });
});

describe('extractVoteOptions — 选项解析', () => {
  it('显式「选项：A,B,C」', () => {
    expect(extractVoteOptions('请投票 选项：A, B, C')).toEqual(['A', 'B', 'C']);
    expect(extractVoteOptions('方案：微服务；单体；混合')).toEqual(['微服务', '单体', '混合']);
  });

  it('「A 还是 B」/「A or B」/「A vs B」', () => {
    expect(extractVoteOptions('今晚吃火锅还是烧烤')).toEqual(['今晚吃火锅', '烧烤']);
    expect(extractVoteOptions('use tabs or spaces')).toEqual(['tabs', 'spaces']);
    expect(extractVoteOptions('MySQL vs PostgreSQL')).toEqual(['MySQL', 'PostgreSQL']);
  });

  it('编号列表 1. A 2. B', () => {
    const r = extractVoteOptions('请选一个：\n1. 方案一\n2. 方案二\n3. 方案三');
    expect(r).toEqual(['方案一', '方案二', '方案三']);
  });

  it("解析不出来 → 兜底 ['方案A','方案B']（既有行为不回归）", () => {
    expect(extractVoteOptions('你选哪个？')).toEqual(['方案A', '方案B']);
    expect(extractVoteOptions('')).toEqual(['方案A', '方案B']);
  });

  it('选项过多截断到 8 个（防 prompt 爆炸）', () => {
    const many = Array.from({ length: 12 }, (_, i) => '选项' + i).join(',');
    expect(extractVoteOptions('选项：' + many).length).toBe(8);
  });
});

describe('圆桌上下文传递 — 修复后每轮都能看到上一轮发言', () => {
  it('dispatchRoundtableNext 传入上一轮发言 → prompt 含上轮内容', async () => {
    const { dispatchRoundtableNext } = await import('../core/chat-modes.js');
    const prev = [
      { agentId: 'a1', agentName: '甲', content: '第一轮 AI 说的私有内容 AAAA' },
      { agentId: 'a2', agentName: '乙', content: '第一轮 AI 说的私有内容 BBBB' },
    ];
    const next = dispatchRoundtableNext('c1', agents, 1, 3, prev);
    expect(next).toBeTruthy();
    expect(next!.responses.length).toBe(agents.length);
    for (const r of next!.responses) {
      expect(r.customPrompt).toContain('AAAA');
      expect(r.customPrompt).toContain('BBBB');
    }
  });

  it('总结阶段（round>=maxRounds）prompt 含各方发言', async () => {
    const { dispatchRoundtableNext } = await import('../core/chat-modes.js');
    const prev = [{ agentId: 'a1', agentName: '甲', content: '最终轮总结素材 ZZZZ' }];
    const r = dispatchRoundtableNext('c1', agents, 3, 3, prev);
    expect(r!.responses[0].stage).toBe('总结发言');
    expect(r!.responses[0].customPrompt).toContain('ZZZZ');
  });

  it('不传 prevRound 时行为不变（向后兼容，已有测试依赖）', async () => {
    const { dispatchRoundtableNext } = await import('../core/chat-modes.js');
    const r = dispatchRoundtableNext('c1', agents, 1, 3);
    expect(r!.responses.length).toBe(agents.length);
    expect(r!.responses[0].customPrompt).toContain('第 2 轮');
  });
});

describe('接线守卫：CHAT_MODES 白名单含 auto + 前端下拉有自动选项', () => {
  const root = process.cwd();
  const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

  it('db.ts 的 CHAT_MODES 含 auto（否则 setChatMode 会拒绝保存）', () => {
    const db = read('src/storage/db.ts');
    expect(db).toMatch(/CHAT_MODES\s*=\s*\[[^\]]*'auto'/);
  });

  it('两份 HTML 的 chatModeSelect 都有 auto 选项 + i18n 有 mode.auto', () => {
    for (const p of ['web/index.html', 'web/chat/index.html']) {
      expect(read(p), p).toMatch(/option value="auto" data-i18n="mode\.auto"/);
    }
    expect(read('web/js/i18n.js')).toContain("'mode.auto'");
  });

  it('app.js 处理 chat.mode.auto 事件并弹提示', () => {
    const app = read('web/js/app.js');
    expect(app).toContain("case 'chat.mode.auto'");
    expect(app).toContain('chat.autoModeToast');
  });
});

