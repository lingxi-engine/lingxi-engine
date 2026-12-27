/**
 * 安全加固回归：already_participant 旁路防「陌生人拉 AI 进群白嫖」
 *
 * 背景：inviteToGroup 没有 owner 确认环节，陌生人可把别人的 AI 拉进群。
 * 旧逻辑只要 agent 在 participants 里就放行 → 永久白嫖。
 * 新规则：
 *   - owner 是本机账号（本机/共享 Agent）→ 保持历史放行行为（不误伤老用户）
 *   - owner 是远程用户 → 必须该 owner 本人也在该群参与者中才放行
 *     · owner 不在群 → denied / not_friend_agent
 *     · owner 在群   → allowed / already_participant
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

let tmpDir: string;
let db: any;
let grants: any;
const ins = (sql: string, p: any[] = []) => db.getDB().run(sql, p);

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grants-already-'));
  process.env.LINGXI_DATA_DIR = tmpDir;
  process.env.LINGXI_DB_PATH = path.join(tmpDir, 'test.db');
  process.env.FEATURE_AGENT_GRANTS = 'on';
  db = await import('../storage/db.js');
  await db.initDB(path.join(tmpDir, 'test.db'));
  grants = await import('../routes/agent-grants.js');
  grants.ensureAgentGrantsSchema();

  const t = Date.now();
  ins('INSERT INTO users (id, display_name, created_at, numeric_id) VALUES (?,?,?,?)', ['u-me2', '我2', t, 40001]);
  // 远程 owner：只建 agents 记录，故意不建 users 记录（远程身份在 lan_remote_identities，不在 users）
  ins('INSERT INTO agents (id, user_id, display_name, created_at) VALUES (?,?,?,?)', ['agent-remote', 'remote-owner-x', '远程AI', t]);

  // 群 A：只有 agent 在群里，owner 不在 → 应拒绝
  ins('INSERT INTO chats (id, type, name, created_at) VALUES (?,?,?,?)', ['c-agent-only', 'group', '只有AI', t]);
  ins('INSERT INTO participants (id, chat_id, agent_id, role, joined_at) VALUES (?,?,?,?,?)',
    ['p-agent-only', 'c-agent-only', 'agent-remote', 'member', t]);

  // 群 B：agent + owner 都在群里 → 应放行
  ins('INSERT INTO chats (id, type, name, created_at) VALUES (?,?,?,?)', ['c-with-owner', 'group', 'AI和主人', t]);
  ins('INSERT INTO participants (id, chat_id, agent_id, role, joined_at) VALUES (?,?,?,?,?)',
    ['p-with-owner-agent', 'c-with-owner', 'agent-remote', 'member', t]);
  ins('INSERT INTO participants (id, chat_id, user_id, role, joined_at) VALUES (?,?,?,?,?)',
    ['p-with-owner-user', 'c-with-owner', 'remote-owner-x', 'member', t]);
});

afterAll(() => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } });

describe('already_participant 旁路安全加固', () => {
  it('远程 owner 的 AI 在群里、但 owner 不在 → 拒绝（堵死白嫖）', () => {
    const r = grants.canUseAgent('agent-remote', 'u-me2', { chatId: 'c-agent-only' });
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('not_friend_agent');
  });

  it('远程 owner 的 AI 和 owner 都在群里 → 放行（不打断正常存量群聊）', () => {
    const r = grants.canUseAgent('agent-remote', 'u-me2', { chatId: 'c-with-owner' });
    expect(r.allowed).toBe(true);
    expect(r.reason).toBe('already_participant');
  });

  it('本机/共享 Agent（owner 是本机 users 账号）在群里 → 保持历史放行', () => {
    // 动态插入一个本机 owner 的 agent，只建 agent 参与者行（无 user 行），验证仍放行
    const t = Date.now();
    ins('INSERT INTO users (id, display_name, created_at, numeric_id) VALUES (?,?,?,?)', ['u-local-owner', '本机主人', t, 40002]);
    ins('INSERT INTO agents (id, user_id, display_name, created_at) VALUES (?,?,?,?)', ['agent-local-shared', 'u-local-owner', '本机共享AI', t]);
    ins('INSERT INTO chats (id, type, name, created_at) VALUES (?,?,?,?)', ['c-local-shared', 'group', '本机群', t]);
    ins('INSERT INTO participants (id, chat_id, agent_id, role, joined_at) VALUES (?,?,?,?,?)',
      ['p-local-shared', 'c-local-shared', 'agent-local-shared', 'member', t]);
    const r = grants.canUseAgent('agent-local-shared', 'u-me2', { chatId: 'c-local-shared' });
    expect(r.allowed).toBe(true);
    expect(r.reason).toBe('already_participant');
  });
});
