/**
 * 任务编排工具 - Task Orchestrator
 * 将复杂目标分解为步骤，带重试/进度汇总的执行引擎
 * 从「原子工具」进化成「任务级 Agent」
 */

import type { ToolDefinition } from "./types.js";
import { callModel } from "./model-caller.js";

// ═══════════════════════════════════════════════
// 工具定义
// ═══════════════════════════════════════════════

export const TOOL_TASK_PLAN: ToolDefinition = {
  name: "task_plan",
  description: "Plan a complex task into ordered steps. Returns a step list with tool calls, expected outputs, and success criteria. Use before task_execute.",
  parameters: {
    type: "object",
    properties: {
      goal: {
        type: "string",
        description: "High-level goal in natural language, e.g. 'Research top 3 AI coding assistants and compare pricing'",
      },
      context: {
        type: "string",
        description: "Optional context: constraints, preferred tools, output format, etc.",
      },
      maxSteps: {
        type: "number",
        description: "Maximum number of steps (default 10)",
        default: 10,
      },
    },
    required: ["goal"],
  },
};

export const TOOL_TASK_EXECUTE: ToolDefinition = {
  name: "task_execute",
  description: "Execute a planned task step by step with retries, progress tracking, and final summary. Pass the plan from task_plan or a custom step array. Returns taskId immediately; poll with task_status.",
  parameters: {
    type: "object",
    properties: {
      plan: {
        type: "object",
        description: "Plan object from task_plan, or custom { goal, steps: Step[] }",
        properties: {
          goal: { type: "string" },
          steps: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                description: { type: "string" },
                tool: { type: "string" },
                args: { type: "object" },
                successCriteria: { type: "string" },
                retryable: { type: "boolean", default: true },
                maxRetries: { type: "number", default: 2 },
              },
              required: ["id", "description", "tool", "args", "successCriteria"],
            },
          },
        },
        required: ["steps"],
      },
      onStepComplete: {
        type: "string",
        description: "Optional: callback tool name to invoke after each step (e.g., 'write_file' to log progress)",
      },
    },
    required: ["plan"],
  },
};

export const TOOL_TASK_STATUS: ToolDefinition = {
  name: "task_status",
  description: "Get the status of a running or completed task execution.",
  parameters: {
    type: "object",
    properties: {
      taskId: { type: "string", description: "Task ID returned by task_execute" },
    },
    required: ["taskId"],
  },
};

// ═══════════════════════════════════════════════
// 类型定义
// ═══════════════════════════════════════════════

interface PlanStep {
  id: string;
  description: string;
  tool: string;
  args: Record<string, any>;
  successCriteria: string;
  retryable: boolean;
  maxRetries: number;
}

interface TaskPlan {
  goal: string;
  steps: PlanStep[];
}

interface StepResult {
  stepId: string;
  success: boolean;
  result?: any;
  error?: string;
  retries: number;
  durationMs: number;
}

interface TaskExecution {
  taskId: string;
  plan: TaskPlan;
  status: "running" | "completed" | "failed" | "cancelled";
  currentStepIndex: number;
  stepResults: StepResult[];
  startedAt: number;
  completedAt?: number;
  summary?: string;
}

// 默认模型（可通过环境变量覆盖；未设置时跟随引擎 DEFAULT_MODEL）
const DEFAULT_PLAN_MODEL = process.env.TASK_PLAN_MODEL || process.env.DEFAULT_MODEL || "gpt-4o";
const DEFAULT_SUMMARY_MODEL = process.env.TASK_SUMMARY_MODEL || process.env.DEFAULT_MODEL || "gpt-4o";

/** 从 LLM 回复中稳健提取 JSON（容忍 markdown 围栏/前后废话） */
function extractJson(text: string): any {
  // 1. 优先取 ```json ... ``` 围栏
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fence ? fence[1] : text;
  // 2. 取第一个 { 到最后一个 } 的片段
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) throw new Error('回复中未找到 JSON 对象');
  return JSON.parse(candidate.slice(start, end + 1));
}

// ═══════════════════════════════════════════════
// 任务编排器
// ═══════════════════════════════════════════════

export class TaskOrchestrator {
  private toolRegistry: any; // ToolRegistry 实例，运行时注入
  private executions = new Map<string, TaskExecution>();

  setToolRegistry(registry: any) {
    this.toolRegistry = registry;
  }

  // ── 内部：调用 LLM ────────────────────────────────

  private async callLLM(prompt: string, model: string, temperature: number, maxTokens: number): Promise<string> {
    try {
      const result = await callModel({
        model,
        messages: [{ role: "user", content: prompt }],
        temperature,
        max_tokens: maxTokens,
      });
      return result.content;
    } catch (err: any) {
      throw new Error(`LLM call failed: ${err.message}`);
    }
  }

  // ── 规划阶段 ──

  async handlePlan(args: Record<string, any>): Promise<any> {
    const { goal, context = "", maxSteps = 10 } = args;
    if (!goal || typeof goal !== 'string') return { error: 'goal 必须是非空字符串' };

    // 动态列出当前注册的工具（比硬编码清单更准确）
    let toolNames = 'web_search, calculate, get_time, read_file, write_file, list_dir, shell_exec, browser_open, browser_click, browser_type, browser_screenshot, browser_extract, browser_exec, browser_visual_click, delegate_task';
    try {
      if (this.toolRegistry && typeof this.toolRegistry.listTools === 'function') {
        const names = this.toolRegistry.listTools().map((t: any) => t.name);
        if (names.length) toolNames = names.join(', ');
      }
    } catch { /* 用默认清单 */ }

    const prompt = `You are a task planner. Break down the following goal into ${maxSteps} or fewer ordered steps.

Goal: ${goal}
Context: ${context}

Available tools: ${toolNames}

For each step, specify:
1. id: short unique identifier (e.g., "step1")
2. description: what this step does
3. tool: the tool name to call (MUST be one of the available tools)
4. args: arguments for the tool (JSON object)
5. successCriteria: how to verify this step succeeded
6. retryable: true/false (default true)
7. maxRetries: number (default 2)

Return ONLY valid JSON:
{
  "goal": "...",
  "steps": [
    { "id": "step1", "description": "...", "tool": "web_search", "args": {"query": "..."}, "successCriteria": "Found at least 3 relevant results", "retryable": true, "maxRetries": 2 }
  ]
}`;

    try {
      const response = await this.callLLM(prompt, DEFAULT_PLAN_MODEL, 0.2, 2000);
      const plan = extractJson(response) as TaskPlan;

      // 验证计划结构
      if (!plan.steps || !Array.isArray(plan.steps) || plan.steps.length === 0) {
        return { error: "Planner returned empty or invalid plan" };
      }
      if (!plan.goal) plan.goal = goal;

      // 补全默认值 + 校验工具存在
      const unknownTools: string[] = [];
      for (const step of plan.steps) {
        step.retryable = step.retryable !== false;
        step.maxRetries = step.maxRetries ?? 2;
        if (!step.id) step.id = 'step' + (plan.steps.indexOf(step) + 1);
        if (!step.args || typeof step.args !== 'object') step.args = {};
        if (!step.successCriteria) step.successCriteria = '工具返回成功且结果非空';
        if (this.toolRegistry && typeof this.toolRegistry.getTool === 'function' && !this.toolRegistry.getTool(step.tool)) {
          unknownTools.push(step.tool);
        }
      }
      if (unknownTools.length) {
        return { error: `计划引用了未注册的工具: ${[...new Set(unknownTools)].join(', ')}`, plan };
      }

      return { plan, ok: true };
    } catch (err: any) {
      return { error: `Planning failed: ${err.message}` };
    }
  }

  // ── 执行阶段 ──

  async handleExecute(args: Record<string, any>): Promise<any> {
    if (!this.toolRegistry) {
      return { error: "ToolRegistry not injected. Call setToolRegistry() first." };
    }

    const { plan, onStepComplete } = args;
    if (!plan || !Array.isArray(plan.steps) || plan.steps.length === 0) {
      return { error: 'plan.steps 必须是非空数组（先用 task_plan 生成计划）' };
    }
    const taskId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const execution: TaskExecution = {
      taskId,
      plan: plan as TaskPlan,
      status: "running",
      currentStepIndex: 0,
      stepResults: [],
      startedAt: Date.now(),
    };

    this.executions.set(taskId, execution);

    // 异步执行，立即返回 taskId
    this.runExecution(taskId, onStepComplete).catch(err => {
      console.error(`[TaskOrchestrator] Execution ${taskId} crashed:`, err);
      const exec = this.executions.get(taskId);
      if (exec) {
        exec.status = "failed";
        exec.completedAt = Date.now();
        exec.summary = `Execution crashed: ${err.message}`;
      }
    });

    return { taskId, status: "started", message: "Task execution started. Use task_status to poll for results." };
  }

  private async runExecution(taskId: string, onStepCompleteTool?: string): Promise<void> {
    const execution = this.executions.get(taskId);
    if (!execution) return;

    const { plan } = execution;

    for (let i = 0; i < plan.steps.length; i++) {
      const step = plan.steps[i];
      execution.currentStepIndex = i;

      const stepResult = await this.executeStepWithRetry(step, execution);
      execution.stepResults.push(stepResult);

      // 可选：步骤完成回调
      if (onStepCompleteTool && this.toolRegistry.getTool(onStepCompleteTool)) {
        try {
          await this.toolRegistry.execute({
            id: `${taskId}_callback_${step.id}`,
            name: onStepCompleteTool,
            arguments: { stepId: step.id, result: stepResult },
          });
        } catch (cbErr: any) {
          console.warn(`[TaskOrchestrator] Step callback failed: ${cbErr.message}`);
        }
      }

      // 步骤失败（重试耗尽）→ 整个任务失败
      if (!stepResult.success) {
        execution.status = "failed";
        execution.completedAt = Date.now();
        execution.summary = await this.generateSummary(execution);
        return;
      }
    }

    // 全部成功
    execution.status = "completed";
    execution.completedAt = Date.now();
    execution.summary = await this.generateSummary(execution);
  }

  private async executeStepWithRetry(step: PlanStep, execution: TaskExecution): Promise<StepResult> {
    let lastError: string | undefined;
    const maxRetries = step.retryable ? step.maxRetries : 0;
    let lastDuration = 0;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const start = Date.now();
      try {
        const result = await this.toolRegistry.execute({
          id: `${execution.taskId}_${step.id}_attempt${attempt}`,
          name: step.tool,
          arguments: step.args,
        });

        lastDuration = Date.now() - start;

        if (result.success) {
          // 工具层 success=true 但业务层可能返回 {error}；两者都检查
          const bizError = result.result && typeof result.result === 'object' && result.result.error;
          if (!bizError) {
            const passesCriteria = this.checkSuccessCriteria(result.result, step.successCriteria);
            if (passesCriteria) {
              return { stepId: step.id, success: true, result: result.result, retries: attempt, durationMs: lastDuration };
            }
            lastError = `Success criteria not met: ${step.successCriteria}`;
          } else {
            lastError = String(bizError);
          }
        } else {
          lastError = result.error || "Tool returned failure";
        }
      } catch (err: any) {
        lastError = err.message || String(err);
        lastDuration = Date.now() - start;
      }

      // 重试前等待（指数退避）
      if (attempt < maxRetries) {
        await new Promise(r => setTimeout(r, Math.min(1000 * 2 ** attempt, 5000)));
      }
    }

    return {
      stepId: step.id,
      success: false,
      error: lastError || "Unknown error after retries",
      retries: maxRetries,
      durationMs: lastDuration,
    };
  }

  private checkSuccessCriteria(result: any, criteria: string): boolean {
    if (result === null || result === undefined) return false;
    const resultStr = JSON.stringify(result).toLowerCase();
    const criteriaLower = (criteria || '').toLowerCase();

    // 简单关键词匹配
    if (criteriaLower.includes("not empty") || criteriaLower.includes("非空")) {
      return resultStr.length > 2; // 非空对象/数组
    }
    if (criteriaLower.includes("found") || criteriaLower.includes("找到")) {
      return !resultStr.includes('"error"') && !resultStr.includes("失败");
    }
    if (criteriaLower.includes("ok") || criteriaLower.includes("成功")) {
      return result.ok === true || result.success === true || !resultStr.includes('"error"');
    }
    // 默认：只要工具返回且无业务 error 就算通过
    return !(result && typeof result === 'object' && result.error);
  }

  private async generateSummary(execution: TaskExecution): Promise<string> {
    const { plan, stepResults, status, startedAt, completedAt } = execution;
    const durationSec = ((completedAt || Date.now()) - startedAt) / 1000;
    const successCount = stepResults.filter(r => r.success).length;
    const totalCount = stepResults.length;

    const prompt = `Summarize this task execution in 3-5 sentences for the user (reply in the same language as the goal).

Goal: ${plan.goal}
Status: ${status}
Duration: ${durationSec.toFixed(1)}s
Steps: ${successCount}/${totalCount} succeeded

Step details:
${stepResults.map((r, i) => `${i + 1}. ${plan.steps[i]?.description || r.stepId}: ${r.success ? "OK" : "FAIL"} (${r.durationMs}ms, retries: ${r.retries})${r.error ? ` - ${r.error}` : ""}`).join("\n")}

Return a concise summary highlighting what was achieved, any failures, and key results.`;

    try {
      return await this.callLLM(prompt, DEFAULT_SUMMARY_MODEL, 0.3, 500);
    } catch {
      // 降级：简单文本汇总
      return `Task ${status}: ${successCount}/${totalCount} steps succeeded in ${durationSec.toFixed(1)}s. Goal: ${plan.goal}`;
    }
  }

  // ── 状态查询 ──

  async handleStatus(args: Record<string, any>): Promise<any> {
    const { taskId } = args;
    const execution = this.executions.get(taskId);
    if (!execution) return { error: `Task not found: ${taskId}` };

    const { plan, status, currentStepIndex, stepResults, startedAt, completedAt, summary } = execution;
    const currentStep = plan.steps[currentStepIndex];

    return {
      taskId,
      goal: plan.goal,
      status,
      progress: `${stepResults.length}/${plan.steps.length}`,
      currentStep: status === 'running' && currentStep ? currentStep.description : (status === 'completed' ? 'completed' : currentStep?.description || ''),
      stepResults: stepResults.map((r, i) => ({
        step: plan.steps[i]?.description || r.stepId,
        success: r.success,
        durationMs: r.durationMs,
        retries: r.retries,
        error: r.error,
      })),
      startedAt,
      completedAt,
      summary,
    };
  }

  // ── 工具定义导出 ──

  static getToolDefinitions(): ToolDefinition[] {
    return [TOOL_TASK_PLAN, TOOL_TASK_EXECUTE, TOOL_TASK_STATUS];
  }

  getHandlers(): Record<string, (args: Record<string, any>) => Promise<any>> {
    return {
      task_plan: (args) => this.handlePlan(args),
      task_execute: (args) => this.handleExecute(args),
      task_status: (args) => this.handleStatus(args),
    };
  }
}
