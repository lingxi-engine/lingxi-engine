/**
 * 2026-12-27 社交安全门禁回归（P1/P2 第二批）
 *
 * 验证本轮新增的用户级/关系级门禁，防止「实例级鉴权通过 ≠ 用户有权操作」：
 *  1. 群消息：发送者必须是群已登记成员；chatId 必须绑定该群双聊天
 *  2. 本机发言/发起话题：发送者必须是群成员
 *  3. 私聊：收发双方必须存在真实好友关系，收件人必须是本机用户
 *  4. 公钥交换：已固定公钥拒绝覆盖（pinning）；fromInstance 必须等于鉴权发送方
 *  5. 删群：本机调用者必须是群主；退群：必须是已登记成员
 *
 * 真实 better-sqlite3 临时库 + mock 发现层/传输层/E2EE（内存 Map 模拟公钥库），不碰生产库。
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

import { initDB, closeDB, getDB } from '../storage/db.js';
import { LanSocialHub } from '../net/lan-social.js';
import { xlanAlias, makeCrossEnginePrivateChatId } from '../net/lan-identity.js';

const INST_A = 'lingxi-lan-aaaaaaaaaaaa';
const INST_B = 'lingxi-lan-bbbbbbbbbbbb'; // 本机
const INST_C = 'lingxi-lan-cccccccccccc'; // 恶意第三方
const GID = 'gates-test-1';
const HUMAN_CHAT = `langroup-${GID}-human`;
const ALIAS_A = xlanAlias(INST_A, '10001');
const CANONICAL = makeCrossEnginePrivateChatId(INST_A, '10001', INST_B, '10001');
const peerA = { instanceId: INST_A, lanIp: '127.0.0.1', port: 3498, users: [{ id: '10001', numericId: 10001, displayName: 'RemoteAlice' }] };

let tmpDir: string;
let hub: LanSocialHub;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-gates-'));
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
  // 本机群：只有 10001 是成员
  (hub as any).materializeGroupLocally(GID, '门禁测试群', INST_B, 'free', [
    { instanceId: INST_B, userId: '10001', numericId: 10001, displayName: 'Bob' },
  ]);
});

afterEach(() => {
  try { clearInterval((hub as any).outboxTimer); } catch { /* ignore */ }
  try { closeDB(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

async function becomeFriends() {
  mocks.peers.set(INST_A, peerA);
  const r = hub.handleIncomingFriendRequest({
    from: { userId: '10001', instanceId: INST_A, numericId: 10001, displayName: 'RemoteAlice' },
    toNumericId: 10001,
  });
  await hub.respondFriendRequest(r.requestId, 'accept');
  mocks.sendToPeer.mockClear();
}

describe('群消息用户级门禁', () => {
  it('非成员发送者的群消息被拒绝', () => {
    const r = hub.handleGroupMessage({
      groupId: GID, chatId: HUMAN_CHAT, box: 'human', fromInstance: INST_A,
      msg: { id: 'gate-gm-1', senderId: '99999', senderName: 'Mallory', content: '注入', ts: Date.now() },
    });
    expect(r.ok).toBeFalsy();
    expect(String(r.error)).toContain('不是该群成员');
    expect(getDB().prepare('SELECT * FROM messages WHERE id = ?').get('gate-gm-1')).toBeUndefined();
  });

  it('chatId 与 groupId 不匹配被拒绝（防借群通道向任意会话注入）', () => {
    const r = hub.handleGroupMessage({
      groupId: GID, chatId: 'langroup-evil-human', box: 'human', fromInstance: INST_B,
      msg: { id: 'gate-gm-2', senderId: '10001', content: 'x', ts: Date.now() },
    });
    expect(r.ok).toBeFalsy();
    expect(String(r.error)).toContain('chatId');
  });

  it('不存在的群组被拒绝', () => {
    const r = hub.handleGroupMessage({
      groupId: 'no-such-group', chatId: 'langroup-no-such-group-human', box: 'human', fromInstance: INST_A,
      msg: { id: 'gate-gm-3', senderId: '10001', content: 'x', ts: Date.now() },
    });
    expect(r.ok).toBeFalsy();
  });

  it('成员的正常消息不受影响（对照）', () => {
    const r = hub.handleGroupMessage({
      groupId: GID, chatId: HUMAN_CHAT, box: 'human', fromInstance: INST_B,
      msg: { id: 'gate-gm-ok', senderId: '10001', senderName: 'Bob', content: '正常发言', ts: Date.now() },
    });
    expect(r.ok).toBe(true);
  });

  it('非成员本机用户无法向群发言', async () => {
    await expect(hub.sendHumanMessage('10002', GID, '越权发言')).rejects.toThrow('你不是该群成员');
  });

  it('非成员本机用户无法发起 Agent 话题', async () => {
    await expect(hub.postAgentTopic('10002', GID, '越权话题')).rejects.toThrow('你不是该群成员');
  });
});

describe('私聊好友关系门禁', () => {
  it('非好友发来的私聊被拒绝', () => {
    const r = hub.handlePrivateMessage({
      chatId: CANONICAL, fromInstance: INST_A, fromUserId: '10001', toUserId: '10001',
      msg: { id: 'gate-pm-1', content: '陌生人的私聊', ts: Date.now() },
    });
    expect(r.ok).toBeFalsy();
    expect(String(r.error)).toContain('好友');
    expect(getDB().prepare('SELECT * FROM messages WHERE id = ?').get('gate-pm-1')).toBeUndefined();
  });

  it('收件人不是本机用户被拒绝', () => {
    const r = hub.handlePrivateMessage({
      chatId: CANONICAL, fromInstance: INST_A, fromUserId: '10001', toUserId: '99999',
      msg: { id: 'gate-pm-2', content: 'x', ts: Date.now() },
    });
    expect(r.ok).toBeFalsy();
    expect(String(r.error)).toContain('本机用户');
  });

  it('建立好友关系后私聊正常（对照）', async () => {
    await becomeFriends();
    const r = hub.handlePrivateMessage({
      chatId: CANONICAL, fromInstance: INST_A, fromUserId: '10001', toUserId: '10001',
      msg: { id: 'gate-pm-ok', content: '朋友的私聊', ts: Date.now() },
    });
    expect(r.ok).toBe(true);
  });

  it('向非好友发送私聊被拒绝', async () => {
    await expect(hub.sendPrivateMessage('10001', ALIAS_A, 'x')).rejects.toThrow();
  });
});

describe('公钥交换 pinning 与来源绑定', () => {
  it('首次登记成功，换钥覆盖被拒绝，同钥重放幂等', () => {
    const r1 = hub.handleKeyExchange({ fromInstance: INST_A, publicKey: 'pk-A-1' });
    expect(r1.ok).toBe(true);
    const r2 = hub.handleKeyExchange({ fromInstance: INST_A, publicKey: 'pk-A-EVIL' });
    expect(r2.ok).toBeFalsy();
    expect(String(r2.error)).toContain('pinned');
    expect(mocks.peerKeys.get(INST_A)).toBe('pk-A-1');
    const r3 = hub.handleKeyExchange({ fromInstance: INST_A, publicKey: 'pk-A-1' });
    expect(r3.ok).toBe(true);
  });

  it('fromInstance 与鉴权发送方不一致被拒绝', () => {
    const r = hub.handleKeyExchange({ fromInstance: INST_A, publicKey: 'pk-X', _fromInstance: INST_C });
    expect(r.ok).toBeFalsy();
    expect(String(r.error)).toContain('来源校验失败');
    expect(mocks.peerKeys.get(INST_A)).toBeUndefined();
  });
});

describe('删群/退群权限门禁', () => {
  it('非群主本机用户不能删群，群主可以', async () => {
    getDB().run('UPDATE lan_groups SET owner_user_id = ? WHERE id = ?', ['10001', GID]);
    const bad = await hub.deleteGroup('10002', GID);
    expect(bad.ok).toBeFalsy();
    expect(String(bad.error)).toContain('群主');
    const good = await hub.deleteGroup('10001', GID);
    expect(good.ok).toBe(true);
  });

  it('非成员不能退群，成员可以', async () => {
    const bad = await hub.leaveGroup('10002', GID);
    expect(bad.ok).toBeFalsy();
    expect(String(bad.error)).toContain('不是该群成员');
    const good = await hub.leaveGroup('10001', GID);
    expect(good.ok).toBe(true);
  });
});
