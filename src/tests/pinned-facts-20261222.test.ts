/**
 * 固定记忆（pinned_facts）—— 手动永久提示词记忆层回归测试（2026-12-22）
 *
 * 锁死不变式：
 *   1. agents 表有 pinned_facts 列（建表 SQL + 迁移 checks 都有，老库能自动 ALTER 补上）
 *   2. AgentDTO 暴露 pinnedFacts（rowToDTO 两条分支都映射）
 *   3. manager.update 接受 pinnedFacts 且写入 pinned_facts 列（UPDATE SQL 含该列）
 *   4. router 的 buildSystemPrompt 把 pinnedFacts 无条件注入（不参与 scheduleMemoryForReply 的
 *      maxFacts=5 配额、不做词面重叠过滤）—— 用户说「记住 X」，X 就每轮都在
 *   5. 自动记忆写入路径（updateAgentMemoryWithChecks / appendMemorySummary / reflectAgent）
 *      不碰 pinned_facts —— AI 不能改用户钉死的记忆
 *   6. GET /api/agents/:id/memory 返回 pinnedFacts；PUT 接受 pinnedFacts 并过滤空值
 *   7. 前端两份 HTML 都有固定记忆输入框（pinnedKeyInput/pinnedValInput），app.js 有
 *      renderPinnedMemory / addPinnedMemory / deletePinnedMemory
 *   8. i18n 7 种语言都有 memory.pinnedTitle 等 key
 *   9. 「📋 Agent」卡片不再 slice(0,600) 截断（多 Agent 时能看到全部）
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const root = process.cwd();
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

describe('pinned_facts 持久层', () => {
  it('建表 SQL 含 pinned_facts 列', () => {
    const db = read('src/storage/db.ts');
    // 在 agents 建表块内
    const agentsBlock = db.slice(db.indexOf('CREATE TABLE IF NOT EXISTS agents'), db.indexOf('CREATE TABLE IF NOT EXISTS agent_market'));
    expect(agentsBlock).toContain('pinned_facts');
  });

  it('迁移 checks 的 agents 列包含 pinned_facts（老库自动 ALTER）', () => {
    const db = read('src/storage/db.ts');
    expect(db).toMatch(/table: 'agents'[^\n]*pinned_facts/);
  });

  it('updateAgent 的 allowed 白名单含 pinned_facts（否则 PUT 写了也不入库）', () => {
    const db = read('src/storage/db.ts');
    const m = db.match(/export function updateAgent\(agentId: string, updates: Record<string, any>\) \{[\s\S]*?\n\}/);
    expect(m).toBeTruthy();
    expect(m![0]).toContain("'pinned_facts'");
  });
});

describe('AgentDTO / manager', () => {
  it('DTO 接口有 pinnedFacts', () => {
    const s = read('src/agents/manager.ts');
    expect(s).toContain('pinnedFacts: Record<string, string>');
  });

  it('rowToDTO 两条分支都映射 pinnedFacts', () => {
    const s = read('src/agents/manager.ts');
    expect(s).toMatch(/pinnedFacts: safeObj\(row\[13\]\)/);
    expect(s).toMatch(/pinnedFacts: safeObj\(row\.pinned_facts\)/);
  });

  it('manager.update 接受 pinnedFacts 并写 pinned_facts 列', () => {
    const s = read('src/agents/manager.ts');
    expect(s).toMatch(/updates\.pinnedFacts !== undefined/);
    expect(s).toMatch(/UPDATE agents SET[^\n]*pinned_facts=\?/);
  });

  it('pinnedFacts 不进入 memory 冲突护栏（AI 不能改）', () => {
    const s = read('src/agents/manager.ts');
    const upd = s.slice(s.indexOf('async update('), s.indexOf('setStatus('));
    // pinnedFacts 的处理块必须在 memory updateAgentMemoryWithChecks 之外
    expect(upd).toMatch(/if \(updates\.pinnedFacts !== undefined\)/);
  });
});

describe('router：pinnedFacts 每轮无条件注入', () => {
  it('buildSystemPrompt 读取并注入 pinnedFacts', () => {
    const s = read('src/core/router.ts');
    expect(s).toContain('pinned_facts 注入失败');
    expect(s).toMatch(/用户钉死的长期记忆/);
    expect(s).toMatch(/agent\.pinnedFacts \?\? agent\.pinned_facts/);
  });

  it('注入不经过 scheduleMemoryForReply 的 maxFacts=5 配额（独立 lines.push）', () => {
    const s = read('src/core/router.ts');
    // 找到 pinned 注入块，确认它在 scheduleMemoryForReply 之后独立 push
    const idxSched = s.indexOf('const scheduled = scheduleMemoryForReply(');
    const idxPinned = s.indexOf('用户钉死的长期记忆');
    expect(idxSched).toBeGreaterThan(0);
    expect(idxPinned).toBeGreaterThan(idxSched);
    // pinned 块不调用 scheduleMemoryForReply
    const pinnedBlock = s.slice(s.indexOf('// 20261222: pinned_facts'), idxPinned + 200);
    expect(pinnedBlock).not.toContain('scheduleMemoryForReply');
  });

  it('过滤 [object Object] 垃圾值', () => {
    const s = read('src/core/router.ts');
    const block = s.slice(s.indexOf('// 20261222: pinned_facts'), s.indexOf('// 实体只在和当前线索重叠时注入'));
    expect(block).toContain("[object Object]");
  });
});

describe('HTTP API：GET/PUT /api/agents/:id/memory', () => {
  it('GET 返回 pinnedFacts', () => {
    const s = read('index.ts');
    // 不用魔法数字窗口：锁定 GET 路由到紧随其后的 PUT 路由之间，加注释也不会误伤
    const start = s.indexOf("app.get('/api/agents/:id/memory'");
    const end = s.indexOf("app.put('/api/agents/:id/memory'", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(s.slice(start, end)).toContain('pinnedFacts: pinned');
  });

  it('PUT 接受 pinnedFacts 并清洗空值/截断', () => {
    const s = read('index.ts');
    const block = s.slice(s.indexOf("app.put('/api/agents/:id/memory'"), s.indexOf("app.get('/api/agents', requireAuth"));
    expect(block).toContain('pinnedFacts');
    expect(block).toContain('pinned_facts');
    expect(block).toMatch(/slice\(0, 500\)/);
  });
});

describe('前端：两份 HTML + app.js + i18n', () => {
  for (const p of ['web/index.html', 'web/chat/index.html']) {
    it(`${p} 有固定记忆输入区`, () => {
      const html = read(p);
      expect(html).toContain('id="pinnedMemoryBox"');
      expect(html).toContain('id="pinnedMemoryList"');
      expect(html).toContain('id="pinnedKeyInput"');
      expect(html).toContain('id="pinnedValInput"');
      expect(html).toMatch(/onclick="addPinnedMemory\(\)"/);
    });
  }

  it('app.js 有 renderPinnedMemory / addPinnedMemory / deletePinnedMemory', () => {
    const js = read('web/js/app.js');
    expect(js).toContain('function renderPinnedMemory()');
    expect(js).toContain('async function addPinnedMemory()');
    expect(js).toContain('async function deletePinnedMemory(');
    // loadMemoryContent 里接入
    expect(js).toMatch(/loadMemoryContent[\s\S]{0,800}_pinnedFacts = \(mem\.pinnedFacts/);
  });

  it('删除按钮用 data-key + 事件委托，不拼内联 onclick 字符串（引号注入/截断修复）', () => {
    const js = read('web/js/app.js');
    const block = js.slice(js.indexOf('function renderPinnedMemory()'), js.indexOf('async function addPinnedMemory()'));
    // 旧实现是 onclick="deletePinnedMemory(' + esc(k) + ')" —— esc 把 ' 转成 &#39;，HTML 解码后引号复活
    // 只看真正的 button 行（注释里说明历史问题不算）
    const buttonLines = block.split(/\r?\n/).filter(l => l.includes('<button'));
    expect(buttonLines.length).toBeGreaterThan(0);
    for (const l of buttonLines) expect(l).not.toContain('onclick');
    expect(block).toContain('data-key=');
    expect(block).toContain('pinned-del-btn');
    expect(block).toContain('addEventListener');
  });

  it('i18n 7 种语言都有固定记忆 key', () => {
    const i18n = read('web/js/i18n.js');
    for (const k of ['memory.pinnedTitle', 'memory.pinnedEmpty', 'memory.pinnedAdd', 'memory.pinnedAdded', 'memory.pinnedDeleted', 'memory.pinnedNeedBoth']) {
      const c = i18n.split(`'${k}'`).length - 1;
      expect(c, `${k} 应出现 7 次，实际 ${c}`).toBe(7);
    }
  });

  it('js 版本号已 bump（两份 HTML 同步）', () => {
    for (const p of ['web/index.html', 'web/chat/index.html']) {
      expect(read(p)).toMatch(/app\.js\?v=20261222h/);
      expect(read(p)).toMatch(/i18n\.js\?v=20261222e/);
    }
  });
});

describe('📋 Agent 卡片不再截断', () => {
  it('app.js adminAgents 不含 slice(0, 600)', () => {
    const js = read('web/js/app.js');
    const block = js.slice(js.indexOf('async function adminAgents()'), js.indexOf('async function adminSessions()'));
    expect(block).not.toContain('slice(0, 600)');
    expect(block).toContain('max-height:220px');
    expect(block).toContain('document.createElement');
  });
});
