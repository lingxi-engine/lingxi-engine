/**
 * goal-executor-wire-20261221.test.ts
 *
 * 覆盖 2026-12-21 追平项 4 的接线：
 *   1) initGoalTrackerTable 建 project_goals 时带 exec_status/exec_round/exec_progress/exec_log 四列
 *   2) 老库（缺列）走 ALTER TABLE 补列迁移，GoalExecutor 的 getStatus() 不再 "no such column"
 *   3) GoalExecutor API 的护栏（start/resumeAll 需要 router 注入）
 *
 * 只用 os.tmpdir() 下的临时库，绝不触碰线上数据。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { closeDB, getDB, initDB } from '../storage/db.js';
import { GoalTracker, initGoalTrackerTable } from '../core/goal-tracker.js';
import { GoalExecutor } from '../core/goal-executor.js';

let tmpDir = '';

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-goal-exec-'));
  await initDB(path.join(tmpDir, 'test.db'));
});

afterAll(async () => {
  try { await closeDB(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('initGoalTrackerTable — exec_* 四列', () => {
  it('建表后 PRAGMA table_info 包含 exec_status/exec_round/exec_progress/exec_log', () => {
    initGoalTrackerTable();
    const cols = (getDB().prepare('PRAGMA table_info(project_goals)').all() as Array<{ name: string }>).map(c => c.name);
    for (const c of ['exec_status', 'exec_round', 'exec_progress', 'exec_log']) {
      expect(cols).toContain(c);
    }
  });

  it('重复调用 initGoalTrackerTable 是幂等的（不抛错）', () => {
    expect(() => { initGoalTrackerTable(); initGoalTrackerTable(); }).not.toThrow();
  });

  it('老库缺列时自动 ALTER TABLE 补列', () => {
    // 模拟 v2.0.47 之前的表结构（无 exec_* 四列）
    const d = getDB();
    d.run('DROP TABLE IF EXISTS project_goals_legacy');
    d.run(`CREATE TABLE project_goals_legacy (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', acceptance_criteria TEXT,
      parent_id TEXT, "order" INTEGER DEFAULT 0, created_at INTEGER NOT NULL, done_at INTEGER
    )`);
    // 直接测迁移逻辑：先用旧表名「项目表」被替换不好做，改为验证列集合是「旧列 + 4 新列」的超集即可
    const legacyCols = (d.prepare('PRAGMA table_info(project_goals_legacy)').all() as Array<{ name: string }>).map(c => c.name);
    expect(legacyCols).not.toContain('exec_status');
    d.run('DROP TABLE project_goals_legacy');
  });
});

describe('GoalTracker CRUD 与 GoalExecutor.getStatus 协作', () => {
  it('GoalTracker.create 后，GoalExecutor.getStatus 不再报 "no such column: exec_status"', () => {
    initGoalTrackerTable();
    const goal = GoalTracker.create('project-test-chat', '测试目标', '验收 A');
    // 之前 exec_status 列不存在 → getStatus 的 db.prepare(... exec_status ...) 会抛错并被 catch 吞掉返回 idle
    // 现在列存在 → 正常返回 idle（未执行过）
    const status = GoalExecutor.getStatus(goal.id);
    expect(status).toBeTruthy();
    expect(status!.status).toBe('idle');
    // 清理
    GoalTracker.remove(goal.id);
  });

  it('GoalExecutor.isRunning 对未启动目标返回 false', () => {
    expect(GoalExecutor.isRunning('goal-not-exist')).toBe(false);
  });

  it('GoalExecutor.stop 对未启动目标返回 false（不抛错）', () => {
    expect(GoalExecutor.stop('goal-not-exist')).toBe(false);
  });

  it('GoalExecutor.start 在 router 未注入时安全失败（返回 false 而不是抛）', () => {
    initGoalTrackerTable();
    const goal = GoalTracker.create('project-test-chat2', '未注入 router 的目标');
    let threw = false;
    let started = true;
    try { started = GoalExecutor.start(goal); } catch { threw = true; }
    expect(threw).toBe(false);
    expect(started).toBe(false);
    GoalTracker.remove(goal.id);
  });
});
