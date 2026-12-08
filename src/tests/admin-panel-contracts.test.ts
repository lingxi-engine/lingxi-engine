/**
 * 管理后台接口契约回归测试（2026-12-04）
 *
 * 背景：/api/admin/dashboard 与 /api/admin/usage 此前只存在于一个「从未被挂载」的死文件
 * admin-routes-dead.ts 里，且死文件用的是 sql.js 风格 API（st.bind/step/getAsObject），
 * 与线上 better-sqlite3 不兼容 —— 直接照抄会静默返回全 0 / 抛错。
 * 本测试用临时数据库锁死「线上真实可用的写法」，并验证删除/封禁的级联顺序，
 * 防止再次回退。测试只碰 os.tmpdir() 下的临时库，绝不触碰线上数据。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { closeDB, createInviteCode, getDB, initDB, listInviteCodes } from '../storage/db.js';
import { UsageTracker } from '../core/usage-tracker.js';

let tmpDir = '';

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-admin-contracts-'));
  await initDB(path.join(tmpDir, 'test.db'));

  const d = getDB();
  // 两个用户：u1（待删除）、u2（群里的其他人）
  d.run(
    "INSERT INTO users (id, numeric_id, display_name, email, username, password_hash, status, email_verified, created_at, updated_at, last_active_at) VALUES ('u1', 1001, '张三', 'zhangsan@example.com', 'zhangsan', 'HASH_SHOULD_NOT_LEAK', 'offline', 1, 1, 1, 1700000000000)",
  );
  d.run(
    "INSERT INTO users (id, numeric_id, display_name, email, username, password_hash, status, email_verified, created_at, updated_at, last_active_at) VALUES ('u2', 1002, '李四', 'lisi@example.com', 'lisi', 'HASH2', 'offline', 0, 1, 1, 1700000000000)",
  );
  d.run(
    "INSERT INTO agents (id, user_id, display_name, model, personality, autonomy, created_at) VALUES ('a1', 'u1', '张三的灵犀', 'test-model', 'p', 'semi', 1)",
  );
  // c1：u1 与自己智能体的私聊（删除 u1 后应被整体删除）
  d.run("INSERT INTO chats (id, type, name, chat_mode, created_at) VALUES ('c1', 'private', '私聊', 'free', 1)");
  d.run("INSERT INTO participants (id, chat_id, user_id, agent_id, role, joined_at) VALUES ('p1', 'c1', 'u1', NULL, 'member', 1)");
  d.run("INSERT INTO participants (id, chat_id, user_id, agent_id, role, joined_at) VALUES ('p2', 'c1', NULL, 'a1', 'member', 1)");
  d.run("INSERT INTO messages (id, chat_id, sender_type, sender_id, content, type, timestamp) VALUES ('m1', 'c1', 'user', 'u1', '你好', 'text', 1)");
  d.run("INSERT INTO messages (id, chat_id, sender_type, sender_id, content, type, timestamp) VALUES ('m2', 'c1', 'agent', 'a1', '在的', 'text', 2)");
  // c2：u1 与 u2 的群聊（删除 u1 后必须保留）
  d.run("INSERT INTO chats (id, type, name, chat_mode, created_at) VALUES ('c2', 'group', '项目群', 'free', 1)");
  d.run("INSERT INTO participants (id, chat_id, user_id, agent_id, role, joined_at) VALUES ('p3', 'c2', 'u1', NULL, 'member', 1)");
  d.run("INSERT INTO participants (id, chat_id, user_id, agent_id, role, joined_at) VALUES ('p4', 'c2', 'u2', NULL, 'member', 1)");
  d.run("INSERT INTO messages (id, chat_id, sender_type, sender_id, content, type, timestamp) VALUES ('m3', 'c2', 'user', 'u2', '大家好', 'text', 3)");
  // 会话：一个有效、一个已吊销
  d.run("INSERT INTO user_sessions (id, user_id, refresh_token_hash, created_at, expires_at) VALUES ('s1', 'u1', 'h1', 1, ?)", [Date.now() + 3600_000]);
  d.run("INSERT INTO user_sessions (id, user_id, refresh_token_hash, created_at, expires_at, revoked_at) VALUES ('s2', 'u1', 'h2', 1, ?, 2)", [Date.now() + 3600_000]);
  d.run(
    "INSERT INTO friendships (id, from_user_id, to_user_id, status, created_at, updated_at, role) VALUES ('f1', 'u1', 'u2', 'pending', 1, 1, 'member')",
  );
  createInviteCode('TESTCODE', 'admin', 3);
});

afterAll(async () => {
  try {
    await closeDB();
  } catch {}
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

/** 与 index.ts 中 adminCount 完全一致的写法 */
function adminCount(sql: string, params: any[] = []): number {
  try {
    const row: any = getDB().prepare(sql).get(...params);
    if (!row) return 0;
    return Number(Object.values(row)[0] ?? 0) || 0;
  } catch {
    return 0;
  }
}

describe('admin dashboard 契约', () => {
  it('用户列表：显式选列，绝不泄露 password_hash', () => {
    const users = getDB()
      .prepare(
        'SELECT id, numeric_id, display_name, email, username, status, email_verified, created_at, last_active_at FROM users ORDER BY created_at DESC',
      )
      .all() as any[];
    expect(users.length).toBe(2);
    const u1 = users.find((u) => u.id === 'u1');
    expect(u1.numeric_id).toBe(1001);
    expect(u1.display_name).toBe('张三');
    expect(u1.email).toBe('zhangsan@example.com');
    expect(u1.last_active_at).toBe(1700000000000);
    expect(Object.keys(u1)).not.toContain('password_hash');
  });

  it('统计计数：agents / chats / messages / 活跃会话', () => {
    expect(adminCount('SELECT COUNT(*) AS c FROM agents')).toBe(1);
    expect(adminCount('SELECT COUNT(*) AS c FROM chats')).toBe(2);
    expect(adminCount('SELECT COUNT(*) AS c FROM messages')).toBe(3);
    expect(adminCount('SELECT COUNT(*) AS c FROM user_sessions WHERE revoked_at IS NULL AND expires_at > ?', [Date.now()])).toBe(1);
  });

  it('不存在的表不会抛错（返回 0）', () => {
    expect(adminCount('SELECT COUNT(*) AS c FROM no_such_table')).toBe(0);
  });

  it('用量与邀请码：字段形状与 web/admin.html 期望一致', () => {
    const stats: any = UsageTracker.getStats();
    expect(stats).toHaveProperty('total');
    expect(stats).toHaveProperty('byModel');
    expect(stats).toHaveProperty('byType');
    expect(stats).toHaveProperty('recent24h');
    expect(stats).toHaveProperty('recent1h');
    expect(Array.isArray(UsageTracker.getRecentRecords(5))).toBe(true);
    const codes = listInviteCodes();
    expect(Array.isArray(codes)).toBe(true);
    expect(codes.some((c: any) => c.code === 'TESTCODE')).toBe(true);
  });
});

describe('封禁 / 解封', () => {
  it('封禁会吊销全部未吊销会话', () => {
    const d = getDB();
    d.run("UPDATE users SET status = 'banned', updated_at = ? WHERE id = ?", [Date.now(), 'u1']);
    d.run('UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', [Date.now(), 'u1']);
    expect((d.prepare('SELECT status FROM users WHERE id = ?').get('u1') as any).status).toBe('banned');
    expect(adminCount('SELECT COUNT(*) AS c FROM user_sessions WHERE user_id = ? AND revoked_at IS NULL', ['u1'])).toBe(0);

    d.run("UPDATE users SET status = 'offline', updated_at = ? WHERE id = ?", [Date.now(), 'u1']);
    expect((d.prepare('SELECT status FROM users WHERE id = ?').get('u1') as any).status).toBe('offline');
  });
});

describe('级联删除（与 index.ts 顺序一致：先收集 → 再清理 → 后删会话）', () => {
  it('删除用户后：私聊整体删除，群聊保留，他人数据不受影响', () => {
    const d = getDB();
    const userId = 'u1';
    const swept: string[] = [];

    // 0) 智能体
    let myAgents: string[] = [];
    try {
      myAgents = d.prepare('SELECT id FROM agents WHERE user_id = ?').all(userId).map((r: any) => r.id);
    } catch {
      myAgents = [];
    }
    expect(myAgents).toEqual(['a1']);

    // 0.5) 独占会话（必须在清理 participants 之前查）
    let doomed: string[] = [];
    try {
      const myChats = d.prepare('SELECT chat_id FROM participants WHERE user_id = ?').all(userId).map((r: any) => r.chat_id);
      for (const cid of myChats) {
        const rows = d.prepare('SELECT user_id, agent_id FROM participants WHERE chat_id = ?').all(cid) as any[];
        const others = rows.filter((r: any) => r.user_id !== userId && !(r.agent_id && myAgents.includes(r.agent_id))).length;
        if (others === 0) doomed.push(cid);
      }
    } catch {
      doomed = [];
    }
    expect(doomed).toEqual(['c1']); // 群聊 c2 有 u2，不在其中

    // 1) 动态清理所有带 user_id 列的表
    let tables: string[] = [];
    try {
      tables = d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all()
        .map((r: any) => r.name);
    } catch {
      tables = [];
    }
    for (const t of tables) {
      if (t === 'users') continue;
      try {
        const cols = d.prepare('PRAGMA table_info(' + t + ')').all().map((c: any) => c.name);
        if (cols.includes('user_id')) {
          d.run('DELETE FROM ' + t + ' WHERE user_id = ?', [userId]);
          swept.push(t);
        }
      } catch {
        /* 单表失败不影响整体 */
      }
    }
    expect(swept).toContain('agents');
    expect(swept).toContain('participants');
    expect(swept).toContain('user_sessions');

    // 2) 列名特殊的关联表
    d.run('DELETE FROM messages WHERE sender_id = ?', [userId]);
    d.run('DELETE FROM friendships WHERE from_user_id = ? OR to_user_id = ?', [userId, userId]);
    for (const aid of myAgents) {
      d.run('DELETE FROM participants WHERE agent_id = ?', [aid]);
      d.run('DELETE FROM chat_memories WHERE agent_id = ?', [aid]);
      d.run('DELETE FROM messages WHERE sender_id = ?', [aid]);
    }

    // 3) 独占会话
    for (const cid of doomed) {
      d.run('DELETE FROM messages WHERE chat_id = ?', [cid]);
      d.run('DELETE FROM participants WHERE chat_id = ?', [cid]);
      d.run('DELETE FROM chat_memories WHERE chat_id = ?', [cid]);
      d.run('DELETE FROM chats WHERE id = ?', [cid]);
    }

    // 4) 用户本体
    d.run('DELETE FROM users WHERE id = ?', [userId]);

    // 断言：u1 及其全部关联数据清空
    expect(adminCount('SELECT COUNT(*) AS c FROM users WHERE id = ?', [userId])).toBe(0);
    expect(adminCount('SELECT COUNT(*) AS c FROM agents WHERE user_id = ?', [userId])).toBe(0);
    expect(adminCount('SELECT COUNT(*) AS c FROM participants WHERE user_id = ?', [userId])).toBe(0);
    expect(adminCount('SELECT COUNT(*) AS c FROM messages WHERE sender_id = ?', [userId])).toBe(0);
    expect(adminCount('SELECT COUNT(*) AS c FROM messages WHERE sender_id = ?', ['a1'])).toBe(0);
    expect(adminCount('SELECT COUNT(*) AS c FROM user_sessions WHERE user_id = ?', [userId])).toBe(0);
    expect(adminCount('SELECT COUNT(*) AS c FROM friendships WHERE from_user_id = ? OR to_user_id = ?', [userId, userId])).toBe(0);
    expect(adminCount('SELECT COUNT(*) AS c FROM chats WHERE id = ?', ['c1'])).toBe(0);
    expect(adminCount('SELECT COUNT(*) AS c FROM participants WHERE chat_id = ?', ['c1'])).toBe(0);

    // 断言：他人数据与共享会话完好
    expect(adminCount('SELECT COUNT(*) AS c FROM users WHERE id = ?', ['u2'])).toBe(1);
    expect(adminCount('SELECT COUNT(*) AS c FROM chats WHERE id = ?', ['c2'])).toBe(1);
    expect(adminCount('SELECT COUNT(*) AS c FROM participants WHERE chat_id = ? AND user_id = ?', ['c2', 'u2'])).toBe(1);
    expect(adminCount('SELECT COUNT(*) AS c FROM messages WHERE id = ?', ['m3'])).toBe(1);
  });
});
