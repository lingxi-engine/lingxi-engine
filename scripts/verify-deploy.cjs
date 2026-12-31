#!/usr/bin/env node
/**
 * 别名壳 → 统一入口 scripts/probe-live.mjs health --expect-local
 * （实现已迁至 scripts/lib/probe-health.mjs；默认期望值仍取本地 package.json 版本 + git HEAD）
 * 旧用法不变:
 *   node scripts/verify-deploy.cjs --url http://203.0.113.7:3456
 *   node scripts/verify-deploy.cjs --host 127.0.0.1 --port 3456
 *   node scripts/verify-deploy.cjs --url ... --expect-commit abc1234 --expect-version 2.0.22
 * 退出码: 0=PASS  1=版本/commit 不一致  2=不可达（与原版一致）
 */
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const r = spawnSync(process.execPath, [path.join(__dirname, 'probe-live.mjs'), 'health', '--expect-local', ...process.argv.slice(2)], { stdio: 'inherit' });
process.exitCode = r.status ?? 1; // 自然退出，避免 Win libuv 断言（见 docs/PROBE-LIVE.md）
