/**
 * [回归 2026-12-28] 远端群「增量拉人」：邀请方判定回退到已落库的群主身份
 *
 * 背景：2026-12-27 的 fail-closed 补丁要求「远端群拉本机用户 → 邀请方（群主实例上的那个人）必须是本机用户的好友」，
 * 但 remoteGroupInviterIsFriend 只在「传入的 members 名单」里找群主。而两条真实增量路径传的都是增量名单（不含群主）：
 *   - handleGroupMemberAdded：群已存在时 toAdd = addedMembers
 *   - inviteToGroup（本机成员拉本机好友）：materializeGroupLocally(..., added)
 * 于是「往已存在的远端群追加本机好友」被静默误拒（日志：拒绝把本机用户 … 物化进远端群（邀请方非好友））。
 * 既有 lan-group-cross-instance 测试 peers 为空 → 群主被归一化成本机 → 守卫短路，没走到这条分支。
 *
 * 修复：名单里找不到群主时，回退读已落库的群主身份（群壳 owner_user_id / 成员表 role=owner 行）。
 * 这两处只在「发送方 == 群主实例」的可信路径写入，因此不放宽信任；查不到 → 依旧 fail-closed。
 *
 * 这 6 条锁住：
 *  1. 群主从已知 IP 发来增量名单（不含群主）→ 本机好友 Carol 正常物化（修复前被拒）
 *  2. 本机成员 inviteToGroup 追加本机好友 → 正常物化（修复前被拒）
 *  3. Carol 与群主非好友 → 增量拉人仍被拒（fail-closed 不变）
 *  4. 发送方 ≠ 群主（冒充）→ 增量拉人不得落地（信任锚点不变）
 *  5. 存量群 owner_user_id 为空 → 成员表 role=owner 行兜底
 *  6. 群主身份彻底缺失（owner_user_id 空且无 owner 行）→ 仍 fail-closed
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const mocks = vi.hoisted(() => ({
  selfInstance: 'lingxi-lan-bbbbbbbbbbbb',
  peers: new Map<string, any>(),
  sendToPeer: vi.fn(async (_peer: any, _path: string, _body: any) => ({ ok: true })),
  meshRoutes: new Map<string, string>(),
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
  resolveMeshRouteToLanId: (r: string) => mocks.meshRoutes.get(r),
}));
vi.mock('../net/lan-transport.js', () => ({ sendToPeer: mocks.sendToPeer }));
vi.mock('../security/e2ee.js', () => ({
  isE2EE: () => false,
  getPeerPublicKey: () => null,
  encryptForPeer: () => null,
  decryptFromPeer: (_d: any, _i: any, c: string) => c,
  getIdentityPublicKeyB64: () => 'pk-test',
  setPeerPublicKey: () => {},
}));

import { initDB, closeDB, getDB, getLanGroup, getLanGroupMembers } from '../storage/db.js';
import { LanSocialHub, humanChatId } from '../net/lan-social.js';
import { xlanAlias } from '../net/lan-identity.js';

const INST_A = 'lingxi-lan-aaaaaaaaaaaa'; // 群主所在机器
const INST_B = 'lingxi-lan-bbbbbbbbbbbb'; // 本机
const INST_X = 'lingxi-lan-xxxxxxxxxxxx'; // 冒充者机器
const GROUP_ID = 'langroup-incremental-1';
const IP_A = '10.0.0.5';
const IP_X = '10.0.0.9';

const alice = { instanceId: INST_A, userId: '20002', numericId: 20002, displayName: 'Alice(A机)' };
const bob = { instanceId: INST_B, userId: '10001', numericId: 10001, displayName: 'Bob(B机)' };
const carol = { instanceId: INST_B, userId: '10003', numericId: 10003, displayName: 'Carol(B机)' };
const groupDef = { id: GROUP_ID, name: 'A机的群', ownerInstance: INST_A, chatMode: 'free' };

let tmpDir: string;
let hub: LanSocialHub;
let carolIsFriendOfAlice: boolean;

const memberRow = (m: { instanceId: string; userId: string }) =>
  (getLanGroupMembers(GROUP_ID) as any[]).find((x) =>
    String(x.instance_id || '') === m.instanceId && String(x.user_id) === m.userId) as any;

const inHumanChat = (userId: string) => !!getDB().prepare(
  "SELECT 1 AS x FROM participants WHERE chat_id=? AND user_id=? LIMIT 1").get(humanChatId(GROUP_ID), userId);

/** 合法群主从已知 IP 发来完整名单建群（含 Bob），群主身份随之落库 */
const seedRemoteGroup = () => {
  hub.handleGroupMemberAdded({
    groupId: GROUP_ID, group: groupDef, members: [alice, bob], addedMembers: [alice, bob],
    _fromInstance: INST_A, _requestIp: IP_A,
  });
  const g = getLanGroup(GROUP_ID) as any;
  expect(g).toBeTruthy();
  expect(g.owner_instance).toBe(INST_A);
  expect(g.owner_user_id).toBe('20002');
  expect(memberRow(bob)).toBeTruthy();
};

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-incremental-'));
  await initDB(path.join(tmpDir, 'main.db'));
  getDB().run("INSERT INTO users (id, username, display_name, numeric_id, status, created_at) VALUES ('10001','bob','Bob',10001,'online',1)");
  getDB().run("INSERT INTO users (id, username, display_name, numeric_id, status, created_at) VALUES ('10003','carol','Carol',10003,'online',1)");
  // Bob 与 A 机的 Alice 是好友（建群前提）
  getDB().run(
    "INSERT INTO friendships (id, from_user_id, to_user_id, status, message, created_at, updated_at, role) VALUES ('fr-bob-alice','10001',?,'accepted','',1,1,'member')",
    [xlanAlias(INST_A, '20002')],
  );
  carolIsFriendOfAlice = true;
  getDB().run(
    "INSERT INTO friendships (id, from_user_id, to_user_id, status, message, created_at, updated_at, role) VALUES ('fr-carol-alice','10003',?,'accepted','',1,1,'member')",
    [xlanAlias(INST_A, '20002')],
  );
  mocks.selfInstance = INST_B;
  mocks.peers.clear();
  mocks.meshRoutes.clear();
  mocks.peers.set(INST_A, { instanceId: INST_A, lanIp: IP_A, users: [] });
  mocks.peers.set(INST_X, { instanceId: INST_X, lanIp: IP_X, users: [] });
  mocks.sendToPeer.mockClear();
  hub = new LanSocialHub({
    router: {} as any,
    manager: { list: () => [] },
    broadcast: () => {},
    getLocalUsers: () => [
      { id: '10001', numericId: 10001, displayName: 'Bob' },
      { id: '10003', numericId: 10003, displayName: 'Carol' },
    ],
  });
});
afterEach(() => {
  try { clearInterval((hub as any).outboxTimer); } catch { /* ignore */ }
  try { closeDB(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('远端群增量拉人：邀请方判定回退到已落库群主身份', () => {
  it('1. 群主从已知 IP 发来增量名单（不含群主）→ 本机好友 Carol 正常物化', () => {
    seedRemoteGroup();
    hub.handleGroupMemberAdded({
      groupId: GROUP_ID, group: groupDef,
      members: [carol], addedMembers: [carol],       // 增量名单：没有群主 Alice
      _fromInstance: INST_A, _requestIp: IP_A,
    });
    expect(memberRow(carol)).toBeTruthy();
    expect(inHumanChat('10003')).toBe(true);
  });

  it('2. 本机成员 inviteToGroup 追加本机好友 → 正常物化', async () => {
    seedRemoteGroup();
    const r = await hub.inviteToGroup(GROUP_ID, '10001', [10003]);
    expect(r?.ok).toBe(true);
    expect(Number(r?.added || 0)).toBe(1);
    expect(memberRow(carol)).toBeTruthy();
    expect(inHumanChat('10003')).toBe(true);
  });

  it('3. Carol 与群主非好友 → 增量拉人仍被拒（fail-closed 不变）', () => {
    if (carolIsFriendOfAlice) getDB().run("DELETE FROM friendships WHERE id='fr-carol-alice'");
    seedRemoteGroup();
    hub.handleGroupMemberAdded({
      groupId: GROUP_ID, group: groupDef, members: [carol], addedMembers: [carol],
      _fromInstance: INST_A, _requestIp: IP_A,
    });
    expect(memberRow(carol)).toBeUndefined();
    expect(inHumanChat('10003')).toBe(false);
  });

  it('4. 发送方 ≠ 群主（冒充）→ 增量拉人不得落地', () => {
    seedRemoteGroup();
    hub.handleGroupMemberAdded({
      groupId: GROUP_ID, group: groupDef, members: [carol], addedMembers: [carol],
      _fromInstance: INST_X, _requestIp: IP_X,   // 真实发送方是 X，不是群主 A
    });
    expect(memberRow(carol)).toBeUndefined();
    expect(inHumanChat('10003')).toBe(false);
    expect(memberRow(bob)).toBeTruthy();          // 既有成员不受影响
  });

  it('5. 存量群 owner_user_id 为空 → 成员表 role=owner 行兜底', () => {
    seedRemoteGroup();
    getDB().run('UPDATE lan_groups SET owner_user_id = ? WHERE id = ?', ['', GROUP_ID]);
    expect(getLanGroup(GROUP_ID).owner_user_id).toBe('');
    hub.handleGroupMemberAdded({
      groupId: GROUP_ID, group: groupDef, members: [carol], addedMembers: [carol],
      _fromInstance: INST_A, _requestIp: IP_A,
    });
    expect(memberRow(carol)).toBeTruthy();
  });

  it('6. 群主身份彻底缺失（owner_user_id 空且无 owner 行）→ 仍 fail-closed', () => {
    seedRemoteGroup();
    getDB().run('UPDATE lan_groups SET owner_user_id = ? WHERE id = ?', ['', GROUP_ID]);
    getDB().run("UPDATE lan_group_members SET role='member' WHERE group_id = ? AND instance_id = ?", [GROUP_ID, INST_A]);
    hub.handleGroupMemberAdded({
      groupId: GROUP_ID, group: groupDef, members: [carol], addedMembers: [carol],
      _fromInstance: INST_A, _requestIp: IP_A,
    });
    expect(memberRow(carol)).toBeUndefined();
    expect(inHumanChat('10003')).toBe(false);
  });
});
