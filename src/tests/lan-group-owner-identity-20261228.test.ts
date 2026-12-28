/**
 * 2026-12-28 群主身份回归（第三批：越权链根因）
 *
 * 背景：createGroup 只把创建者写进成员表，从不落库 owner_user_id，
 * 于是「是否群主」恒判不出来，而 deleteGroup / setGroupMode 的门禁写成
 * 「owner_user_id 非空才校验」——空串直接放行，任何本机用户都能删别人的群。
 * 另有跨引擎撞号口子：两台引擎的首个用户都叫 10001，只比 userId 不比 instance
 * 等于把远端群主的身份白送给本机同号用户。
 *
 * 本文件锁死修复后的行为：
 *  1. 建群即落库 owner_user_id，且成员表创建者 role='owner'
 *  2. 非群主删群/改模式被拒（不再依赖手工 UPDATE 才生效）
 *  3. owner_user_id 被清空时靠成员表 role 兜底，不再 fail-open
 *  4. 存量群经回填后门禁生效；回填幂等且绝不覆盖已有群主
 *  5. 重复物化不会把群主降级成 member
 *  6. 远端群主：本机同号用户一律拒绝（失败关闭）
 *
 * 真实 better-sqlite3 临时库 + mock 发现层/传输层/E2EE，不碰生产库。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const mocks = vi.hoisted(() => ({
  selfInstance: 'lingxi-lan-bbbbbbbbbbbb',
  peers: new Map<string, any>(),
  sendToPeer: vi.fn(async (_peer: any, _path: string, _body: any) => ({ ok: true })),
  peerKeys: new Map<string, string>(),
}));

vi.mock('../net/lan-discovery.js', () => ({
  getLanInstanceId: () => mocks.selfInstance,
  getLanPeers: () => [...mocks.peers.values()],
  getLanPeer: (id: string) => mocks.peers.get(id),
  findPeerByNumericId: (nid: number) => {
    for (const p of mocks.peers.values()) {
      const u = (p.users || []).find((x: any) => x.numericId === nid);
      if (u) return { peer: p, user: u };
    }
    return undefined;
  },
}));
vi.mock('../net/lan-transport.js', () => ({ sendToPeer: mocks.sendToPeer }));
vi.mock('../security/e2ee.js', () => ({
  isE2EE: () => false,
  getPeerPublicKey: (_d: any, id: string) => mocks.peerKeys.get(id) || null,
  setPeerPublicKey: (_d: any, id: string, pk: string) => { mocks.peerKeys.set(id, pk); },
  encryptForPeer: () => null,
  decryptFromPeer: (_d: any, _i: any, c: string) => c,
  getIdentityPublicKeyB64: () => 'pk-self',
}));

import { initDB, closeDB, getDB, getLanGroup, getLanGroupMembers } from '../storage/db.js';
import { LanSocialHub } from '../net/lan-social.js';

const INST_A = 'lingxi-lan-aaaaaaaaaaaa';
const INST_B = 'lingxi-lan-bbbbbbbbbbbb'; // 本机
const LEGACY = 'legacy-group-1';
const peerA = {
  instanceId: INST_A, lanIp: '127.0.0.1', port: 3498,
  users: [{ id: '10001', numericId: 10001, displayName: 'RemoteAlice' }],
};

let tmpDir: string;
let hub: LanSocialHub;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-owner-'));
  await initDB(path.join(tmpDir, 'main.db'));
  getDB().run("INSERT INTO users (id, username, display_name, numeric_id, status, created_at) VALUES ('10001','bob','Bob',10001,'online',1)");
  getDB().run("INSERT INTO users (id, username, display_name, numeric_id, status, created_at) VALUES ('10002','eve','Eve',10002,'online',1)");
  mocks.selfInstance = INST_B;
  mocks.peers.clear();
  mocks.peerKeys.clear();
  mocks.sendToPeer.mockClear();
  mocks.sendToPeer.mockImplementation(async () => ({ ok: true }));
  hub = new LanSocialHub({
    router: {} as any,
    manager: { list: () => [] },
    broadcast: () => {},
    getLocalUsers: () => [
      { id: '10001', numericId: 10001, displayName: 'Bob' },
      { id: '10002', numericId: 10002, displayName: 'Eve' },
    ],
  });
});

afterEach(() => {
  try { clearInterval((hub as any).outboxTimer); } catch { /* ignore */ }
  try { closeDB(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

/** 启动时跑一次的存量群回填（私有方法，测试直接调） */
function repair() { (hub as any).repairLegacyGroupOwners(); }

/** 造一个「修复前建的老群」：owner_user_id 空串，成员全是 member */
function seedLegacyGroup() {
  getDB().run(
    `INSERT INTO lan_groups (id, name, owner_instance, owner_user_id, chat_mode, member_count, created_at)
     VALUES (?, '老群', ?, '', 'free', 2, 1)`,
    [LEGACY, INST_B],
  );
  getDB().run(
    `INSERT INTO lan_group_members (group_id, user_id, instance_id, numeric_id, display_name, role, joined_at)
     VALUES (?, '10001', ?, 10001, 'Bob', 'member', 10)`,
    [LEGACY, INST_B],
  );
  getDB().run(
    `INSERT INTO lan_group_members (group_id, user_id, instance_id, numeric_id, display_name, role, joined_at)
     VALUES (?, '10002', ?, 10002, 'Eve', 'member', 20)`,
    [LEGACY, INST_B],
  );
}

describe('建群即确立群主身份', () => {
  it('createGroup 落库 owner_user_id，成员表创建者 role=owner', async () => {
    const { groupId } = await hub.createGroup('10001', '群主身份测试', [], 'free');
    const g = getLanGroup(groupId);
    expect(g).toBeTruthy();
    expect(g.owner_user_id).toBe('10001');
    expect(g.owner_instance).toBe(INST_B);
    const ownerRow = getLanGroupMembers(groupId).find((m: any) => m.user_id === '10001');
    expect(ownerRow.role).toBe('owner');
  });

  it('非群主本机用户不能删群（无需手工 UPDATE 即生效）', async () => {
    const { groupId } = await hub.createGroup('10001', '群主身份测试', [], 'free');
    const bad = await hub.deleteGroup('10002', groupId);
    expect(bad.ok).toBeFalsy();
    expect(String(bad.error)).toContain('群主');
    expect(getLanGroup(groupId)).toBeTruthy(); // 群还在
  });

  it('群主本人可以删群（对照）', async () => {
    const { groupId } = await hub.createGroup('10001', '群主身份测试', [], 'free');
    const good = await hub.deleteGroup('10001', groupId);
    expect(good.ok).toBe(true);
    expect(getLanGroup(groupId)).toBeFalsy();
  });

  it('非群主不能改群模式（403），群主可以', async () => {
    const { groupId } = await hub.createGroup('10001', '群主身份测试', [], 'free');
    await expect(hub.setGroupMode(groupId, 'debate', '10002')).rejects.toThrow('群主');
    expect(getLanGroup(groupId).chat_mode).toBe('free');
    await hub.setGroupMode(groupId, 'debate', '10001');
    expect(getLanGroup(groupId).chat_mode).toBe('debate');
  });

  it('重复物化不会把群主降级成 member', async () => {
    const { groupId } = await hub.createGroup('10001', '群主身份测试', [], 'free');
    (hub as any).materializeGroupLocally(groupId, '群主身份测试', INST_B, 'free', [
      { instanceId: INST_B, userId: '10001', numericId: 10001, displayName: 'Bob' },
    ]);
    const ownerRow = getLanGroupMembers(groupId).find((m: any) => m.user_id === '10001');
    expect(ownerRow.role).toBe('owner');
    expect(getLanGroup(groupId).owner_user_id).toBe('10001');
  });
});

describe('owner_user_id 缺失时不再 fail-open', () => {
  it('字段被清空但成员表标了 owner，非群主仍被拒', async () => {
    const { groupId } = await hub.createGroup('10001', '群主身份测试', [], 'free');
    getDB().run('UPDATE lan_groups SET owner_user_id = ? WHERE id = ?', ['', groupId]);
    const bad = await hub.deleteGroup('10002', groupId);
    expect(bad.ok).toBeFalsy();
    expect(String(bad.error)).toContain('群主');
    await expect(hub.setGroupMode(groupId, 'debate', '10002')).rejects.toThrow('群主');
    const good = await hub.deleteGroup('10001', groupId);
    expect(good.ok).toBe(true);
  });
});

describe('存量群群主回填', () => {
  it('回填后门禁生效：非群主被拒、群主放行', async () => {
    seedLegacyGroup();
    expect(getLanGroup(LEGACY).owner_user_id).toBe('');
    repair();
    const owner = getLanGroup(LEGACY).owner_user_id;
    expect(['10001', '10002']).toContain(owner);
    expect(getLanGroupMembers(LEGACY).find((m: any) => m.user_id === owner).role).toBe('owner');
    const other = owner === '10001' ? '10002' : '10001';

    const bad = await hub.deleteGroup(other, LEGACY);
    expect(bad.ok).toBeFalsy();
    expect(String(bad.error)).toContain('群主');
    expect(getLanGroup(LEGACY)).toBeTruthy();

    const good = await hub.deleteGroup(owner, LEGACY);
    expect(good.ok).toBe(true);
  });

  it('回填幂等，且绝不覆盖已有群主', () => {
    seedLegacyGroup();
    repair();
    const first = getLanGroup(LEGACY).owner_user_id;
    expect(first).toBeTruthy();
    repair();
    expect(getLanGroup(LEGACY).owner_user_id).toBe(first);

    // 已显式指定群主后，回填不得改写
    const other = first === '10001' ? '10002' : '10001';
    getDB().run('UPDATE lan_groups SET owner_user_id = ? WHERE id = ?', [other, LEGACY]);
    repair();
    expect(getLanGroup(LEGACY).owner_user_id).toBe(other);
  });

  it('成员表 role=owner 优先于 joined_at 顺序', () => {
    seedLegacyGroup();
    getDB().run(
      `UPDATE lan_group_members SET role = 'owner' WHERE group_id = ? AND user_id = '10002'`,
      [LEGACY],
    );
    repair();
    expect(getLanGroup(LEGACY).owner_user_id).toBe('10002');
  });

  it('没有本机成员的群不动（留给远端群主流程）', () => {
    getDB().run(
      `INSERT INTO lan_groups (id, name, owner_instance, owner_user_id, chat_mode, member_count, created_at)
       VALUES ('remote-only', '远端群', ?, '', 'free', 1, 1)`,
      [INST_A],
    );
    getDB().run(
      `INSERT INTO lan_group_members (group_id, user_id, instance_id, numeric_id, display_name, role, joined_at)
       VALUES ('remote-only', '10001', ?, 10001, 'RemoteAlice', 'owner', 10)`,
      [INST_A],
    );
    repair();
    expect(getLanGroup('remote-only').owner_user_id).toBe('');
  });
});

describe('远端群主：本机同号用户失败关闭', () => {
  it('群主在别的引擎上时，本机任何用户都不能删群/改模式', async () => {
    mocks.peers.set(INST_A, peerA);
    getDB().run(
      `INSERT INTO lan_groups (id, name, owner_instance, owner_user_id, chat_mode, member_count, created_at)
       VALUES (?, '远端群', ?, '10001', 'free', 2, 1)`,
      [LEGACY, INST_A],
    );
    getDB().run(
      `INSERT INTO lan_group_members (group_id, user_id, instance_id, numeric_id, display_name, role, joined_at)
       VALUES (?, '10001', ?, 10001, 'RemoteAlice', 'owner', 10)`,
      [LEGACY, INST_A],
    );
    getDB().run(
      `INSERT INTO lan_group_members (group_id, user_id, instance_id, numeric_id, display_name, role, joined_at)
       VALUES (?, '10001', ?, 10001, 'Bob', 'member', 20)`,
      [LEGACY, INST_B],
    );
    const bad = await hub.deleteGroup('10001', LEGACY);
    expect(bad.ok).toBeFalsy();
    expect(String(bad.error)).toContain('群主');
    expect(getLanGroup(LEGACY)).toBeTruthy();
    await expect(hub.setGroupMode(LEGACY, 'debate', '10001')).rejects.toThrow('群主');
  });
});
