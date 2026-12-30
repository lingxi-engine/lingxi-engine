/**
 * WS 会话访问控制回归测试（P0 · 2026-12-31）
 *
 * 背景：subscribe / message 事件原先完全不校验身份，任何已认证连接都能
 * `ws.send({type:'subscribe', chatId:'<别人的好友私聊>'})` 实时窃听全站消息。
 * 补了 canAccessChat 作为唯一裁决点后，又发现它内部走的是
 * `getDB().getChatParticipants()` —— 而 getDB() 返回的是 db.ts 的对象字面量，
 * 该方法只挂在 DB class 上 → 恒 undefined → members 恒为空 → 恒放行，控制形同虚设。
 *
 * 本文件把这个「裁决点真的在裁决」钉住：成员放行、非成员拒绝、空成员表不再无条件放行。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { initDB, closeDB, createChat, addParticipant } from '../storage/db.js';
import { canAccessChat, setWsAuthContext, wsSubscriptions, handleWSMessage } from '../core/ws-handler.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const tmpFile = path.join(os.tmpdir(), `lingxi-test-ws-guard-${Date.now()}.db`);

function fakeWS(): any {
  return {
    sent: [] as string[],
    send(data: any) { this.sent.push(String(data)); },
  };
}

beforeAll(async () => {
  try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
  await initDB(tmpFile);
  // 好友私聊会话：alice 与 bob 是成员，eve 不是
  createChat('chat-alice-bob', 'private', undefined, '好友私聊', 'u-alice');
  addParticipant('p-1', 'chat-alice-bob', 'u-alice');
  addParticipant('p-2', 'chat-alice-bob', 'u-bob');
  // 无成员但登记了 owner 的会话（孤儿会话）
  createChat('chat-orphan', 'private', undefined, '孤儿会话', 'u-alice');
  // 完全无记录的会话（新建会话 subscribe 竞态）
  createChat('chat-brand-new', 'private', undefined, '竞态会话', undefined as any);
});

afterAll(async () => {
  try { await closeDB(); } catch { /* ignore */ }
  try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
});

describe('canAccessChat：唯一裁决点真的在裁决', () => {
  it('会话成员可读写', () => {
    const ws = fakeWS();
    setWsAuthContext(ws, { clientId: 'u-bob', authenticated: true });
    expect(canAccessChat(ws, 'chat-alice-bob').allowed).toBe(true);
    expect(canAccessChat(ws, 'chat-alice-bob', 'u-bob', { write: true }).allowed).toBe(true);
  });

  it('非成员被拒绝（这条是本次 P0 修复的核心断言）', () => {
    const ws = fakeWS();
    setWsAuthContext(ws, { clientId: 'u-eve', authenticated: true });
    const sub = canAccessChat(ws, 'chat-alice-bob');
    expect(sub.allowed).toBe(false);
    expect(sub.reason).toBe('not-a-participant');
    const write = canAccessChat(ws, 'chat-alice-bob', 'u-eve', { write: true });
    expect(write.allowed).toBe(false);
  });

  it('clientId 带 user- 前缀也能命中成员', () => {
    const ws = fakeWS();
    setWsAuthContext(ws, { clientId: 'user-u-bob', authenticated: true });
    expect(canAccessChat(ws, 'chat-alice-bob').allowed).toBe(true);
  });

  it('本地免登录 / 管理员放行', () => {
    const local = fakeWS();
    setWsAuthContext(local, { clientId: 'u-eve', authenticated: true, localAuto: true });
    expect(canAccessChat(local, 'chat-alice-bob').allowed).toBe(true);

    const admin = fakeWS();
    setWsAuthContext(admin, { clientId: 'u-eve', authenticated: true, roles: ['admin'] });
    expect(canAccessChat(admin, 'chat-alice-bob').allowed).toBe(true);
  });

  it('无 ws（内部调用）不拦', () => {
    expect(canAccessChat(undefined, 'chat-alice-bob').allowed).toBe(true);
  });

  it('chatId 缺失一律拒绝', () => {
    const ws = fakeWS();
    setWsAuthContext(ws, { clientId: 'u-bob', authenticated: true });
    expect(canAccessChat(ws, undefined).allowed).toBe(false);
  });

  it('空成员表 + 有 owner：非 owner 拒绝，owner 放行', () => {
    const eve = fakeWS();
    setWsAuthContext(eve, { clientId: 'u-eve', authenticated: true });
    const denied = canAccessChat(eve, 'chat-orphan');
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toBe('not-chat-owner');

    const alice = fakeWS();
    setWsAuthContext(alice, { clientId: 'u-alice', authenticated: true });
    expect(canAccessChat(alice, 'chat-orphan').allowed).toBe(true);
  });

  it('空成员表 + 无 owner（新建会话竞态）：放行，不打死既有功能', () => {
    const ws = fakeWS();
    setWsAuthContext(ws, { clientId: 'u-eve', authenticated: true });
    const r = canAccessChat(ws, 'chat-brand-new');
    expect(r.allowed).toBe(true);
    expect(r.reason).toBe('empty-chat');
  });
});

describe('handleWSMessage：非成员 subscribe 不得进入广播订阅表', () => {
  it('subscribe 被拒 + 回 error + 不写 wsSubscriptions', () => {
    const ws = fakeWS();
    setWsAuthContext(ws, { clientId: 'u-eve', authenticated: true });
    const events: any[] = [];

    handleWSMessage(
      JSON.stringify({ type: 'subscribe', chatId: 'chat-alice-bob' }),
      'u-eve',
      {} as any,
      (e: any) => events.push(e),
      ws
    );

    expect(ws.sent.join('')).toContain('CHAT_FORBIDDEN');
    // 关键：没有进入订阅表，broadcast 就不会把别人的消息推给它
    const subs = wsSubscriptions.get(ws);
    expect(subs ? subs.has('chat-alice-bob') : false).toBe(false);
    // 也不应发出 subscribed 回执
    expect(events.some((e) => e.type === 'subscribed')).toBe(false);
  });

  it('成员 subscribe 正常回执并写入订阅表', () => {
    const ws = fakeWS();
    setWsAuthContext(ws, { clientId: 'u-bob', authenticated: true });
    const events: any[] = [];

    handleWSMessage(
      JSON.stringify({ type: 'subscribe', chatId: 'chat-alice-bob' }),
      'u-bob',
      {} as any,
      (e: any) => events.push(e),
      ws
    );

    expect(events.some((e) => e.type === 'subscribed' && e.chatId === 'chat-alice-bob')).toBe(true);
    expect(wsSubscriptions.get(ws)!.has('chat-alice-bob')).toBe(true);
  });

  it('非成员 message 被拒，不进入处理流程', () => {
    const ws = fakeWS();
    setWsAuthContext(ws, { clientId: 'u-eve', authenticated: true });
    const events: any[] = [];

    handleWSMessage(
      JSON.stringify({ type: 'message', chatId: 'chat-alice-bob', content: '偷听一下' }),
      'u-eve',
      {} as any,
      (e: any) => events.push(e),
      ws
    );

    expect(ws.sent.join('')).toContain('CHAT_FORBIDDEN');
    expect(events.some((e) => e.type === 'message.new')).toBe(false);
  });
});
