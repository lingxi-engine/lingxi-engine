/**
 * 好友聊天会话访问 · 身份候选集回归（2026-12-31 P0）
 *
 * 历史 bug：/api/chats/:id/messages 里写的是
 *     const uid = String(jwtUser?.sub || jwtUser?.numeric_id || '')
 * —— JS 短路：只要 JWT 有 sub（内部 ID，形如 user-9f3a），numeric_id 永远拿不到。
 * 而好友私聊的参与者写的是「数字 ID」（前端 openChatFriend / same-instance-social.safeChatId），
 * 于是「注册 → 登录 → 加好友 → 点开好友聊天」最后一步恒定
 *     403 无权访问此会话消息
 * —— 加得上好友，聊不了天。
 *
 * 修复：所有「我是谁」的判断统一走 src/auth/identity.ts 的候选集，
 * 成员校验用「集合交集」而不是「单值相等」。
 */
import { describe, it, expect } from 'vitest';
import { identityCandidates, isMemberOf, primaryIdentity } from '../auth/identity.js';

const JWT_ALICE = { sub: 'user-9f3a1b', numeric_id: 10001, sid: 'session-x' };
const JWT_BOB = { sub: 'user-4c8e77', numeric_id: 10002, sid: 'session-y' };

/** 与 /api/chats/:id/messages 修复后的判定完全一致 */
function canReadChat(jwt: any, participants: string[]): boolean {
  return isMemberOf(participants, identityCandidates(jwt));
}

describe('identityCandidates：一个用户的所有等价标识', () => {
  it('内部 ID（sub）与数字 ID 同时出现在候选集里', () => {
    const c = identityCandidates(JWT_ALICE);
    expect(c).toContain('user-9f3a1b');
    expect(c).toContain('10001');
  });

  it('clientId 口径差异：user-10001 与裸 10001 都在候选集里', () => {
    const c = identityCandidates({ clientId: 'user-10001' });
    expect(c).toContain('user-10001');
    expect(c).toContain('10001');
  });

  it('空值 / "null" / "undefined" 不进入候选集（避免空串互相匹配）', () => {
    expect(identityCandidates({ sub: '', numeric_id: null as any })).toEqual([]);
    expect(identityCandidates({ sub: 'null', numeric_id: 'undefined' })).toEqual([]);
    expect(identityCandidates(null)).toEqual([]);
  });

  it('额外参数（query.clientId 等）也会被并入', () => {
    expect(identityCandidates(JWT_ALICE, '10001')).toContain('10001');
  });

  it('primaryIdentity：sub 优先，退化为 numeric_id', () => {
    expect(primaryIdentity(JWT_ALICE)).toBe('user-9f3a1b');
    expect(primaryIdentity({ numeric_id: 10001 })).toBe('10001');
    expect(primaryIdentity(null)).toBe('');
  });
});

describe('好友私聊的可访问性（发起 403 的那条链路）', () => {
  // 真实落库形态：前端 openChatFriend() 与 same-instance-social.safeChatId() 都写数字 ID
  const PRIVATE_PARTICIPANTS = ['10001', '10002'];

  it('参与者的数字 ID 能命中：好友打开私聊拿得到消息', () => {
    expect(canReadChat(JWT_ALICE, PRIVATE_PARTICIPANTS)).toBe(true);
    expect(canReadChat(JWT_BOB, PRIVATE_PARTICIPANTS)).toBe(true);
  });

  it('对照组：旧的「sub || numeric_id」单值写法确实命中不了（这就是 403 的成因）', () => {
    const oldUid = String(JWT_ALICE.sub || JWT_ALICE.numeric_id || '');
    expect(oldUid).toBe('user-9f3a1b');
    expect(PRIVATE_PARTICIPANTS.some((p) => p === oldUid)).toBe(false);
  });

  it('第三方（非成员）仍然被拒 —— 修复没有把闸门拆掉', () => {
    const mallory = { sub: 'user-deadbeef', numeric_id: 10003 };
    expect(canReadChat(mallory, PRIVATE_PARTICIPANTS)).toBe(false);
    // 数字 ID 撞在别人身上也不算成员
    expect(canReadChat({ sub: 'user-x', numeric_id: 10001 }, ['10002', '10003'])).toBe(false);
  });

  it('群聊形态（参与者=内部用户 ID）同样可访问 —— 两种落库口径都认', () => {
    const GROUP_PARTICIPANTS = ['user-9f3a1b', 'user-4c8e77'];
    expect(canReadChat(JWT_ALICE, GROUP_PARTICIPANTS)).toBe(true);
    expect(canReadChat({ sub: 'user-zzz', numeric_id: 10009 }, GROUP_PARTICIPANTS)).toBe(false);
  });

  it('参与者表里混着 agent 行（user_id 为空）不会误判为成员', () => {
    const rows = ['', null as any, 'undefined', 'agent-77'];
    const alice = { sub: 'user-9f3a1b', numeric_id: 10001 };
    expect(isMemberOf(rows, identityCandidates(alice))).toBe(false);
  });
});
