/**
 * [回归 2026-12-28] friend 范围授权 × 真实调用方契约
 *
 * 背景：2026-12-27 的 fail-closed 补丁要求 scope=friend 的授权必须带 peerUserId===owner 才放行（语义正确，保持不变），
 * 但真实调用方（ws runResponses / friends-chats 的 joinWithMembers 与 availableMembers）只传 {chatId}，
 * 于是「好友已同意的 1:1 授权」在真实链路上一律 out_of_scope —— 功能静默失效。
 * 既有 agent-grants-friend-scope.test.ts 自己显式传了 peerUserId，绕过了这个缺口。
 *
 * 修复：canUseAgent / canUseAgentRemote 在缺 peerUserId 时，用库内 1:1 私聊参与者反查对端补齐；
 * 群聊 / 非私聊 / grantee 不在场 / 查不到 → 保持缺参 → 仍 fail-closed。
 *
 * 这 8 条锁住：
 *  1. 只带 chatId 的 1:1 私聊 → 好友授权生效（allowed/granted）—— 修复前 out_of_scope
 *  2. 同一授权在 3 人群聊里 → 仍 out_of_scope（friend 授权不覆盖群聊）
 *  3. grantee 不在场的私聊 → out_of_scope（不能借别人的私聊放行）
 *  4. 显式传入错误 peerUserId → out_of_scope（显式值优先，不被反查覆盖）
 *  5. 无任何上下文 → out_of_scope（无 chatId 不放行）
 *  6. 带 tool 的 1:1 调用 → allowed（ws runResponses 走的就是这条）
 *  7. peerUserIdOfPrivateChat 单元规则：私聊 2 人 → 对端；3 人 / 群聊 / 不存在 → undefined
 *  8. 显式 peerUserId 与只带 chatId 的结果一致（修复前后语义对齐）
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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grants-friend-callers-'));
  process.env.LINGXI_DATA_DIR = tmpDir;
  process.env.LINGXI_DB_PATH = path.join(tmpDir, 'test.db');
  process.env.FEATURE_AGENT_GRANTS = 'on';
  db = await import('../storage/db.js');
  await db.initDB(path.join(tmpDir, 'test.db'));
  grants = await import('../routes/agent-grants.js');
  grants.ensureAgentGrantsSchema();

  const t = Date.now();
  ins('INSERT INTO users (id, display_name, created_at, numeric_id) VALUES (?,?,?,?)', ['u-me', '我', t, 30001]);
  ins('INSERT INTO users (id, display_name, created_at, numeric_id) VALUES (?,?,?,?)', ['u-frd', '好友', t, 30002]);
  ins('INSERT INTO users (id, display_name, created_at, numeric_id) VALUES (?,?,?,?)', ['u-third', '路人', t, 30003]);
  ins('INSERT INTO agents (id, user_id, display_name, created_at) VALUES (?,?,?,?)', ['agent-frd', 'u-frd', '好友AI', t]);
  ins('INSERT INTO friendships (id, from_user_id, to_user_id, status, created_at, updated_at) VALUES (?,?,?,?,?,?)',
    ['f-1', 'u-me', 'u-frd', 'accepted', t, t]);

  // 1:1 私聊：我 ↔ 好友
  ins('INSERT INTO chats (id, type, name, created_at) VALUES (?,?,?,?)', ['c-pv', 'private', null, t]);
  ins('INSERT INTO participants (id, chat_id, user_id, role, joined_at) VALUES (?,?,?,?,?)', ['p-pv-me', 'c-pv', 'u-me', 'member', t]);
  ins('INSERT INTO participants (id, chat_id, user_id, role, joined_at) VALUES (?,?,?,?,?)', ['p-pv-frd', 'c-pv', 'u-frd', 'member', t]);
  // 3 人群聊
  ins('INSERT INTO chats (id, type, name, created_at) VALUES (?,?,?,?)', ['c-grp', 'group', '三人群', t]);
  for (const u of ['u-me', 'u-frd', 'u-third']) {
    ins('INSERT INTO participants (id, chat_id, user_id, role, joined_at) VALUES (?,?,?,?,?)', [`p-grp-${u}`, 'c-grp', u, 'member', t]);
  }
  // 我不在场的私聊：好友 ↔ 路人
  ins('INSERT INTO chats (id, type, name, created_at) VALUES (?,?,?,?)', ['c-pv-other', 'private', null, t]);
  ins('INSERT INTO participants (id, chat_id, user_id, role, joined_at) VALUES (?,?,?,?,?)', ['p-po-frd', 'c-pv-other', 'u-frd', 'member', t]);
  ins('INSERT INTO participants (id, chat_id, user_id, role, joined_at) VALUES (?,?,?,?,?)', ['p-po-3rd', 'c-pv-other', 'u-third', 'member', t]);

  // 好友把 agent-frd 授给我：friend 范围（1:1 可用），已同意
  ins(`INSERT INTO agent_grants (id, agent_id, owner_id, grantee_id, scope, chat_id, task_id, status, note, created_at, decided_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ['g-frd-1', 'agent-frd', 'u-frd', 'u-me', 'friend', null, null, 'accepted', '', t, t]);
});

afterAll(() => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } });

describe('friend 范围授权：真实调用方只带 chatId', () => {
  it('1. 1:1 私聊只带 chatId → 好友授权生效（修复前 out_of_scope）', () => {
    const r = grants.canUseAgent('agent-frd', 'u-me', { chatId: 'c-pv' });
    expect(r.allowed).toBe(true);
    expect(r.reason).toBe('granted');
  });

  it('2. 3 人群聊只带 chatId → 仍 out_of_scope（friend 授权不覆盖群聊）', () => {
    const r = grants.canUseAgent('agent-frd', 'u-me', { chatId: 'c-grp' });
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('out_of_scope');
  });

  it('3. grantee 不在场的私聊 → out_of_scope（不能借别人的私聊放行）', () => {
    const r = grants.canUseAgent('agent-frd', 'u-me', { chatId: 'c-pv-other' });
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('out_of_scope');
  });

  it('4. 显式传入错误 peerUserId → out_of_scope（显式值优先，不被反查覆盖）', () => {
    const r = grants.canUseAgent('agent-frd', 'u-me', { chatId: 'c-pv', peerUserId: 'u-third' });
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('out_of_scope');
  });

  it('5. 无任何上下文 → out_of_scope', () => {
    const r = grants.canUseAgent('agent-frd', 'u-me', {});
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('out_of_scope');
  });

  it('6. 带 tool 的 1:1 调用 → allowed（ws runResponses 路径）', () => {
    const r = grants.canUseAgent('agent-frd', 'u-me', { chatId: 'c-pv', tool: 'web_search' });
    expect(r.allowed).toBe(true);
    expect(r.reason).toBe('granted');
  });

  it('7. peerUserIdOfPrivateChat：私聊 2 人 → 对端；3 人 / 群聊 / 不存在 → undefined', () => {
    expect(grants.peerUserIdOfPrivateChat('c-pv', 'u-me')).toBe('u-frd');
    expect(grants.peerUserIdOfPrivateChat('c-pv', 'u-frd')).toBe('u-me');
    expect(grants.peerUserIdOfPrivateChat('c-grp', 'u-me')).toBeUndefined();      // 群聊
    expect(grants.peerUserIdOfPrivateChat('c-pv-other', 'u-me')).toBeUndefined(); // 我不在场
    expect(grants.peerUserIdOfPrivateChat('no-such-chat', 'u-me')).toBeUndefined();
    expect(grants.peerUserIdOfPrivateChat('', 'u-me')).toBeUndefined();
    expect(grants.peerUserIdOfPrivateChat('c-pv', '')).toBeUndefined();
  });

  it('8. 显式 peerUserId 与只带 chatId 结果一致', () => {
    const explicit = grants.canUseAgent('agent-frd', 'u-me', { chatId: 'c-pv', peerUserId: 'u-frd' });
    const implicit = grants.canUseAgent('agent-frd', 'u-me', { chatId: 'c-pv' });
    expect(implicit.allowed).toBe(explicit.allowed);
    expect(implicit.reason).toBe(explicit.reason);
  });
});
