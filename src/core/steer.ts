/**
 * steer.ts — mid-turn steering（中途纠偏）
 *
 * ✅ WIRED（2026-12-21 追平项 5）：SteerManager 已接进生产。
 *   - ws-handler 的 `steer` 指令 / HTTP POST /api/chats/:id/steer 都写进本队列；
 *   - executor 的 runToolsLoop 每轮开始前 poll 一次（redirect/supplement → 注入
 *     user 消息；cancel → 立刻收尾）；一条指令吃掉一次，不重复注入。
 * 设计参照 Hermes 的 mid-turn steering：用户可以在 AI 干活的中途改方向，
 * 而不必「停掉 → 重新说一遍」。
 */

export interface SteerCommand {
  type: 'redirect' | 'supplement' | 'priority' | 'cancel';
  message: string;
  timestamp: number;
  priority?: number;
}

export interface SteerState {
  taskId: string;
  active: boolean;
  commands: SteerCommand[];
  lastUpdated: number;
}

export class SteerManager {
  private states: Map<string, SteerState> = new Map();

  send(taskId: string, type: SteerCommand['type'], message: string, priority = 1): boolean {
    let state = this.states.get(taskId);
    if (!state) {
      state = { taskId, active: true, commands: [], lastUpdated: Date.now() };
      this.states.set(taskId, state);
    }
    const cmd: SteerCommand = { type, message, timestamp: Date.now(), priority };
    state.commands.push(cmd);
    state.lastUpdated = Date.now();
    return true;
  }

  poll(taskId: string): SteerCommand | null {
    const state = this.states.get(taskId);
    if (!state || state.commands.length === 0) return null;
    state.commands.sort((a, b) => (b.priority || 1) - (a.priority || 1));
    const cmd = state.commands.shift()!;
    state.lastUpdated = Date.now();
    return cmd;
  }

  /** 一次取走全部待处理指令（executor 每轮开头用：把多条 steer 合并成一条 user 消息） */
  drain(taskId: string): SteerCommand[] {
    const state = this.states.get(taskId);
    if (!state || state.commands.length === 0) return [];
    state.commands.sort((a, b) => (b.priority || 1) - (a.priority || 1));
    const all = state.commands.splice(0);
    state.lastUpdated = Date.now();
    return all;
  }

  getPending(taskId: string): SteerCommand[] {
    const state = this.states.get(taskId);
    return state ? state.commands : [];
  }

  clear(taskId: string): boolean {
    const state = this.states.get(taskId);
    if (!state) return false;
    state.commands.splice(0);
    return true;
  }

  remove(taskId: string): boolean {
    return this.states.delete(taskId);
  }

  toPrompt(taskId: string): string {
    const cmds = this.getPending(taskId);
    if (cmds.length === 0) return '';
    return cmds.map((c) => {
      let prefix = '[steer]';
      if (c.type === 'redirect') prefix = '[steer-redirect]';
      else if (c.type === 'supplement') prefix = '[steer-supplement]';
      else if (c.type === 'cancel') prefix = '[steer-cancel]';
      return `${prefix} ${c.message}`;
    }).join('\n');
  }
}

/** 全局单例（ws-handler / index.ts / executor 共用一套队列） */
export const steerManager = new SteerManager();

/** 把一批 steer 指令渲染成给模型看的 user 消息文本（executor 每轮开头调用） */
export function steerCommandsToUserMessage(cmds: SteerCommand[]): string {
  if (cmds.length === 0) return '';
  const lines = cmds.map(c => {
    if (c.type === 'redirect') return `[用户中途改方向] ${c.message}`;
    if (c.type === 'supplement') return `[用户补充说明] ${c.message}`;
    if (c.type === 'cancel') return `[用户要求停止当前方向] ${c.message}`;
    return `[用户优先指令] ${c.message}`;
  });
  return `系统通知：用户在任务执行中途发来了新指令（请据此调整方向，不要忽略）：
${lines.join('\n')}`;
}
