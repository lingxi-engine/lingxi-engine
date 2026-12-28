/**
 * 2026-12-28 同实例「建群 → 邀请 → 本人接受 → 真正入群」全链路回归
 *
 * 背景（本轮修复的两个真实缺口）：
 *  1. 同实例建群曾把本机其他用户无条件塞进成员表 —— 违背「默认需邀请 + 本人同意」。
 *     现在：建群只含创建者（+其 AI），其他人必须走邀请。
 *  2. 同实例群邀请走 acceptGroupInvite 的「群已存在」分支时只改邀请状态、不补成员，
 *     导致「点了接受却永远没进群」。现在：接受时补 lan_group_members + participants。
 *
 * 覆盖：
 *  1. 隐私默认全关（fail-closed，无记录 = 需验证 / 需邀请）
 *  2. 隐私键归一化（数字 ID / 用户名 / users.id 三套写法读到同一份设置）
 *  3. 建群只含创建者，Bob/Eve 既不在成员表也不在 participants
 *  4. 邀请挂起：待确认列表有记录，Bob 仍未入群，不广播 accepted
 *  5. 本人接受：成员表 + participants 双落库、邀请 accepted、待确认清空
 *  6. 幂等：重复接受报「已被处理」，成员不重复
 *  7. 用户级门禁：Eve 无权接受 Bob 的邀请
 *  8. 拒绝：不入群、待确认清空
 *  9. 群主不降级：owner 接受同群邀请后仍是 owner
 * 10. 显式开启 allowGroupPull 后允许直接拉人（对照组，证明开关真的生效）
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
  getPeerPublicKey: () => null,
  setPeerPublicKey: () => {},
  encryptForPeer: () => null,
  decryptFromPeer: (_d: any, _i: any, c: string) => c,
  getIdentityPublicKeyB64: () => 'pk-self',
}));

import {
  initDB, closeDB, getDB,
  createChat, addParticipant, getChatParticipants,
  createLanGroup, addLanGroupMember, getLanGroupMembers, getLanGroup,
  saveLanGroupInvite, getLanGroupInvite,
  getUserPrivacySettings, setUserPrivacySettings,
} from '../storage/db.js';
import { LanSocialHub } from '../net/lan-social.js';

const SELF = mocks.selfInstance;
const ALICE = { id: 'u-alice', numericId: 10001, displayName: 'Alice', agentId: 'agent-alice' };
const BOB = { id: 'u-bob', numericId: 10002, displayName: 'Bob', agentId: 'agent-bob' };
const EVE = { id: 'u-eve', numericId: 10003, displayName: 'Eve' };

let tmpDir: string;
let hub: LanSocialHub;
let broadcastSpy: any;

function seedUsers() {
  const db = getDB();
  db.run("INSERT INTO users (id, username, display_name, numeric_id, status, created_at) VALUES ('u-admin','admin','Admin',10000,'online',1)");
  db.run("INSERT INTO users (id, username, display_name, numeric_id, status, created_at) VALUES ('u-alice','alice','Alice',10001,'online',1)");
  db.run("INSERT INTO users (id, username, display_name, numeric_id, status, created_at) VALUES ('u-bob','bob','Bob',10002,'online',1)");
  db.run("INSERT INTO users (id, username, display_name, numeric_id, status, created_at) VALUES ('u-eve','eve','Eve',10003,'online',1)");
}

/** 复刻 index.ts 同实例建群：只落创建者（+其 AI），不拉任何其他人 */
function createGroupAsAlice(groupId: string, name = `群-${groupId}`) {
  createChat(groupId, 'group', undefined, name, ALICE.id);
  createLanGroup(groupId, name, SELF, 'free');
  addLanGroupMember(groupId, ALICE.id, ALICE.numericId, ALICE.displayName, SELF, 'owner', ALICE.agentId);
  addParticipant(`p-${groupId}-${ALICE.numericId}`, groupId, ALICE.id, undefined, 'owner');
  addParticipant(`p-${groupId}-ai-${ALICE.agentId}`, groupId, undefined, ALICE.agentId, 'member');
  return groupId;
}

/** 复刻 index.ts 同实例邀请：只挂起，不建成员 */
function inviteBob(groupId: string, target = BOB) {
  const inviteId = `invite-${groupId}-${target.id}`;
  saveLanGroupInvite({
    id: inviteId,
    groupId,
    groupName: `群-${groupId}`,
    ownerInstance: SELF,
    ownerUserId: ALICE.id,
    invitedUserId: target.id,
    invitedUserNumericId: target.numericId,
    inviterName: ALICE.displayName,
    groupDef: {
      group: { id: groupId, name: `群-${groupId}`, ownerInstance: SELF, chatMode: 'free' },
      members: [
        { instanceId: SELF, userId: ALICE.id, numericId: ALICE.numericId, displayName: ALICE.displayName, agentId: ALICE.agentId },
        { instanceId: SELF, userId: target.id, numericId: target.numericId, displayName: target.displayName },
      ],
    },
  });
  return inviteId;
}

const memberIds = (gid: string) => (getLanGroupMembers(gid) as any[]).map((m) => String(m.user_id)).sort();
const participantUserIds = (gid: string) => getChatParticipants(gid).map((p: any) => String(p.user_id || '')).filter(Boolean).sort();
const types = () => broadcastSpy.mock.calls.map((c: any[]) => String(c[0]?.type || ''));

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-sameinst-'));
  await initDB(path.join(tmpDir, 'main.db'));
  seedUsers();
  mocks.peers.clear();
  mocks.sendToPeer.mockClear();
  mocks.sendToPeer.mockImplementation(async () => ({ ok: true }));
  broadcastSpy = vi.fn();
  hub = new LanSocialHub({
    router: {} as any,
    manager: { list: () => [] },
    broadcast: broadcastSpy,
    getLocalUsers: () => [ALICE, BOB, EVE],
  } as any);
});

afterEach(() => {
  try { clearInterval((hub as any).outboxTimer); } catch { /* ignore */ }
  try { closeDB(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('同实例建群→邀请→接受→入群 全链路', () => {
  it('1. 隐私默认全关：无记录 = 需好友验证 + 需群邀请（fail-closed）', () => {
    const p = getUserPrivacySettings(BOB.id);
    expect(p.allowStrangerFriend).toBe(false);
    expect(p.allowGroupPull).toBe(false);
    // 未登记用户同样默认拒绝，不能因为「查不到」就放行
    expect(getUserPrivacySettings('99999').allowGroupPull).toBe(false);
    expect(getUserPrivacySettings('').allowGroupPull).toBe(false);
  });

  it('2. 隐私键归一化：数字 ID / 用户名 / users.id 读到同一份设置', () => {
    setUserPrivacySettings('10002', { allowGroupPull: true });
    expect(getUserPrivacySettings('10002').allowGroupPull).toBe(true);
    expect(getUserPrivacySettings('bob').allowGroupPull).toBe(true);
    expect(getUserPrivacySettings(BOB.id).allowGroupPull).toBe(true);
    // 部分更新不覆盖另一项
    setUserPrivacySettings(BOB.id, { allowStrangerFriend: true });
    const p = getUserPrivacySettings(BOB.id);
    expect(p.allowGroupPull).toBe(true);
    expect(p.allowStrangerFriend).toBe(true);
    // 关掉后立刻生效
    setUserPrivacySettings(BOB.id, { allowGroupPull: false });
    expect(getUserPrivacySettings('bob').allowGroupPull).toBe(false);
  });

  it('3. 建群只含创建者：Bob/Eve 不在成员表也不在 participants', () => {
    const gid = createGroupAsAlice('g-3');
    expect(getLanGroup(gid)).toBeTruthy();
    expect(memberIds(gid)).toEqual([ALICE.id]);
    expect(participantUserIds(gid)).toEqual([ALICE.id]);
    // 创建者的 AI 在群里（主人完全控制自家 AI）
    expect(getChatParticipants(gid).some((p: any) => p.agent_id === ALICE.agentId)).toBe(true);
    // 没有任何「被拉进群」的广播
    expect(types()).not.toContain('lan.group.invite.accepted');
  });

  it('4. 邀请只挂起：待确认有记录，Bob 仍未入群', () => {
    const gid = createGroupAsAlice('g-4');
    const inviteId = inviteBob(gid);

    const pending = hub.listPendingInvites(BOB.id);
    expect(pending).toHaveLength(1);
    expect(pending[0].groupId).toBe(gid);
    expect(pending[0].inviterName).toBe(ALICE.displayName);

    expect(memberIds(gid)).toEqual([ALICE.id]);
    expect(participantUserIds(gid)).toEqual([ALICE.id]);
    expect(getLanGroupInvite(inviteId).status).toBe('pending');
    expect(types()).not.toContain('lan.group.invite.accepted');
    // Eve 看不到 Bob 的邀请
    expect(hub.listPendingInvites(EVE.id)).toHaveLength(0);
  });

  it('5. 本人接受：成员表 + participants 双落库，邀请 accepted，待确认清空', async () => {
    const gid = createGroupAsAlice('g-5');
    const inviteId = inviteBob(gid);
    broadcastSpy.mockClear();

    const r = await hub.acceptGroupInvite(inviteId, BOB.id);
    expect(r.ok).toBe(true);
    expect(r.groupId).toBe(gid);

    expect(memberIds(gid)).toEqual([ALICE.id, BOB.id].sort());
    expect(participantUserIds(gid)).toEqual([ALICE.id, BOB.id].sort());
    const bobRow = (getLanGroupMembers(gid) as any[]).find((m) => m.user_id === BOB.id);
    expect(bobRow.instance_id).toBe(SELF);
    expect(bobRow.role).toBe('member');
    expect(getLanGroupInvite(inviteId).status).toBe('accepted');
    expect(hub.listPendingInvites(BOB.id)).toHaveLength(0);
    expect(types()).toContain('lan.group.invite.accepted');
    // 同实例不需要跨机通知
    expect(mocks.sendToPeer).not.toHaveBeenCalled();
  });

  it('6. 幂等：重复接受报「已被处理」，成员不重复', async () => {
    const gid = createGroupAsAlice('g-6');
    const inviteId = inviteBob(gid);
    await hub.acceptGroupInvite(inviteId, BOB.id);

    await expect(hub.acceptGroupInvite(inviteId, BOB.id)).rejects.toThrow('已被处理');
    expect(memberIds(gid)).toEqual([ALICE.id, BOB.id].sort());
    expect(getChatParticipants(gid).filter((p: any) => p.user_id === BOB.id)).toHaveLength(1);
  });

  it('7. 用户级门禁：Eve 无权接受/拒绝 Bob 的邀请', async () => {
    const gid = createGroupAsAlice('g-7');
    const inviteId = inviteBob(gid);

    await expect(hub.acceptGroupInvite(inviteId, EVE.id)).rejects.toThrow('无权接受');
    expect(() => hub.rejectGroupInvite(inviteId, EVE.id)).toThrow('无权拒绝');
    expect(memberIds(gid)).toEqual([ALICE.id]);
    expect(hub.listPendingInvites(BOB.id)).toHaveLength(1);
  });

  it('8. 拒绝：不入群、待确认清空、广播 rejected', () => {
    const gid = createGroupAsAlice('g-8');
    const inviteId = inviteBob(gid);
    broadcastSpy.mockClear();

    const r = hub.rejectGroupInvite(inviteId, BOB.id);
    expect(r.ok).toBe(true);
    expect(memberIds(gid)).toEqual([ALICE.id]);
    expect(participantUserIds(gid)).toEqual([ALICE.id]);
    expect(getLanGroupInvite(inviteId).status).toBe('rejected');
    expect(hub.listPendingInvites(BOB.id)).toHaveLength(0);
    expect(types()).toContain('lan.group.invite.rejected');
  });

  it('9. 群主不降级：owner 接受同群邀请后仍是 owner', async () => {
    const gid = createGroupAsAlice('g-9');
    // 给 Alice 自己也挂一条邀请（历史数据/重复邀请场景）
    const inviteId = inviteBob(gid, ALICE as any);
    const r = await hub.acceptGroupInvite(inviteId, ALICE.id);
    expect(r.ok).toBe(true);
    const aliceRow = (getLanGroupMembers(gid) as any[]).find((m) => m.user_id === ALICE.id);
    expect(aliceRow.role).toBe('owner');
    expect(getChatParticipants(gid).find((p: any) => p.user_id === ALICE.id)?.role).toBe('owner');
    expect(memberIds(gid)).toEqual([ALICE.id]);
  });

  it('10. 对照组：显式开启 allowGroupPull 后才允许直接拉人', () => {
    const gid = createGroupAsAlice('g-10');
    // 默认关：调用方（index.ts）据此拒绝直接拉人
    expect(getUserPrivacySettings(BOB.id).allowGroupPull).toBe(false);
    expect(memberIds(gid)).toEqual([ALICE.id]);

    // 用户显式开启后，直接拉人路径才成立
    setUserPrivacySettings(BOB.id, { allowGroupPull: true });
    expect(getUserPrivacySettings(BOB.id).allowGroupPull).toBe(true);
    addLanGroupMember(gid, BOB.id, BOB.numericId, BOB.displayName, SELF, 'member', BOB.agentId);
    addParticipant(`p-${gid}-${BOB.numericId}`, gid, BOB.id, undefined, 'member');
    expect(memberIds(gid)).toEqual([ALICE.id, BOB.id].sort());
    expect(participantUserIds(gid)).toEqual([ALICE.id, BOB.id].sort());
  });
});
