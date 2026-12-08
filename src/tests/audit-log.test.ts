/**
 * 管理审计日志回归测试（2026-12-05）
 *
 * 背景：管理后台的封禁/解封/删除用户/发放邀请码此前完全无留痕。src/core/inbox.ts 里
 * 虽有 addAuditLog()，但它依赖 InboxManager 实例，而全项目只有 src/mobile/index.ts
 * 创建该实例 —— 主服务从未调用，审计实际为零。新增 src/core/audit-log.ts 后，
 * 本测试锁死其行为契约：懒建表、写入可查、裁剪、异常降级（审计失败绝不阻断业务）。
 *
 * 只碰 os.tmpdir() 下的临时库，绝不触碰线上数据。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { closeDB, getDB, initDB } from '../storage/db.js';
import { recordAudit, listAudit, prune, actorFromReq } from '../core/audit-log.js';

let tmpDir = '';

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-audit-log-'));
  await initDB(path.join(tmpDir, 'test.db'));
});

afterAll(() => {
  try { closeDB(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('audit-log', () => {
  it('懒建表：首次写入前表不存在，写入后自动创建', () => {
    const d = getDB();
    const before = d
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='audit_logs'")
      .all();
    expect(before.length).toBe(0);

    const ok = recordAudit({ action: 'user.ban', actor: 'admin-token', target: 'u1', ip: '127.0.0.1' });
    expect(ok).toBe(true);

    const after = d
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='audit_logs'")
      .all();
    expect(after.length).toBe(1);
  });

  it('写入的字段可完整读回，且按时间倒序', () => {
    recordAudit({ action: 'user.unban', actor: 'admin-token', target: 'u2', ip: '10.0.0.8' });
    recordAudit({
      action: 'user.delete',
      actor: 'admin-token',
      target: 'u3',
      details: { sweptTables: ['agents', 'messages'], removedChats: 2 },
      ip: '10.0.0.9',
    });

    const logs = listAudit({ limit: 10 });
    expect(logs.length).toBeGreaterThanOrEqual(3);
    // 倒序：最新（user.delete）在最前
    expect(logs[0].action).toBe('user.delete');
    expect(logs[0].target).toBe('u3');
    expect(logs[0].actor).toBe('admin-token');
    expect(logs[0].ip).toBe('10.0.0.9');
    expect(JSON.parse(logs[0].details)).toEqual({
      sweptTables: ['agents', 'messages'],
      removedChats: 2,
    });
    expect(logs[0].created_at).toBeGreaterThan(0);
    expect(logs[0].id).toBeTruthy();
  });

  it('支持按 action 过滤', () => {
    const bans = listAudit({ action: 'user.ban', limit: 50 });
    expect(bans.length).toBe(1);
    expect(bans[0].target).toBe('u1');

    const none = listAudit({ action: 'no.such.action', limit: 50 });
    expect(none).toEqual([]);
  });

  it('limit 被夹到 [1, 500]，非法值回落到默认 50', () => {
    expect(listAudit({ limit: 0 }).length).toBeLessThanOrEqual(50);
    expect(listAudit({ limit: 99999 }).length).toBeLessThanOrEqual(500);
    expect(listAudit({ limit: -5 }).length).toBeLessThanOrEqual(50);
    expect(listAudit({}).length).toBeLessThanOrEqual(50);
  });

  it('未提供的可选字段落为 null / 空对象', () => {
    recordAudit({ action: 'invite.create' });
    const logs = listAudit({ action: 'invite.create', limit: 5 });
    expect(logs.length).toBe(1);
    expect(logs[0].actor).toBeNull();
    expect(logs[0].target).toBeNull();
    expect(logs[0].ip).toBeNull();
    expect(logs[0].details).toBe('{}');
  });

  it('prune 保留最近 N 条，删掉更早的', () => {
    const d = getDB();
    // 造 10 条时间戳递增的记录
    for (let i = 0; i < 10; i++) {
      d.run(
        `INSERT INTO audit_logs (id, action, actor, target, details, ip, created_at)
         VALUES (?, ?, ?, ?, '{}', NULL, ?)`,
        [`prune-${i}`, 'admin.access', 'admin-token', `t${i}`, 1000 + i],
      );
    }
    const deleted = prune(3);
    expect(deleted).toBeGreaterThan(0);

    const remaining: any[] = d.prepare('SELECT created_at FROM audit_logs').all();
    // 保留下来的最小 created_at 应 >= 1007（最近 3 条为 1007/1008/1009）
    const min = Math.min(...remaining.map(r => Number(r.created_at)));
    expect(min).toBeGreaterThanOrEqual(1007);

    // 未超限时 prune 是空操作
    expect(prune(5000)).toBe(0);
  });

  it('DB 已关闭时写入降级为 false，绝不抛异常（审计不能阻断业务）', () => {
    closeDB();
    let threw = false;
    let result: boolean | undefined;
    try {
      result = recordAudit({ action: 'user.ban', target: 'u-after-close' });
    } catch {
      threw = true;
    }
    expect(threw).toBe(false);
    expect(result).toBe(false);
    // 查询同样降级为空数组
    expect(listAudit({ limit: 10 })).toEqual([]);
  });

  it('actorFromReq：优先 req.user，回退 IP；X-Forwarded-For 取第一段', () => {
    expect(actorFromReq({ user: { username: 'admin' }, ip: '1.2.3.4' }).actor).toBe('admin');
    expect(actorFromReq({ user: { email: 'a@b.c' }, ip: '1.2.3.4' }).actor).toBe('a@b.c');
    expect(actorFromReq({ user: { id: 'u9' }, ip: '1.2.3.4' }).actor).toBe('u9');
    expect(actorFromReq({}).actor).toBe('unknown');
    expect(actorFromReq({}).ip).toBe('unknown');

    // 反代场景：多级 IP 取第一段
    const r = actorFromReq({
      headers: { 'x-forwarded-for': '203.0.113.5, 10.0.0.1, 10.0.0.2' },
      ip: '10.0.0.1',
    });
    expect(r.ip).toBe('203.0.113.5');
    // 无反代头时用 req.ip
    expect(actorFromReq({ ip: '8.8.8.8' }).ip).toBe('8.8.8.8');
  });
});
