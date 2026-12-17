import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addParticipant,
  closeDB,
  createChat,
  createUser,
  getChatById,
  getChatParticipants,
  getFriendshipById,
  getUser,
  initDB,
  respondFriendRequest,
  sendFriendRequest,
} from '../storage/db.js';
import { LanSocialHub } from '../net/lan-social.js';
import { pairAndCreateRoom } from '../social/same-instance-social.js';

/** 使用真实 SQLite 和真实 LanSocialHub，复现「发起人等待、接收人无申请」的完整状态流。 */
describe('同实例好友申请端到端状态流', () => {
  let dir: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lx-friend-request-e2e-'));
    await initDB(join(dir, 'test.db'));
  });

  afterEach(async () => {
    await closeDB();
    rmSync(dir, { recursive: true, force: true });
  });

  it('接收方收到 pending；同意后双方成为好友且私聊可访问', async () => {
    const alice = createUser('u-a', 'Alice');
    const bob = createUser('u-b', 'Bob');
    const events: any[] = [];
    const localUsers = [
      { id: alice.id, numericId: alice.numericId, displayName: alice.displayName },
      { id: bob.id, numericId: bob.numericId, displayName: bob.displayName },
    ];
    const hub = new LanSocialHub({
      router: {} as any,
      manager: {},
      broadcast: (event: any) => events.push(event),
      getLocalUsers: () => localUsers,
    });

    // 与 HTTP /api/lan/friend-request 使用同一组数据库依赖和手动验证选项。
    const sent = pairAndCreateRoom({
      sendFriendRequest,
      respondFriendRequest,
      getUser,
      createChat,
      addParticipant,
    }, alice as any, bob as any, '你好，请加我', { autoAccept: false });

    expect(sent).toEqual({ ok: true, status: 'pending', requestId: expect.any(String), chatId: undefined });
    const requestId = sent.requestId!;
    expect(getFriendshipById(requestId)?.status).toBe('pending');

    // 修复前的 autoAccept:true 会在这里失败：接收方 incoming 为空，只剩发起人等待文案。
    const beforeAccept = hub.friendRequests(bob.id);
    expect(beforeAccept.incoming).toHaveLength(1);
    expect(beforeAccept.pendingIncoming).toHaveLength(1);
    expect(beforeAccept.incoming[0]).toMatchObject({
      id: requestId,
      fromUserId: alice.id,
      toUserId: bob.id,
      status: 'pending',
      message: '你好，请加我',
    });
    expect(beforeAccept.outgoing).toHaveLength(0);
    const aliceOut = hub.friendRequests(alice.id).outgoing;
    expect(aliceOut).toHaveLength(1);
    expect(aliceOut[0].toNumericId).toBe(bob.numericId);
    expect(hub.friends(alice.id)).toHaveLength(0);
    expect(hub.friends(bob.id)).toHaveLength(0);

    const accepted = await hub.respondFriendRequest(requestId, 'accept');
    expect(accepted).toMatchObject({ ok: true, status: 'accepted', local: true });
    expect(accepted.chatId).toBeTruthy();
    expect(getFriendshipById(requestId)?.status).toBe('accepted');
    expect(events.some((event) => event.type === 'lan.friend.accepted' && event.chatId2 === accepted.chatId)).toBe(true);

    expect(hub.friends(alice.id).map((friend: any) => friend.friendId)).toEqual([bob.id]);
    expect(hub.friends(bob.id).map((friend: any) => friend.friendId)).toEqual([alice.id]);
    expect(getChatById(accepted.chatId)).toBeTruthy();
    const participants = getChatParticipants(accepted.chatId) as any[];
    expect(participants.filter((p) => p.user_id).map((p) => p.user_id).sort()).toEqual([alice.id, bob.id].sort());

    // 已处理的申请不再出现在待办或红点计数中，重复点击也不会创建第二个聊天。
    expect(hub.friendRequests(bob.id).incoming).toHaveLength(0);
    expect(hub.friendRequests(bob.id).pendingIncoming).toHaveLength(0);
    expect(hub.friendRequests(alice.id).outgoing).toHaveLength(0);
  });
});
