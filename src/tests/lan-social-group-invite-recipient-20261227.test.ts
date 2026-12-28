/**
 * 2026-12-27 群邀请「接收方确认」流程回归（第 4 项）
 *
 * 锁定 P0-3 修复：收到远端群邀请时，接收方引擎必须「先挂起、用户点确认后才建群」，
 * 绝不能自动接受（否则用户会莫名其妙被拉进群，且邀请方可借此向本机任意用户灌群）。
 *  1. 收到邀请：返回 pending、不建群、待确认列表有记录、广播 lan.group.invite.pending
 *  2. 接受：建群、待确认清空、广播 lan.group.invite.accepted
 *  3. 拒绝：不建群、待确认清空、广播 lan.group.invite.rejected
 *  4. 非受邀用户无权接受/拒绝（用户级门禁，不是实例级）
 *  5. ownerInstance 与鉴权发送方不一致：拒绝且不落库（P1 纵深防御顺带覆盖）
 *  6. 本机没有匹配的受邀用户：明确报错，不兜底 admin
 *  7. 群已存在：直接返回「已存在」，不再挂起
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

import { initDB, closeDB, getDB, getLanGroup } from '../storage/db.js';
import { LanSocialHub } from '../net/lan-social.js';

const INST_A = 'lingxi-lan-aaaaaaaaaaaa'; // 邀请方（群主）
const INST_B = 'lingxi-lan-bbbbbbbbbbbb'; // 本机
const INST_C = 'lingxi-lan-cccccccccccc'; // 冒充的第三方

/** 构造一条「A 邀请本机 Bob 进群」的请求体，_fromInstance 模拟 index.ts lanAuthed 注入的鉴权发送方 */
function inviteBody(groupId: string, opts: { ownerInstance?: string; includeLocal?: boolean; from?: string } = {}) {
  const owner = opts.ownerInstance ?? INST_A;
  const members: any[] = [
    { instanceId: INST_A, userId: '20001', numericId: 20001, displayName: 'RemoteAlice' },
    { instanceId: INST_A, userId: '20002', numericId: 20002, displayName: 'RemoteCarol' },
  ];
  if (opts.includeLocal !== false) {
    members.push({ instanceId: INST_B, userId: '10001', numericId: 10001, displayName: 'Bob' });
  }
  return {
    _fromInstance: opts.from ?? INST_A,
    group: { id: groupId, name: `群-${groupId}`, ownerInstance: owner, chatMode: 'free' },
    members,
  };
}

function broadcastTypes(spy: any): string[] {
  return spy.mock.calls.map((c: any[]) => String(c[0]?.type || ''));
}

let tmpDir: string;
let hub: LanSocialHub;
let broadcastSpy: any;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-invite-'));
  await initDB(path.join(tmpDir, 'main.db'));
  getDBForSeed();
  mocks.selfInstance = INST_B;
  mocks.peers.clear();
  mocks.sendToPeer.mockClear();
  mocks.sendToPeer.mockImplementation(async () => ({ ok: true }));
  broadcastSpy = vi.fn();
  hub = new LanSocialHub({
    router: {} as any,
    manager: { list: () => [] },
    broadcast: broadcastSpy,
    getLocalUsers: () => [
      { id: '10001', numericId: 10001, displayName: 'Bob' },
      { id: '10002', numericId: 10002, displayName: 'Eve' },
    ],
  } as any);
});

/** 预置本机用户：admin 10000 / bob 10001 / eve 10002（admin 用来验证「不兜底 admin」） */
function getDBForSeed() {
  getDB().run("INSERT INTO users (id, username, display_name, numeric_id, status, created_at) VALUES ('10000','admin','Admin',10000,'online',1)");
  getDB().run("INSERT INTO users (id, username, display_name, numeric_id, status, created_at) VALUES ('10001','bob','Bob',10001,'online',1)");
  getDB().run("INSERT INTO users (id, username, display_name, numeric_id, status, created_at) VALUES ('10002','eve','Eve',10002,'online',1)");
}

afterEach(() => {
  try { clearInterval((hub as any).outboxTimer); } catch { /* ignore */ }
  try { closeDB(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('群邀请接收方确认流程', () => {
  it('1. 收到邀请：挂起待确认，不自动建群，广播 pending', () => {
    const r = hub.handleGroupInvite(inviteBody('inv-1'));
    expect(r.ok).toBe(true);
    expect(r.pending).toBe(true);

    // 核心断言：没有自动建群
    expect(getLanGroup('inv-1')).toBeUndefined();

    const pending = hub.listPendingInvites('10001');
    expect(pending).toHaveLength(1);
    expect(pending[0].groupId).toBe('inv-1');
    expect(pending[0].groupName).toBe('群-inv-1');
    expect(pending[0].inviterName).toBe('RemoteAlice');

    const types = broadcastTypes(broadcastSpy);
    expect(types).toContain('lan.group.invite.pending');
    expect(types).not.toContain('lan.group.invite.accepted');
    expect(types).not.toContain('lan.group.created');
  });

  it('2. 接受后才建群，待确认清空，广播 accepted', async () => {
    hub.handleGroupInvite(inviteBody('inv-2'));
    broadcastSpy.mockClear();

    const r = await hub.acceptGroupInvite('invite-inv-2-10001', '10001');
    expect(r.ok).toBe(true);
    expect(r.groupId).toBe('inv-2');
    expect(getLanGroup('inv-2')).toBeTruthy();
    expect(hub.listPendingInvites('10001')).toHaveLength(0);
    expect(broadcastTypes(broadcastSpy)).toContain('lan.group.invite.accepted');
  });

  it('3. 拒绝后不建群，待确认清空，广播 rejected', () => {
    hub.handleGroupInvite(inviteBody('inv-3'));
    broadcastSpy.mockClear();

    hub.rejectGroupInvite('invite-inv-3-10001', '10001');
    expect(getLanGroup('inv-3')).toBeUndefined();
    expect(hub.listPendingInvites('10001')).toHaveLength(0);
    expect(broadcastTypes(broadcastSpy)).toContain('lan.group.invite.rejected');
  });

  it('4. 非受邀用户无权接受/拒绝（用户级门禁）', async () => {
    hub.handleGroupInvite(inviteBody('inv-4'));

    expect(() => hub.rejectGroupInvite('invite-inv-4-10001', '10002')).toThrow('无权拒绝');
    await expect(hub.acceptGroupInvite('invite-inv-4-10001', '10002')).rejects.toThrow('无权接受');

    // 邀请仍然挂着，Bob 本人仍可处理
    expect(hub.listPendingInvites('10001')).toHaveLength(1);
    expect(getLanGroup('inv-4')).toBeUndefined();
  });

  it('5. ownerInstance 与鉴权发送方不一致：拒绝且不落库', () => {
    const r = hub.handleGroupInvite(inviteBody('inv-5', { ownerInstance: INST_C }));
    expect(r.ok).toBeFalsy();
    expect(String(r.error)).toContain('来源校验失败');
    expect(hub.listPendingInvites('10001')).toHaveLength(0);
    expect(getLanGroup('inv-5')).toBeUndefined();
  });

  it('6. 本机没有匹配的受邀用户：明确报错，不兜底 admin', () => {
    const r = hub.handleGroupInvite(inviteBody('inv-6', { includeLocal: false }));
    expect(r.ok).toBeFalsy();
    expect(String(r.error)).toContain('没有匹配');
    expect(hub.listPendingInvites('10001')).toHaveLength(0);
    expect(hub.listPendingInvites('10000')).toHaveLength(0);
  });

  it('7. 群已存在：直接返回「已存在」，不再挂起', () => {
    (hub as any).materializeGroupLocally('inv-7', '已存在的群', INST_A, 'free', [
      { instanceId: INST_A, userId: '20001', numericId: 20001, displayName: 'RemoteAlice' },
      { instanceId: INST_B, userId: '10001', numericId: 10001, displayName: 'Bob' },
    ]);
    const r = hub.handleGroupInvite(inviteBody('inv-7'));
    expect(r.ok).toBe(true);
    expect(String(r.note || '')).toContain('已存在');
    expect(hub.listPendingInvites('10001')).toHaveLength(0);
  });
});
