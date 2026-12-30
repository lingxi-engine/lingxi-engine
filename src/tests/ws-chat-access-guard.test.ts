/**
 * WS 会话访问守卫回归（2026-12-31 P0）
 *
 * 背景：subscribe / message 此前完全不校验身份。broadcast() 只按「连接自己声明的订阅集合」
 * 过滤，于是任何已登录账号都能：
 *   ws.send({ type: 'subscribe', chatId: '<别人的私聊/群聊>' })  → 实时收到该会话全部 message.new
 *   ws.send({ type: 'message', chatId: '<别人的会话>', content }) → 往别人会话里写消息
 * 修复后 ws-handler 暴露唯一裁决点 canAccessChat()，身份由 index.ts / mobile 在握手鉴权后
 * 通过 setWsAuthContext() 注入。本测试锁死：
 *   1. 已认证的非成员：subscribe / message 一律 CHAT_FORBIDDEN，且订阅集合不落库、router 不被调用
 *      —— 这条同时能逮住「成员表查询写错导致恒走空会话放行」的空转实现
 *   2. 成员（user-<nid> 与裸 <nid> 两种落库形态）放行
 *   3. 空成员表：有 owner → 仅 owner 放行；无 owner（历史孤儿会话 / 尚未落库）→ 放行
 *   4. 本地免登录 / 管理员 / 内部调用（未注入身份）放行 —— 不打死既有用法
 *   5. chatId 缺失拒绝
 * 全部使用独立临时 SQLite，不碰生产数据。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { initDB, closeDB, DB } from '../storage/db.js';
import { setWsAuthContext, canAccessChat, handleWSMessage, wsSubscriptions } from '../core/ws-handler.js';

let tmpDir: string;
let db: any;

const ALICE = 'user-30001';
const BOB = 'user-30002';
const MALLORY = 'user-30003';
const CHAT_AB = 'chat-guard-ab';
const CHAT_EMPTY_OWNED = 'chat-guard-empty-owned';
const CHAT_NO_OWNER = 'chat-guard-no-owner';

function fakeWs(): any {
  const sent: any[] = [];
  return { sent, send: (s: string) => { sent.push(JSON.parse(String(s))); }, readyState: 1 };
}

function connectAs(clientId: string, opts: { authenticated?: boolean; numericId?: string; roles?: string[]; localAuto?: boolean } = {}) {
  const ws: any = fakeWs();
  setWsAuthContext(ws, {
    clientId,
    authenticated: opts.authenticated !== false,
    numericId: opts.numericId,
    roles: opts.roles || [],
    localAuto: opts.localAuto,
  });
  return ws;
}

/** 记录 router 被调用次数的 mock；handleIncoming 是 processUserMessage 真正会打到的方法 */
function countingRouter() {
  const counter = { processed: 0 };
  const router: any = {
    handleIncoming: async () => { counter.processed++; return { agentsInChat: [], responses: [], needsFollowUp: false }; },
    process: () => { counter.processed++; },
  };
  return { router, counter };
}

function send(ws: any, event: any, clientId: string, router?: any) {
  const broadcasted: any[] = [];
  handleWSMessage(Buffer.from(JSON.stringify(event)), clientId, router ?? countingRouter().router, (e: any) => broadcasted.push(e), ws);
  return broadcasted;
}

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-ws-guard-'));
  await initDB(path.join(tmpDir, 'main.db'));
  db = new DB();
  db.run("INSERT INTO users (id, username, display_name, numeric_id, status, created_at) VALUES ('user-30001','alice','Alice',30001,'online',1)");
  db.run("INSERT INTO users (id, username, display_name, numeric_id, status, created_at) VALUES ('user-30002','bob','Bob',30002,'online',1)");
  db.run("INSERT INTO users (id, username, display_name, numeric_id, status, created_at) VALUES ('user-30003','mallory','Mallory',30003,'online',1)");
  db.createChat(CHAT_AB, 'private', undefined, 'Alice<->Bob', ALICE);
  // 两种真实落库形态：好友双人房写裸数字 id（pairAndCreateRoom），LAN 群写 user-<nid>
  db.addParticipant('p-guard-1', CHAT_AB, ALICE, undefined, 'member');
  db.addParticipant('p-guard-2', CHAT_AB, '30002', undefined, 'member');
  // 有 owner、无成员
  db.createChat(CHAT_EMPTY_OWNED, 'group', undefined, '有主空会话', ALICE);
  // 无 owner、无成员（历史孤儿会话）
  db.createChat(CHAT_NO_OWNER, 'group', undefined, '无主空会话', undefined);
});

afterAll(async () => {
  try { await closeDB(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('canAccessChat：唯一裁决点', () => {
  it('已认证的非成员 → 拒绝（reason=not-a-participant）', () => {
    const ws = connectAs(MALLORY, { numericId: '30003' });
    const r = canAccessChat(ws, CHAT_AB);
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('not-a-participant');
  });

  it('成员放行：user-<nid> 形态与裸 <nid> 形态都能命中', () => {
    const alice = connectAs(ALICE, { numericId: '30001' });
    expect(canAccessChat(alice, CHAT_AB).allowed).toBe(true);
    // Bob 的 clientId 是 user-30002，但成员表里落的是裸 30002 —— 靠去前缀候选命中
    const bob = connectAs(BOB, { numericId: '30002' });
    expect(canAccessChat(bob, CHAT_AB).allowed).toBe(true);
  });

  it('票据连接未带 numericId 时，仅凭 clientId 也能命中成员表', () => {
    const alice = connectAs(ALICE); // 无 numericId
    expect(canAccessChat(alice, CHAT_AB).allowed).toBe(true);
  });

  it('本地免登录连接放行（不破坏个人本地引擎用法）', () => {
    const ws = connectAs('dev-anon', { authenticated: false, localAuto: true });
    expect(canAccessChat(ws, CHAT_AB).allowed).toBe(true);
  });

  it('管理员角色放行', () => {
    const ws = connectAs('user-30003', { roles: ['admin'] });
    expect(canAccessChat(ws, CHAT_AB).reason).toBe('admin');
  });

  it('内部调用（未注入身份的 ws / 无 ws）放行', () => {
    expect(canAccessChat(fakeWs(), CHAT_AB).allowed).toBe(true);
    expect(canAccessChat(undefined, CHAT_AB).allowed).toBe(true);
  });

  it('空成员表 + 有 owner：owner 放行，其他人拒绝（not-chat-owner）', () => {
    expect(canAccessChat(connectAs(ALICE), CHAT_EMPTY_OWNED).reason).toBe('empty-chat');
    const r = canAccessChat(connectAs(MALLORY), CHAT_EMPTY_OWNED);
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('not-chat-owner');
  });

  it('空成员表 + 无 owner（历史孤儿会话 / 尚未落库）：放行，不把人锁在外面', () => {
    expect(canAccessChat(connectAs(MALLORY), CHAT_NO_OWNER).reason).toBe('empty-chat');
    expect(canAccessChat(connectAs(MALLORY), 'chat-not-created-yet').reason).toBe('empty-chat');
  });

  it('chatId 缺失拒绝', () => {
    const ws = connectAs(MALLORY);
    expect(canAccessChat(ws, undefined).allowed).toBe(false);
    expect(canAccessChat(ws, '').allowed).toBe(false);
  });
});

describe('handleWSMessage：subscribe / message 都必须过守卫', () => {
  it('非成员 subscribe 他人会话 → 收到 CHAT_FORBIDDEN，且不进入订阅集合', () => {
    const ws = connectAs(MALLORY, { numericId: '30003' });
    send(ws, { type: 'subscribe', chatId: CHAT_AB }, MALLORY);
    const err = ws.sent.find((e: any) => e.type === 'error' && e.code === 'CHAT_FORBIDDEN');
    expect(err).toBeTruthy();
    expect(err.chatId).toBe(CHAT_AB);
    expect(err.reason).toBe('not-a-participant');
    expect(wsSubscriptions.get(ws)?.has(CHAT_AB)).toBeFalsy();
  });

  it('非成员 message 他人会话 → CHAT_FORBIDDEN，router.handleIncoming 不被调用', () => {
    const ws = connectAs(MALLORY, { numericId: '30003' });
    const { router, counter } = countingRouter();
    send(ws, { type: 'message', chatId: CHAT_AB, content: '我是不该出现的话' }, MALLORY, router);
    expect(ws.sent.some((e: any) => e.code === 'CHAT_FORBIDDEN')).toBe(true);
    expect(counter.processed).toBe(0);
  });

  it('成员 subscribe 正常进入订阅集合', () => {
    const ws = connectAs(ALICE, { numericId: '30001' });
    send(ws, { type: 'subscribe', chatId: CHAT_AB }, ALICE);
    expect(ws.sent.some((e: any) => e.code === 'CHAT_FORBIDDEN')).toBe(false);
    expect(wsSubscriptions.get(ws)?.has(CHAT_AB)).toBe(true);
  });

  it('成员 message 不被守卫拦截，正常进入 router', () => {
    const ws = connectAs(BOB, { numericId: '30002' });
    const { router, counter } = countingRouter();
    send(ws, { type: 'message', chatId: CHAT_AB, content: 'hi' }, BOB, router);
    expect(ws.sent.some((e: any) => e.code === 'CHAT_FORBIDDEN')).toBe(false);
    expect(counter.processed).toBe(1);
  });
});
