/**
 * goal-executor.ts — 目标闭环执行引擎（v2 · 多智能体对比改造版）
 *
 * 解决：目标有"完成标准"却没人对照它验收，智能体跑完一轮就停，不管达没达标。
 * 方案：plan → execute → verify → (continue | done) 闭环循环，带最大轮数兜底。
 *
 * v2 契约（与 index.ts / Watchdog / 测试接线一致）：
 *   init(router, broadcast) / start(goal, resumeRound, forceComplete) /
 *   stop / getStatus / isRunning / resumeAll / isForceCompleteMode / resolveChatId
 *   执行状态持久化到 project_goals.exec_status/exec_round/exec_progress/exec_log，
 *   getStatus 对未执行目标返回 'idle'（UI 目标卡片据此渲染）。
 *
 * 2026-12-21 追平（多智能体对比 P0/P1 + v2 闭环 + 防上下文爆掉）：
 *   - P0 验收接线：每步带 acceptance，执行后按标准验收；目标缺完成标准自动补全
 *   - P1 失败重试 + 重新规划：步骤失败先重试，仍败触发 replan（保留已完成步骤）
 *   - 台账接线：TaskStore.load/create 持久化 checkpoint，崩溃/看门狗可断点续跑
 *   - Watchdog.beat：每轮喂心跳，卡死可被看门狗发现并续跑
 *   - ContextRoller.roll：每阶段滚动摘要，长任务不爆上下文
 *
 * 借鉴：AutoGPT 目标分解 + BabyAGI 任务循环 + OpenClaw Watchdog/ContextRoller。
 */

import { getDB } from '../storage/db.js';
import { ContextRoller } from './context-roller.js';
import { GoalTracker, type ProjectGoal } from './goal-tracker.js';
import { TaskStore, type TaskStep } from './task-store.js';
import { Watchdog } from './watchdog.js';

interface GoalExecSession {
  goalId: string;
  goal: ProjectGoal;
  steps: TaskStep[];
  round: number;
  maxRounds: number;
  status: 'running' | 'paused' | 'done' | 'failed';
  startedAt: number;
  lastResult?: string;
  replans: number;
  forceComplete: boolean;
}

export interface GoalExecStatus {
  goalId: string;
  goalTitle: string;
  status: string;
  round: number;
  maxRounds: number;
  stepsTotal: number;
  stepsDone: number;
  stepsFailed: number;
  replans: number;
  lastResult?: string;
}

export class GoalExecutor {
  private static sessions = new Map<string, GoalExecSession>();
  private static router: any = null;
  private static broadcast: (data: any) => void = () => {};
  private static MAX_ROUNDS = 10;
  private static MAX_STEP_RETRY = 2;   // 单步骤最大重试次数
  private static MAX_REPLAN = 2;       // 最大重新规划次数（防死循环）

  /** 注入 router + 广播函数（index.ts 启动时调用） */
  static init(router: any, broadcast?: (data: any) => void): void {
    this.router = router;
    if (broadcast) this.broadcast = broadcast;
  }

  /** 从 router 取 AgentManager（router.agentManager 为 private，运行时可达） */
  private static get am(): any {
    return this.router?.agentManager;
  }

  /** 强制完成模式（环境变量 FORCE_COMPLETE） */
  static isForceCompleteMode(): boolean {
    const v = String(process.env.FORCE_COMPLETE || '').trim().toLowerCase();
    return v === '1' || v === 'true' || v === 'yes' || v === 'on';
  }

  /** 从 goal.projectId（project-<chatId>）反解 chatId，用于上下文绑定 */
  static resolveChatId(goal: ProjectGoal): string | null {
    const pid = goal.projectId || '';
    return pid.startsWith('project-') ? pid.slice('project-'.length) : null;
  }

  /** 启动目标闭环执行。resumeRound>0 表示断点续跑。返回是否成功启动。 */
  static start(goal: ProjectGoal, resumeRound = 0, forceComplete = false): boolean {
    if (!this.router) {
      console.warn('[GoalExecutor] router 未初始化');
      return false;
    }
    if (this.sessions.has(goal.id)) return false;

    const fc = forceComplete || this.isForceCompleteMode();
    const session: GoalExecSession = {
      goalId: goal.id,
      goal,
      steps: [],
      round: resumeRound,
      maxRounds: this.MAX_ROUNDS,
      status: 'running',
      startedAt: Date.now(),
      replans: 0,
      forceComplete: fc,
    };
    this.sessions.set(goal.id, session);
    GoalTracker.update(goal.id, { status: 'in_progress' });
    this.saveExec(goal.id, 'running', resumeRound, 0);
    this.broadcast({ type: 'goal_exec_start', goalId: goal.id, title: goal.title, resumeRound, forceComplete: fc });
    console.log(`[GoalExecutor] 启动目标闭环: ${goal.title} (${goal.id}) resumeRound=${resumeRound} forceComplete=${fc}`);

    this.runLoop(goal, session).catch(e => {
      console.error(`[GoalExecutor] 执行异常: ${e.message}`);
      session.status = 'failed';
      session.lastResult = e.message;
      this.saveExec(goal.id, 'failed', session.round, 0, e.message);
      Watchdog.clear(goal.id);
      GoalTracker.update(goal.id, { status: 'pending' });
      this.broadcast({ type: 'goal_exec_error', goalId: goal.id, error: e.message });
    });
    return true;
  }

  /** 停止执行（保留 checkpoint，可续跑） */
  static stop(goalId: string): boolean {
    const session = this.sessions.get(goalId);
    if (!session) return false;
    session.status = 'paused';
    this.saveExec(goalId, 'paused', session.round, this.progress(session));
    Watchdog.clear(goalId);
    this.sessions.delete(goalId);
    this.broadcast({ type: 'goal_exec_stop', goalId });
    return true;
  }

  /**
   * 查询执行状态。
   * - 内存有会话 → 返回实时状态
   * - 否则读 project_goals.exec_* 列；目标存在但未执行过 → 'idle'
   * - 目标不存在 → null
   */
  static getStatus(goalId: string): GoalExecStatus | null {
    const s = this.sessions.get(goalId);
    if (s) {
      return {
        goalId: s.goalId, goalTitle: s.goal.title, status: s.status, round: s.round,
        maxRounds: s.maxRounds, stepsTotal: s.steps.length,
        stepsDone: s.steps.filter(x => x.status === 'done').length,
        stepsFailed: s.steps.filter(x => x.status === 'failed').length,
        replans: s.replans, lastResult: s.lastResult,
      };
    }
    const goal = GoalTracker.get(goalId);
    if (!goal) return null;
    let execStatus = 'idle', execRound = 0, execLog: string | undefined;
    try {
      const db = getDB();
      const stmt = db.prepare('SELECT exec_status, exec_round, exec_log FROM project_goals WHERE id = ?');
      stmt.bind([goalId]);
      if (stmt.step()) {
        const row = stmt.getAsObject() as any;
        execStatus = row.exec_status || 'idle';
        execRound = row.exec_round || 0;
        execLog = row.exec_log || undefined;
      }
      stmt.free();
    } catch { /* 列缺失等异常 → 回退 idle */ }
    const cp = TaskStore.load(goalId);
    const steps = cp?.steps || [];
    return {
      goalId, goalTitle: goal.title, status: execStatus, round: execRound,
      maxRounds: this.MAX_ROUNDS, stepsTotal: steps.length,
      stepsDone: steps.filter(x => x.status === 'done').length,
      stepsFailed: steps.filter(x => x.status === 'failed').length,
      replans: 0, lastResult: execLog,
    };
  }

  static isRunning(goalId: string): boolean {
    return this.sessions.get(goalId)?.status === 'running';
  }

  /** 重启 / 看门狗恢复：把所有未完成 checkpoint 续跑。返回恢复数量。 */
  static resumeAll(): number {
    if (!this.router) return 0;
    const unfinished = TaskStore.listUnfinished();
    let n = 0;
    for (const cp of unfinished) {
      if (this.sessions.has(cp.id)) continue;
      const goal = GoalTracker.get(cp.id);
      if (!goal) continue;
      if (this.start(goal, cp.round || 0, cp.forceComplete)) n++;
    }
    if (n > 0) console.log(`[GoalExecutor] 断点续跑 ${n} 个未完成任务`);
    return n;
  }

  // ─── 核心闭环 ───
  private static async runLoop(goal: ProjectGoal, session: GoalExecSession): Promise<void> {
    await this.ensureAcceptance(goal, session);

    const cp = TaskStore.load(goal.id);
    if (cp && cp.steps.length > 0) {
      session.steps = cp.steps;
      console.log(`[GoalExecutor] 续跑 checkpoint：${cp.steps.filter(s => s.status === 'done').length}/${cp.steps.length} 步已完成`);
    } else {
      const planned = await this.planSteps(goal, session);
      session.steps = planned;
      TaskStore.create(goal.id, goal.title, planned.map(s => ({ description: s.description, agentId: s.agentId, acceptance: s.acceptance })), { forceComplete: session.forceComplete });
    }
    TaskStore.setRound(goal.id, session.round);
    Watchdog.beat(goal.id, 'running', session.round, 0);

    for (let i = 0; i < session.steps.length; i++) {
      if (session.status !== 'running') break;
      const step = session.steps[i];
      if (step.status === 'done') continue;

      step.status = 'running';
      TaskStore.updateStep(goal.id, step.id, 'running');
      this.broadcast({ type: 'goal_exec_step', goalId: goal.id, stepId: step.id, description: step.description, status: 'running' });

      const ok = await this.executeStepWithRetry(goal, session, step);

      if (!ok && session.status === 'running') {
        if (session.replans < this.MAX_REPLAN) {
          session.replans++;
          console.warn(`[GoalExecutor] 步骤失败，触发第 ${session.replans} 次重新规划`);
          const remaining = session.steps.slice(i).filter(s => s.status !== 'done');
          const newSteps = await this.replanSteps(goal, session, step, remaining);
          session.steps = TaskStore.replan(goal.id, newSteps.map(s => ({ description: s.description, agentId: s.agentId, acceptance: s.acceptance })));
          this.broadcast({ type: 'goal_exec_replan', goalId: goal.id, replans: session.replans });
          i = session.steps.findIndex(s => s.status !== 'done') - 1;
          continue;
        }
        session.status = 'failed';
        session.lastResult = `步骤 "${step.description}" 重试与重新规划均失败`;
        TaskStore.setStatus(goal.id, 'failed');
        this.saveExec(goal.id, 'failed', session.round, this.progress(session), session.lastResult);
        Watchdog.clear(goal.id);
        GoalTracker.update(goal.id, { status: 'pending' });
        this.broadcast({ type: 'goal_exec_failed', goalId: goal.id, reason: session.lastResult });
        return;
      }

      const prog = this.progress(session);
      Watchdog.beat(goal.id, 'running', session.round, prog);
      this.saveExec(goal.id, 'running', session.round, prog);
      ContextRoller.roll(goal.id, session.round, `${step.description} → ${(step.result || '').slice(0, 200)}`);
    }

    if (session.status !== 'running') return;

    session.round++;
    TaskStore.setRound(goal.id, session.round);
    const allResults = session.steps.filter(s => s.result).map(s => `[${s.description}]\n${s.result}`).join('\n\n');
    const verdict = await this.verifyGoal(goal, allResults, session);
    session.lastResult = verdict.reason;
    this.broadcast({ type: 'goal_exec_verify', goalId: goal.id, round: session.round, verdict: verdict.status, reason: verdict.reason });

    if (verdict.status === 'pass') {
      session.status = 'done';
      TaskStore.setStatus(goal.id, 'done');
      this.saveExec(goal.id, 'done', session.round, 100, verdict.reason);
      Watchdog.complete(goal.id);
      GoalTracker.markDone(goal.id);
      this.broadcast({ type: 'goal_exec_done', goalId: goal.id, rounds: session.round });
      console.log(`[GoalExecutor] ✅ 目标达成: ${goal.title} (${session.round} 轮)`);
    } else if (verdict.status === 'partial' && session.round < session.maxRounds) {
      console.log(`[GoalExecutor] 部分完成，继续第 ${session.round + 1} 轮: ${verdict.reason}`);
      const moreSteps = await this.planSteps(goal, session, verdict.reason);
      session.steps.push(...moreSteps);
      TaskStore.replan(goal.id, moreSteps.map(s => ({ description: s.description, agentId: s.agentId, acceptance: s.acceptance })));
      await this.runLoop(goal, session);
    } else {
      session.status = 'failed';
      TaskStore.setStatus(goal.id, 'failed');
      this.saveExec(goal.id, 'failed', session.round, this.progress(session), verdict.reason);
      Watchdog.clear(goal.id);
      GoalTracker.update(goal.id, { status: 'pending' });
      this.broadcast({ type: 'goal_exec_failed', goalId: goal.id, reason: verdict.reason });
    }
  }

  private static progress(session: GoalExecSession): number {
    if (!session.steps.length) return 0;
    return Math.round((session.steps.filter(s => s.status === 'done').length / session.steps.length) * 100);
  }

  /** 把执行状态写进 project_goals.exec_*（UI 目标卡片 / 重启恢复用） */
  private static saveExec(goalId: string, status: string, round: number, progress: number, log?: string): void {
    try {
      const db = getDB();
      if (log !== undefined) {
        db.run('UPDATE project_goals SET exec_status = ?, exec_round = ?, exec_progress = ?, exec_log = ? WHERE id = ?', [status, round, progress, log.slice(0, 2000), goalId]);
      } else {
        db.run('UPDATE project_goals SET exec_status = ?, exec_round = ?, exec_progress = ? WHERE id = ?', [status, round, progress, goalId]);
      }
    } catch (e: any) {
      console.warn('[GoalExecutor] saveExec 失败（不影响执行）:', e?.message || e);
    }
  }

  // ─── P0：目标缺完成标准时自动补全 ───
  private static async ensureAcceptance(goal: ProjectGoal, _session: GoalExecSession): Promise<void> {
    if (goal.acceptanceCriteria && goal.acceptanceCriteria.trim()) return;
    try {
      const agent = this.pickAgent();
      if (!agent) return;
      const prompt = `目标："${goal.title}"\n\n请把这个目标补全为 2-4 条可判定的完成标准（每条能被客观验证是否达成）。只输出 JSON 数组，如 ["标准1","标准2"]。不要 markdown。`;
      const raw = await this.router.generateOneShot(agent.id, prompt, { maxTokens: 500, temperature: 0.2, timeoutMs: 45000 });
      const m = raw.match(/\[[\s\S]*\]/);
      if (m) {
        const arr = JSON.parse(m[0]);
        if (Array.isArray(arr) && arr.length > 0) {
          goal.acceptanceCriteria = arr.map((x: any) => String(x)).join('；');
          GoalTracker.update(goal.id, { acceptanceCriteria: goal.acceptanceCriteria });
          console.log(`[GoalExecutor] 已为 "${goal.title}" 自动补全完成标准`);
        }
      }
    } catch (e: any) {
      console.warn(`[GoalExecutor] 补全完成标准失败（用宽松验收）: ${e.message}`);
    }
  }

  // ─── 规划步骤（每步带 acceptance）───
  private static async planSteps(goal: ProjectGoal, session: GoalExecSession, hint?: string): Promise<TaskStep[]> {
    const agent = this.pickAgent();
    if (!agent) throw new Error('没有可用的智能体');

    const history = ContextRoller.buildHistoryContext(goal.id);
    const prompt = `你是一个任务规划器。请把以下目标分解为 2-5 个可执行步骤。

目标：${goal.title}
完成标准：${goal.acceptanceCriteria || '产出完整可用的结果'}
${history ? `\n历史进展（已完成，勿重复）：\n${history}\n` : ''}${hint ? `\n上轮评估反馈（据此改进）：${hint}\n` : ''}
要求：
1. 每步具体、可独立执行
2. 步骤间有逻辑顺序
3. 每步给出可判定的验收标准 acceptance（怎样算这步做成了）
4. 只输出 JSON 数组：[{"description":"步骤描述","acceptance":"验收标准"}]
不要输出 markdown 代码块，不要解释。`;

    const raw = await this.router.generateOneShot(agent.id, prompt, { maxTokens: 1500, temperature: 0.3, timeoutMs: 60000 });
    return this.parseSteps(raw, session.steps.length);
  }

  // ─── P1：失败后重新规划 ───
  private static async replanSteps(goal: ProjectGoal, session: GoalExecSession, failedStep: TaskStep, remaining: TaskStep[]): Promise<TaskStep[]> {
    const agent = this.pickAgent();
    if (!agent) return remaining.length ? remaining : [{ id: `step-${session.steps.length + 1}`, description: `完成目标：${goal.title}`, status: 'pending' }];
    const doneSummary = session.steps.filter(s => s.status === 'done').map(s => `- ${s.description}`).join('\n') || '（无）';
    const prompt = `目标：${goal.title}（完成标准：${goal.acceptanceCriteria || '产出完整可用结果'}）
已完成步骤：
${doneSummary}
失败步骤："${failedStep.description}"，失败原因：${failedStep.result || '未知'}
请重新规划剩余工作，绕开失败点，给出 1-4 个新步骤（每步带 acceptance）。只输出 JSON 数组 [{"description":"...","acceptance":"..."}]，不要 markdown。`;
    try {
      const raw = await this.router.generateOneShot(agent.id, prompt, { maxTokens: 1200, temperature: 0.4, timeoutMs: 60000 });
      const steps = this.parseSteps(raw, session.steps.filter(s => s.status === 'done').length);
      return steps.length ? steps : (remaining.length ? remaining : [{ id: 'step-replan', description: `换思路完成：${goal.title}`, status: 'pending' }]);
    } catch {
      return remaining.length ? remaining : [{ id: 'step-replan', description: `换思路完成：${goal.title}`, status: 'pending' }];
    }
  }

  private static parseSteps(raw: string, offset: number): TaskStep[] {
    try {
      const jsonMatch = raw.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const arr = JSON.parse(jsonMatch[0]);
        if (Array.isArray(arr) && arr.length > 0) {
          return arr.map((s: any, i: number) => ({
            id: `step-${offset + i + 1}`,
            description: typeof s === 'string' ? s : (s.description || String(s)),
            acceptance: typeof s === 'object' ? s.acceptance : undefined,
            status: 'pending' as const,
            retries: 0,
          }));
        }
      }
    } catch { /* fall through */ }
    return [{ id: `step-${offset + 1}`, description: raw.slice(0, 200), status: 'pending', retries: 0 }];
  }

  // ─── P1：步骤执行 + 重试 ───
  private static async executeStepWithRetry(goal: ProjectGoal, session: GoalExecSession, step: TaskStep): Promise<boolean> {
    const maxTry = this.MAX_STEP_RETRY + 1;
    for (let attempt = 0; attempt < maxTry; attempt++) {
      if (session.status !== 'running') return false;
      if (attempt > 0) {
        const n = TaskStore.incrementRetry(goal.id, step.id);
        console.warn(`[GoalExecutor] 步骤 "${step.description}" 第 ${n} 次重试`);
        this.broadcast({ type: 'goal_exec_retry', goalId: goal.id, stepId: step.id, attempt: n });
      }
      const ok = await this.executeStep(goal, session, step, attempt);
      if (ok) return true;
    }
    step.status = 'failed';
    TaskStore.updateStep(goal.id, step.id, 'failed', step.result);
    this.broadcast({ type: 'goal_exec_step', goalId: goal.id, stepId: step.id, description: step.description, status: 'failed' });
    return false;
  }

  // ─── 执行单步 + P0 步骤级验收 ───
  private static async executeStep(goal: ProjectGoal, session: GoalExecSession, step: TaskStep, attempt: number): Promise<boolean> {
    const agent = this.pickAgent(step.agentId);
    if (!agent) { step.result = '无可用智能体'; return false; }

    const doneSteps = session.steps.filter(s => s.status === 'done' && s.result);
    const context = doneSteps.map(s => `[${s.description}] 结果：${s.result!.slice(0, 500)}`).join('\n');
    const history = ContextRoller.buildHistoryContext(goal.id);
    const acceptanceLine = step.acceptance ? `\n本步验收标准：${step.acceptance}` : '';
    const retryHint = attempt > 0 ? `\n注意：这是第 ${attempt + 1} 次尝试，上次未达标（${(step.result || '').slice(0, 200)}），请换思路改进。` : '';

    const prompt = `你正在执行一个多步骤任务。
总目标：${goal.title}
完成标准：${goal.acceptanceCriteria || '产出完整可用的结果'}
${history ? `\n历史进展摘要：\n${history}\n` : ''}${context ? `\n已完成步骤：\n${context}\n` : ''}
当前步骤：${step.description}${acceptanceLine}${retryHint}

请直接执行当前步骤，输出具体结果。不要解释计划，直接给产出。`;

    try {
      const result = await this.router.generateOneShot(agent.id, prompt, { maxTokens: 4000, temperature: 0.5, timeoutMs: 120000 });
      step.result = result;

      const pass = await this.verifyStep(step, result, agent.id);
      if (pass) {
        step.status = 'done';
        TaskStore.updateStep(goal.id, step.id, 'done', result);
        this.broadcast({ type: 'goal_exec_step', goalId: goal.id, stepId: step.id, description: step.description, status: 'done' });
        return true;
      }
      step.result = `[未通过验收] ${result}`;
      return false;
    } catch (e: any) {
      step.result = `执行失败: ${e.message}`;
      return false;
    }
  }

  // ─── P0：步骤级验收 ───
  private static async verifyStep(step: TaskStep, result: string, agentId: string): Promise<boolean> {
    if (!result || result.trim().length < 20) return false;
    if (!step.acceptance) return true;
    try {
      const prompt = `判断以下产出是否满足验收标准。
验收标准：${step.acceptance}
产出：
${result.slice(0, 3000)}

只回答 PASS 或 FAIL，不要解释。`;
      const verdict = await this.router.generateOneShot(agentId, prompt, { maxTokens: 10, temperature: 0, timeoutMs: 30000 });
      return /PASS/i.test(verdict) && !/FAIL/i.test(verdict);
    } catch {
      return result.trim().length >= 50;
    }
  }

  // ─── 目标级验收 ───
  private static async verifyGoal(goal: ProjectGoal, results: string, _session: GoalExecSession): Promise<{ status: 'pass' | 'partial' | 'fail'; reason: string }> {
    const agent = this.pickAgent();
    if (!agent) return { status: 'fail', reason: '无可用智能体验收' };
    const prompt = `你是目标验收评审。请判断以下执行结果是否达成了目标。

目标：${goal.title}
完成标准：${goal.acceptanceCriteria || '产出完整可用的结果'}

执行结果：
${results.slice(0, 6000)}

请严格按以下 JSON 格式回答（不要 markdown）：
{"status":"pass|partial|fail","reason":"一句话说明判断依据"}
- pass: 完全满足完成标准
- partial: 部分满足，还需补充（说明缺什么）
- fail: 未满足或产出不可用`;

    try {
      const raw = await this.router.generateOneShot(agent.id, prompt, { maxTokens: 300, temperature: 0.1, timeoutMs: 60000 });
      const jsonMatch = raw.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const obj = JSON.parse(jsonMatch[0]);
        if (['pass', 'partial', 'fail'].includes(obj.status)) return { status: obj.status, reason: obj.reason || '' };
      }
    } catch { /* fall through */ }
    return { status: 'partial', reason: '验收解析失败，默认继续' };
  }

  private static pickAgent(preferredId?: string): any {
    const am = this.am;
    if (!am) return null;
    if (preferredId) { const a = am.get?.(preferredId); if (a) return a; }
    return am.get?.('agent-main') || am.get?.('agent-1') || am.list?.()[0] || null;
  }
}
