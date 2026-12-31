# PROBE-LIVE —— 活体探针统一入口

所有 liveness / health / mesh / stream / failover 探针归口于 `scripts/probe-live.mjs`。
health / mesh / liveness 零测试依赖（纯 Node，干净环境可跑）；stream / failover 经 tsx 跑 TS 核心（需 `npm ci`）。

## 用法

```bash
node scripts/probe-live.mjs [health|liveness] [端口...] [--url U] [--json] [--timeout ms]
     [--retries n] [--retry-delay ms] [--expect-version V] [--expect-commit C] [--expect-local] [--peers]
node scripts/probe-live.mjs mesh   [--json] [--no-logs] [--platform-url U] [--token T] [--timeout ms]
node scripts/probe-live.mjs stream [--executor|--raw] [--json] [--models a,b] [--model M]
     [--base-url U --api-key K] [--providers file.json] [--timeout ms] [--retries n]
node scripts/probe-live.mjs failover [--json]
node scripts/probe-live.mjs --help
```

- `liveness` 是 `health` 的别名（容器 HEALTHCHECK / 部署脚本习惯叫法），参数、退出码、JSON 结构完全一致。
- 不带模式名默认 `health`；裸数字参数视为端口列表。
- `--expect-version / --expect-commit / --expect-local`：活体但版本/commit/本地构建不一致 → 退出码 1（需重启/重新部署）。
- `--json`：单对象输出 `{ ok, mode, at, code, verdict, targets[], checks[] }`，`code` 与进程退出码一致。

## 统一退出码

| 码 | 含义 |
|---|---|
| 0 | 全绿 / 通过 |
| 1 | 不一致 / 判定失败（版本漂移、failover 断言失败等） |
| 2 | 不可达 / 运行异常 |
| 3 | 部分降级（多目标里部分 DOWN） |
| 4 | 配置或依赖缺失（未知模式、tsx 未安装等） |

## npm 别名

```
npm run probe            # = probe-live（默认 health 扫本机端口段）
npm run probe:health     # health
npm run probe:mesh       # mesh
npm run probe:stream     # stream
npm run probe:failover   # failover
npm run verify:deploy    # 别名 → probe-live health --expect-local
```

旧脚本保留为别名壳，外部调用不破坏：
`scripts/probe-ports.mjs`、`scripts/verify-deploy.cjs`、`scripts/probe-mesh-health.mjs`、
`regression/live-stream-check.ts`、`regression/raw-stream-probe.ts`、`tests/verify-failover.ts`。

## CI 引用

- `.github/workflows/ci.yml`：`node scripts/probe-live.mjs failover`
- `.github/workflows/docker.yml`：`node scripts/probe-live.mjs health --url http://127.0.0.1:3456 ...`（容器活体门）

## v2.0.62 变更记录

- 新增 `liveness` 别名与 `--help / -h / help`（打印用法，退出 0）。
- failover 探针修复两处存量问题：
  1. provider 注册顺序导致 hub 精确命中时选中备胎当主，场景 1/2 根本没走故障转移（空转假绿）；现先注册 fallback、后注册 main，主链路确定。
  2. hub 健康缓存以裸模型名为键：A 家 402/5xx 会把同名模型整体标不健康，B 家备胎在 `getFailoverCandidates` 被连坐跳过，故障转移形同虚设。现按 `provider/model` 作用域（`src/ai/hub.ts` 的 `healthKey`；`probeModelHealth` 新增 `cacheKey` 选项）。熔断器/黑名单仍按模型名，语义不变。新增回归用例「同模型跨 provider 不连坐」。
- 实测：failover 11/11 PASS（exit 0）；vitest 1485/1485 PASS；tsc 通过。

## 实测记录（2026-12-31 22:39，本机 Windows / Node v24.18.1，服务 127.0.0.1:3456 v2.0.61）

成功路径与失败路径均实际执行，退出码与输出逐一核对：

| 命令 | 预期 | 实测退出码 | 结果 |
|---|---|---|---|
| `probe-live.mjs health 3456` | 活体全绿 | 0 | ✅ UP 2.0.61 / 568eadb / 24ms |
| `probe-live.mjs health 3456 --peers` | 活体+peers | 0 | ✅ peers=0 |
| `probe-live.mjs health 3456 --peers --json` | JSON 单对象 | 0 | ✅ `code` 与退出码一致 |
| `probe-live.mjs health 3999`（无服务） | 不可达 | 2 | ✅ DOWN |
| `probe-ports.mjs 3456`（旧别名） | 全绿 | 0 | ✅ |
| `probe-ports.mjs 3456 3999`（混合） | 部分降级 | 3 | ✅ |
| `probe-ports.mjs 3999`（全 DOWN） | 不可达 | 2 | ✅ |
| `verify-deploy.cjs --port 3456` | commit 漂移→1 | 1 | ✅ 活体 568eadb ≠ 本地 HEAD 2eb20c7，判「需重启/重新部署」（真实失败路径） |
| `probe-live.mjs mesh --timeout 2000` | 平台 HTTP+WS | 0 | ✅ list/find-user 200，WS open 3416ms |
| `probe-live.mjs failover --json` | 11 场景全过 | 0 | ✅ 纯 mock，零付费零外网 |
| `tests/verify-failover.ts`（旧别名壳） | 同上 | 0 | ✅ |
| `probe-live.mjs stream --raw --timeout 1500 --json` | 判定失败→1 | 1 | ✅ 4 模型 410/超时，`viable:0`，JSON 完整（真实失败路径） |
| `probe-live.mjs --help` | 用法 | 0 | ✅ |
| 未知模式 | 配置错误 | 4 | ✅ |

### Windows 退出崩溃修复（本轮）

现象：`--peers` 路径及所有别名壳在**输出正确之后**以 `0xC0000409` 崩溃，stderr 为
`Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c, line 94`。
根因：fetch 套接字尚处于关闭中时调用 `process.exit()`，Node 24 / Windows libuv 触发断言。
修复：入口与全部别名壳一律改为 `process.exitCode = …` + 自然退出（`probe-live.mjs`、
`probe-ports.mjs`、`probe-mesh-health.mjs`、`verify-deploy.cjs`、`regression/live-stream-check.ts`、
`regression/raw-stream-probe.ts`、`tests/verify-failover.ts`）。修复后上表退出码全部稳定复现。

### 门禁复跑（同轮）

`tsc --noEmit` 0；`eslint --quiet` 0 error；`lint:ratchet` 通过（3092 ≤ 基线）；
`vitest run` 124 文件 / 1485 测试全过；`check:junk` / `check-encoding` / `check:api` /
`audit:unreachable` / `check:db-api` / `check:backup` / `version:check` 全 0。
巨石行数棘轮：index.ts 5636 ≤ 5637、web/js/app.js 6031 ≤ 6037、src/storage/db.ts 2332 ≤ 2332，均在 cap 内。
