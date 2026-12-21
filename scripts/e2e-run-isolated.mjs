/**
 * 起一个隔离实例，跑指定的 e2e 脚本（同实例链路用）
 * 用法: node scripts/e2e-run-isolated.mjs scripts/e2e-friend-ai-grant.mjs
 *
 * 注意：用 killTree 整棵进程树杀死（tsx 会再 spawn 一层真引擎），
 * 并且注册了 SIGINT/SIGTERM/exit 清理，避免留下孤儿实例占端口。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { killTree } from './lib/kill-tree.mjs';

const ROOT = process.cwd();
const script = process.argv[2] || 'scripts/e2e-friend-ai-grant.mjs';
const PORT = Number(process.env.ISO_PORT || 3463);
const DISC = Number(process.env.ISO_DISC_PORT || 34581);
const tag = 'iso' + (process.env.ISO_TAG || '1');
const dataDir = path.join(ROOT, '.e2e-dual', tag);
fs.mkdirSync(dataDir, { recursive: true });
const logPath = path.join(ROOT, '.e2e-dual', tag + '.log');
const out = fs.openSync(logPath, 'a');
const tsxCli = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const srv = spawn(process.execPath, [tsxCli, 'index.ts', '--port', String(PORT), '--data-dir', dataDir], {
  cwd: ROOT, stdio: ['ignore', out, out],
  detached: process.platform !== 'win32',
  env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, LAN_SECRET: 'iso-secret-1', LAN_DISCOVERY_PORT: String(DISC), NODE_ENV: 'test' },
});
console.log('[iso] server pid=' + srv.pid + ' port=' + PORT + ' log=' + logPath);

let closed = false;
function cleanup() {
  if (closed) return;
  closed = true;
  killTree(srv, 'iso-server');
}
process.on('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, function () { cleanup(); process.exit(1); });
}

const api = async (p) => { try { const r = await fetch('http://127.0.0.1:' + PORT + p); return r.status; } catch { return 0; } };
const t0 = Date.now();
let up = false;
while (Date.now() - t0 < 150000) { if (await api('/api/health') === 200) { up = true; break; } await new Promise(s => setTimeout(s, 1000)); }
if (!up) { console.log('[iso] 服务未起来，见日志 ' + logPath); cleanup(); process.exit(1); }
console.log('[iso] 服务已就绪，开始跑 ' + script);
const child = spawn('node ' + script, { cwd: ROOT, shell: true, stdio: 'inherit', env: { ...process.env, BASE: 'http://127.0.0.1:' + PORT } });
child.on('exit', (code) => { console.log('[iso] 子脚本退出码 ' + code); cleanup(); process.exit(code || 0); });
