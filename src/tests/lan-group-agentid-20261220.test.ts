/**
 * 2026-12-20 群成员 agentId 回归（FIX-20261220-group-agentid）
 *
 * 背景：邻居信标出于隐私不带 agentId（lan-discovery buildBeacon），跨实例成员落库时
 * agent_id 恒为 null → 群里 @ 不到对方智能体、/api/lan/peer/agent-invoke 校验必失败。
 *
 * 覆盖：
 *  1. addLanGroupMember 用 INSERT OR REPLACE，但调用方没传 agentId 时不能再把已有 agent_id 抹成 NULL。
 *  2. setLanGroupMemberAgentId 能在成员行已存在时单独补写 agent_id。
 *  3. handleGroupMemberAdded 收到补传的 agentId 后，成员行被补上。
 *  4. handleUserLookup 能把本机用户的 agentId 给邻居查到（补 agentId 的入口）。
 *  5. buildRoster 对库里 agent_id 为 null 的本机成员现算 agentId。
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
  findPeerByNumericId: () => undefined,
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

import { initDB, closeDB, getDB, addLanGroupMember, getLanGroupMembers, setLanGroupMemberAgentId, createLanGroup } from '../storage/db.js';
import { LanSocialHub } from '../net/lan-social.js';

const INST_A = 'lingxi-lan-aaaaaaaaaaaa';
const INST_B = 'lingxi-lan-bbbbbbbbbbbb'; // 本机
const GROUP_ID = 'lg-agentid-1';
const MY_AGENT = 'agent-bob-001';
const PEER_AGENT = 'agent-alice-002';

let tmpDir: string;
let hub: LanSocialHub;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-agentid-'));
  await initDB(path.join(tmpDir, 'main.db'));
  getDB().run("INSERT INTO users (id, username, display_name, numeric_id, status, created_at) VALUES ('10001','bob','Bob',10001,'online',1)");
  mocks.selfInstance = INST_B;
  mocks.peers.clear();
  mocks.sendToPeer.mockClear();
  mocks.sendToPeer.mockImplementation(async () => ({ ok: true }));
  hub = new LanSocialHub({
    router: {} as any,
    manager: { list: () => [{ id: MY_AGENT, userId: '10001', displayName: 'Bob 的助手' }] },
    broadcast: () => {},
    getLocalUsers: () => [{ id: '10001', numericId: 10001, displayName: 'Bob', agentId: MY_AGENT }],
  });
});

afterEach(() => {
  try { clearInterval((hub as any).outboxTimer); } catch { /* ignore */ }
  try { closeDB(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('群成员 agent_id 不被覆盖（FIX-20261220-group-agentid）', () => {
  it('成员行已带 agent_id 时，后续只同步名单（不传 agentId）不会抹掉它', () => {
    addLanGroupMember(GROUP_ID, '10001', 10001, 'Bob', INST_B, 'member', MY_AGENT);
    expect((getLanGroupMembers(GROUP_ID) as any[])[0].agent_id).toBe(MY_AGENT);

    // 模拟只同步名单、没带 agentId 的老路径
    addLanGroupMember(GROUP_ID, '10001', 10001, 'Bob', INST_B, 'member', undefined);
    expect((getLanGroupMembers(GROUP_ID) as any[])[0].agent_id).toBe(MY_AGENT);
  });

  it('setLanGroupMemberAgentId 能在成员行已存在时单独补写 agent_id', () => {
    addLanGroupMember(GROUP_ID, '10001', 10001, 'Bob', INST_B, 'member', undefined);
    expect((getLanGroupMembers(GROUP_ID) as any[])[0].agent_id).toBeNull();

    const changed = setLanGroupMemberAgentId(GROUP_ID, '10001', INST_B, MY_AGENT);
    expect(changed).toBe(true);
    expect((getLanGroupMembers(GROUP_ID) as any[])[0].agent_id).toBe(MY_AGENT);

    // 空值不写
    expect(setLanGroupMemberAgentId(GROUP_ID, '10001', INST_B, '')).toBe(false);
  });

  it('handleGroupMemberAdded 收到补传的 agentId 后，成员行被补上', () => {
    // 群已存在，但成员 agent_id 为 null（老数据）
    addLanGroupMember(GROUP_ID, '10001', 10001, 'Bob', INST_B, 'member', undefined);
    createLanGroup(GROUP_ID, '补 agentId 群', INST_A, 'free');

    hub.handleGroupMemberAdded({
      groupId: GROUP_ID,
      group: { id: GROUP_ID, name: '补 agentId 群', ownerInstance: INST_A, chatMode: 'free' },
      members: [],
      addedMembers: [{ instanceId: INST_B, userId: '10001', numericId: 10001, displayName: 'Bob', agentId: MY_AGENT }],
    });

    expect((getLanGroupMembers(GROUP_ID) as any[])[0].agent_id).toBe(MY_AGENT);
  });

  it('handleUserLookup 能把本机用户的 agentId 给邻居查到', () => {
    const r = hub.handleUserLookup({ ids: ['10001'], numericIds: [10001] }) as any;
    expect(r.ok).toBe(true);
    expect(r.users.length).toBe(1);
    expect(r.users[0].agentId).toBe(MY_AGENT);
    // 查别人（本机没有）→ 空列表，不泄露
    const none = hub.handleUserLookup({ ids: ['99999'], numericIds: [99999] }) as any;
    expect(none.users.length).toBe(0);
  });

  it('buildRoster 对库里 agent_id 为 null 的本机成员现算 agentId', () => {
    addLanGroupMember(GROUP_ID, '10001', 10001, 'Bob', INST_B, 'member', undefined);
    addLanGroupMember(GROUP_ID, '20002', 20002, 'Alice', INST_A, 'member', PEER_AGENT);
    const roster = (hub as any).buildRoster(GROUP_ID) as any[];
    const bob = roster.find((r) => r.userId === '10001');
    const alice = roster.find((r) => r.userId === '20002');
    expect(bob.agentId).toBe(MY_AGENT);
    expect(alice.agentId).toBe(PEER_AGENT);
  });
});
