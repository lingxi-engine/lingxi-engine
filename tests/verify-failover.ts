/**
 * 别名壳 → 统一入口 scripts/probe-live.mjs failover
 * （实现已迁至 scripts/lib/probe-failover.ts；全 mock、零付费调用，CI 已改走统一入口）
 * 旧用法不变: npx tsx tests/verify-failover.ts
 * 退出码：0=全过  1=有断言失败/异常
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const r = spawnSync(process.execPath, [path.join(HERE, '..', 'scripts', 'probe-live.mjs'), 'failover', ...process.argv.slice(2)], { stdio: 'inherit' });
process.exitCode = r.status ?? 1; // 自然退出，避免 Win libuv 断言（见 docs/PROBE-LIVE.md）
