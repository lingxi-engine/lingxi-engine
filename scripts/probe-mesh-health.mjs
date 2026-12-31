#!/usr/bin/env node
/**
 * 别名壳 → 统一入口 scripts/probe-live.mjs mesh（实现已迁至 scripts/lib/probe-mesh.mjs）
 * 旧用法不变:
 *   node scripts/probe-mesh-health.mjs            # 读 .env
 *   node scripts/probe-mesh-health.mjs --json     # 机器可读输出（CI 用）
 *   node scripts/probe-mesh-health.mjs --no-logs  # 不扫本地日志
 * 退出码：0=全绿  2=平台不可用  3=部分异常（HTTP 通、WS 不通）  4=配置/依赖缺失
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const r = spawnSync(process.execPath, [path.join(HERE, 'probe-live.mjs'), 'mesh', ...process.argv.slice(2)], { stdio: 'inherit' });
process.exitCode = r.status ?? 1; // 自然退出，避免 Win libuv 断言（见 docs/PROBE-LIVE.md）
