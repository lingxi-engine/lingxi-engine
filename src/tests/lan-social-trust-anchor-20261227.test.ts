/**
 * [安全回归 2026-12-27] 社交层信任锚点（trust-anchor）测试
 *
 * 背景：此前 lan-social 的群组 / 好友 / agent-invoke 授权是 fail-open ——
 *   只要请求体里 _fromInstance 自报 == group.ownerInstance，就把它当成"群主本机"放行，
 *   攻击者可以凭空在自己机器上创建别人的群、或以群主身份拉人。
 * 修复后：发送方身份只信接收端自己注入的 _fromInstance / _meshFromInstance（由 IP 查表得出），
 *   并要求"发送方 == 群主实例"且"群主实例的已知 IP == 请求来源 IP"——
 *   校验点在 createLanGroup 之前（整单拒绝，连群壳都不落地），而不只是拦本机用户。
 *
 * 这 5 条用例锁住：
 *  1. 远端冒充群主（发送方 ≠ 群主实例）→ 群不得在本机落地（连群壳都没有）
 *  2. 远端声称"这是你自己的群"但本机没有 → 拒绝（不能凭空建群）
 *  3. 发送方身份与已知 IP 不符 → 拒绝（IP 锚点）
 *  4. Mesh 路径：未知群 → agent-invoke 拒绝、group-member-added 放行（由群主锚点校验）
 *  5. 正样本：合法群主（且邀请人是本机用户好友）从已知 IP 发来邀请 → 正常落地（不误伤）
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
import { LanSocialHub } from '../net/lan-social.js';
import { xlanAlias } from '../net/lan-identity.js';

const INST_A = 'lingxi-lan-aaaaaaaaaaaa'; // 合法群主所在机器
const INST_B = 'lingxi-lan-bbbbbbbbbbbb'; // 本机
const INST_X = 'lingxi-lan-xxxxxxxxxxxx'; // 攻击者机器
const GROUP_ID = 'langroup-trust-anchor-1';
const IP_A = '10.0.0.5';
const IP_X = '10.0.0.9';

const members = [
  { instanceId: INST_A, userId: '20002', numericId: 20002, displayName: 'Alice(A机)' },
  { instanceId: INST_B, userId: '10001', numericId: 10001, displayName: 'Bob(B机)' },
];

let tmpDir: string;
let hub: LanSocialHub;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-trust-'));
  await initDB(path.join(tmpDir, 'main.db'));
  getDB().run("INSERT INTO users (id, username, display_name, numeric_id, status, created_at) VALUES ('10001','bob','Bob',10001,'online',1)");
  // 本机用户 Bob 与 A 机的 Alice 是好友（合法邀请的前提：邀请人必须在被邀请者的好友列表里）
  getDB().run(
    "INSERT INTO friendships (id, from_user_id, to_user_id, status, message, created_at, updated_at, role) VALUES ('fr-bob-alice','10001',?, 'accepted','',1,1,'member')",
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
    getLocalUsers: () => [{ id: '10001', numericId: 10001, displayName: 'Bob' }],
  });
});
afterEach(() => {
  try { clearInterval((hub as any).outboxTimer); } catch { /* ignore */ }
  try { closeDB(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('社交层信任锚点：群主身份只认接收端注入的发送方', () => {
  it('1. 远端冒充群主（发送方 ≠ 群主实例）→ 群不得在本机落地', () => {
    hub.handleGroupMemberAdded({
      groupId: GROUP_ID,
      group: { id: GROUP_ID, name: '别人的群', ownerInstance: INST_A, chatMode: 'free' },
      members,
      addedMembers: [members[1]],
      _fromInstance: INST_X,        // 接收端查表得出的真实发送方：攻击者
      _requestIp: IP_X,
    });
    expect(getLanGroup(GROUP_ID)).toBeUndefined();
    expect(getLanGroupMembers(GROUP_ID)).toEqual([]);
  });

  it('2. 远端声称"这是你自己的群"但本机没有 → 拒绝（不能凭空建群）', () => {
    hub.handleGroupMemberAdded({
      groupId: 'langroup-not-exist-local',
      group: { id: 'langroup-not-exist-local', name: '凭空捏造', ownerInstance: INST_B, chatMode: 'free' },
      members: [
        { instanceId: INST_A, userId: '20002', numericId: 20002, displayName: 'Alice(A机)' },
        { instanceId: INST_B, userId: '10001', numericId: 10001, displayName: 'Bob(B机)' },
      ],
      addedMembers: [{ instanceId: INST_B, userId: '10001', numericId: 10001, displayName: 'Bob(B机)' }],
      _fromInstance: INST_A,        // 发送方确实是 A，但 A 不是"本机群"的合法创建者
      _requestIp: IP_A,
    });
    expect(getLanGroup('langroup-not-exist-local')).toBeUndefined();
  });

  it('3. 发送方身份与已知 IP 不符 → 拒绝（IP 锚点）', () => {
    (hub as any).materializeGroupLocally(GROUP_ID, 'IP 不符', INST_A, 'free', members, {
      sender: INST_A, ip: IP_X,       // 声称是 A，但来源 IP 是 X 的
    });
    expect(getLanGroup(GROUP_ID)).toBeUndefined();
  });

  it('4. Mesh 路径：未知群 → agent-invoke 拒绝、group-member-added 放行', () => {
    const gid = 'langroup-mesh-unknown';
    expect(hub.isMeshPeerAllowed('/api/lan/peer/agent-invoke', gid, 'mesh-x')).toBe(false);
    expect(hub.isMeshPeerAllowed('/api/lan/peer/group-member-added', gid, 'mesh-x')).toBe(true);
  });

  it('5. 正样本：合法群主从已知 IP 发来邀请 → 正常落地（不误伤）', () => {
    hub.handleGroupMemberAdded({
      groupId: GROUP_ID,
      group: { id: GROUP_ID, name: '合法群', ownerInstance: INST_A, chatMode: 'free' },
      members,
      addedMembers: [members[1]],
      _fromInstance: INST_A,        // 发送方 == 群主
      _requestIp: IP_A,             // 且 IP 与已知 peer 一致
    });
    const g = getLanGroup(GROUP_ID) as any;
    expect(g).toBeTruthy();
    expect(g.owner_instance).toBe(INST_A);
    expect((getLanGroupMembers(GROUP_ID) as any[]).length).toBe(2);
  });
});

describe('社交层信任锚点：纵深防御 — HTTP body 自带 _meshFromInstance 不得冒充已登记实例', () => {
  // 背景（2026-12-27 P1 复审）：trustOf() 里 _meshFromInstance 的优先级高于 _fromInstance。
  // 修复前 index.ts lanAuthed()（HTTP 入口）没有清掉请求体自带的 _meshFromInstance，
  // 持 LAN_SECRET 的攻击者只需在 body 里塞群主的 meshRoute，就能让 trustOf 反查出群主的 LAN ID，
  // 从而通过 sender===owner 校验 —— 等于冒充任意已登记实例建群/拉人/调 Agent。
  // 修复分两层：lanAuthed() delete 掉该字段（源头）；trustOf() 双字段同时出现 → 'trust-conflict' fail-closed（纵深）。
  const MESH_A = 'mesh-route-of-A';

  it('6. HTTP body 同时带 _fromInstance(攻击者) 与 _meshFromInstance(群主路由) → trust-conflict，群不落地', () => {
    mocks.meshRoutes.set(MESH_A, INST_A); // 攻击者知道（或猜到）群主的 meshRoute，且路由已登记
    hub.handleGroupMemberAdded({
      groupId: GROUP_ID,
      group: { id: GROUP_ID, name: '被冒充的群', ownerInstance: INST_A, chatMode: 'free' },
      members,
      addedMembers: [members[1]],
      _fromInstance: INST_X,        // 接收端查表得出的真实发送方：攻击者 X
      _requestIp: IP_X,
      _meshFromInstance: MESH_A,    // 攻击者在 body 里自带的字段（修复前 lanAuthed 不会清掉）
    });
    expect(getLanGroup(GROUP_ID)).toBeUndefined();
    expect(getLanGroupMembers(GROUP_ID)).toEqual([]);
    expect((hub as any).trustOf({ _fromInstance: INST_X, _meshFromInstance: MESH_A })).toEqual({ sender: 'trust-conflict', ip: '' });
  });

  it('6b. 仅凭 _meshFromInstance（无 _fromInstance）也不能凭空建「本机为群主」的群', () => {
    mocks.meshRoutes.set(MESH_A, INST_A);
    hub.handleGroupMemberAdded({
      groupId: 'langroup-mesh-self-owner',
      group: { id: 'langroup-mesh-self-owner', name: '冒充本机群', ownerInstance: INST_B, chatMode: 'free' },
      members,
      addedMembers: [members[1]],
      _meshFromInstance: MESH_A,    // 发送方被解析为 A，但 A 声称群主是本机 → 本机无此群 → 必须拒绝
    });
    expect(getLanGroup('langroup-mesh-self-owner')).toBeUndefined();
  });

  it('7. 正样本：合法 Mesh relay（仅 _meshFromInstance，路由已登记为群主）→ 正常落地（不误伤）', () => {
    mocks.meshRoutes.set(MESH_A, INST_A);
    hub.handleGroupMemberAdded({
      groupId: GROUP_ID,
      group: { id: GROUP_ID, name: 'relay 合法群', ownerInstance: INST_A, chatMode: 'free' },
      members,
      addedMembers: [members[1]],
      _meshFromInstance: MESH_A,    // relay 分发器注入的唯一可信字段；无 _fromInstance → 不触发 conflict
    });
    const g = getLanGroup(GROUP_ID) as any;
    expect(g).toBeTruthy();
    expect(g.owner_instance).toBe(INST_A);
    expect((hub as any).trustOf({ _meshFromInstance: MESH_A })).toEqual({ sender: INST_A, ip: '' });
  });

  it('7b. 仅 _meshFromInstance 但路由未登记 → mesh: 占位（与任何 ownerInstance 不相等）→ 拒绝', () => {
    hub.handleGroupMemberAdded({
      groupId: 'langroup-mesh-unregistered',
      group: { id: 'langroup-mesh-unregistered', name: '未登记路由', ownerInstance: INST_A, chatMode: 'free' },
      members,
      addedMembers: [members[1]],
      _meshFromInstance: 'mesh-unknown-route',
    });
    expect(getLanGroup('langroup-mesh-unregistered')).toBeUndefined();
    expect((hub as any).trustOf({ _meshFromInstance: 'mesh-unknown-route' })).toEqual({ sender: 'mesh:mesh-unknown-route', ip: '' });
  });
});
