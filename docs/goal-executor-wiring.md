# 目标闭环自治执行引擎 v2.0 — 接线方案

> 记录时间：2026-12-09
> 状态：**代码已完整实现，生产零引用（未上线）**

## 一、现状

### 已实现但未接线的 969 行

| 文件 | 行数 | 职责 |
|---|---|---|
| `src/core/goal-executor.ts` | 530 | Supervisor 监督循环 + Executor 执行器 + Verifier 验收裁判 |
| `src/core/task-store.ts` | 223 | 文件级 checkpoint（每轮落盘，崩溃后精确恢复） |
| `src/core/watchdog.ts` | 130 | 三层看门狗（每轮心跳，卡死/崩溃触发恢复） |
| `src/core/context-roller.ts` | 86 | 上下文滚动压缩（阶段摘要落盘，防上下文爆掉） |

`GoalExecutor` 的静态 API 均已就绪：

```ts
GoalExecutor.init(router, broadcast)        // 注入依赖（纯静态赋值，无副作用）
GoalExecutor.start(goal, resumeRound = 0, forceComplete?)  // 启动监督循环
GoalExecutor.stop(goalId)                   // 手动停止
GoalExecutor.isRunning(goalId)
GoalExecutor.getStatus(goalId)              // { running, status, round, progress, maxRounds, lastError }
GoalExecutor.resumeAll()                    // 扫描未完成 checkpoint + SQLite 并续跑
```

### 生产实际跑的仍是 v1

`index.ts` 的 `GoalTracker.onGoalStarted`（约 2857 行）：拼一段提示词写入会话，
调用一次 `processUserMessage(...)` 即结束。

**差距**：无监督循环（不会「持续工作直到验收标准满足」）、无独立验收裁判、
无断点续传、无看门狗、无上下文压缩。用户点「开始目标」后 AI 只跑一轮。

## 二、为什么没有直接接线

1. **零测试覆盖** —— 969 行没有任何单测，上线即裸奔。
2. **行为变更放大 token 消耗** —— 最坏情况 500 轮 ×（执行 + 验收）≈ 1000 次 LLM 调用。
3. **需产品决策** —— 是否允许 AI 自主循环数小时、失败/卡住时如何通知用户。

## 三、安全阀（已内置，可通过环境变量收紧）

| 变量 | 默认 | 最小值 | 作用 |
|---|---|---|---|
| `GOAL_MAX_ROUNDS` | 500 | 1 | 最大轮数，超出标记 `stuck` |
| `GOAL_TOTAL_TIMEOUT_MINUTES` | 0（不限） | 0 | 总时限，超出标记 `stuck` |
| `GOAL_MAX_FAILURES` | 8 | 3 | 连续失败上限，超出标记 `failed` |
| `GOAL_ZERO_PROGRESS_LIMIT` | 5 | 3 | 连续零进度上限（防烧 token），`force_complete` 时跳过 |
| — | 30s → 5min | — | 轮间失败指数退避（`BACKOFF_BASE_MS` / `BACKOFF_CAP_MS`） |

**上线建议**：先把 `GOAL_MAX_ROUNDS` 压到 10~20、`GOAL_TOTAL_TIMEOUT_MINUTES` 设为 30，
验证稳定后再放开。

## 四、接线步骤

### 1. 注入依赖（无副作用，可先行）

在 `index.ts` 服务启动后（`router` / `broadcast` 就绪处）：

```ts
import { GoalExecutor } from './src/core/goal-executor.js';
GoalExecutor.init(router, broadcast);
```

### 2. 改造 onGoalStarted

把现有「单次 processUserMessage」替换为 `GoalExecutor.start(goal)`，
或保留 v1 作为降级路径，用环境变量切换：

```ts
GoalTracker.onGoalStarted = (goal) => {
  if (process.env.GOAL_ENGINE_V2 === '1') { GoalExecutor.start(goal); return; }
  /* 现有 v1 逻辑 */
};
```

### 3. 新增 API（建议独立路由，勿与 v1 混用）

- `POST /api/goals/:id/start` → `GoalExecutor.start(goal)`
- `POST /api/goals/:id/stop` → `GoalExecutor.stop(id)`
- `GET  /api/goals/:id/status` → `GoalExecutor.getStatus(id)`

前端 `web/js/app.js` 已有目标面板，需加「启动 / 停止」按钮。

### 4. 断点续传 —— **默认关闭**

`resumeAll()` 会在启动时自动续跑所有未完成目标并**真实消耗 token**。
必须挂在显式开关后，不要开机无条件执行：

```ts
if (process.env.GOAL_AUTO_RESUME === '1') GoalExecutor.resumeAll();
```

## 五、上线前 Checklist

- [ ] 补单测：循环终止条件（done / failed / stuck / 连续失败 / 零进度 / 超轮数）
- [ ] 补单测：checkpoint 写入与恢复一致性（`TaskStore.load` / `listIncomplete`）
- [ ] 补单测：`stop()` 后循环确实退出（AbortSignal 生效）
- [ ] 校验 `project_goals` 表是否有 `exec_status` / `exec_round` / `exec_progress` / `exec_log` 列
- [ ] 确认 `router.generateOneShot` 可用（验收裁判依赖，temperature=0）
- [ ] token 消耗压测：`GOAL_MAX_ROUNDS=10` 跑一个真实目标，记录成本
- [ ] 前端进度展示：`goal.progress` 广播事件是否被正确渲染
- [ ] 灰度：先 `GOAL_ENGINE_V2=1` 单项目开启，观察 1 周

## 六、注意

- 4 个文件顶部已加 `NOT-WIRED` 警示标注，**请勿按死代码归档或删除**。
- `deadcode-scan` 目前基于文本扫描，会把注释里的字符串当作引用，
  对这几个文件存在误判可能，判断死代码时请结合真实 import 核实。
