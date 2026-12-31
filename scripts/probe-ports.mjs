#!/usr/bin/env node
/**
 * 别名壳 → 统一入口 scripts/probe-live.mjs health（实现已迁至 scripts/lib/probe-health.mjs）
 * 旧用法不变: node scripts/probe-ports.mjs 3456 3461 3462 ...
 * 变化：退出码不再恒 0（0=全活 2=全挂 3=部分挂），并支持 --json。详见 docs/PROBE-LIVE.md
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const r = spawnSync(process.execPath, [path.join(HERE, 'probe-live.mjs'), 'health', '--peers', ...process.argv.slice(2)], { stdio: 'inherit' });
process.exitCode = r.status ?? 1; // 自然退出，避免 Win libuv 断言（见 docs/PROBE-LIVE.md）
