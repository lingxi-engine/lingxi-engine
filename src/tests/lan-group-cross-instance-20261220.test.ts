/**
 * 2026-12-20 跨实例群聊回归：两台电脑各注册一个账号，两边第一个用户都是 10001（数字 ID 撞号）。
 *
 * 覆盖本次修的 3 个点：
 *  1. lan_group_members 唯一键 (group_id,user_id) → (group_id,instance_id,user_id)，
 *     群里「A 的 10001」和「B 的 10001」能同时存在（原来后写覆盖先写，建群人自己消失、member_count=1）。
 *  2. removeLanGroupMember 支持带 instanceId，只踢该实例上的那个人。
 *  3. handleGroupMessage 收到远端实例的消息时把 senderId 换成 xlan:<instance>:<uid> 别名，
 *     昵称放进 metadata.senderName，避免收端把别人的消息当成「我自己」。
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
  encryptForPeer: () => null,
  decryptFromPeer: (_d: any, _i: any, c: string) => c,
  getIdentityPublicKeyB64: () => 'pk-test',
  setPeerPublicKey: () => {},
}));

import { initDB, closeDB, getDB, getLanGroupMembers, removeLanGroupMember, addLanGroupMember } from '../storage/db.js';
import { LanSocialHub } from '../net/lan-social.js';
import { xlanAlias } from '../net/lan-identity.js';

const INST_A = 'lingxi-lan-aaaaaaaaaaaa';
const INST_B = 'lingxi-lan-bbbbbbbbbbbb'; // 本机
const GROUP_ID = 'langroup-test-cross-1';
const HUMAN_CHAT = `langroup-${GROUP_ID.replace(/^langroup-/, '')}-human`;

const members = [
  { instanceId: INST_A, userId: '10001', numericId: 10001, displayName: 'Alice(A机)' },
  { instanceId: INST_B, userId: '10001', numericId: 10001, displayName: 'Bob(B机)' },
];

let tmpDir: string;
let hub: LanSocialHub;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-groupx-'));
  await initDB(path.join(tmpDir, 'main.db'));
  getDB().run("INSERT INTO users (id, username, display_name, numeric_id, status, created_at) VALUES ('10001','bob','Bob',10001,'online',1)");
  mocks.selfInstance = INST_B;
  mocks.peers.clear();
  mocks.sendToPeer.mockClear();
  mocks.sendToPeer.mockImplementation(async () => ({ ok: true }));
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

describe('跨实例群成员不再撞号覆盖', () => {
  it('两台机器都叫 10001 的成员能同时存在（2 行，instance 不同）', () => {
    (hub as any).materializeGroupLocally(GROUP_ID, '撞号测试群', INST_A, 'free', members);
    const rows = getLanGroupMembers(GROUP_ID) as any[];
    expect(rows.length).toBe(2);
    const insts = rows.map((r) => r.instance_id).sort();
    expect(insts).toEqual([INST_A, INST_B].sort());
    // 建群人（远端 A）没有被砍掉
    expect(rows.some((r) => r.instance_id === INST_A && r.user_id === '10001')).toBe(true);
  });

  it('重复 materialize 不产生重复行（幂等）', () => {
    (hub as any).materializeGroupLocally(GROUP_ID, '撞号测试群', INST_A, 'free', members);
    (hub as any).materializeGroupLocally(GROUP_ID, '撞号测试群', INST_A, 'free', members);
    expect(getLanGroupMembers(GROUP_ID).length).toBe(2);
  });

  it('removeLanGroupMember 带 instanceId 只删该实例那个人', () => {
    (hub as any).materializeGroupLocally(GROUP_ID, '撞号测试群', INST_A, 'free', members);
    removeLanGroupMember(GROUP_ID, '10001', INST_A);
    const rows = getLanGroupMembers(GROUP_ID) as any[];
    expect(rows.length).toBe(1);
    expect(rows[0].instance_id).toBe(INST_B);
  });

  it('removeLanGroupMember 不带 instanceId 保持老行为（删该 user_id 全部）', () => {
    (hub as any).materializeGroupLocally(GROUP_ID, '撞号测试群', INST_A, 'free', members);
    removeLanGroupMember(GROUP_ID, '10001');
    expect(getLanGroupMembers(GROUP_ID).length).toBe(0);
  });

  it('addLanGroupMember 同号不同实例可共存', () => {
    addLanGroupMember(GROUP_ID, '10001', 10001, 'Alice(A机)', INST_A, 'member', undefined);
    addLanGroupMember(GROUP_ID, '10001', 10001, 'Bob(B机)', INST_B, 'member', undefined);
    expect(getLanGroupMembers(GROUP_ID).length).toBe(2);
  });
});

describe('跨实例群消息 senderId 别名化', () => {
  it('远端实例发来的消息：senderId 变 xlan 别名，昵称进 metadata', () => {
    (hub as any).materializeGroupLocally(GROUP_ID, '撞号测试群', INST_A, 'free', members);
    const r = hub.handleGroupMessage({
      groupId: GROUP_ID,
      chatId: HUMAN_CHAT,
      box: 'human',
      fromInstance: INST_A,
      msg: { id: 'msg-remote-1', senderId: '10001', senderName: 'Alice(A机)', content: '你好，我是 A 机上的 10001', ts: Date.now() },
    });
    expect(r.ok).toBe(true);
    const row = getDB().prepare('SELECT * FROM messages WHERE id = ?').get('msg-remote-1') as any;
    expect(row.sender_id).toBe(xlanAlias(INST_A, '10001'));
    expect(row.sender_id).not.toBe('10001'); // 关键：不会和本机 10001 混成一个人
    const md = JSON.parse(row.metadata || '{}');
    expect(md.senderName).toBe('Alice(A机)');
    expect(md.fromInstance).toBe(INST_A);
  });

  it('镜像到 agents 聊天的那条也带别名', () => {
    (hub as any).materializeGroupLocally(GROUP_ID, '撞号测试群', INST_A, 'free', members);
    hub.handleGroupMessage({
      groupId: GROUP_ID,
      chatId: HUMAN_CHAT,
      box: 'human',
      fromInstance: INST_A,
      msg: { id: 'msg-remote-2', senderId: '10001', senderName: 'Alice(A机)', content: 'hi', ts: Date.now() },
    });
    const mirror = getDB().prepare('SELECT * FROM messages WHERE id = ?').get('msg-remote-2-mirror') as any;
    expect(mirror).toBeTruthy();
    expect(mirror.sender_id).toBe(xlanAlias(INST_A, '10001'));
  });

  it('本机实例发来的消息 senderId 原样保留', () => {
    (hub as any).materializeGroupLocally(GROUP_ID, '撞号测试群', INST_A, 'free', members);
    hub.handleGroupMessage({
      groupId: GROUP_ID,
      chatId: HUMAN_CHAT,
      box: 'human',
      fromInstance: INST_B,
      msg: { id: 'msg-local-1', senderId: '10001', senderName: 'Bob(B机)', content: '我是本机', ts: Date.now() },
    });
    const row = getDB().prepare('SELECT * FROM messages WHERE id = ?').get('msg-local-1') as any;
    expect(row.sender_id).toBe('10001');
  });

  it('重复投递同一 msgId 去重', () => {
    (hub as any).materializeGroupLocally(GROUP_ID, '撞号测试群', INST_A, 'free', members);
    const payload = {
      groupId: GROUP_ID, chatId: HUMAN_CHAT, box: 'human', fromInstance: INST_A,
      msg: { id: 'msg-dup-1', senderId: '10001', senderName: 'Alice(A机)', content: 'once', ts: Date.now() },
    };
    hub.handleGroupMessage(payload);
    const second = hub.handleGroupMessage(payload);
    expect(second.dedup).toBe(true);
    const n = getDB().prepare("SELECT COUNT(*) c FROM messages WHERE id = 'msg-dup-1'").get() as any;
    expect(n.c).toBe(1);
  });
});
