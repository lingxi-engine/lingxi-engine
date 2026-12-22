/**
 * 多 AI 交互 auto 模式 / 单灵犀多智能体协作入口 / 群成员面板加成员 —— 回归测试（2026-12-22）
 *
 * 锁死不变式：
 *   1. /api/multi-ai 的 mode=auto 不是"不支持的模式"报错，而是用 pickChatMode 解析成具体模式
 *   2. 前端 multiAIMode 下拉有 auto 选项（两份 HTML）
 *   3. LAN 群组的 orchestrateAgentsCore 支持 auto（不再落到 free 兜底）
 *   4. DELETE /api/agents/:id 存在（前端 Agent 管理面板的删除/批量清理依赖它）
 *   5. 前端有 showAgentMgmt() 打开 Agent 管理面板 + 设置里有入口按钮
 *   6. 群成员面板有「＋ 添加成员」按钮（showAgentPicker(currentChat)）
 *   7. 前端有「新建 AI」入口（createAgentUI → POST /api/agents/register）
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const root = process.cwd();
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

describe('multi-ai auto 模式', () => {
  it('index.ts 的 /api/multi-ai 用 pickChatMode 解析 auto，不再返回不支持的模式', () => {
    const index = read('index.ts');
    expect(index).toContain("import { pickChatMode } from './src/core/chat-modes.js'");
    expect(index).toContain("if (requestedMode === 'auto')");
    expect(index).toContain('pickChatMode(String(message || \'\'), models.length)');
    // 不能再把 auto 当成 unknown 模式 throw/400
    expect(index).toMatch(/requestedMode === 'auto'[\s\S]{0,200}mt = picked\.mode/);
  });

  it('两份 HTML 的 multiAIMode 下拉都有 auto 选项', () => {
    for (const p of ['web/index.html', 'web/chat/index.html']) {
      const html = read(p);
      const m = html.match(/<select id="multiAIMode"[\s\S]*?<\/select>/);
      expect(m, p).toBeTruthy();
      expect(m![0], p).toMatch(/<option value="auto" data-i18n="mode\.auto">/);
    }
  });
});

describe('LAN 群组 orchestrateAgentsCore 支持 auto', () => {
  it('lan-social.ts 有 effMode 解析，不再让 auto 落到 else free', () => {
    const src = read('src/net/lan-social.ts');
    expect(src).toContain("import { pickChatMode } from '../core/chat-modes.js'");
    expect(src).toContain("if (mode === 'auto')");
    expect(src).toContain('let effMode = mode;');
    // 各分支用 effMode 而不是 mode
    expect(src).toContain("if (effMode === 'chain') {");
    for (const m of ['route', 'debate', 'roundtable', 'vote', 'brainstorm']) {
      expect(src, m).toContain(`else if (effMode === '${m}') {`);
    }
  });
});

describe('DELETE /api/agents/:id + DB deleteAgent', () => {
  it('db.ts 导出 deleteAgent（级联清理 participants / messages）', () => {
    const db = read('src/storage/db.ts');
    expect(db).toMatch(/export function deleteAgent\s*\(/);
    expect(db).toContain('DELETE FROM participants WHERE agent_id = ?');
    expect(db).toContain('DELETE FROM agents WHERE id = ?');
  });

  it('index.ts 挂了 app.delete(/api/agents/:id) 且 import 了 deleteAgent', () => {
    const index = read('index.ts');
    expect(index).toMatch(/app\.delete\('\/api\/agents\/:id',\s*requireAuth/);
    expect(index).toContain('deleteAgent as deleteAgentRow');
    expect(index).toContain('deleteAgentRow(id)');
  });
});

describe('群管理 / 智能体管理入口', () => {
  it('前端有 showAgentMgmt()（Agent 管理面板实际能被打开）', () => {
    const app = read('web/js/app.js');
    expect(app).toMatch(/function showAgentMgmt\(\)/);
    expect(app).toContain("agentMgmtOverlay");
  });

  it('设置面板里有「打开 Agent 管理」按钮（两份 HTML）', () => {
    for (const p of ['web/index.html', 'web/chat/index.html']) {
      expect(read(p), p).toContain('onclick="showAgentMgmt()"');
      expect(read(p), p).toContain('data-i18n="agentMgmt.open"');
    }
  });

  it('群成员面板有「＋ 添加成员」按钮（调 showAgentPicker(currentChat)）', () => {
    for (const p of ['web/index.html', 'web/chat/index.html']) {
      const html = read(p);
      const m = html.match(/id="membersPanel"[\s\S]*?<\/div>\s*<\/div>/);
      expect(m, p).toBeTruthy();
      expect(m![0], p).toContain('showAgentPicker(currentChat)');
      expect(m![0], p).toContain('data-i18n="members.addMember"');
    }
  });

  it('前端有「新建 AI」入口（createAgentUI → POST /api/agents/register）', () => {
    const app = read('web/js/app.js');
    expect(app).toMatch(/async function createAgentUI\(\)/);
    expect(app).toContain("'/api/agents/register', 'POST'");
    for (const p of ['web/index.html', 'web/chat/index.html']) {
      expect(read(p), p).toContain('onclick="createAgentUI()"');
      expect(read(p), p).toContain('data-i18n="agentMgmt.create"');
    }
  });

  it('i18n 新增 key 在 7 种语言里都有', () => {
    const i18n = read('web/js/i18n.js');
    for (const key of ["'agentMgmt.open'", "'agentMgmt.create'", "'members.addMember'"]) {
      expect(i18n.split(key).length - 1, key).toBeGreaterThanOrEqual(7);
    }
  });
});
