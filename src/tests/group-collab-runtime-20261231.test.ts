/**
 * 群协作 + 可用成员 运行时回归测试（2026-12-31）
 *
 * 与静态契约测试 group-chat-management-frontend.test.ts 互补：
 * 那份读 app.js 源码锁前端「免刷新 / 降级重试」，本份用独立临时 SQLite + supertest
 * 锁后端真实 HTTP 行为，防止后端回归被静态断言漏掉。
 *
 * 对应用户两个报障的后端侧：
 *  1. 新建群协作模式：建群→创建者入伙 owner→默认 free→设 roundtable→持久化读回；
 *     模式/改名/删群/自加入的权限矩阵（非成员 403、普通成员改名 403、非 owner 删群 403）。
 *  2. available-members：userId 由必填改可选（缺省取登录身份，不再 400）；
 *     三类候选 friend / agent / my-ai；已入群成员排除；好友 AI 默认未授权置灰 locked；
 *     冒用他人 userId 403。
 *
 * 注：/api/agents/register 的「替他人建 AI 403」路由仍在 index.ts 巨石，
 *     由 scripts/probe-group-collab.mjs 活体探针覆盖，本隔离夹具不挂载巨石。
 * 全部使用独立临时 SQLite，不碰生产数据。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { initDB, closeDB, DB } from '../storage/db.js';
import { registerFriendsChatsRoutes } from '../routes/friends-chats.js';
import { ensureAgentGrantsSchema } from '../routes/agent-grants.js';

let tmpDir: string;
let app: any;
let db: any;
let currentUser: any = null;

const ALICE = { sub: '40001', numeric_id: 40001, sid: 's-alice' };
const BOB = { sub: '40002', numeric_id: 40002, sid: 's-bob' };
const EVE = { sub: '40003', numeric_id: 40003, sid: 's-eve' };
const GID = 'team-rt-20261231';

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-group-rt-'));
  process.env.LINGXI_DATA_DIR = tmpDir;
  process.env.LINGXI_DB_PATH = path.join(tmpDir, 'main.db');
  process.env.FEATURE_AGENT_GRANTS = 'on';
  await initDB(path.join(tmpDir, 'main.db'));
  db = new DB();
  ensureAgentGrantsSchema();

  const t = Date.now();
  db.run("INSERT INTO users (id, username, display_name, numeric_id, status, created_at) VALUES ('u-alice','alice','Alice',40001,'online',?)", [t]);
  db.run("INSERT INTO users (id, username, display_name, numeric_id, status, created_at) VALUES ('u-bob','bob','Bob',40002,'online',?)", [t]);
  db.run("INSERT INTO users (id, username, display_name, numeric_id, status, created_at) VALUES ('u-eve','eve','Eve',40003,'online',?)", [t]);

  // 生产口径：agents.user_id 与 friendships 均以 numeric_id 字符串键（与 register/login-by-id 一致）
  db.createAgent('agent-bob', '40002', 'Bob的AI', '测试助手', 'semi');
  db.createAgent('agent-alice', '40001', 'Alice的AI', '测试', 'semi');
  db.run("INSERT INTO friendships (id, from_user_id, to_user_id, status, created_at, updated_at) VALUES ('f-ab','40001','40002','accepted',?,?)", [t, t]);
  db.run("INSERT INTO friendships (id, from_user_id, to_user_id, status, created_at, updated_at) VALUES ('f-ae','40001','40003','accepted',?,?)", [t, t]);

  app = express();
  app.use(express.json());
  const requireAuth = (req: any, _res: any, next: any) => { req.user = currentUser; next(); };
  registerFriendsChatsRoutes(app, { db, requireAuth, broadcast: () => {} } as any);
});

afterAll(() => {
  try { closeDB(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('群协作模式：建群→入伙→默认free→设roundtable→持久化', () => {
  // assert 1
  it('建群返回 ok 且 owner_id 记录创建者', async () => {
    currentUser = ALICE;
    const r = await request(app).post('/api/chats').send({ id: GID, type: 'group', name: '运行时协作群' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    const chat = db.getChatById(GID);
    expect(chat).toBeTruthy();
    expect(String(chat.owner_id)).toBe('40001');
  });

  // assert 2
  it('创建者自助入伙 owner 成功（空会话首次加入允许）', async () => {
    currentUser = ALICE;
    const r = await request(app).post('/api/participants').send({ id: 'p-' + GID + '-creator', chatId: GID, userId: '40001', role: 'owner' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    const parts = db.getChatParticipants(GID);
    expect(parts.some((p: any) => String(p.user_id) === '40001' && String(p.role) === 'owner')).toBe(true);
  });

  // assert 3
  it('新群默认协作模式 free', async () => {
    currentUser = ALICE;
    const r = await request(app).get('/api/chats/' + GID + '/mode');
    expect(r.status).toBe(200);
    expect(r.body.mode).toBe('free');
  });

  // assert 4
  it('群主设 roundtable 成功且持久化读回', async () => {
    currentUser = ALICE;
    const set = await request(app).post('/api/chats/' + GID + '/mode').send({ mode: 'roundtable' });
    expect(set.status).toBe(200);
    expect(set.body.mode).toBe('roundtable');
    const get = await request(app).get('/api/chats/' + GID + '/mode');
    expect(get.status).toBe(200);
    expect(get.body.mode).toBe('roundtable');
  });

  // assert 5
  it('非法模式被拒 400', async () => {
    currentUser = ALICE;
    const r = await request(app).post('/api/chats/' + GID + '/mode').send({ mode: 'not-a-mode' });
    expect(r.status).toBe(400);
  });
});

describe('available-members：userId 可选 + 三类候选 + 排除已入群 + 默认置灰', () => {
  // assert 6
  it('群主拉好友 bob 进群 ok', async () => {
    currentUser = ALICE;
    const r = await request(app).post('/api/chats/' + GID + '/members').send({ userId: '40002' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
  });

  // assert 7
  it('不传 userId → 200（核心修复：此前必 400 userId 必填）', async () => {
    currentUser = ALICE;
    const r = await request(app).get('/api/chats/' + GID + '/available-members');
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(Array.isArray(r.body.members)).toBe(true);
  });

  // assert 8
  it('显式传本人 userId → 200', async () => {
    currentUser = ALICE;
    const r = await request(app).get('/api/chats/' + GID + '/available-members?userId=40001');
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
  });

  // assert 9
  it('冒用他人 userId → 403', async () => {
    currentUser = EVE;
    const r = await request(app).get('/api/chats/' + GID + '/available-members?userId=40001');
    expect(r.status).toBe(403);
  });

  // assert 10
  it('候选含非成员好友 eve(type=friend)、好友AI(type=agent,locked)、自己的AI(type=my-ai)，已入群 bob 被排除', async () => {
    currentUser = ALICE;
    const r = await request(app).get('/api/chats/' + GID + '/available-members');
    const members = r.body.members || [];
    expect(members.some((m: any) => m.type === 'friend' && String(m.id) === '40003')).toBe(true);
    const bobAgent = members.find((m: any) => m.id === 'agent-bob');
    expect(bobAgent).toBeTruthy();
    expect(bobAgent.type).toBe('agent');
    expect(bobAgent.granted).toBe(false);
    expect(['locked', 'pending']).toContain(bobAgent.grantStatus);
    expect(members.some((m: any) => m.type === 'my-ai' && m.id === 'agent-alice')).toBe(true);
    expect(members.some((m: any) => String(m.id) === '40002')).toBe(false);
  });

  // assert 11
  it('群主加自己的 AI 进群 ok，随后该 AI 从候选中排除', async () => {
    currentUser = ALICE;
    const add = await request(app).post('/api/chats/' + GID + '/members').send({ agentId: 'agent-alice' });
    expect(add.status).toBe(200);
    expect(add.body.ok).toBe(true);
    const r = await request(app).get('/api/chats/' + GID + '/available-members');
    expect((r.body.members || []).some((m: any) => m.id === 'agent-alice')).toBe(false);
  });
});

describe('群管理权限矩阵', () => {
  // assert 12
  it('群主改名 ok', async () => {
    currentUser = ALICE;
    const r = await request(app).patch('/api/chats/' + GID + '/name').send({ name: '运行时群改名' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
  });

  // assert 13
  it('非成员 eve 改名 → 403', async () => {
    currentUser = EVE;
    const r = await request(app).patch('/api/chats/' + GID + '/name').send({ name: '恶意改名' });
    expect(r.status).toBe(403);
  });

  // assert 14
  it('普通成员 bob 改名 → 403（群聊仅群主/管理员可改）', async () => {
    currentUser = BOB;
    const r = await request(app).patch('/api/chats/' + GID + '/name').send({ name: '成员改名' });
    expect(r.status).toBe(403);
  });

  // assert 15
  it('非成员 eve 自助加入已有群 → 403', async () => {
    currentUser = EVE;
    const r = await request(app).post('/api/participants').send({ id: 'p-' + GID + '-eve', chatId: GID, userId: '40003' });
    expect(r.status).toBe(403);
  });

  // assert 16
  it('非成员 eve 读模式 → 403', async () => {
    currentUser = EVE;
    const r = await request(app).get('/api/chats/' + GID + '/mode');
    expect(r.status).toBe(403);
  });

  // assert 17
  it('非 owner eve 删群 → 403 且群仍在', async () => {
    currentUser = EVE;
    const r = await request(app).delete('/api/chats/' + GID);
    expect(r.status).toBe(403);
    expect(db.getChatById(GID)).toBeTruthy();
  });

  // assert 18
  it('群主 alice 删群 ok 且落库移除', async () => {
    currentUser = ALICE;
    const r = await request(app).delete('/api/chats/' + GID);
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.deleted).toBeTruthy();
    expect(db.getChatById(GID)).toBeFalsy();
  });
});