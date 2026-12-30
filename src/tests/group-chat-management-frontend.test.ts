/**
 * 群聊管理前端契约测试（2026-12-31）
 *
 * 对应两个用户反馈：
 *  1. 新建群聊后必须刷新浏览器才显示「协作模式」下拉框
 *     → createGroupChat 必须 await loadChatList，switchChat 必须有 team- 前缀兜底
 *  2. 群成员面板「新建 AI」报「没有权限替别人创建 agent」
 *     → submitAgentCreate 命中「无权为他人创建」要能去掉 userId 重试，且失败要有明确提示
 *  另覆盖本轮补齐的两处缺口：
 *  3. handleMessage 消费 chat.renamed / chat.deleted / chat.member.added / chat.member.removed
 *  4. 成员选择器接 available-members（能加好友 / 好友授权的 AI），按 data-kind 分流 userId/agentId
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const appJs = fs.readFileSync(path.join(process.cwd(), 'web', 'js', 'app.js'), 'utf8');

describe('群聊管理前端契约', () => {
  it('建群后不等列表就 switchChat（协作模式下拉框不显示）已被修复', () => {
    expect(appJs).toContain('FIX-20261231-COLLAB-MODE-NO-REFRESH');
    // 必须 await loadChatList
    expect(appJs).toMatch(/await loadChatList\(\)/);
    // 乐观注入兜底
    expect(appJs).toMatch(/myChats\.unshift\(\{\s*id:\s*chatId,\s*type:\s*'group'/);
    // switchChat 里 team- 前缀按群聊处理
    expect(appJs).toMatch(/\/\^team-\/\.test\(String\(chatId\)\)/);
  });

  it('新建 AI 报「无权为他人创建」时的降级重试与失败提示存在', () => {
    expect(appJs).toContain('FIX-20261231-AGENT-CREATE-FORBIDDEN-FE');
    expect(appJs).toMatch(/无权为他人创建/);
    // 去掉 userId 后重试
    expect(appJs).toMatch(/delete\s+_body2\.userId/);
    // 成功后成员面板立刻刷新
    expect(appJs).toMatch(/membersPanel[\s\S]{0,200}renderMembers\(\)/);
    // 失败提示带上服务端 error
    expect(appJs).toMatch(/toast\('⚠'\s*\+\s*\(\(r && r\.error\)/);
  });

  it('handleMessage 消费 chat.renamed / chat.deleted / chat.member.added / chat.member.removed', () => {
    expect(appJs).toContain("case 'chat.renamed':");
    expect(appJs).toContain("case 'chat.deleted':");
    expect(appJs).toContain("case 'chat.member.added':");
    expect(appJs).toContain("case 'chat.member.removed':");
    // 收到 chat.deleted 要移除列表项并回退到第一个会话
    expect(appJs).toMatch(/case 'chat\.deleted':[\s\S]{0,600}myChats\.filter/);
    expect(appJs).toMatch(/case 'chat\.deleted':[\s\S]{0,600}switchChat\(myChats\[0\]\.id\)/);
    // 收到成员变化要重渲染成员面板（仅当前会话且面板打开）
    expect(appJs).toMatch(/case 'chat\.member\.added':[\s\S]{0,400}renderMembers\(\)/);
  });

  it('成员选择器接入 available-members（好友 / 好友授权的 AI 都能加）', () => {
    const si = appJs.indexOf('async function loadAgentPickerList()');
    const ei = appJs.indexOf('function agentPickerAll(on)');
    expect(si).toBeGreaterThan(-1);
    expect(ei).toBeGreaterThan(si);
    const block = appJs.slice(si, ei);
    expect(block).toContain('/available-members');
    // 不再用 /api/agents 作为唯一候选来源
    expect(block).not.toMatch(/api\('\/api\/agents'\)/);
    // 三类分组
    expect(block).toContain('my-ai');
    expect(block).toContain('friend');
    // 未授权的 AI 置灰不可选
    expect(block).toMatch(/m\.granted === false/);
  });

  it('agentPickerAdd 按 data-kind 分流 userId / agentId，且不再静默吞错', () => {
    const si = appJs.indexOf('async function agentPickerAdd()');
    const ei = appJs.indexOf('// ── Members Panel ──');
    expect(si).toBeGreaterThan(-1);
    expect(ei).toBeGreaterThan(si);
    const block = appJs.slice(si, ei);
    const code = block.split(String.fromCharCode(10)).filter(function (l) { return l.trim().indexOf("//") !== 0; }).join(String.fromCharCode(10));
    expect(block).toContain("data-kind");
    expect(block).toMatch(/body\.userId = picked\[i\]\.id/);
    expect(block).toMatch(/body\.agentId = picked\[i\]\.id/);
    // 失败要有明确 toast（含 lastErr），不能 catch(e){} 空吞
    expect(code).not.toContain("catch(e) {}");
    expect(block).toContain('lastErr');
  });

  it('删除群聊有二次确认，改名/移除成员失败都有明确提示', () => {
    // deleteChat 二次确认
    expect(appJs).toMatch(/async function deleteChat\(chatId\)\s*\{[\s\S]{0,120}confirm\(t\('chat\.confirmDelete'\)\)/);
    // 删除失败提示带原因
    expect(appJs).toMatch(/async function deleteChat[\s\S]{0,1200}err\.deleteFail/);
    // 改名失败提示
    expect(appJs).toMatch(/async function renameChat[\s\S]{0,1200}chat\.renameFail/);
    // 移除成员失败提示
    expect(appJs).toMatch(/async function removeMember[\s\S]{0,800}err\.removeFail/);
    // 移除成员成功后立刻刷新成员面板
    expect(appJs).toMatch(/async function removeMember[\s\S]{0,800}renderMembers\(\)/);
  });
});
