import { describe, it, expect } from 'vitest';
import {
  resolveSameInstanceTarget,
  pairAndCreateRoom,
  createSameInstanceGroup,
  privateChatIdFor,
} from '../social/same-instance-social.js';

type U = { id: string; numeric_id: number; display_name: string };

const users: U[] = [
  { id: 'p1', numeric_id: 10001, display_name: '张三' },
  { id: 'p2', numeric_id: 10002, display_name: '李四' },
  { id: 'p3', numeric_id: 10003, display_name: '王五' },
];

function makeDeps() {
  const calls: string[] = [];
  return {
    calls,
    deps: {
      sendFriendRequest: (f: string, t: string, m: string) => { calls.push(`friendReq ${f}->${t}`); return { ok: true, id: 'fr1', status: 'pending' }; },
      respondFriendRequest: (id: string, a: string) => { calls.push(`respond ${id} ${a}`); return { ok: true, status: 'accepted' }; },
      getUser: (id: string) => users.find(u => u.id === id),
      createChat: (id: string, type: string, _ws?: string, name?: string) => { calls.push(`chat ${id} ${type}`); return { id }; },
      addParticipant: (id: string, chatId: string, userId?: string, _a?: string, role?: string) => { calls.push(`part ${chatId} ${userId} ${role || 'member'}`); return { ok: true }; },
    },
  };
}

describe('resolveSameInstanceTarget', () => {
  it('命中本实例其他用户', () => {
    const r = resolveSameInstanceTarget(users, 'p1', 10002);
    expect(r.sameInstance).toBe(true);
    expect(r.isSelf).toBe(false);
    expect(r.target?.id).toBe('p2');
  });

  it('数字 ID 是自己 → isSelf 且不算可加对象', () => {
    const r = resolveSameInstanceTarget(users, 'p1', 10001);
    expect(r.isSelf).toBe(true);
    expect(r.sameInstance).toBe(false);
  });

  it('不在本实例 → 交给 LAN/Mesh', () => {
    const r = resolveSameInstanceTarget(users, 'p1', 99999);
    expect(r.sameInstance).toBe(false);
    expect(r.isSelf).toBe(false);
  });
});

describe('pairAndCreateRoom', () => {
  it('autoAccept 时直接成为好友并建私聊', () => {
    const { deps, calls } = makeDeps();
    const r = pairAndCreateRoom(deps as any, users[0], users[1], 'hi', { autoAccept: true });
    expect(r.ok).toBe(true);
    expect(r.status).toBe('accepted');
    expect(r.chatId).toBe(privateChatIdFor('10001', '10002'));
    expect(calls).toContain('respond fr1 accept');
    expect(calls.some(c => c.startsWith('chat chat-platform-'))).toBe(true);
    expect(calls.filter(c => c.startsWith('part chat-platform-')).length).toBe(2);
  });

  it('自己加自己直接拒绝', () => {
    const { deps } = makeDeps();
    const r = pairAndCreateRoom(deps as any, users[0], users[0], '');
    expect(r.ok).toBe(false);
  });

  it('已是好友（DB 返回"已"）不报错，按现状返回', () => {
    const { deps } = makeDeps();
    (deps as any).sendFriendRequest = () => ({ error: '你们已经是好友了' });
    const r = pairAndCreateRoom(deps as any, users[0], users[1], '', { autoAccept: true });
    expect(r.ok).toBe(true);
    expect(r.status).toBe('pending');
  });
});

describe('createSameInstanceGroup', () => {
  it('成员全是本实例用户且允许被拉群 → 服务端建群，owner+member 都落库', () => {
    const { deps, calls } = makeDeps();
    const g = createSameInstanceGroup(deps as any, users[0], '测试群', [10002, 10003], users as any, { directAddNids: [10002, 10003] });
    expect(g).not.toBeNull();
    expect(g!.memberCount).toBe(3);
    expect(g!.mode).toBe('server');
    expect(calls.some(c => c.includes('p1 owner'))).toBe(true);
    expect(calls.some(c => c.includes('p2 member'))).toBe(true);
    expect(calls.some(c => c.includes('p3 member'))).toBe(true);
  });

  it('有一个数字 ID 不在本实例 → 返回 null 交给 LAN 路径', () => {
    const { deps } = makeDeps();
    const g = createSameInstanceGroup(deps as any, users[0], '跨网群', [10002, 88888], users as any);
    expect(g).toBeNull();
  });

  it('建群去重：重复数字 ID 只加一次', () => {
    const { deps } = makeDeps();
    const g = createSameInstanceGroup(deps as any, users[0], '重复', [10002, 10002, 10001], users as any, { directAddNids: [10002, 10002, 10001] });
    expect(g!.memberCount).toBe(2);
  });

  it('FIX-20261228-social-consent: 默认仅群主入群，其余成员进邀请名单（需本人同意）', () => {
    const { deps, calls } = makeDeps();
    const g = createSameInstanceGroup(deps as any, users[0], '邀请群', [10002, 10003], users as any);
    expect(g!.memberCount).toBe(1);
    expect(g!.invitedMembers.map((m) => m.id)).toEqual(['p2', 'p3']);
    expect(calls.filter((c) => c.startsWith('part ')).length).toBe(1);
    expect(calls.some((c) => c.includes('p1 owner'))).toBe(true);
  });
});
