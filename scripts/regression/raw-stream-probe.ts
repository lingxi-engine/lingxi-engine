/**
 * 别名壳 → 统一入口 scripts/probe-live.mjs stream --raw
 * （实现已迁至 scripts/lib/probe-stream.ts；模型列表可用 --models a,b 覆盖，
 *   provider 配置可用 PROBE_BASE_URL/PROBE_API_KEY 或 --providers 指定）
 * 旧用法不变: npx tsx scripts/regression/raw-stream-probe.ts
 * 退出码：0=至少一个模型真增量流式  1=全部不合格  2=运行异常  4=配置缺失（原版恒 0，现给出真实判定）
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const r = spawnSync(process.execPath, [path.join(HERE, '..', 'probe-live.mjs'), 'stream', '--raw', ...process.argv.slice(2)], { stdio: 'inherit' });
process.exitCode = r.status ?? 1; // 自然退出，避免 Win libuv 断言（见 docs/PROBE-LIVE.md）
