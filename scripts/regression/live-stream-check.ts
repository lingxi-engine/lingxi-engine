/**
 * 别名壳 → 统一入口 scripts/probe-live.mjs stream --executor
 * （实现已迁至 scripts/lib/probe-stream.ts；配置可用 PROBE_BASE_URL/PROBE_API_KEY/PROBE_MODEL
 *   或 --base-url/--api-key/--providers，不再硬依赖 data/providers.json 里的 nvidia provider）
 * 旧用法不变: npx tsx scripts/regression/live-stream-check.ts
 * 退出码：0=判定通过  1=判定失败  2=运行异常  4=配置缺失
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const r = spawnSync(process.execPath, [path.join(HERE, '..', 'probe-live.mjs'), 'stream', '--executor', ...process.argv.slice(2)], { stdio: 'inherit' });
process.exitCode = r.status ?? 1; // 自然退出，避免 Win libuv 断言（见 docs/PROBE-LIVE.md）
