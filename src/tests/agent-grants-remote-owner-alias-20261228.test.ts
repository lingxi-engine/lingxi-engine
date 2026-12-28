/**
 * [回归 2026-12-28] 远端 AI 主人身份口径（findRemoteAgentOwner）× 拒绝文案
 *
 * 背景：lan_remote_identities 里同一个人可能有两条记录——
 *   - 别名行 user_id = 'xlan:<inst>:<uid>'：好友路径写入；friendships 与跨引擎私聊参与者都用它
 *   - 裸行   user_id = '<uid>'：群成员同步路径写入
 * 旧 findRemoteAgentOwner 是 `WHERE agent_id=? LIMIT 1` 无排序，命中裸行时 owner.user_id 与
 * friendships / participants 里的别名对不上 → 已同意的 friend 授权被判 out_of_scope（静默误拒），
 * 申请路径也会被误拒「只能向好友申请」。
 *
 * 修复：优先取别名行；命中裸行时把返回值 user_id 归一化为别名（不写库）。
 * 同时 ws agent_grant.blocked 的文案改用 grantDeniedMessage(reason)，并补齐 tool_not_granted / no_identity。
 *
 * 这 5 条锁住：
 *  1. 裸行先插入（rowid 更小，旧 LIMIT 1 必命中它）+ 别名行并存 → 跨引擎 1:1 私聊 friend 授权 granted
 *  2. 只有裸行 → 归一化后同样 granted（不依赖别名行存在）
 *  3. 裸行 instance_id 为空 → 无法构造别名 → 仍 out_of_scope（fail-closed，不生成 'xlan::uid' 这种假别名）
 *  4. grantDeniedMessage：tool_not_granted / no_identity 有专属文案，且与默认文案、pending 文案互不相同
 *  5. grantDeniedMessage 对未知 reason / 空 reason 回落到默认文案（不抛错、不为空）
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const mocks = vi.hoisted(() => ({
  selfInstance: 'inst-a',
  peers: new Map<string, Record<string, unknown>>(),
  sendToPeer: vi.fn(),
}));

vi.mock('../net/lan-discovery.js', () => ({
  getLanInstanceId: () => mocks.selfInstance,
  getLanPeers: () => [...mocks.peers.values()],
  getLanPeer: (id: string) => mocks.peers.get(id),
}));
vi.mock('../net/lan-transport.js', () => ({ sendToPeer: mocks.sendToPeer }));

let tmpDir: string;
let db: typeof import('../storage/db.js');
let grants: typeof import('../routes/agent-grants.js');
const ins = (sql: string, p: any[] = []) => db.getDB().run(sql, p);
const BOB_ALIAS = 'xlan:inst-b:u-bob';

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grants-remote-owner-'));
  process.env.LINGXI_DATA_DIR = tmpDir;
  process.env.LINGXI_DB_PATH = path.join(tmpDir, 'test.db');
  process.env.FEATURE_AGENT_GRANTS = 'on';
  db = await import('../storage/db.js');
  await db.initDB(path.join(tmpDir, 'test.db'));
  grants = await import('../routes/agent-grants.js');
  grants.ensureAgentGrantsSchema();

  const t = Date.now();
  // 本机只有我；bob 是另一台引擎（inst-b）上的用户，不在 users 表里
  ins('INSERT INTO users (id, display_name, created_at, numeric_id) VALUES (?,?,?,?)', ['u-me', '我', t, 40001]);
  // 好友关系按好友路径的口径落库：对端是别名
  ins('INSERT INTO friendships (id, from_user_id, to_user_id, status, created_at, updated_at) VALUES (?,?,?,?,?,?)',
    ['f-remote-1', 'u-me', BOB_ALIAS, 'accepted', t, t]);
  // 跨引擎 1:1 私聊：我 ↔ bob（别名）
  ins('INSERT INTO chats (id, type, name, created_at) VALUES (?,?,?,?)', ['c-xpv', 'private', null, t]);
  ins('INSERT INTO participants (id, chat_id, user_id, role, joined_at) VALUES (?,?,?,?,?)', ['p-xpv-me', 'c-xpv', 'u-me', 'member', t]);
  ins('INSERT INTO participants (id, chat_id, user_id, role, joined_at) VALUES (?,?,?,?,?)', ['p-xpv-bob', 'c-xpv', BOB_ALIAS, 'member', t]);

  // 两条身份记录指向同一个远端 AI：裸行先插入（rowid 更小 → 旧 `LIMIT 1` 必命中它），updated_at 也更新
  ins(`INSERT INTO lan_remote_identities (user_id, instance_id, numeric_id, display_name, agent_id, updated_at)
       VALUES (?,?,?,?,?,?)`, ['u-bob', 'inst-b', 40002, 'Bob', 'agent-bob', t + 5000]);
  ins(`INSERT INTO lan_remote_identities (user_id, instance_id, numeric_id, display_name, agent_id, updated_at)
       VALUES (?,?,?,?,?,?)`, [BOB_ALIAS, 'inst-b', 40002, 'Bob', 'agent-bob', t]);

  // 对端引擎在线；它回答「已同意，friend 范围」
  mocks.peers.set('inst-b', { instanceId: 'inst-b', lanIp: '127.0.0.1', port: 1, users: [] });
  mocks.sendToPeer.mockResolvedValue({ ok: true, status: 'accepted', scope: 'friend', chatId: null, skills: [] });
});

afterAll(() => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } });

describe('远端 AI 主人身份口径：别名行 / 裸行并存', () => {
  it('1. 裸行(rowid 更小、updated_at 更新) + 别名行并存 → 跨引擎 1:1 私聊 friend 授权 granted', async () => {
    // 修复前：LIMIT 1 命中裸行 → owner_id='u-bob' ≠ peerUserId='xlan:inst-b:u-bob' → out_of_scope
    const r = (await grants.canUseAgentRemote('agent-bob', 'u-me', { chatId: 'c-xpv' }))!;
    expect(r).not.toBeNull();
    expect(r.allowed).toBe(true);
    expect(r.reason).toBe('granted_remote');
    // 对端引擎收到的 granteeId 是我在对方引擎里的别名（口径不变）
    expect(mocks.sendToPeer).toHaveBeenCalled();
    const body = mocks.sendToPeer.mock.calls.at(-1)![2]; // (peer, path, body)
    expect(body.granteeId).toBe('xlan:inst-a:u-me');
  });

  it('2. 删掉别名行只剩裸行 → 归一化后同样 granted（不依赖别名行存在）', async () => {
    ins('DELETE FROM lan_remote_identities WHERE user_id=?', [BOB_ALIAS]);
    const r = (await grants.canUseAgentRemote('agent-bob', 'u-me', { chatId: 'c-xpv' }))!;
    expect(r.allowed).toBe(true);
    expect(r.reason).toBe('granted_remote');
    // 归一化只在返回值上做，不写库：裸行仍在
    const row = db.getDB().prepare('SELECT user_id FROM lan_remote_identities WHERE user_id=?').get('u-bob');
    expect(row).toBeTruthy();
  });

  it('3. 裸行 instance_id 为空 → 对端解析不出 → 拒绝（fail-closed，不生成 xlan::uid）', async () => {
    ins('UPDATE lan_remote_identities SET instance_id=? WHERE user_id=?', ['', 'u-bob']);
    const r = (await grants.canUseAgentRemote('agent-bob', 'u-me', { chatId: 'c-xpv' }))!;
    expect(r.allowed).toBe(false);
    // instance_id 为空 → getLanPeer('') 查不到对端 → remote_offline；即便走到范围判定也只会 out_of_scope。
    // 两者都是显式拒绝，绝不能因为构造不出别名而放行或生成 'xlan::u-bob'。
    expect(['remote_offline', 'out_of_scope']).toContain(r.reason);
    // 没有把假别名写进库
    const bogus = db.getDB().prepare('SELECT 1 AS x FROM lan_remote_identities WHERE user_id=?').get('xlan::u-bob');
    expect(bogus).toBeFalsy();
  });
});

describe('grantDeniedMessage：拒绝原因 → 用户文案', () => {
  it('4. tool_not_granted / no_identity 有专属文案，且与默认、pending 互不相同', () => {
    const tool = grants.grantDeniedMessage('tool_not_granted');
    const noid = grants.grantDeniedMessage('no_identity');
    const def = grants.grantDeniedMessage('no_grant');
    const pending = grants.grantDeniedMessage('pending_approval');
    for (const s of [tool, noid, def, pending]) expect(typeof s).toBe('string');
    expect(tool.length).toBeGreaterThan(0);
    expect(noid.length).toBeGreaterThan(0);
    expect(new Set([tool, noid, def, pending]).size).toBe(4);
    expect(tool).toContain('技能');
    expect(noid).toContain('身份');
  });

  it('5. 未知 reason / 空 reason → 默认文案，不为空不抛错', () => {
    const def = grants.grantDeniedMessage('no_grant');
    expect(grants.grantDeniedMessage('something_new')).toBe(def);
    expect(grants.grantDeniedMessage('')).toBe(def);
    expect(grants.grantDeniedMessage(undefined as unknown as string)).toBe(def);
  });
});
