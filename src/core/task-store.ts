/**
 * task-store.ts — 持久化任务台账 / 断点续传 checkpoint（v2）
 *
 * 解决：任务状态只活在内存，进程重启/崩溃后"哪些子任务已完成、跑到第几轮"全丢。
 * 方案：把每个任务的步骤清单 + 状态 + 产出 + 轮次 + forceComplete 落 SQLite，
 *       重启 / 看门狗判定卡死后，可读回 checkpoint 断点续跑。
 *
 * 2026-12-21 追平（多智能体对比 P0/P1 + v2 闭环引擎接线）：
 *   - load()：读回 checkpoint（index.ts / Watchdog 续跑用），含 round / forceComplete
 *   - create(id, title, steps, { forceComplete })：与 index.ts 接线签名一致
 *   - TaskStep.acceptance：步骤级验收标准（可判定）
 *   - replan()：保留已完成步骤，替换未完成步骤（失败重试触发的重新规划）
 *   - incrementRetry()：步骤重试计数持久化，崩溃恢复后不重置
 *   - setRound()：持久化执行轮次，供 Watchdog 计算 resumeRound
 *
 * 表：tasks(id, title, status, steps, round, force_complete, created_at, updated_at)
 */

import { getDB } from '../storage/db.js';

export interface TaskStep {
  id: string;
  description: string;
  status: 'pending' | 'running' | 'done' | 'failed';
  agentId?: string;
  result?: string;
  retries?: number;
  /** 步骤级验收标准（可判定）。缺失时该步骤以"有实质产出"为宽松验收。 */
  acceptance?: string;
}

export interface TaskCheckpoint {
  id: string;
  title: string;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  steps: TaskStep[];
  round: number;
  forceComplete: boolean;
  createdAt: number;
  updatedAt: number;
}

/** 兼容旧别名 */
export type PersistedTask = TaskCheckpoint;

export class TaskStore {
  /** 创建任务台账。steps 可携带 acceptance；opts.forceComplete 标记强制完成模式。 */
  static create(
    taskId: string,
    title: string,
    steps: Array<{ description: string; agentId?: string; acceptance?: string }> = [],
    opts: { forceComplete?: boolean } = {},
  ): TaskCheckpoint {
    const db = getDB();
    const now = Date.now();
    const stepObjs: TaskStep[] = steps.map((s, i) => ({
      id: `step-${i + 1}`,
      description: s.description,
      status: 'pending' as const,
      agentId: s.agentId,
      acceptance: s.acceptance,
      retries: 0,
    }));
    const forceComplete = opts.forceComplete ? 1 : 0;
    db.run(
      `INSERT OR REPLACE INTO tasks (id, title, status, steps, round, force_complete, created_at, updated_at)
       VALUES (?, ?, 'running', ?, 0, ?, ?, ?)`,
      [taskId, title, JSON.stringify(stepObjs), forceComplete, now, now]
    );
    return { id: taskId, title, status: 'running', steps: stepObjs, round: 0, forceComplete: !!opts.forceComplete, createdAt: now, updatedAt: now };
  }

  /** 读回 checkpoint（断点续传 / 看门狗续跑用）。不存在返回 null。 */
  static load(taskId: string): TaskCheckpoint | null {
    try {
      const db = getDB();
      const stmt = db.prepare('SELECT * FROM tasks WHERE id = ?');
      stmt.bind([taskId]);
      if (stmt.step()) {
        const row = stmt.getAsObject() as any;
        stmt.free();
        return TaskStore._fromRow(row);
      }
      stmt.free();
      return null;
    } catch {
      return null; // tasks 表尚未初始化等异常 → 视为无 checkpoint
    }
  }

  /** get 是 load 的别名（内部代码 / 测试沿用） */
  static get(taskId: string): TaskCheckpoint | null {
    return TaskStore.load(taskId);
  }

  static updateStep(taskId: string, stepId: string, status: TaskStep['status'], result?: string): void {
    const task = TaskStore.load(taskId);
    if (!task) return;
    const step = task.steps.find(s => s.id === stepId);
    if (!step) return;
    step.status = status;
    if (result !== undefined) step.result = result;
    TaskStore._saveSteps(taskId, task.steps);
  }

  /** 步骤重试计数 +1（持久化）。返回自增后的重试次数。 */
  static incrementRetry(taskId: string, stepId: string): number {
    const task = TaskStore.load(taskId);
    if (!task) return 0;
    const step = task.steps.find(s => s.id === stepId);
    if (!step) return 0;
    step.retries = (step.retries || 0) + 1;
    TaskStore._saveSteps(taskId, task.steps);
    return step.retries;
  }

  /**
   * 重新规划：保留已完成（done）步骤，用新步骤替换其余（pending/running/failed）。
   * 新步骤 id 接续编号，避免与已完成步骤冲突。返回替换后的完整步骤列表。
   */
  static replan(
    taskId: string,
    newSteps: Array<{ description: string; agentId?: string; acceptance?: string }>,
  ): TaskStep[] {
    const task = TaskStore.load(taskId);
    if (!task) return [];
    const done = task.steps.filter(s => s.status === 'done');
    const fresh: TaskStep[] = newSteps.map((s, i) => ({
      id: `step-${done.length + i + 1}`,
      description: s.description,
      status: 'pending' as const,
      agentId: s.agentId,
      acceptance: s.acceptance,
      retries: 0,
    }));
    const steps = [...done, ...fresh];
    const db = getDB();
    db.run('UPDATE tasks SET steps = ?, status = ?, updated_at = ? WHERE id = ?', [JSON.stringify(steps), 'running', Date.now(), taskId]);
    return steps;
  }

  static setStatus(taskId: string, status: TaskCheckpoint['status']): void {
    const db = getDB();
    db.run('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?', [status, Date.now(), taskId]);
  }

  /** 持久化执行轮次（Watchdog 据此计算 resumeRound） */
  static setRound(taskId: string, round: number): void {
    const db = getDB();
    db.run('UPDATE tasks SET round = ?, updated_at = ? WHERE id = ?', [round, Date.now(), taskId]);
  }

  /** 列出所有未完成的任务（重启恢复用） */
  static listUnfinished(): TaskCheckpoint[] {
    const db = getDB();
    const stmt = db.prepare("SELECT * FROM tasks WHERE status = 'running' ORDER BY created_at ASC");
    const tasks: TaskCheckpoint[] = [];
    while (stmt.step()) tasks.push(TaskStore._fromRow(stmt.getAsObject() as any));
    stmt.free();
    return tasks;
  }

  static remove(taskId: string): void {
    const db = getDB();
    db.run('DELETE FROM tasks WHERE id = ?', [taskId]);
  }

  private static _saveSteps(taskId: string, steps: TaskStep[]): void {
    const db = getDB();
    db.run('UPDATE tasks SET steps = ?, updated_at = ? WHERE id = ?', [JSON.stringify(steps), Date.now(), taskId]);
  }

  private static _fromRow(row: any): TaskCheckpoint {
    let steps: TaskStep[] = [];
    try { steps = JSON.parse(row.steps || '[]'); } catch { steps = []; }
    return {
      id: row.id,
      title: row.title,
      status: row.status,
      steps,
      round: row.round || 0,
      forceComplete: !!row.force_complete,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}

export function initTaskStoreTable(): void {
  const db = getDB();
  db.run(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      steps TEXT NOT NULL DEFAULT '[]',
      round INTEGER DEFAULT 0,
      force_complete INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  // 老库（表已存在、缺 round/force_complete 列）走 ALTER TABLE 补列；新库 no-op。
  try {
    const existing = new Set(
      (db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map(c => c.name)
    );
    const cols: Array<[string, string]> = [
      ['round', 'INTEGER DEFAULT 0'],
      ['force_complete', 'INTEGER DEFAULT 0'],
    ];
    for (const [name, ddl] of cols) {
      if (!existing.has(name)) {
        db.run(`ALTER TABLE tasks ADD COLUMN ${name} ${ddl}`);
        console.log(`[TaskStore] 迁移：tasks 补列 ${name}`);
      }
    }
  } catch (e: any) {
    console.warn('[TaskStore] 补列迁移失败（不影响启动）:', e?.message || e);
  }
  db.run('CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status)');
}
