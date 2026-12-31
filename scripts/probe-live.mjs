#!/usr/bin/env node
/**
 * probe-live.mjs —— 灵犀活体探针统一入口（所有 liveness/health probe 归口于此）
 *
 * 用法：
 *   node scripts/probe-live.mjs [health|liveness] [端口...] [--url U] [--json] [--timeout ms]
 *        [--retries n] [--retry-delay ms] [--expect-version V] [--expect-commit C] [--expect-local] [--peers]
 *   node scripts/probe-live.mjs mesh   [--json] [--no-logs] [--platform-url U] [--token T] [--timeout ms]
 *   node scripts/probe-live.mjs stream [--executor|--raw] [--json] [--models a,b] [--model M]
 *        [--base-url U --api-key K] [--providers file.json] [--timeout ms] [--retries n]
 *   node scripts/probe-live.mjs failover [--json]
 *   node scripts/probe-live.mjs --help
 * liveness 是 health 的别名（容器 HEALTHCHECK / 部署脚本习惯叫法），语义与退出码完全一致。
 *
 * 统一退出码：0=全绿/通过  1=不一致/判定失败  2=不可达/运行异常  3=部分降级  4=配置或依赖缺失
 * health/mesh 零测试依赖；stream/failover 经 tsx 跑 TS 核心（需 npm ci 后的 tsx）。
 * 旧命令别名保留：probe-ports.mjs / verify-deploy.cjs / probe-mesh-health.mjs /
 *   regression/live-stream-check.ts / regression/raw-stream-probe.ts / tests/verify-failover.ts
 * 详见 docs/PROBE-LIVE.md
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
  console.log(`灵犀活体探针统一入口 probe-live
用法:
  probe-live [health|liveness] [端口...] [--url U] [--json] [--timeout ms] [--retries n]
             [--retry-delay ms] [--expect-version V] [--expect-commit C] [--expect-local] [--peers]
  probe-live mesh   [--json] [--no-logs] [--platform-url U] [--token T] [--timeout ms]
  probe-live stream [--executor|--raw] [--json] [--models a,b] [--model M]
             [--base-url U --api-key K] [--providers file.json] [--timeout ms] [--retries n]
  probe-live failover [--json]
退出码: 0=全绿/通过  1=不一致/判定失败  2=不可达/运行异常  3=部分降级  4=配置或依赖缺失
详见 docs/PROBE-LIVE.md`);
  process.exit(0);
}
const mode = argv[0] && !argv[0].startsWith('-') && !/^\d+$/.test(argv[0]) ? argv[0] : 'health';
const rest = mode === 'health' && (argv[0] === undefined || argv[0].startsWith('-') || /^\d+$/.test(argv[0])) ? argv : argv.slice(1);

// 统一用 process.exitCode + 自然退出：Windows Node 24 下，fetch 套接字尚在关闭时
// 调 process.exit() 会触发 libuv 断言 (!(handle->flags & UV_HANDLE_CLOSING)) 而崩溃。
function runTs(libFile, args) {
  const r = spawnSync(process.execPath, ['--import', 'tsx', path.join(HERE, 'lib', libFile), ...args], {
    cwd: ROOT, stdio: 'inherit', env: process.env,
  });
  if (r.error) {
    console.error(`✗ 无法启动 tsx（${r.error.message}）—— 请先 npm ci；health/mesh 模式不需要 tsx`);
    process.exitCode = 4;
    return;
  }
  process.exitCode = r.status ?? 1;
}

if (mode === 'health' || mode === 'liveness') {
  const { runHealth } = await import('./lib/probe-health.mjs');
  process.exitCode = await runHealth(rest);
} else if (mode === 'mesh') {
  const { runMesh } = await import('./lib/probe-mesh.mjs');
  process.exitCode = await runMesh(rest);
} else if (mode === 'stream') {
  runTs('probe-stream.ts', rest);
} else if (mode === 'failover') {
  runTs('probe-failover.ts', rest);
} else {
  console.error(`未知模式: ${mode}（可选 health | liveness | mesh | stream | failover）`);
  console.error('用法见 node scripts/probe-live.mjs --help');
  process.exitCode = 4;
}
