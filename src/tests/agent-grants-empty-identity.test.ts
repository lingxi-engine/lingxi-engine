/**
 * P0 安全回归：空身份 fail-closed
 *
 * 背景：canUseAgent / canUseAgentRemote旧逻辑 `if (!granteeId || BYPASS...)`
 * 会让「空身份」（未鉴权 / 身份缺失）无条件放行任意 AI，违背默认拒绝原则；
 * 且若仅删除 !granteeId 让其下坠，空身份仍可能命中 already_participant 旁路。
 * 修复后：空身份在函数顶部显式拒绝 reason='no_identity'。
 *
 * 不变式：
 *   1. 空身份 → 拒绝（no_identity），无论是否带 chatId
 *   2. 空身份不得借 already_participant 旁路放行
 *   3. canUseAgentRemote 空身份 → 显式拒绝对象（而非 null 回退本机）
 *   4. 系统豁免身份（admin-auto）与真实主人不受影响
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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grants-empty-'));
  process.env.LINGXI_DATA_DIR = tmpDir;
  process.env.LINGXI_DB_PATH = path.join(tmpDir, 'test.db');
  process.env.FEATURE_AGENT_GRANTS = 'on';
  db = await import('../storage/db.js');
  await db.initDB(path.join(tmpDir, 'test.db'));
  grants = await import('../routes/agent-grants.js');
  grants.ensureAgentGrantsSchema();

  const t = Date.now();
  ins('INSERT INTO users (id, display_name, created_at, numeric_id) VALUES (?,?,?,?)', ['u-owner', '主人', t, 50001]);
  ins('INSERT INTO users (id, display_name, created_at, numeric_id) VALUES (?,?,?,?)', ['u-stranger', '陌生人', t, 50002]);
  // 本机 owner 的共享 AI（owner 是本机账号 → already_participant 历史放行路径存在）
  ins('INSERT INTO agents (id, user_id, display_name, created_at) VALUES (?,?,?,?)', ['agent-local', 'u-owner', '本机共享AI', t]);
  ins('INSERT INTO chats (id, type, name, created_at) VALUES (?,?,?,?)', ['c-shared', 'group', '共享群', t]);
  ins('INSERT INTO participants (id, chat_id, agent_id, role, joined_at) VALUES (?,?,?,?,?)',
    ['p-shared-agent', 'c-shared', 'agent-local', 'member', t]);
});

afterAll(() => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } });

describe('canUseAgent — 空身份 fail-closed', () => {
  it('空身份（无 chatId）→ 拒绝 no_identity', () => {
    const r = grants.canUseAgent('agent-local', '', {});
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('no_identity');
  });

  it('空身份 + AI 已在群里 → 仍拒绝（不得借 already_participant 放行）', () => {
    const r = grants.canUseAgent('agent-local', '', { chatId: 'c-shared' });
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('no_identity');
  });

  it('对照：真实陌生人在同一群 → already_participant 放行（证明旁路存在、空身份被专门堵死）', () => {
    const r = grants.canUseAgent('agent-local', 'u-stranger', { chatId: 'c-shared' });
    expect(r.allowed).toBe(true);
    expect(r.reason).toBe('already_participant');
  });

  it('系统豁免身份 admin-auto 不受影响', () => {
    const r = grants.canUseAgent('agent-local', 'admin-auto', {});
    expect(r.allowed).toBe(true);
    expect(r.reason).toBe('bypass_identity');
  });

  it('真实主人不受影响（owner）', () => {
    const r = grants.canUseAgent('agent-local', 'u-owner', {});
    expect(r.allowed).toBe(true);
    expect(r.reason).toBe('owner');
  });
});

describe('canUseAgentRemote — 空身份 fail-closed', () => {
  it('空身份 → 显式拒绝对象（非 null），reason no_identity', async () => {
    const r = await grants.canUseAgentRemote('agent-local', '', {});
    expect(r).not.toBeNull();
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('no_identity');
  });
});
